import { VectorBounds } from './vector-bounds.ts';
import {
  seal,
  unpack,
  type Envelope,
  type TransferAuthority,
  type ImportResult,
} from './luoshu.ts';
import { connect, partition, nearest, dot, vectorView } from './hnsw.ts';
/** SqliteStorageProvider v2（Review R2）
 *
 *  核心变化（相对 R1）：
 *  - **每个读写方法都强制 AuthContext**；无授权即抛 AuthRequiredError（失败关闭）
 *  - `get` / `query` 共用 `isVisible()` 规则（层可见性 + visibility + shared_list + sensitivity）
 *  - **Sensitivity 硬过滤在 SQL 层完成**（JOIN sensitivity_overlay），不在内存后置过滤
 *  - `query` 与 `get` 都执行 `shared_list` 白名单检查
 *  - 写操作按能力位校验；owner/agent 必须与 auth 一致
 *  - Purge 记录真实操作者（不再硬编码 'provider'）
 *  - Minimize / Revive 走真实 Blob 读写（BlobStore）+ 路径逃逸防护
 *  - reconcile 清理节点 / 两类边 / sensitivity_overlay / Outbox 残留
 */
import { randomUUID } from 'node:crypto';
import {
  claimBatch,
  summarize,
  verifyBatch,
  completeBatch,
  type DigestBatch,
  append,
  type EventInput,
  type RawPolicy,
} from './session.ts';
import {
  unit,
  sessionCommand,
  mainPath,
  verify,
  materialize,
  tokens,
  indexText,
  type ResolvePrincipal,
  type PersistMemoryCommand,
} from './persist.ts';
import { DatabaseSync } from './sqlite.ts';
import { BlobStore, sha256, ownerKeyFor } from './blob-store.ts';
import {
  registerBlobRef,
  planPurge,
  runCleanup,
  reconcileBlobs,
  removeBlobRef,
  claimForDeletion,
  PURGE_WORKER,
  type ReconcileResult,
} from './blob-lifecycle.ts';
import {
  buildMinimizeUpdate,
  buildReviveUpdate,
  assertSingleRow,
  registerArchiveForMinimize,
} from './lifecycle-cas.ts';
import {
  heartbeatWrites,
  reserveGeneration,
  commitReservation,
  takeoverReservation,
  abortReservation,
} from './reservation.ts';
import { downPreflight } from './down-preflight.ts';
import type { MaintenanceApi } from './maintenance.ts';
import {
  type MemoryNode,
  type Edge,
  type OutboxEntry,
  type NodeId,
  type RevisionId,
  type ContentHash,
  type TxResult,
  type PurgeResult,
  type PurgeCleanupStatus,
  type ErrorCodeName,
  type Scope,
  type Provenance,
  asNodeId,
  asRevisionId,
  asContentHash,
  nodeIdStr,
  revisionIdStr,
} from './types.ts';
import {
  type AuthContext,
  type Sensitivity,
  SENSITIVITY_LEVEL,
  assertValidAuth,
  ForbiddenError,
  hasCap,
  isVisible,
  withinSensitivity,
} from '../auth/context.ts';
import type { StorageTx, NodeRef, Cas, Hit, BlobHandle, Subgraph, TraverseBudget } from './spi.ts';

export interface ProviderOptions {
  dbPath?: string;
  blobRoot?: string;
  busyTimeoutMs?: number;
  vectorInt8?: boolean;
}

interface NodeRow {
  node_id: string;
  revision_id: string;
  revision_sequence: number;
  content_hash: string;
  version_state: 'CURRENT' | 'SUPERSEDED';
  content_state: 'FULL' | 'MINIMIZED' | 'STUB' | 'TOMBSTONE';
  content_ref: string | null;
  stub_summary: string | null;
  minimized_blob_ref: string | null;
  minimized_blob_hash: string | null;
  modality: string;
  confidence: number;
  provenance: string;
  valid_from: string;
  valid_until: string | null;
  ingested_at: string;
  superseded_by: string | null;
  superseded_by_revision: string | null;
  owner_id: string;
  layer: string;
  project_id: string | null;
  agent_id: string | null;
  visibility: string;
  shared_with: string;
  sensitivity_value?: string | null;
}

export class SqliteStorageProvider implements StorageTx {
  private readonly db: InstanceType<typeof DatabaseSync>;
  private readonly bounds?: VectorBounds;
  private readonly blobs?: BlobStore;
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(opts: ProviderOptions = {}) {
    this.db = new DatabaseSync(opts.dbPath ?? ':memory:');
    if (opts.vectorInt8) this.bounds = new VectorBounds();
    this.blobs = opts.blobRoot ? new BlobStore(opts.blobRoot) : undefined;
    if (opts.dbPath && opts.dbPath !== ':memory:') {
      this.db.exec(`PRAGMA busy_timeout=${opts.busyTimeoutMs ?? 5000};`);
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;`);
    }
    this.db.exec('PRAGMA foreign_keys=ON;');
  }

  private async withTx<T>(fn: () => T | Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const pending = fn();
        const out = pending instanceof Promise ? await pending : pending;
        this.db.exec('COMMIT');
        return out;
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
    };
    const next = this.writeChain.then(run, run);
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  // ───────────────────────── 读（全部强制授权） ─────────────────────────

  private hidden(rev: string) {
    return !!this.db.prepare('SELECT 1 FROM unavailable WHERE revision_id=?').get(rev);
  }

  async get(
    ref: NodeRef,
    auth: AuthContext,
    _opts: { includeArchived?: boolean } = {},
  ): Promise<MemoryNode | null> {
    return this.getVisible(ref, auth);
  }

  // Synchronous for short, read-only revalidation snapshots. Same ACL as get().
  getVisible(ref: NodeRef, auth: AuthContext): MemoryNode | null {
    const a = assertValidAuth(auth);
    const row = this.loadRow(ref);
    if (!row) return null;
    const node = this.rowToNode(row);
    if (!isVisible(a, this.scopeViewOf(node), node.sensitivity)) return null;
    if (this.hidden(row.revision_id)) return null;
    return node;
  }

  /** 内部无授权读取（仅供 reconcile / 迁移 / 测试断言；不对外暴露） */
  async unsafeInternalGet(
    ref: NodeRef,
    opts: { includeArchived?: boolean } = {},
  ): Promise<MemoryNode | null> {
    const row = this.loadRow(ref);
    if (!row) return null;
    const node = this.rowToNode(row);
    if (!opts.includeArchived && node.content_state === 'TOMBSTONE') return null;
    return node;
  }

  async query(
    q: { text?: string; scope?: Partial<Scope>; limit?: number },
    auth: AuthContext,
    // Internal forward scan. An anchor is a visible revision, never a client row number.
    changes?: { after: RevisionId | null },
  ): Promise<Hit[]> {
    const a = assertValidAuth(auth);

    // 权限 + 敏感级在 SQL 层前置过滤（P0-A5）
    const where: string[] = [
      "n.version_state='CURRENT'",
      'n.revision_id NOT IN (SELECT revision_id FROM unavailable)',
      "n.content_state IN ('FULL','MINIMIZED','STUB')",
      'n.owner_id = ?',
    ];
    const params: (string | number)[] = [a.ownerId];

    // 敏感级上限：JOIN 覆盖层，超出即不进入候选
    where.push(
      `(CASE COALESCE(so.value,'normal')
              WHEN 'normal' THEN 0 WHEN 'sensitive' THEN 1 ELSE 2 END) <= ?`,
    );
    params.push(SENSITIVITY_LEVEL[a.maxSensitivity]);

    // 层可见性 + visibility（与 isVisible 同构，落成 SQL）
    const layerCond = [
      `(n.layer='user_identity')`,
      `(n.layer='project' AND n.project_id IN (SELECT value FROM json_each(?)))`,
      `(n.layer='global' AND ${a.canReadGlobal ? '1' : '0'} = 1)`,
      `(n.layer IN ('agent_persona','private_annotation') AND n.agent_id = ?)`,
    ].join(' OR ');
    where.push(`(${layerCond})`);
    params.push(JSON.stringify(a.projectIds), a.agentId);

    // visibility 规则（shared_list 必须命中当前 Agent）
    where.push(
      `(n.visibility IN ('project_agents','all_agents') OR (n.visibility='owner' AND n.layer<>'project')
        OR (n.visibility='shared_list' AND EXISTS (
              SELECT 1 FROM json_each(CASE WHEN json_valid(n.shared_with) THEN n.shared_with ELSE '[]' END) je
              WHERE je.value = ?)))`,
    );
    params.push(a.agentId);

    const sc = q.scope ?? {};
    if (sc.layer) {
      where.push('n.layer = ?');
      params.push(sc.layer);
    }
    if (sc.project_id) {
      if (!a.projectIds.includes(sc.project_id)) return [];
      where.push('n.project_id = ?');
      params.push(sc.project_id);
    }
    if (sc.agent_id) {
      if (sc.agent_id !== a.agentId) return [];
      where.push('n.agent_id = ?');
      params.push(sc.agent_id);
    }

    if (changes) {
      if (q.text || sc.layer !== 'project' || !sc.project_id) throw Error('INVALID_SCAN');
      where.push("n.content_state='FULL'");
      if (changes.after) {
        const anchor = await this.get({ kind: 'revision', revisionId: changes.after }, a);
        if (!anchor || anchor.scope.layer !== 'project' || anchor.scope.project_id !== sc.project_id ||
            anchor.version_state !== 'CURRENT' || anchor.content_state !== 'FULL')
          throw Error('RESET_CONTEXT');
        where.push('n.rowid > (SELECT rowid FROM nodes WHERE revision_id=?)');
        params.push(changes.after);
      }
    }
    const terms = [...new Set(tokens(q.text ?? ''))].slice(0, 8);
    const from = `FROM nodes n LEFT JOIN sensitivity_overlay so ON so.node_id=n.node_id
      WHERE ${where.join(' AND ')}`;
    // Only carry revision keys and lengths through ranking. A correlated sum
    // reads idx_search_terms_rev once per visible revision, not once per hit.
    // COUNT(len) excludes unindexed/empty documents, just like the old inner join.
    const needles = terms.map(() => '?').join(',');
    const sql = terms.length
      ? `WITH visible AS MATERIALIZED (SELECT n.revision_id ${from}),
        matched AS MATERIALIZED (
          SELECT t.revision_id,t.tf,COUNT(*) OVER(PARTITION BY term) df
          FROM search_terms t WHERE t.term IN (${needles})
          AND t.revision_id IN (SELECT revision_id FROM visible)
        ),
        lengths AS MATERIALIZED (
          SELECT v.revision_id,
            (SELECT SUM(tf) FROM search_terms t WHERE t.revision_id=v.revision_id) len
          FROM visible v WHERE EXISTS (SELECT 1 FROM matched)
        ),
        stats AS (SELECT COUNT(len) total, AVG(len) mean FROM lengths),
        ranked AS (SELECT revision_id,SUM(ln(1+(total-df+0.5)/(df+0.5))*tf*2.2/(tf+1.2*(0.25+0.75*len/mean))) score
          FROM matched JOIN lengths USING(revision_id) CROSS JOIN stats GROUP BY revision_id),
        best AS MATERIALIZED (SELECT r.revision_id,score,n.content_hash
          FROM ranked r JOIN nodes n USING(revision_id)
          ORDER BY score DESC,n.content_hash,r.revision_id LIMIT ?)
        SELECT n.*,so.value AS sensitivity_value,b.score FROM best b JOIN nodes n USING(revision_id)
          LEFT JOIN sensitivity_overlay so ON so.node_id=n.node_id
          ORDER BY b.score DESC,b.content_hash,b.revision_id`
      : `SELECT n.*,so.value AS sensitivity_value ${from} ORDER BY ${changes ? 'n.rowid ASC' : 'n.ingested_at DESC,n.rowid DESC'} LIMIT ?`;
    const limit = !changes && Number.isSafeInteger(q.limit) && q.limit! > 0 ? Math.min(q.limit!, 100) : 100;
    const rows = this.db.prepare(sql).all(...params, ...terms, limit) as unknown as (NodeRow & {
      score?: number;
    })[];
    return rows
      .map((r) => ({ node: this.rowToNode(r), score: r.score ?? 1 }))
      .filter(({ node }) => isVisible(a, this.scopeViewOf(node), node.sensitivity))
      .map(({ node, score }) => ({
        node_id: node.node_id,
        revision_id: node.revision_id,
        scope: node.scope,
        score,
      }));
  }

  // Only trusted, synchronous in-process participants may join the final commit.
  async persistMemory(input: PersistMemoryCommand, resolve: ResolvePrincipal,
    commit?: (revision: RevisionId) => undefined) {
    return this.publish(input, resolve, undefined, commit);
  }

  // A caller-supplied request ID identifies one intentional save across reconnects.
  // No additional copy of content or receipts is retained. Removed IDs stay fenced by the ledger.
  async remember(input: PersistMemoryCommand, resolve: ResolvePrincipal, requestId?: string) {
    if (requestId === undefined) return this.persistMemory(input, resolve);
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId))
      throw Error('INVALID_REQUEST_ID');
    const scope = input.scope;
    if (scope.layer !== 'project' || scope.visibility !== 'project_agents' || input.relations.length ||
        input.provenance.source_refs.length || input.sensitivity !== 'normal') throw Error('INVALID_INPUT');
    return this.publish(input, resolve, undefined, undefined, requestId);
  }

  async exportLuoshu(
    project: string,
    ids: RevisionId[],
    resolve: ResolvePrincipal,
    authority: TransferAuthority,
  ) {
    const { authContext: a, jti } = resolve(),
      store = this.blobs;
    if (!store || !ids.length || new Set(ids).size !== ids.length) throw Error('INVALID_SELECTION');
    const inspect = (revisionId: RevisionId) => {
      const row = this.loadRow({ kind: 'revision', revisionId });
      if (!row || this.hidden(revisionId)) throw Error('UNAVAILABLE');
      const n = this.rowToNode(row);
      const actor = verify(this.db, resolve, n);
      if (
        actor.jti !== jti ||
        n.scope.layer !== 'project' ||
        n.scope.project_id !== project ||
        n.scope.owner_id !== a.ownerId ||
        (!authority.includeHistory &&
          (n.revision_sequence !== 1 ||
            n.version_state !== 'CURRENT' ||
            n.content_state !== 'FULL' ||
            n.provenance.source_refs.length)) ||
        (n.version_state === 'SUPERSEDED' && !hasCap(actor.authContext, 'memory:supersede')) ||
        (n.content_state === 'MINIMIZED' &&
          (!hasCap(actor.authContext, 'memory:revive') ||
            n.minimized_blob_ref !== n.content_ref?.replace('/blobs/', '/archive/'))) ||
        n.provenance.origin !== 'hot-path' ||
        n.content_ref !== mainPath(a.ownerId, project, n.content_hash) ||
        !authority.allow('export', structuredClone(n))
      )
        throw Error('EXPORT_DENIED');
      return n;
    };
    const records = [];
    for (const id of ids) {
      const node = inspect(id);
      const { ref, kind } = objectOf(node);
      const gen = this.db
        .prepare(
          "SELECT gen FROM blob_objects WHERE owner_key=? AND blob_ref=? AND kind=? AND state='ACTIVE' AND content_hash=? AND quarantine_reason IS NULL",
        )
        .get(ownerKeyFor(a.ownerId), ref, kind, node.content_hash)?.gen;
      if (typeof gen !== 'number') throw Error('UNAVAILABLE');
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        await store.readVerified(BlobStore.genRefFor(ref, gen), node.content_hash),
      );
      records.push({ node, text });
    }
    for (const r of records)
      if (JSON.stringify(inspect(r.node.revision_id)) !== JSON.stringify(r.node))
        throw Error('STALE');
    const edges: Exclude<Edge, { type: 'supersedes' }>[] = [];
    if (authority.allowEdge) {
      const selected = new Set(records.map((r) => r.node.node_id));
      const outgoing = this.db.prepare(
        `SELECT * FROM edges WHERE "from"=? AND type<>'supersedes' ORDER BY type,"to"`,
      );
      for (const id of selected) {
        for (const row of outgoing.all(id)) {
          if (!selected.has(row.to as NodeId)) continue;
          if (row.link_class === null) delete row.link_class;
          const edge = row as unknown as Exclude<Edge, { type: 'supersedes' }>;
          if (authority.allowEdge('export', structuredClone(edge))) edges.push(edge);
        }
      }
    }
    const packet = seal(a.ownerId, project, records, authority.key, edges);
    unpack(packet, authority.key, a.ownerId, project);
    return packet;
  }
  async importLuoshu(
    project: string,
    packet: Envelope,
    mode: 'restore' | 'merge',
    resolve: ResolvePrincipal,
    authority: TransferAuthority,
  ) {
    if (mode !== 'restore' && mode !== 'merge') throw Error('INVALID_MODE');
    const { authContext: a, jti } = resolve();
    const { records, edges } = unpack(packet, authority.key, a.ownerId, project);
    const sizes = new Map<NodeId, number>();
    for (const { node: n } of records) sizes.set(n.node_id, (sizes.get(n.node_id) ?? 0) + 1);
    const history = records.some(
      ({ node: n }) =>
        n.revision_sequence !== 1 || n.content_state !== 'FULL' || n.provenance.source_refs.length,
    );
    if (history && !authority.includeHistory) throw Error('HISTORY_DENIED');
    const check = (n: MemoryNode) => {
      const actor = verify(this.db, resolve, n);
      if (
        (n.version_state === 'SUPERSEDED' && !hasCap(actor.authContext, 'memory:supersede')) ||
        (n.content_state === 'MINIMIZED' && !hasCap(actor.authContext, 'memory:minimize'))
      )
        throw Error('HISTORY_DENIED');
      if (
        actor.jti !== jti ||
        !authority.allow(mode, structuredClone(n)) ||
        this.db
          .prepare('SELECT 1 FROM purge_ledger WHERE node_id=? OR content_hash=?')
          .get(n.node_id, n.content_hash) ||
        this.db
          .prepare(
            "SELECT 1 FROM blocked_content WHERE owner=? AND scope_key=json_array('project',?,NULL) AND hash=?",
          )
          .get(a.ownerId, project, n.content_hash)
      )
        return 'blocked';
      const old = this.db
        .prepare('SELECT revision_id FROM nodes WHERE node_id=? OR revision_id=?')
        .all(n.node_id, n.revision_id);
      if (!old.length) return 'new';
      const r = this.loadRow({ kind: 'revision', revisionId: n.revision_id });
      if (
        old.length === sizes.get(n.node_id) &&
        r &&
        !this.hidden(n.revision_id) &&
        JSON.stringify(this.rowToNode(r)) === JSON.stringify(n)
      )
        return 'duplicate';
      return 'conflict';
    };
    const checkEdge = (edge: (typeof edges)[number]) => {
      if (!authority.allowEdge?.(mode, structuredClone(edge))) throw Error('EDGE_DENIED');
      const existing = this.db
        .prepare(
          'SELECT link_class,weight,created_at FROM edges WHERE type=? AND "from"=? AND "to"=?',
        )
        .get(edge.type, edge.from, edge.to);
      if (
        existing &&
        (existing.weight !== edge.weight ||
          existing.created_at !== edge.created_at ||
          existing.link_class !== (edge.link_class ?? null))
      )
        throw Error('EDGE_CONFLICT');
      return !!existing;
    };
    for (const edge of edges) checkEdge(edge);
    const plan = records.map(({ node }) => check(node));
    if (edges.length && plan.some((s) => s === 'blocked' || s === 'conflict'))
      throw Error('EDGE_ENDPOINT_UNAVAILABLE');
    if (mode === 'restore' && plan.includes('conflict')) throw Error('RESTORE_CONFLICT');
    if (history && plan.some((x) => x === 'blocked' || x === 'conflict'))
      throw Error('HISTORY_CONFLICT');
    const fresh = records.filter((_, i) => plan[i] === 'new');
    const store = this.blobs;
    if (!store && fresh.length) throw Error('UNAVAILABLE');
    const owner = ownerKeyFor(a.ownerId);
    const objects = new Map(
      fresh.map(({ node, text }) => {
        const { ref, kind } = objectOf(node);
        return [
          ref,
          {
            text,
            identity: { owner_key: owner, blob_ref: ref, kind, content_hash: node.content_hash },
          },
        ];
      }),
    );
    const handles = await this.withTx(() =>
      Array.from(objects.values(), ({ text, identity }) => {
        const r = reserveGeneration(this.db, { ...identity, size_bytes: Buffer.byteLength(text) });
        if (!r.ok) throw Error(r.error);
        if (identity.kind === 'archive' && r.gen !== 0) throw Error('ARCHIVE_GENERATION_CONFLICT');
        return { text, identity, r };
      }),
    );
    const stopHeartbeat = heartbeatWrites(this.db, handles);
    try {
      for (const { text, identity, r } of handles) {
        const path = BlobStore.genRefFor(identity.blob_ref, r.gen);
        if (!r.reused) await store!.writeAtomic(path, text);
        await store!.readVerified(path, identity.content_hash);
      }
      return await this.withTx(() => {
        if (records.some(({ node }, i) => check(node) !== plan[i])) throw Error('IMPORT_CHANGED');
        for (const { identity, r } of handles) {
          if (
            'reserveToken' in r &&
            !commitReservation(this.db, { ...identity, ...r, contentHash: identity.content_hash })
              .ok
          )
            throw Error('STATE_CONFLICT');
          if (
            !this.db
              .prepare(
                "SELECT 1 FROM blob_objects WHERE owner_key=? AND blob_ref=? AND kind=? AND gen=? AND state='ACTIVE' AND content_hash=? AND quarantine_reason IS NULL",
              )
              .get(owner, identity.blob_ref, identity.kind, r.gen, identity.content_hash)
          )
            throw Error('STATE_CONFLICT');
        }
        for (const { node, text } of fresh.sort(
          (a, b) => b.node.revision_sequence - a.node.revision_sequence,
        )) {
          this.insertNode(node);
          const { ref, kind } = objectOf(node);
          if (
            !registerBlobRef(this.db, {
              ownerKey: owner,
              blobRef: ref,
              kind,
              nodeId: node.node_id,
              revisionId: node.revision_id,
              contentHash: node.content_hash,
            }).ok
          )
            throw Error('BLOB_BUSY');
          if (node.version_state === 'CURRENT') {
            indexText(this.db, node.revision_id, kind === 'archive' ? node.stub_summary! : text);
            this.insertOutbox(
              { kind: 'index', seq: 0, entity_id: node.node_id },
              node.node_id,
              node.scope,
              a,
            );
          }
        }
        for (const { node } of fresh) {
          for (const source of new Set(node.provenance.source_refs))
            this.db.prepare('INSERT INTO derivations VALUES(?,?)').run(source, node.revision_id);
          if (node.superseded_by)
            this.insertEdge(
              {
                type: 'supersedes',
                from: node.superseded_by,
                to: node.revision_id,
                weight: 1,
                created_at: node.ingested_at,
              },
              a,
            );
        }
        for (const edge of edges) if (!checkEdge(edge)) this.insertEdge(edge, a);
        return records.map(({ node }, i): ImportResult => ({
          revision: node.revision_id,
          status: plan[i] === 'new' ? 'imported' : plan[i],
        }));
      });
    } catch (error) {
      await this.withTx(() => {
        for (const { identity, r } of handles)
          if ('reserveToken' in r) abortReservation(this.db, { ...identity, ...r });
      });
      throw error;
    } finally { stopHeartbeat(); }
  }
  private async publish(
    input: PersistMemoryCommand,
    resolve: ResolvePrincipal,
    event?: DigestBatch,
    commit?: (revision: RevisionId) => undefined,
    requestId?: string,
  ) {
    const store = this.blobs;
    if (!store) throw Error('BLOB_ROOT_REQUIRED');
    const first = resolve();
    const agent = first.authContext.agentId;
    const key = requestId && JSON.stringify(['remember-v1', input.scope.owner_id, input.scope.project_id, agent, requestId]);
    const id = key ? asNodeId('mem_' + sha256(key).slice(7)) : undefined;
    const { node, ref, text, edges, outbox, owner } = materialize(input, agent, id);
    const receipt = (auth: AuthContext) => {
      if (!id) return;
      if (this.db.prepare('SELECT 1 FROM purge_ledger WHERE node_id=?').get(id)) throw Error('REQUEST_CONFLICT');
      const ref = { kind: 'node' as const, nodeId: id };
      if (!this.loadRow(ref)) return;
      const prior = this.getVisible(ref, auth);
      if (!prior || prior.content_state !== 'FULL' || prior.version_state !== 'CURRENT' ||
          prior.revision_sequence !== 1 || prior.content_hash !== node.content_hash ||
          prior.provenance.agent_id !== agent || prior.scope.owner_id !== node.scope.owner_id ||
          prior.scope.project_id !== node.scope.project_id || prior.scope.visibility !== 'project_agents')
        throw Error('REQUEST_CONFLICT');
      return {nodeId:id,revisionId:prior.revision_id};
    };
    const identity = {
      owner_key: owner,
      blob_ref: ref,
      kind: 'main' as const,
      content_hash: node.content_hash,
    };
    const reserved = await this.withTx(() => {
      const checked = verify(this.db, () => first, node);
      if (id && receipt(checked.authContext)) {
        const fresh = verify(this.db, resolve, node);
        if (fresh.jti !== first.jti) throw new ForbiddenError('principal changed');
        const existing = receipt(fresh.authContext);
        if (!existing) throw Error('REQUEST_CONFLICT');
        return existing;
      }
      const r = reserveGeneration(this.db, { ...identity, size_bytes: Buffer.byteLength(text) });
      if (!r.ok && r.error === 'IN_PROGRESS') {
        const old = this.db
          .prepare(
            "SELECT gen,reserve_token,reserve_at FROM blob_objects WHERE owner_key=? AND blob_ref=? AND state='WRITING' AND kind='main' AND content_hash=? AND quarantine_reason IS NULL",
          )
          .get(owner, ref, node.content_hash) as
          { gen: number; reserve_token: string; reserve_at: number } | undefined;
        if (old) {
          const next = takeoverReservation(this.db, {
            ...identity,
            expectedGen: old.gen,
            oldToken: old.reserve_token,
            oldReserveAt: old.reserve_at,
          });
          if (next.ok) return { ...next, gen: next.newGen, reused: false };
        }
      }
      return r;
    });
    if ('revisionId' in reserved) return reserved;
    if (!reserved.ok) throw Error(reserved.error);
    const stopHeartbeat = heartbeatWrites(this.db, [{identity, r: reserved}]);
    const path = BlobStore.genRefFor(ref, reserved.gen);
    try {
      if (!reserved.reused) await store.writeAtomic(path, text);
      await store.readVerified(path, node.content_hash);
      return await this.withTx(() => {
        const current = verify(this.db, resolve, node);
        if (current.jti !== first.jti || current.exp !== first.exp)
          throw new ForbiddenError('principal changed');
        const existing = receipt(current.authContext);
        if (existing) return existing;
        if ('reserveToken' in reserved) {
          const c = commitReservation(this.db, {
            ...identity,
            ...reserved,
            contentHash: node.content_hash,
          });
          if (!c.ok) throw Error(c.error);
        }
        if (
          !this.db
            .prepare(
              "SELECT 1 FROM blob_objects WHERE owner_key=? AND blob_ref=? AND gen=? AND content_hash=? AND state='ACTIVE' AND kind='main' AND quarantine_reason IS NULL",
            )
            .get(owner, ref, reserved.gen, node.content_hash)
        )
          throw Error('STATE_CONFLICT');
        for (const source of node.provenance.source_refs) {
          const src = this.loadRow({ kind: 'revision', revisionId: asRevisionId(source) });
          if (
            !src ||
            src.version_state !== 'CURRENT' ||
            src.content_state !== 'FULL' ||
            this.hidden(source) ||
            !isVisible(
              current.authContext,
              this.rowToScope(src),
              this.rowToNode(src).sensitivity,
            ) ||
            JSON.stringify(this.rowToScope(src)) !== JSON.stringify(this.scopeViewOf(node)) ||
            SENSITIVITY_LEVEL[this.rowToNode(src).sensitivity] > SENSITIVITY_LEVEL[node.sensitivity]
          )
            throw Error('UNKNOWN_LINEAGE');
        }
        if (event) {
          verifyBatch(this.db, event, node.scope.owner_id, node.scope.project_id);
          node.provenance.origin = 'session-digest';
          node.provenance.source_refs = event.items.map((s) => s.id);
        }
        this.insertNode(node);
        if (event) completeBatch(this.db, event, node.revision_id);
        if (!event)
          for (const source of new Set(node.provenance.source_refs))
            this.db.prepare('INSERT INTO derivations VALUES(?,?)').run(source, node.revision_id);
        for (const e of edges) this.insertEdge(e, current.authContext);
        for (const o of outbox) this.insertOutbox(o, node.node_id, node.scope, current.authContext);
        if (
          !registerBlobRef(this.db, {
            ownerKey: owner,
            blobRef: ref,
            nodeId: node.node_id,
            revisionId: node.revision_id,
            kind: 'main',
            contentHash: node.content_hash,
          }).ok
        )
          throw Error('BLOB_BUSY');
        indexText(this.db, node.revision_id, text);
        if (commit && commit(node.revision_id) !== undefined) throw Error('INVALID_COMMIT');
        return { nodeId: node.node_id, revisionId: node.revision_id };
      });
    } catch (error) {
      if ('reserveToken' in reserved) {
        const aborted = await this.withTx(() => {
          const owned = this.db
            .prepare(
              "SELECT 1 FROM blob_objects WHERE owner_key=? AND blob_ref=? AND kind='main' AND gen=? AND state='WRITING' AND reserve_token=? AND reserve_at=? AND content_hash=? AND quarantine_reason IS NULL",
            )
            .get(
              owner,
              ref,
              reserved.gen,
              reserved.reserveToken,
              reserved.reserveAt,
              node.content_hash,
            );
          if (!owned || !abortReservation(this.db, { ...identity, ...reserved }).ok || !commit)
            return;
          const job = this.db.prepare(
            "SELECT seq FROM blob_cleanup_tasks WHERE owner_key=? AND blob_ref=? AND gen=? AND kind='main' AND status='pending' ORDER BY seq DESC LIMIT 1",
          ).get(owner, ref, reserved.gen);
          if (job) return { seq: Number(job.seq), owner, ref, gen: reserved.gen };
        });
        // A stale task or review must not leave the local project blocked for export.
        // On I/O failure the durable worker ticket remains available for recovery.
        if (aborted) await runCleanup(this.db, store, { aborted }).catch(() => undefined);
      }
      throw error;
    } finally { stopHeartbeat(); }
  }

  async graphTraverse(from: NodeRef, b: TraverseBudget, auth: AuthContext): Promise<Subgraph> {
    const a = assertValidAuth(auth),
      nodes: MemoryNode[] = [],
      edges: Edge[] = [];
    if (
      [b.maxNodes, b.maxTimeMs, b.maxFanOut, b.maxEdges].some(
        (x) => !Number.isSafeInteger(x) || x < 0,
      )
    )
      throw Error('INVALID_BUDGET');
    const end = performance.now() + b.maxTimeMs;
    const visible = (ref: NodeRef) => {
      const row = this.loadRow(ref);
      if (!row || row.version_state !== 'CURRENT' || this.hidden(row.revision_id)) return;
      const node = this.rowToNode(row);
      if (isVisible(a, node.scope, node.sensitivity)) return node;
    };
    const root = visible(from);
    if (!root || !b.maxNodes || !b.maxTimeMs) return { nodes, edges };
    nodes.push(root);
    const seen = new Set([root.node_id]);
    const outgoing = this.db.prepare(
      `SELECT * FROM edges WHERE "from"=? AND type!='supersedes' ORDER BY weight DESC,"to",type LIMIT ?`,
    );
    for (const n of nodes) {
      if (performance.now() >= end || edges.length >= b.maxEdges) break;
      for (const edge of outgoing.all(n.node_id, b.maxFanOut) as unknown as Exclude<
        Edge,
        { type: 'supersedes' }
      >[]) {
        if (performance.now() >= end || edges.length >= b.maxEdges) break;
        const next = visible({ kind: 'node', nodeId: edge.to });
        if (!next) continue;
        if (!seen.has(next.node_id)) {
          if (nodes.length >= b.maxNodes) continue;
          seen.add(next.node_id);
          nodes.push(next);
        }
        edges.push(edge);
      }
    }
    return { nodes, edges };
  }

  private invalidateDerived(nodeId: string) {
    this.db
      .prepare(
        `WITH RECURSIVE children(id) AS (
      SELECT target FROM derivations WHERE source IN (SELECT revision_id FROM nodes WHERE node_id=?)
      UNION SELECT target FROM derivations JOIN children ON source=children.id)
      INSERT OR IGNORE INTO invalidated SELECT id FROM children`,
      )
      .run(nodeId);
    this.db
      .exec(`DELETE FROM search_terms WHERE revision_id IN (SELECT revision_id FROM unavailable);
      DELETE FROM outbox WHERE entity_id IN (SELECT node_id FROM nodes WHERE revision_id IN (SELECT revision_id FROM unavailable))`);
  }

  async forget(nodeId: NodeId, auth: AuthContext, cas: Cas): Promise<TxResult> {
    return this.changeVisibility(nodeId, auth, cas, false);
  }
  async unforget(nodeId: NodeId, auth: AuthContext, cas: Cas): Promise<TxResult> {
    const r = this.loadRow({ kind: 'node', nodeId });
    if (
      !r ||
      !hasCap(auth, 'memory:revive') ||
      !isVisible(auth, this.rowToScope(r), this.rowToNode(r).sensitivity)
    )
      return { ok: false, error: 'PERMISSION_DENIED' };
    const previous = this.db
      .prepare('SELECT previous FROM forgotten_nodes WHERE revision_id=?')
      .get(r.revision_id)?.previous;
    let text = r.stub_summary ?? '';
    if (previous === 'FULL' && r.content_ref) {
      const gen = this.db
        .prepare(
          "SELECT gen FROM blob_objects WHERE owner_key=? AND blob_ref=? AND content_hash=? AND kind='main' AND state='ACTIVE' AND quarantine_reason IS NULL",
        )
        .get(ownerKeyFor(r.owner_id), r.content_ref, r.content_hash)?.gen;
      if (typeof gen !== 'number' || !this.blobs) return { ok: false, error: 'ARCHIVE_MISSING' };
      try {
        text = (
          await this.blobs.readVerified(BlobStore.genRefFor(r.content_ref, gen), r.content_hash)
        ).toString('utf8');
      } catch {
        return { ok: false, error: 'ARCHIVE_MISSING' };
      }
    }
    return this.changeVisibility(nodeId, auth, cas, true, text, previous);
  }
  private changeVisibility(
    nodeId: NodeId,
    auth: AuthContext,
    cas: Cas,
    restore: boolean,
    text = '',
    previous?: unknown,
  ) {
    return this.withTx<TxResult>(() => {
      const a = assertValidAuth(auth);
      const r = this.loadRow({ kind: 'node', nodeId });
      if (
        !r ||
        !hasCap(a, restore ? 'memory:revive' : 'memory:forget') ||
        !isVisible(a, this.rowToScope(r), this.rowToNode(r).sensitivity)
      )
        return { ok: false, error: 'PERMISSION_DENIED' };
      if (r.revision_id !== cas.expectedRevision) return { ok: false, error: 'CAS_CONFLICT' };
      if (this.db.prepare('SELECT 1 FROM invalidated WHERE revision_id=?').get(r.revision_id))
        return { ok: false, error: 'INVALID_STATE' };
      if (restore) {
        if (
          !previous ||
          previous !==
            this.db
              .prepare('SELECT previous FROM forgotten_nodes WHERE revision_id=?')
              .get(r.revision_id)?.previous
        )
          return { ok: false, error: 'STATE_CONFLICT' };
        const changed = this.db
          .prepare(
            `UPDATE nodes SET (content_state,minimized_blob_ref,minimized_blob_hash)=
          (SELECT previous,archive_ref,archive_hash FROM forgotten_nodes WHERE revision_id=?)
          WHERE revision_id=? AND content_state='TOMBSTONE' AND EXISTS(SELECT 1 FROM forgotten_nodes WHERE revision_id=?)`,
          )
          .run(r.revision_id, r.revision_id, r.revision_id);
        if (!changed.changes) return { ok: false, error: 'INVALID_STATE' };
        this.db.prepare('DELETE FROM forgotten_nodes WHERE node_id=?').run(nodeId);
        indexText(this.db, r.revision_id, text);
      } else {
        if (r.content_state === 'TOMBSTONE') return { ok: false, error: 'INVALID_STATE' };
        this.db
          .prepare('INSERT INTO forgotten_nodes VALUES(?,?,?,?,?)')
          .run(nodeId, r.revision_id, r.content_state, r.minimized_blob_ref, r.minimized_blob_hash);
        this.db
          .prepare(
            "UPDATE nodes SET content_state='TOMBSTONE',minimized_blob_ref=NULL,minimized_blob_hash=NULL WHERE revision_id=?",
          )
          .run(r.revision_id);
        this.invalidateDerived(nodeId);
      }
      return { ok: true, revision_id: cas.expectedRevision };
    });
  }

  async ingestEvent(event: EventInput, policy: RawPolicy, resolve: ResolvePrincipal) {
    return this.withTx(() => {
      const p = resolve();
      const { node } = materialize(
        sessionCommand(p.authContext.ownerId, event.project, 'check'),
        p.authContext.agentId,
      );
      verify(this.db, () => p, node);
      return append(this.db, p.authContext.ownerId, event, policy);
    });
  }

  async digestNext(project: string, resolve: ResolvePrincipal) {
    const token = randomUUID();
    const item = await this.withTx(() => {
      const p = resolve(),
        owner = p.authContext.ownerId;
      const sample = materialize(sessionCommand(owner, project, 'check'), p.authContext.agentId);
      verify(this.db, () => p, sample.node);
      // A delayed head blocks only its own stream. The write lock covers selection and lease.
      const batch = claimBatch(this.db, owner, project, token);
      if (!batch) return null;
      return { ...batch, owner, agent: p.authContext.agentId, jti: p.jti };
    });
    if (!item) return null;
    try {
      const summary = summarize(item);
      return await this.publish(
        sessionCommand(item.owner, project, summary),
        () => {
          const p = resolve();
          if (p.authContext.agentId !== item.agent || p.jti !== item.jti)
            throw Error('AUTH_CHANGED');
          return p;
        },
        item,
      );
    } catch (error) {
      await this.withTx(() => {
        this.db
          .prepare(
            // Round up the failure time. Truncating it can exhaust a one-second
            // retry delay in milliseconds, before the aborted blob is reconciled.
            `UPDATE digest_jobs SET token=NULL,expires=NULL,due=ceil(unixepoch('subsec'))+min(60,1<<min(attempts-1,6)),
          last_error='DIGEST_FAILED' WHERE token=?`,
          )
          .run(token);
      });
      throw error;
    }
  }
  // Missing projections also cover pre-upgrade rows and revived memories without an outbox entry.
  async embedPending(
    project: string,
    resolve: ResolvePrincipal,
    model: { id: string; encode(input: string): Promise<Float32Array> },
  ) {
    const store = this.blobs;
    if (!store || !model.id || model.id === 'manual') throw Error('INVALID_EMBEDDING_CONFIG');
    const initial = resolve();
    const owner = initial.authContext.ownerId;
    const check = () => {
      const p = resolve();
      if (
        p.jti !== initial.jti ||
        p.authContext.agentId !== initial.authContext.agentId ||
        p.authContext.ownerId !== owner
      )
        throw Error('AUTH_CHANGED');
      return verify(
        this.db,
        () => p,
        materialize(sessionCommand(owner, project, 'check'), p.authContext.agentId).node,
      ).authContext;
    };
    const auth = check();
    const rows = this.db.prepare(`SELECT n.*,so.value sensitivity_value FROM nodes n
      LEFT JOIN sensitivity_overlay so ON so.node_id=n.node_id
      LEFT JOIN embeddings e USING(revision_id) LEFT JOIN ann_vertices g ON g.id=n.revision_id LEFT JOIN embedding_retry retry USING(revision_id)
      WHERE n.owner_id=? AND n.layer='project' AND n.project_id=? AND n.version_state='CURRENT'
      AND n.content_state='FULL' AND n.content_ref IS NOT NULL AND (g.id IS NULL OR e.model<>?)
      AND NOT EXISTS(SELECT 1 FROM unavailable u WHERE u.revision_id=n.revision_id)
      AND (retry.due IS NULL OR retry.model<>? OR retry.due<=unixepoch()) ORDER BY coalesce(retry.due,0),n.rowid`);
    const batch: MemoryNode[] = [];
    for (const row of rows.iterate(
      owner,
      project,
      model.id,
      model.id,
    ) as unknown as Iterable<NodeRow>) {
      const node = this.rowToNode(row);
      if (
        isVisible(auth, node.scope, node.sensitivity) &&
        node.content_ref === mainPath(owner, project, node.content_hash)
      )
        batch.push(node);
      if (batch.length === 25) break;
    }
    let processed = 0,
      failed = 0;
    for (const node of batch) {
      const rev = node.revision_id;
      const current = () => {
        const a = check();
        const row = this.loadRow({ kind: 'revision', revisionId: rev });
        if (
          !row ||
          row.version_state !== 'CURRENT' ||
          row.content_state !== 'FULL' ||
          this.hidden(rev) ||
          row.content_ref !== node.content_ref ||
          row.content_hash !== node.content_hash ||
          !isVisible(a, this.rowToScope(row), this.rowToNode(row).sensitivity)
        )
          throw Error('STALE');
        const gen = this.db
          .prepare(
            "SELECT gen FROM blob_objects WHERE owner_key=? AND blob_ref=? AND state='ACTIVE' AND kind='main' AND content_hash=? AND quarantine_reason IS NULL",
          )
          .get(ownerKeyFor(owner), node.content_ref!, node.content_hash)?.gen;
        if (typeof gen !== 'number') throw Error('STALE');
        return gen;
      };
      try {
        const gen = current();
        const bytes = await store.readVerified(
          BlobStore.genRefFor(node.content_ref!, gen),
          node.content_hash,
        );
        if (current() !== gen) throw Error('STALE');
        const vector = unit(await model.encode(bytes.toString('utf8')));
        await this.withTx(() => {
          if (current() !== gen) throw Error('STALE');
          this.db
            .prepare('INSERT OR REPLACE INTO embeddings(revision_id,vector,model) VALUES(?,?,?)')
            .run(rev, new Uint8Array(vector.buffer), model.id);
          connect(this.db, rev, partition(node, model.id, vector.length), vector);
          this.db.prepare('DELETE FROM embedding_retry WHERE revision_id=?').run(rev);
          this.db
            .prepare(
              "UPDATE outbox SET consumed_at=CURRENT_TIMESTAMP WHERE kind='index' AND entity_id=? AND consumed_at IS NULL",
            )
            .run(node.node_id);
        });
        processed++;
      } catch {
        await this.withTx(() => {
          check();
          this.db
            .prepare(
              `INSERT OR REPLACE INTO embedding_retry SELECT revision_id,?,unixepoch()+30 FROM nodes
            WHERE revision_id=? AND version_state='CURRENT' AND content_state='FULL'
            AND NOT EXISTS(SELECT 1 FROM unavailable WHERE revision_id=?)
            AND NOT EXISTS(SELECT 1 FROM embeddings WHERE revision_id=? AND model=?)`,
            )
            .run(model.id, rev, rev, rev, model.id);
        });
        failed++;
      }
    }
    return { processed, failed };
  }

  async indexVector(rev: RevisionId, values: Float32Array, auth: AuthContext) {
    const v = unit(values);
    return this.withTx(() => {
      const r = this.loadRow({ kind: 'revision', revisionId: rev });
      if (!r || r.version_state !== 'CURRENT' || r.content_state !== 'FULL' || this.hidden(rev))
        throw Error('CANCELLED_BY_DELETION');
      if (
        !hasCap(auth, 'memory:write') ||
        !isVisible(auth, this.rowToScope(r), this.rowToNode(r).sensitivity)
      )
        throw new ForbiddenError('PERMISSION_DENIED');
      this.db
        .prepare('INSERT OR REPLACE INTO embeddings(revision_id,vector) VALUES(?,?)')
        .run(rev, new Uint8Array(v.buffer));
      connect(this.db, rev, partition(this.rowToNode(r), 'manual', v.length), v);
    });
  }

  async vectorSearch(
    values: Float32Array,
    budget: number,
    auth: AuthContext,
    options?: { model: string; project: string },
  ): Promise<Hit[]> {
    const a = assertValidAuth(auth),
      v = unit(values),
      hits: Hit[] = [];
    if (!Number.isSafeInteger(budget) || budget < 0) throw Error('INVALID_BUDGET');
    if (!budget) return hits;
    // A caller-owned transaction may roll back. Never populate the cache from it.
    const bounds = this.bounds && this.db.isTransaction === false ? this.bounds : undefined;
    if (!bounds) this.bounds?.reset('');
    this.db.exec('SAVEPOINT vector_snapshot');
    try {
      const candidates = this.db
        .prepare(`SELECT n.revision_id,n.node_id,n.owner_id,n.layer,n.project_id,n.agent_id,
      n.visibility,n.shared_with,so.value sensitivity_value,g.bucket,g.height FROM nodes n JOIN embeddings e USING(revision_id)
      LEFT JOIN ann_vertices g ON g.id=n.revision_id
      LEFT JOIN sensitivity_overlay so ON so.node_id=n.node_id WHERE owner_id=? AND content_state='FULL' AND version_state='CURRENT'
      AND n.revision_id NOT IN (SELECT revision_id FROM unavailable) AND length(e.vector)=? AND e.model=? AND (? IS NULL OR (n.layer='project' AND n.project_id=?))
      ORDER BY g.height DESC,n.revision_id`);
      type Candidate = Pick<MemoryNode, 'revision_id' | 'node_id' | 'scope'>;
      const groups = new Map<string, Map<string, Candidate>>();
      const heights = new Map<string, number>();
      for (const r of candidates.iterate(
        a.ownerId,
        v.byteLength,
        options?.model ?? 'manual',
        options?.project ?? null,
        options?.project ?? null,
      ) as unknown as Iterable<NodeRow & { bucket: string | null; height: number }>) {
        const scope = this.rowToScope(r);
        if (!isVisible(a, scope, (r.sensitivity_value ?? 'normal') as Sensitivity)) continue;
        const key = r.bucket ?? '';
        if (!groups.has(key)) {
          groups.set(key, new Map());
          heights.set(key, r.height);
        }
        groups.get(key)!.set(r.revision_id, {
          revision_id: asRevisionId(r.revision_id),
          node_id: asNodeId(r.node_id),
          scope,
        });
      }
      const read = this.db.prepare('SELECT vector FROM embeddings WHERE revision_id=?');
      if (bounds) {
        // The candidate scan has pinned the read snapshot. Catch commits both
        // on this connection and on other connections (including replacement).
        const stamp = this.db
          .prepare('SELECT data_version, total_changes() AS changes FROM pragma_data_version')
          .get()!;
        bounds.reset(String(stamp.data_version) + '/' + String(stamp.changes));
      }
      for (const [key, nodes] of groups) {
        const first = nodes.keys().next().value!;
        let scores =
          key && nodes.size > Math.max(64, budget * 2)
            ? nearest(this.db, v, first, heights.get(key)!, budget, new Set(nodes.keys()), bounds)
            : [];
        if (scores.length < Math.min(nodes.size, budget)) {
          scores = [];
          for (const id of nodes.keys()) {
            const bytes = read.get(id)?.vector;
            if (bytes instanceof Uint8Array) scores.push({ id, score: dot(v, vectorView(bytes)) });
          }
        }
        for (const { id, score } of scores) {
          const n = nodes.get(id)!;
          hits.push({ node_id: n.node_id, revision_id: n.revision_id, scope: n.scope, score });
        }
      }
      return hits
        .sort((x, y) => y.score - x.score || x.revision_id.localeCompare(y.revision_id))
        .slice(0, budget);
    } finally {
      this.db.exec('RELEASE vector_snapshot');
    }
  }

  /** 维护面：返回某 owner 命名空间下该内容的主区定位（R4：必须显式给 ownerId，防跨工作空间探测） */
  async blobRef(ownerId: string, hash: ContentHash): Promise<BlobHandle> {
    return { ref: BlobStore.mainRefFor(ownerId, String(hash)), hash, inArchive: false };
  }

  // ───────────────────────── 写（能力位 + 归属校验） ─────────────────────────

  async put(
    node: MemoryNode,
    edges: Edge[],
    outbox: OutboxEntry[],
    auth: AuthContext,
    cas?: Cas,
  ): Promise<TxResult> {
    return this.putWithRevision(node, edges, outbox, auth, cas);
  }

  /** Service facade gate. The storage-level putWithRevision remains internal to trusted callers. */
  async putExisting(
    input: MemoryNode,
    links: Edge[],
    jobs: OutboxEntry[],
    principal: AuthContext,
    expected?: Cas,
  ): Promise<TxResult> {
    const [node, edges, outbox, auth, cas] = structuredClone([
      input,
      links,
      jobs,
      principal,
      expected,
    ] as const);
    const denied = { ok: false, error: 'PERMISSION_DENIED' } as const;
    if (
      node.minimized_blob_ref ||
      node.minimized_blob_hash ||
      node.provenance.agent_id !== auth.agentId ||
      !isVisible(auth, node.scope, node.sensitivity) ||
      node.version_state !== 'CURRENT' ||
      node.provenance.source_refs.length ||
      node.scope.owner_id !== auth.ownerId
    )
      return denied;
    if (!node.content_ref)
      return node.content_state === 'STUB'
        ? this.putWithRevision(node, edges, outbox, auth, cas)
        : denied;
    if (
      !this.blobs ||
      node.content_state !== 'FULL' ||
      !/^sha256:[a-f0-9]{64}$/.test(node.content_hash) ||
      node.content_ref !== mainPath(auth.ownerId, node.scope.project_id, node.content_hash)
    )
      return denied;
    const active = () =>
      this.db
        .prepare(
          `SELECT gen FROM blob_objects WHERE owner_key=? AND blob_ref=? AND content_hash=?
      AND state='ACTIVE' AND kind='main' AND quarantine_reason IS NULL`,
        )
        .get(ownerKeyFor(auth.ownerId), node.content_ref, node.content_hash)?.gen;
    const gen = active();
    if (typeof gen !== 'number') return denied;
    try {
      await this.blobs.readVerified(BlobStore.genRefFor(node.content_ref, gen), node.content_hash);
    } catch {
      return denied;
    }
    return this.putWithRevision(node, edges, outbox, auth, cas, () => active() === gen);
  }

  async putWithRevision(
    node: MemoryNode,
    edges: Edge[],
    outbox: OutboxEntry[],
    auth: AuthContext,
    cas?: Cas,
    guard?: () => boolean,
  ): Promise<TxResult> {
    try {
      const a = assertValidAuth(auth);
      if (!hasCap(a, 'memory:write'))
        throw new ForbiddenError('PERMISSION_DENIED: 缺少 memory:write 能力');
      // owner/agent 必须与授权身份一致（不能替别的 Agent 写）
      if (node.scope.owner_id !== a.ownerId) {
        throw new ForbiddenError('PERMISSION_DENIED: 不能写入其他工作空间的记忆');
      }
      if (
        (node.scope.layer === 'agent_persona' || node.scope.layer === 'private_annotation') &&
        node.scope.agent_id !== a.agentId
      ) {
        throw new ForbiddenError('PERMISSION_DENIED: 不能写入其他 Agent 的人格/私有注解');
      }
      if (
        node.scope.layer === 'project' &&
        (node.scope.project_id === null || !a.projectIds.includes(node.scope.project_id))
      ) {
        throw new ForbiddenError('PERMISSION_DENIED: 不是该项目成员，不能写入');
      }
      if (!withinSensitivity(a, node.sensitivity)) {
        throw new ForbiddenError('PERMISSION_DENIED: 超出可写敏感级上限');
      }
      if (cas && !hasCap(a, 'memory:supersede')) {
        throw new ForbiddenError('PERMISSION_DENIED: 缺少 memory:supersede 能力');
      }

      return await this.withTx<TxResult>(() => {
        if (guard && !guard()) return { ok: false, error: 'STATE_CONFLICT' };
        if (cas) {
          const previous = this.loadRow({ kind: 'node', nodeId: node.node_id });
          if (
            previous &&
            (!isVisible(a, this.rowToScope(previous), this.rowToNode(previous).sensitivity) ||
              this.hidden(previous.revision_id))
          )
            return { ok: false, error: 'PERMISSION_DENIED' };
          const tail = this.db
            .prepare("SELECT revision_id FROM nodes WHERE node_id=? AND version_state='CURRENT'")
            .get(nodeIdStr(node.node_id)) as { revision_id: string } | undefined;
          if (!tail || tail.revision_id !== revisionIdStr(cas.expectedRevision)) {
            return {
              ok: false,
              error: 'CAS_CONFLICT',
              currentRevision: tail ? asRevisionId(tail.revision_id) : undefined,
            };
          }
          this.insertNode({ ...node, version_state: 'SUPERSEDED' });
          this.db
            .prepare(
              `UPDATE nodes SET version_state='SUPERSEDED', superseded_by_revision=? WHERE revision_id=?`,
            )
            .run(revisionIdStr(node.revision_id), tail.revision_id);
          this.db
            .prepare(`UPDATE nodes SET version_state='CURRENT' WHERE revision_id=?`)
            .run(revisionIdStr(node.revision_id));
        } else {
          this.insertNode(node);
        }
        if (node.stub_summary) indexText(this.db, node.revision_id, node.stub_summary);
        for (const e of edges) this.insertEdge(e, a);
        for (const o of outbox) this.insertOutbox(o, nodeIdStr(node.node_id), node.scope, a);

        // ── R4-A2：登记 Blob 引用（事务内；DELETING 对象返回 BLOB_BUSY）──
        const ownerKey = ownerKeyFor(a.ownerId);
        const regs: { ref: string; kind: 'main' | 'archive'; hash: string }[] = [];
        if (node.content_ref) {
          regs.push({ ref: node.content_ref, kind: 'main', hash: String(node.content_hash) });
        }
        if (node.minimized_blob_ref && node.minimized_blob_hash) {
          regs.push({
            ref: node.minimized_blob_ref,
            kind: 'archive',
            hash: String(node.minimized_blob_hash),
          });
        }
        for (const g of regs) {
          const reg = registerBlobRef(this.db, {
            ownerKey,
            blobRef: g.ref,
            nodeId: nodeIdStr(node.node_id),
            revisionId: revisionIdStr(node.revision_id),
            kind: g.kind,
            contentHash: g.hash,
          });
          if (!reg.ok) throw new ForbiddenError('BLOB_BUSY: 目标 Blob 正在删除，请稍后重试');
        }

        return { ok: true, revision_id: node.revision_id };
      });
    } catch (e) {
      return this.asTxError(e);
    }
  }

  /** 精简：真实写入归档文件 → 校验 → 再改状态 */
  async minimize(nodeId: NodeId, auth: AuthContext, cas: Cas): Promise<TxResult> {
    try {
      const a = assertValidAuth(auth);
      if (!hasCap(a, 'memory:minimize'))
        throw new ForbiddenError('PERMISSION_DENIED: 缺少 memory:minimize 能力');
      if (!this.blobs) return { ok: false, error: 'ARCHIVE_MISSING' };

      const row = this.db
        .prepare(
          "SELECT n.*, (SELECT value FROM sensitivity_overlay so WHERE so.node_id=n.node_id) sensitivity_value FROM nodes n WHERE node_id=? AND version_state='CURRENT'",
        )
        .get(nodeIdStr(nodeId)) as NodeRow | undefined;
      if (!row) return { ok: false, error: 'INVALID_STATE' };
      const node = this.rowToNode(row);
      if (!isVisible(a, this.scopeViewOf(node), node.sensitivity)) {
        return { ok: false, error: 'PERMISSION_DENIED' };
      }
      if (revisionIdStr(cas.expectedRevision) !== row.revision_id) {
        return { ok: false, error: 'CAS_CONFLICT', currentRevision: asRevisionId(row.revision_id) };
      }
      if (this.hidden(row.revision_id) || row.content_state !== 'FULL' || !row.content_ref) {
        return { ok: false, error: 'INVALID_STATE' };
      }

      // ① 读取主区原始内容
      let original: Buffer;
      try {
        const current = this.db
          .prepare(
            "SELECT gen FROM blob_objects WHERE owner_key=? AND blob_ref=? AND state='ACTIVE'",
          )
          .get(ownerKeyFor(row.owner_id), row.content_ref) as { gen: number } | undefined;
        original = await this.blobs.read(BlobStore.genRefFor(row.content_ref, current?.gen ?? 0));
      } catch {
        return { ok: false, error: 'ARCHIVE_MISSING' };
      }
      // ② 校验主区内容与记录一致
      if (sha256(original) !== row.content_hash) {
        return { ok: false, error: 'ARCHIVE_MISSING' };
      }
      // ③ 写入归档区（R4：owner 命名空间 + 内容寻址，同 owner 内跨 Revision 去重）
      const archiveRef = row.content_ref.includes('/projects/')
        ? row.content_ref.replace('/blobs/', '/archive/')
        : BlobStore.archiveRefFor(row.owner_id, row.content_hash);
      const archiveHash = await this.blobs.write(archiveRef, original);
      // ④ 校验归档文件真实存在且 Hash 一致（write/read 已内建符号链接安全解析）
      await this.blobs.readVerified(archiveRef, archiveHash);

      // ⑤ R4-P0B2：最终状态检查与条件更新在同一事务内，且校验 affected rows。
      //    **关键修复**：CAS 失败不能只按 refCount 判断，必须先**撤销本次新增的引用**，
      //    因为 withTx() 对正常返回会 COMMIT —— 若不撤销，之前 registerArchiveForMinimize
      //    登记的新引用会被一并提交成「幽灵引用」，污染后续 refCountFor / purge retained。
      //    CAS 失败后的清理必须走**原子认领**（claimForDeletion → DELETING + cleanup task），
      //    而不是旧实现「SELECT refCount 后再 INSERT pending」的非原子方式。
      const ownerKeyForRow = ownerKeyFor(row.owner_id);
      return await this.withTx<TxResult>(() => {
        if (this.hidden(row.revision_id)) return { ok: false, error: 'INVALID_STATE' };
        const reg = registerArchiveForMinimize(this.db, {
          ownerKey: ownerKeyForRow,
          archiveRef,
          archiveHash,
          nodeId: row.node_id,
          revisionId: row.revision_id,
        });
        if (!reg.ok) return { ok: false, error: 'STATE_CONFLICT' };
        const newlyInsertedArchiveRef = reg.inserted;

        const spec = buildMinimizeUpdate({
          revisionId: row.revision_id,
          archiveRef,
          archiveHash,
          stubSummary: `精简：${String(row.content_hash).slice(0, 24)}`,
        });
        const changes = Number(this.db.prepare(spec.sql).run(...(spec.params as never[])).changes);
        const verdict = assertSingleRow(changes);
        if (!verdict.ok) {
          // ── P0-B2 补偿：只撤销「本次新增」的引用，绝不删共享引用 ──
          if (newlyInsertedArchiveRef) {
            // 仅删除 (owner, archiveRef, 本 node, 本 revision) 这一条；幂等命中(共享)则 removed=false
            removeBlobRef(this.db, {
              ownerKey: ownerKeyForRow,
              blobRef: archiveRef,
              nodeId: row.node_id,
              revisionId: row.revision_id,
              kind: 'archive',
            });
          }
          // 引用撤销后，若该 archive 对象已无任何有效引用，则通过**原子认领**进入 DELETING
          // 并持久化 cleanup task（绝不采用「SELECT refCount + 单独 INSERT pending」）。
          // P0-B2（复审修正）：补偿认领必须用 **PURGE_WORKER**，而非自定义 worker。
          // 否则默认 reconcile(runCleanup→PURGE_WORKER) 会因「claimed_by != 本 worker」而
          // 无法立即执行该任务，只能等 5 分钟租约超时 —— 造成任务被不存在的 worker 占有的错觉。
          claimForDeletion(this.db, {
            ownerKey: ownerKeyForRow,
            blobRef: archiveRef,
            kind: 'archive',
            worker: PURGE_WORKER,
          });
          // claim.ok=false（HAS_REFS / NOT_ACTIVE）是合法结果：仍有其他 revision 引用或
          // 本对象本就不是 ACTIVE，说明不应删除 —— 静默接受，不视为错误。
          return { ok: false, error: 'STATE_CONFLICT' };
        }
        indexText(this.db, row.revision_id, row.stub_summary ?? '');
        return { ok: true, revision_id: asRevisionId(row.revision_id) };
      });
    } catch (e) {
      return this.asTxError(e);
    }
  }

  /** 恢复：真实读取归档 → 校验 → 恢复主区 → 才改状态 */
  async revive(revisionId: RevisionId, auth: AuthContext, cas: Cas): Promise<TxResult> {
    try {
      const a = assertValidAuth(auth);
      if (!hasCap(a, 'memory:revive'))
        throw new ForbiddenError('PERMISSION_DENIED: 缺少 memory:revive 能力');
      if (!this.blobs) return { ok: false, error: 'ARCHIVE_MISSING' };

      const row = this.db
        .prepare(
          'SELECT n.*, (SELECT value FROM sensitivity_overlay so WHERE so.node_id=n.node_id) sensitivity_value FROM nodes n WHERE revision_id=?',
        )
        .get(revisionIdStr(revisionId)) as NodeRow | undefined;
      if (!row) return { ok: false, error: 'PURGED_FINAL' };
      const node = this.rowToNode(row);
      if (!isVisible(a, this.scopeViewOf(node), node.sensitivity)) {
        return { ok: false, error: 'PERMISSION_DENIED' };
      }
      if (revisionIdStr(cas.expectedRevision) !== row.revision_id) {
        return { ok: false, error: 'CAS_CONFLICT', currentRevision: asRevisionId(row.revision_id) };
      }
      if (
        this.hidden(row.revision_id) ||
        row.version_state !== 'CURRENT' ||
        row.content_state !== 'MINIMIZED'
      ) {
        // R3-03：只能恢复当前版本；已被替代的历史版本按状态机拒绝直接 Revive
        return { ok: false, error: 'INVALID_STATE' };
      }
      if (!row.minimized_blob_ref || !row.minimized_blob_hash) {
        return { ok: false, error: 'ARCHIVE_MISSING' };
      }

      // ① 读回归档并校验 Hash（读前含符号链接安全解析，失败即零副作用）
      const content = await this.blobs.readVerified(
        row.minimized_blob_ref,
        row.minimized_blob_hash,
      );
      // ② 校验内容与原始 content_hash 一致（证明恢复的是同一条记忆）
      if (sha256(content) !== row.content_hash) {
        return { ok: false, error: 'ARCHIVE_MISSING' };
      }
      // ③ 恢复到主区：走 Reservation → Write(gen) → Verify → Commit（P0-A 业务闭环）
      const ownerKey = ownerKeyFor(row.owner_id);
      const mainRef = row.content_ref ?? BlobStore.mainRefFor(row.owner_id, row.content_hash);
      const reserve = await this.withTx<
        { ok: true; gen: number; reserveToken: string; reserveAt: number } | { ok: false }
      >(() => {
        const r = reserveGeneration(this.db, {
          owner_key: ownerKey,
          blob_ref: mainRef,
          kind: 'main',
          content_hash: String(row.content_hash),
        });
        if (!r.ok) return { ok: false };
        if (r.reused) return { ok: true, gen: r.gen, reserveToken: '', reserveAt: 0 }; // ACTIVE 复用，无需再写
        return { ok: true, gen: r.gen, reserveToken: r.reserveToken, reserveAt: r.reserveAt };
      });
      if (!reserve.ok) return { ok: false, error: 'STATE_CONFLICT' };
      // 确保主区物理文件存在（no-replace 语义下写同内容幂等）：
      //  - 新 gen（非复用）：Write(gen) → Verify → Commit
      //  - 复用既有 ACTIVE：仅当对应 gen 文件缺失时补齐（内容恒为已验证的归档内容）
      const targetGenPath = BlobStore.genRefFor(mainRef, reserve.gen);
      const identity = {
        owner_key: ownerKey,
        blob_ref: mainRef,
        kind: 'main' as const,
        gen: reserve.gen,
        reserveToken: reserve.reserveToken,
        reserveAt: reserve.reserveAt,
        contentHash: row.content_hash,
      };
      const stopHeartbeat = heartbeatWrites(this.db, [{identity:{...identity,content_hash:row.content_hash}, r:identity}]);
      try {
        if (!(await this.blobs.exists(targetGenPath)))
          await this.blobs.write(targetGenPath, content);
        await this.blobs.readVerified(targetGenPath, row.content_hash);
        return await this.withTx<TxResult>(() => {
          if (this.hidden(row.revision_id)) throw Error('STATE_CONFLICT');
          if (reserve.reserveToken && !commitReservation(this.db, identity).ok)
            throw Error('STATE_CONFLICT');
          if (
            !this.db
              .prepare(
                "SELECT 1 FROM blob_objects WHERE owner_key=? AND blob_ref=? AND gen=? AND kind='main' AND state='ACTIVE' AND quarantine_reason IS NULL AND content_hash=?",
              )
              .get(ownerKey, mainRef, reserve.gen, row.content_hash)
          )
            throw Error('STATE_CONFLICT');
          const spec = buildReviveUpdate({
            revisionId: row.revision_id,
            expectedRef: row.minimized_blob_ref!,
            expectedHash: row.minimized_blob_hash!,
            mainRef,
          });
          const changes = Number(
            this.db.prepare(spec.sql).run(...(spec.params as never[])).changes,
          );
          if (!assertSingleRow(changes).ok) throw Error('STATE_CONFLICT');
          if (
            !registerBlobRef(this.db, {
              ownerKey,
              blobRef: mainRef,
              kind: 'main',
              nodeId: row.node_id,
              revisionId: row.revision_id,
              contentHash: row.content_hash,
            }).ok
          )
            throw Error('STATE_CONFLICT');
          indexText(this.db, row.revision_id, content.toString('utf8'));
          return { ok: true, revision_id: asRevisionId(row.revision_id) };
        });
      } catch (error) {
        if (reserve.reserveToken)
          await this.withTx(() => {
            if (
              this.db
                .prepare(
                  "SELECT 1 FROM blob_objects WHERE owner_key=? AND blob_ref=? AND gen=? AND state='WRITING' AND kind='main' AND reserve_token=? AND reserve_at=? AND content_hash=? AND quarantine_reason IS NULL",
                )
                .get(
                  ownerKey,
                  mainRef,
                  reserve.gen,
                  reserve.reserveToken,
                  identity.reserveAt,
                  row.content_hash,
                )
            )
              abortReservation(this.db, identity);
          });
        throw error;
      } finally { stopHeartbeat(); }
    } catch (e) {
      return this.asTxError(e);
    }
  }

  /** 硬擦除：需 memory:purge；Ledger 记录真实操作者 */
  /** 硬擦除（R3-01）：Ledger 先行 → 标记待删 blob → 择优删除文件 → 数据库记录
   *
   *  语义：
   *  1. 写 purge_ledger（持久化擦除意图，崩溃不丢）
   *  2. 为每个 revision 的主区 ref + 归档 ref 写入 purge_blob_marks（pending）
   *  3. 尽力物理删除 blob 文件；删除成功的 mark 置 done，失败保留 pending 由 reconcile 重试
   *  4. 删除节点/边/覆盖层/Outbox
   *  5. 返回前不做"文件已全删"的绝对担保——未删除的 pending 由 reconcile 补偿
   */
  /** 硬擦除（R4-A4/A5）：严格两阶段 —— 逻辑删除先行提交，物理清理在事务外
   *
   *  阶段一（本方法的主事务内，planPurge 完成）：
   *    ① purge_ledger 写入全部 revision 的 content_hash（提交点，operator = auth.agentId）
   *    ② 删该 node 的 blob_refs（引用归零）
   *    ③ 对每个候选 blob 做**原子认领**：仅当引用归零才 ACTIVE→DELETING 并入队清理任务
   *    ④ 删节点 / 两类边 / sensitivity_overlay / outbox
   *  阶段二（事务 COMMIT 之后）：runCleanup 执行真实 unlink；失败保留任务由 reconcile 补偿。
   *
   *  返回：ok=true 表示**逻辑删除已提交**（此后不可访问/不可写/不可 Revive）。
   *        物理清理状态在 cleanup 字段里如实上报，绝不伪称"已全部物理删除"。
   */
  async purge(
    nodeId: NodeId,
    auth: AuthContext,
    reasonCategory: string,
    cas: Cas,
    authorizeCommit?: () => void,
  ): Promise<PurgeResult> {
    try {
      const a = assertValidAuth(auth);
      if (!hasCap(a, 'memory:purge'))
        throw new ForbiddenError('PERMISSION_DENIED: 缺少 memory:purge 能力');

      // ── 阶段一：逻辑删除（单一事务）──
      const phase1 = await this.withTx<
        | { ok: false; error: ErrorCodeName; currentRevision?: RevisionId }
        | { ok: true; revisionId: RevisionId; plan: ReturnType<typeof planPurge>; jobs: number[] }
      >(() => {
        authorizeCommit?.();
        const row = this.db
          .prepare(
            "SELECT n.*, (SELECT value FROM sensitivity_overlay so WHERE so.node_id=n.node_id) sensitivity_value FROM nodes n WHERE node_id=? AND version_state='CURRENT'",
          )
          .get(nodeIdStr(nodeId)) as NodeRow | undefined;
        if (!row) return { ok: false as const, error: 'PURGED_FINAL' as const };
        const node = this.rowToNode(row);
        if (!isVisible(a, this.scopeViewOf(node), node.sensitivity)) {
          return { ok: false as const, error: 'PERMISSION_DENIED' as const };
        }
        if (revisionIdStr(cas.expectedRevision) !== row.revision_id) {
          return {
            ok: false as const,
            error: 'CAS_CONFLICT' as const,
            currentRevision: asRevisionId(row.revision_id),
          };
        }

        const all = this.db
          .prepare(
            'SELECT n.revision_id, content_hash, content_ref, COALESCE(minimized_blob_ref,f.archive_ref) AS minimized_blob_ref FROM nodes n LEFT JOIN forgotten_nodes f USING(revision_id) WHERE n.node_id=?',
          )
          .all(row.node_id) as {
          revision_id: string;
          content_hash: string;
          content_ref: string | null;
          minimized_blob_ref: string | null;
        }[];

        this.invalidateDerived(row.node_id);
        this.db
          .prepare(
            `INSERT OR IGNORE INTO blocked_content SELECT owner_id,json_array(layer,project_id,agent_id),content_hash FROM nodes WHERE node_id=?`,
          )
          .run(row.node_id);
        // planPurge 内部完成 ①②③④（含节点/边/覆盖层/outbox 删除），此处不得重复删除
        const plan = planPurge(this.db, {
          ownerKey: ownerKeyFor(row.owner_id),
          nodeId: row.node_id,
          revisions: all.map((r) => ({
            revisionId: r.revision_id,
            contentHash: r.content_hash,
            contentRef: r.content_ref,
            minimizedBlobRef: r.minimized_blob_ref,
          })),
          operator: a.agentId,
          reason: reasonCategory,
        });

        const jobs = plan.scheduled.map(({ ref }) =>
          Number(
            this.db
              .prepare(
                "SELECT seq FROM blob_cleanup_tasks WHERE owner_key=? AND blob_ref=? AND status='pending' ORDER BY seq DESC LIMIT 1",
              )
              .get(plan.ownerKey, ref)?.seq,
          ),
        );
        return { ok: true as const, revisionId: asRevisionId(row.revision_id), plan, jobs };
      });

      if (!phase1.ok) return phase1;

      // ── 阶段二：物理清理（事务已 COMMIT；失败不回溯逻辑删除）──
      let cleanup: PurgeCleanupStatus = {
        status: 'scheduled',
        scheduled: phase1.plan.scheduled.length,
        retained: phase1.plan.retained,
        completedNow: 0,
        failed: [],
        pendingRetry: phase1.plan.scheduled.length,
      };

      if (this.blobs && phase1.plan.scheduled.length > 0) {
        try {
          await runCleanup(this.db, this.blobs, { limit: 100 });
          const jobs = phase1.jobs.map((seq) =>
            this.db
              .prepare('SELECT status,blob_ref,last_error FROM blob_cleanup_tasks WHERE seq=?')
              .get(seq ?? null),
          );
          const completed = jobs.filter((r) => r?.status === 'done').length;
          cleanup = {
            ...cleanup,
            status: completed === jobs.length ? 'completed' : completed ? 'partial' : 'scheduled',
            completedNow: completed,
            pendingRetry: jobs.length - completed,
            failed: jobs
              .filter((r) => r?.status === 'failed')
              .map((r) => ({ ref: String(r?.blob_ref), error: String(r?.last_error) })),
          };
        } catch {
          cleanup.pendingRetry = phase1.plan.scheduled.length;
        }
      }

      return {
        ok: true,
        revision_id: phase1.revisionId,
        logicalDeleted: true,
        cleanup,
      };
    } catch (e) {
      return this.asPurgeError(e);
    }
  }

  /** 对账：清理 Ledger 命中残留（节点 + 两类边 + 覆盖层 + Outbox）+ 补偿 Purge 文件删除（R3-01） */
  async reconcile(): Promise<{ fixed: number; filesRemoved: number }> {
    // ── R4-A6：补偿 Blob 清理（事务外，真实文件 I/O）──
    let blobComp: ReconcileResult = { pendingRetry: 0, filesRemoved: 0, hadPending: false };
    if (this.blobs) {
      blobComp = await reconcileBlobs(this.db, this.blobs, { limit: 100 });
    }

    const dbFixed = await this.withTx(async () => {
      const orphans = this.db
        .prepare(
          `SELECT n.node_id FROM nodes n JOIN purge_ledger l ON l.node_id = n.node_id GROUP BY n.node_id`,
        )
        .all() as { node_id: string }[];

      let fixed = 0;
      for (const o of orphans) {
        const revs = this.db
          .prepare('SELECT revision_id FROM nodes WHERE node_id=?')
          .all(o.node_id) as { revision_id: string }[];
        this.cleanupNodeRelations(
          o.node_id,
          revs.map((r) => r.revision_id),
        );
        this.db.prepare('DELETE FROM sensitivity_overlay WHERE node_id=?').run(o.node_id);
        this.db.prepare('DELETE FROM outbox WHERE entity_id=?').run(o.node_id);
        this.db.prepare('DELETE FROM nodes WHERE node_id=?').run(o.node_id);
        fixed += 1;
      }

      // 清理全库孤儿引用（边端点不存在、覆盖层无节点）
      this.db.exec(`
DELETE FROM edges WHERE type <> 'supersedes'
  AND (NOT EXISTS (SELECT 1 FROM nodes WHERE node_id = edges."from")
    OR NOT EXISTS (SELECT 1 FROM nodes WHERE node_id = edges."to"));
DELETE FROM edges WHERE type = 'supersedes'
  AND (NOT EXISTS (SELECT 1 FROM nodes WHERE revision_id = edges."from")
    OR NOT EXISTS (SELECT 1 FROM nodes WHERE revision_id = edges."to"));
DELETE FROM sensitivity_overlay WHERE NOT EXISTS (SELECT 1 FROM nodes WHERE node_id = sensitivity_overlay.node_id);
`);

      // （Blob 文件清理已由事务外的 reconcileBlobs() 负责，此处只做数据库残留清理）
      return { fixed };
    });

    return { fixed: dbFixed.fixed, filesRemoved: blobComp.filesRemoved };
  }

  close(): void {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      /* 非 WAL 忽略 */
    }
    this.db.close();
  }

  get raw(): InstanceType<typeof DatabaseSync> {
    return this.db;
  }

  /** §5.5 · Down 应用层文件系统预检（维护模式人手回滚前调用）。DB+FS 联合只读，零写入。 */
  get downPreflightBlobs(): NonNullable<MaintenanceApi['downPreflightBlobs']> {
    const blobs = this.blobs;
    return () => downPreflight({ db: this.db, blobs: blobs ?? null });
  }

  // ───────────────────────── 内部 ─────────────────────────

  private loadRow(ref: NodeRef): NodeRow | undefined {
    if (ref.kind === 'revision') {
      return this.db
        .prepare(
          `SELECT n.*, so.value AS sensitivity_value FROM nodes n
           LEFT JOIN sensitivity_overlay so ON so.node_id = n.node_id
           WHERE n.revision_id=?`,
        )
        .get(revisionIdStr(ref.revisionId)) as NodeRow | undefined;
    }
    return this.db
      .prepare(
        `SELECT n.*, so.value AS sensitivity_value FROM nodes n
         LEFT JOIN sensitivity_overlay so ON so.node_id = n.node_id
         WHERE n.node_id=? AND n.version_state='CURRENT'`,
      )
      .get(nodeIdStr(ref.nodeId)) as NodeRow | undefined;
  }

  private cleanupNodeRelations(nodeId: string, revisionIds: string[]): void {
    this.db
      .prepare(`DELETE FROM edges WHERE type <> 'supersedes' AND ("from"=? OR "to"=?)`)
      .run(nodeId, nodeId);
    for (const r of revisionIds) {
      this.db
        .prepare(`DELETE FROM edges WHERE type = 'supersedes' AND ("from"=? OR "to"=?)`)
        .run(r, r);
    }
  }

  private insertNode(node: MemoryNode): void {
    const scope = node.scope;
    this.db
      .prepare(
        `INSERT INTO nodes(node_id, revision_id, revision_sequence, content_hash, version_state,
          content_state, content_ref, stub_summary, minimized_blob_ref, minimized_blob_hash,
          modality, confidence, provenance, valid_from, valid_until, ingested_at,
          superseded_by, superseded_by_revision,
          owner_id, layer, project_id, agent_id, visibility, shared_with)
         VALUES(@node_id,@revision_id,@revision_sequence,@content_hash,@version_state,
          @content_state,@content_ref,@stub_summary,@minimized_blob_ref,@minimized_blob_hash,
          @modality,@confidence,@provenance,@valid_from,@valid_until,@ingested_at,
          NULL,@superseded_by_revision,
          @owner_id,@layer,@project_id,@agent_id,@visibility,@shared_with)`,
      )
      .run({
        node_id: nodeIdStr(node.node_id),
        revision_id: revisionIdStr(node.revision_id),
        revision_sequence: node.revision_sequence,
        content_hash: String(node.content_hash),
        version_state: node.version_state,
        content_state: node.content_state,
        content_ref: node.content_ref,
        stub_summary: node.stub_summary,
        minimized_blob_ref: node.minimized_blob_ref,
        minimized_blob_hash: node.minimized_blob_hash,
        modality: node.modality,
        confidence: node.confidence,
        provenance:
          typeof node.provenance === 'string' ? node.provenance : JSON.stringify(node.provenance),
        valid_from: node.valid_from,
        valid_until: node.valid_until,
        ingested_at: node.ingested_at,
        superseded_by_revision: node.superseded_by ?? null,
        owner_id: scope.owner_id,
        layer: scope.layer,
        project_id: scope.project_id,
        agent_id: scope.agent_id,
        visibility: scope.visibility,
        shared_with: JSON.stringify(scope.shared_with ?? []),
      });

    // sensitivity 覆盖层（非 normal 才写，normal 视为缺省）
    if (node.sensitivity && node.sensitivity !== 'normal') {
      this.db
        .prepare(
          `INSERT INTO sensitivity_overlay(node_id, value, updated_by, reason)
           VALUES(?,?,?,?)
           ON CONFLICT(node_id) DO UPDATE SET value=excluded.value, updated_by=excluded.updated_by`,
        )
        .run(
          nodeIdStr(node.node_id),
          node.sensitivity,
          node.provenance?.agent_id ?? 'unknown',
          'write',
        );
    }
  }

  private insertEdge(e: Edge, auth: AuthContext): void {
    const isSupersedes = e.type === 'supersedes';

    // R3-05：Edge 授权完整性 —— 两端必须属于当前工作空间且对当前 auth 可见，
    //          不能连到其他工作空间 / 其他 Agent 的私有 persona / annotation。
    const fromStr = String(e.from);
    const toStr = String(e.to);
    if (isSupersedes) {
      // supersedes 由 DB 触发器保证同 node_id + 序号方向；这里校验这两个 revision 都可读
      const both = this.db
        .prepare(
          `SELECT n.*,
                  (SELECT value FROM sensitivity_overlay so WHERE so.node_id = n.node_id) AS sensitivity_value,
                  n.shared_with
           FROM nodes n WHERE revision_id IN (?,?)`,
        )
        .all(fromStr, toStr) as unknown as NodeRow[];
      if (both.length !== 2)
        throw new ForbiddenError('PERMISSION_DENIED: supersedes 边端点必须存在');
      for (const r of both) {
        const mnode = this.rowToNode(r);
        if (
          this.hidden(r.revision_id) ||
          !isVisible(auth, this.scopeViewOf(mnode), mnode.sensitivity)
        ) {
          throw new ForbiddenError('PERMISSION_DENIED: supersedes 边端点不在授权范围');
        }
      }
      this.db
        .prepare(
          `INSERT INTO edges(type, link_class, "from", "to", weight, created_at) VALUES(?,?,?,?,?,?)`,
        )
        .run(e.type, null, fromStr, toStr, e.weight, e.created_at);
      return;
    }

    // 普通边：from/to 是 node_id —— 两端节点都必须在当前工作空间且对 auth 可见
    const nodes = this.db
      .prepare(
        `SELECT n.*, (SELECT value FROM sensitivity_overlay so WHERE so.node_id = n.node_id) AS sensitivity_value
         FROM nodes n WHERE n.node_id IN (?,?) AND version_state='CURRENT'`,
      )
      .all(fromStr, toStr) as unknown as NodeRow[];
    if (nodes.length !== 2) {
      // 端点不足（DB 引用完整性也会拦），此处给出授权语义而非仅"引用缺失"
      throw new ForbiddenError('PERMISSION_DENIED: 边端点必须存在且在本工作空间内');
    }
    for (const r of nodes) {
      const mnode = this.rowToNode(r);
      if (
        this.hidden(r.revision_id) ||
        !isVisible(auth, this.scopeViewOf(mnode), mnode.sensitivity)
      ) {
        throw new ForbiddenError('PERMISSION_DENIED: 不能连接不可见的节点（跨工作空间或他人私有）');
      }
    }

    this.db
      .prepare(
        `INSERT INTO edges(type, link_class, "from", "to", weight, created_at) VALUES(?,?,?,?,?,?)`,
      )
      .run(
        e.type,
        (e as { link_class?: string }).link_class ?? null,
        fromStr,
        toStr,
        e.weight,
        e.created_at,
      );
  }

  private insertOutbox(o: OutboxEntry, nodeId: string, nodeScope: Scope, _auth: AuthContext): void {
    // R3-05：Outbox entity_id 必须与本次写入的节点 / 其项目 / 其工作空间一致
    //（防伪造索引或资源声明的 entity，把动作挂到别的记录或项目上）
    const validEntities = new Set([nodeId, nodeScope.owner_id]);
    if (nodeScope.project_id) validEntities.add(nodeScope.project_id);
    if (!validEntities.has(o.entity_id)) {
      throw new ForbiddenError('PERMISSION_DENIED: outbox entity_id 超出本次授权写入范围');
    }
    this.db
      .prepare(
        `INSERT INTO outbox(kind, entity_id, seq, payload) VALUES(?,?,?,?)
         ON CONFLICT(kind, entity_id, seq) DO NOTHING`,
      )
      .run(o.kind, o.entity_id, o.seq, o.payload === undefined ? null : JSON.stringify(o.payload));
  }

  private scopeViewOf(n: MemoryNode) {
    return {
      owner_id: n.scope.owner_id,
      layer: n.scope.layer,
      project_id: n.scope.project_id,
      agent_id: n.scope.agent_id,
      visibility: n.scope.visibility,
      shared_with: n.scope.shared_with,
    };
  }

  private rowToScope(r: NodeRow): Scope {
    let shared: string[] = [];
    try {
      const parsed = JSON.parse(r.shared_with);
      if (Array.isArray(parsed)) shared = parsed as string[];
    } catch {
      /* DB CHECK 保证合法 */
    }
    return {
      owner_id: r.owner_id,
      layer: r.layer as Scope['layer'],
      project_id: r.project_id,
      agent_id: r.agent_id,
      visibility: r.visibility as Scope['visibility'],
      shared_with: shared,
    };
  }

  private rowToNode(r: NodeRow): MemoryNode {
    let provenance: Provenance;
    try {
      provenance = JSON.parse(r.provenance) as Provenance;
    } catch {
      provenance = {
        agent_id: 'unknown',
        origin: 'hot-path',
        method: 'rule',
        source_refs: [],
        producer_version: 'unknown',
        model_id: null,
        generated_at: r.ingested_at,
        confidence: r.confidence,
      };
    }
    const sens = (r.sensitivity_value ?? 'normal') as Sensitivity;
    return {
      node_id: asNodeId(r.node_id),
      revision_id: asRevisionId(r.revision_id),
      revision_sequence: r.revision_sequence,
      content_hash: asContentHash(r.content_hash),
      version_state: r.version_state,
      content_state: r.content_state,
      content_ref: r.content_ref,
      stub_summary: r.stub_summary,
      minimized_blob_ref: r.minimized_blob_ref,
      minimized_blob_hash: r.minimized_blob_hash,
      modality: 'text',
      confidence: r.confidence,
      provenance,
      scope: this.rowToScope(r),
      sensitivity: sens,
      valid_from: r.valid_from,
      valid_until: r.valid_until,
      ingested_at: r.ingested_at,
      superseded_by: r.superseded_by_revision ? asRevisionId(r.superseded_by_revision) : null,
    };
  }

  private asPurgeError(e: unknown): PurgeResult {
    return this.asTxError(e) as PurgeResult;
  }

  private asTxError(e: unknown): TxResult {
    if (e instanceof ForbiddenError) return { ok: false, error: 'PERMISSION_DENIED' };
    const msg = e instanceof Error ? e.message : String(e);
    if (/AUTH_CONTEXT_REQUIRED|PERMISSION_DENIED/.test(msg))
      return { ok: false, error: 'PERMISSION_DENIED' };
    if (/BLOB_PATH_REJECTED/.test(msg)) return { ok: false, error: 'PERMISSION_DENIED' };
    if (/ARCHIVE_MISSING/.test(msg)) return { ok: false, error: 'ARCHIVE_MISSING' };
    if (/STATE_CONFLICT|MARKER_CONFLICT/.test(msg)) return { ok: false, error: 'STATE_CONFLICT' };
    if (/MEM_IMMUTABLE/.test(msg)) return { ok: false, error: 'STATE_CONFLICT' };
    if (/PURGED_FINAL/.test(msg)) return { ok: false, error: 'PURGED_FINAL' };
    if (/STUB_IMMUTABLE/.test(msg)) return { ok: false, error: 'STUB_IMMUTABLE' };
    if (/SCOPE_INVALID|CHECK|constraint/i.test(msg)) return { ok: false, error: 'SCOPE_INVALID' };
    if (/UNIQUE/.test(msg)) return { ok: false, error: 'CAS_CONFLICT' };
    throw e;
  }
}

function objectOf(node: MemoryNode) {
  return node.content_state === 'MINIMIZED'
    ? { ref: node.minimized_blob_ref!, kind: 'archive' as const }
    : { ref: node.content_ref!, kind: 'main' as const };
}
