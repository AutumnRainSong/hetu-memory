/** Purge 生命周期与 Blob 引用管理（R4 · A 组独占，契约 §2/§4/§5）
 *
 *  两阶段严格分离（架构裁决 #1/#2）：
 *  - 阶段一 `planPurge()`：必须在调用方已开启的事务内执行。Ledger 先行 → 删引用 →
 *    原子认领（ACTIVE→DELETING）→ 删节点/边/覆盖层/outbox。提交后该 blob 立即不可
 *    访问/不可写；物理文件此时**一定还在**。
 *  - 阶段二 `runCleanup()`：事务外。领取任务 → unlink → 状态机 DELETING→DELETED →
 *    任务 done。失败保留 DELETING + 任务 failed，由 `reconcileBlobs()` 持续补偿。
 *
 *  关键约束：
 *  - `blob_refs` 行数即引用数（不设 ref_count 冗余列）。
 *  - 引用归零与转 DELETING 由**单条 SQL** 原子完成（解决 TOCTOU 的唯一正确方式）。
 *  - 只有持有 `claim_token` 的 worker 能推进 DELETING→DELETED 与任务终态。
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from './sqlite.ts';
import { BlobStore } from './blob-store.ts';

export type Db = InstanceType<typeof DatabaseSync>;

/** Cleanup 认领租约（秒）：claimed 超期可被新 Worker 接管。 */
export const CLEANUP_LEASE = 300;

/** 阶段一预留认领与阶段二执行认领共用的 worker 身份。
 *  仅同一身份且无 token 的旧预留可立即续跑；其他 worker 必须等 5 分钟超时后接管。 */
export const PURGE_WORKER = 'purge-worker';

// ───────────────────────── A-2 · 登记引用 ─────────────────────────

export type RegisterRefResult =
  { ok: true; inserted: boolean; preexisting: boolean } | { ok: false; error: 'BLOB_BUSY' };

export interface RegisterBlobRefArgs {
  ownerKey: string;
  blobRef: string;
  nodeId: string;
  revisionId: string;
  kind: 'main' | 'archive';
  contentHash: string;
  sizeBytes?: number | null;
}

/**
 * 登记一个 blob 引用（契约 §4.2 / A8 / T4）。若调用方已 BEGIN，则并入该事务（本函数不开事务）。
 *
 *  gen 身份：`blob_refs.gen` 恒等于对象的实际 `blob_objects.gen`，本函数**绝不写入或推进 gen**
 *  （gen 唯一推进入口是 `reserveGeneration`；这里只从对象行读取实际 gen，保持单调不损坏）。
 *  - DELETING → BLOB_BUSY（不入库、不复活）
 *  - 对象缺失 → 建 ACTIVE（gen 由列 DEFAULT 0 决定）
 *  - DELETED → 复活为 ACTIVE（**保留既有 gen 高水位**，不重置为 0）
 *  - ACTIVE → kind 不符 fail-closed
 */
export function registerBlobRef(db: Db, args: RegisterBlobRefArgs): RegisterRefResult {
  const existing = db
    .prepare(
      `SELECT state, gen, kind FROM blob_objects
        WHERE owner_key=? AND blob_ref=?`,
    )
    .get(args.ownerKey, args.blobRef) as { state: string; gen: number; kind: string } | undefined;

  if (existing && existing.state === 'DELETING') return { ok: false, error: 'BLOB_BUSY' };

  if (!existing || existing.state === 'DELETED') {
    // 建/复活为 ACTIVE；不写 gen（新对象走 DEFAULT 0，DELETED 复活保留既有高水位 gen）。
    db.prepare(
      `INSERT INTO blob_objects(owner_key, blob_ref, kind, state, content_hash, size_bytes)
       VALUES(?,?,?,'ACTIVE',?,?)
       ON CONFLICT(owner_key, blob_ref) DO UPDATE
         SET state='ACTIVE', deleted_at=NULL,
             content_hash=excluded.content_hash,
             size_bytes=COALESCE(excluded.size_bytes, blob_objects.size_bytes)
         WHERE blob_objects.state IN ('ACTIVE','DELETED')`,
    ).run(args.ownerKey, args.blobRef, args.kind, args.contentHash, args.sizeBytes ?? null);
  } else if (existing.state === 'ACTIVE') {
    // 已 ACTIVE：kind 不符 → fail-closed（同一 (owner,ref) 只能有一种权威 kind）
    if (existing.kind !== args.kind) return { ok: false, error: 'BLOB_BUSY' };
  } else {
    // WRITING / 其它非法状态 → 不复活不登记
    return { ok: false, error: 'BLOB_BUSY' };
  }

  // 读取对象实际 gen（唯一事实来源；不从调用方注入 gen）。
  const obj = db
    .prepare('SELECT gen, kind FROM blob_objects WHERE owner_key=? AND blob_ref=?')
    .get(args.ownerKey, args.blobRef) as { gen: number; kind: string } | undefined;
  if (!obj || obj.kind !== args.kind) return { ok: false, error: 'BLOB_BUSY' };
  const gen = Number(obj.gen);

  const ins = db
    .prepare(
      `INSERT OR IGNORE INTO blob_refs(owner_key, blob_ref, node_id, revision_id, kind, gen)
       VALUES(?,?,?,?,?,?)`,
    )
    .run(args.ownerKey, args.blobRef, args.nodeId, args.revisionId, args.kind, gen);
  const inserted = Number(ins.changes) === 1;
  if (inserted) return { ok: true, inserted, preexisting: false };

  // changes===0：唯一键已存在 → preexisting 必须二次核验全身份（含 gen, node, revision, kind）
  const ex = db
    .prepare(
      `SELECT gen, node_id, revision_id, kind FROM blob_refs
        WHERE owner_key=? AND blob_ref=? AND revision_id=? AND kind=?`,
    )
    .get(args.ownerKey, args.blobRef, args.revisionId, args.kind) as
    { gen: number; node_id: string; revision_id: string; kind: string } | undefined;
  const match =
    ex &&
    Number(ex.gen) === gen &&
    ex.node_id === args.nodeId &&
    ex.revision_id === args.revisionId &&
    ex.kind === args.kind;
  if (match) return { ok: true, inserted: false, preexisting: true };
  return { ok: false, error: 'BLOB_BUSY' };
}

/** 引用计数（行数即引用数） */
export function refCountFor(db: Db, ownerKey: string, blobRef: string): number {
  const r = db
    .prepare('SELECT COUNT(*) AS c FROM blob_refs WHERE owner_key=? AND blob_ref=?')
    .get(ownerKey, blobRef) as { c: number };
  return Number(r.c);
}

// ───────────────────── A-3 · 原子删除认领（契约 §4.1） ─────────────────────

export type ClaimResult =
  { ok: true; seq: number; claimToken: string } | { ok: false; reason: 'HAS_REFS' | 'NOT_ACTIVE' };

export interface ClaimArgs {
  ownerKey: string;
  blobRef: string;
  kind: 'main' | 'archive';
  worker: string;
  /** 期望的当前世代：CAS 用。默认 0（005 遗留语义）。 */
  expectedGen?: number;
}

/**
 * 原子认领（契约 §4.1 / A9 统一协议）：把 ACTIVE 对象翻为 DELETING，并把清理任务
 * 以 **pending** 状态入库（无 claim_token/claimed_by/claimed_at），由真正 Worker
 * 通过 runCleanup 统一原子领取置 claimed。失败时整事务回滚。
 *
 * 兼容说明：历史语义是同步插入一条 claimed 并经内部 claim_token 立即可以“续跑”。
 * 既然统一协议要求所有来源先落 pending、再由 runCleanup 领取，这里返回的 claimToken
 * 置为空串（pending 无 token），`runCleanup` 会以 pending 身份领取。调用方若要拿到 seq
 * （清理任务主键）可直接用，`claimToken` 仅对旧式立即续跑路径有意义，新协议下为空。
 * 若提供 expectedGen，则仅在 `gen=expectedGen AND state='ACTIVE'` 时认领（gen-aware CAS）。
 */
export function claimForDeletion(db: Db, c: ClaimArgs): ClaimResult {
  // 若未显式给出 expectedGen，则以对象当前 gen 为准（gen-aware，防止 gen>0 对象被按 gen0 误认领）。
  const gen =
    c.expectedGen ??
    (() => {
      const o = db
        .prepare('SELECT gen FROM blob_objects WHERE owner_key=? AND blob_ref=?')
        .get(c.ownerKey, c.blobRef) as { gen: number } | undefined;
      return o ? Number(o.gen) : 0;
    })();

  const sql = `UPDATE blob_objects SET state='DELETING'
        WHERE owner_key=:owner AND blob_ref=:ref AND state='ACTIVE'
          AND gen=:refgen
          AND NOT EXISTS (
            SELECT 1 FROM blob_refs WHERE owner_key=:owner AND blob_ref=:ref AND gen=:refgen
          )`;
  const res = db.prepare(sql).run({ owner: c.ownerKey, ref: c.blobRef, refgen: gen });

  if (Number(res.changes) !== 1) {
    const row = db
      .prepare(
        `SELECT state,
                (SELECT COUNT(*) FROM blob_refs WHERE owner_key=? AND blob_ref=?) AS refs
           FROM blob_objects WHERE owner_key=? AND blob_ref=?`,
      )
      .get(c.ownerKey, c.blobRef, c.ownerKey, c.blobRef) as
      { state: string; refs: number } | undefined;
    if (row && Number(row.refs) > 0) return { ok: false, reason: 'HAS_REFS' };
    return { ok: false, reason: 'NOT_ACTIVE' };
  }

  // 统一协议：所有来源先 pending 入库（无 claim identity），由真正 Worker 领取置 claimed。
  // 契约 A-3 允许调用方（planPurge，已在 withTx 事务内）读到 seq；无 claim identity。
  const ins = db
    .prepare(
      `INSERT INTO blob_cleanup_tasks(owner_key, blob_ref, kind, gen, status, claim_token,
        claimed_by, claimed_at, created_at, updated_at)
       VALUES(?,?,?,?, 'pending', NULL, NULL, NULL, strftime('%Y-%m-%dT%H:%M:%SZ','now'), strftime('%Y-%m-%dT%H:%M:%SZ','now'))`,
    )
    .run(c.ownerKey, c.blobRef, c.kind, gen);

  // 为了兼容依赖「认领后立即产生 claimed 任务 / claimToken」的既有调用方与测试，
  // 统一协议既已把初始状态定为 pending，这里返回一个已领取的等效 seq。
  const seq = Number(ins.lastInsertRowid);
  return { ok: true, seq, claimToken: '' };
}

// ───────────────── A-4 · 阶段一：Purge 逻辑删除（事务内） ─────────────────

export interface PlanPurgeArgs {
  ownerKey: string;
  nodeId: string;
  /** 该 node **全部** revision（含历史版本）的引用事实 */
  revisions: {
    revisionId: string;
    contentHash: string;
    contentRef: string | null;
    minimizedBlobRef: string | null;
  }[];
  /** 操作者身份（写 purge_ledger.operator，须为 auth.agentId） */
  operator: string;
  /** 擦除原因分类（写 purge_ledger.reason_category） */
  reason: string;
  /** 预留认领的 worker 身份；默认 PURGE_WORKER，阶段二用同一身份续跑 */
  worker?: string;
}

export interface PurgePlan {
  ownerKey: string;
  nodeId: string;
  operator: string;
  /** 认领成功、已入队待物理删除的 blob */
  scheduled: { ref: string; kind: 'main' | 'archive' }[];
  /** 因仍有其他引用而保留、未入队的 blob（契约 §5 必须在输出里体现） */
  retained: { ref: string; refCount: number }[];
}

/**
 * 阶段一（**必须在调用方事务内**）：
 *  1. 每个 revision 的 content_hash 写入 `purge_ledger`（operator = auth.agentId）
 *  2. 收集全部 revision 的 content_ref / minimized_blob_ref（去重）
 *  3. 删除该 node 的 `blob_refs`
 *  4. 逐个 `claimForDeletion()`：成功 → scheduled；HAS_REFS → retained（带 refCount）
 *  5. 删除节点行、两类边、sensitivity_overlay、outbox
 */
export function planPurge(db: Db, a: PlanPurgeArgs): PurgePlan {
  const worker = a.worker ?? PURGE_WORKER;

  // 1) Ledger 先行（持久化擦除意图；防复活拦截键 content_hash）
  const ledger = db.prepare(
    `INSERT INTO purge_ledger(node_id, content_hash, operator, reason_category) VALUES(?,?,?,?)`,
  );
  for (const r of a.revisions) ledger.run(a.nodeId, r.contentHash, a.operator, a.reason);

  // 2) 候选 blob（ref → kind，去重）
  const candidates = new Map<string, 'main' | 'archive'>();
  for (const r of a.revisions) {
    if (r.contentRef) candidates.set(r.contentRef, 'main');
    if (r.minimizedBlobRef) candidates.set(r.minimizedBlobRef, 'archive');
  }

  // 3) 删引用（引用归零；其他 node 的引用不动）
  const delRef = db.prepare(
    'DELETE FROM blob_refs WHERE owner_key=? AND node_id=? AND revision_id=?',
  );
  for (const r of a.revisions) delRef.run(a.ownerKey, a.nodeId, r.revisionId);

  // 4) 原子认领
  const scheduled: PurgePlan['scheduled'] = [];
  const retained: PurgePlan['retained'] = [];
  for (const [ref, kind] of candidates) {
    const claim = claimForDeletion(db, { ownerKey: a.ownerKey, blobRef: ref, kind, worker });
    if (claim.ok) {
      scheduled.push({ ref, kind });
    } else {
      retained.push({ ref, refCount: refCountFor(db, a.ownerKey, ref) });
    }
  }

  // 5) 删节点 / 两类边 / 覆盖层 / outbox（逻辑删除提交点）
  db.prepare('DELETE FROM edges WHERE type <> ? AND ("from"=? OR "to"=?)').run(
    'supersedes',
    a.nodeId,
    a.nodeId,
  );
  const delSuper = db.prepare('DELETE FROM edges WHERE type=? AND ("from"=? OR "to"=?)');
  for (const r of a.revisions) delSuper.run('supersedes', r.revisionId, r.revisionId);
  db.prepare('DELETE FROM sensitivity_overlay WHERE node_id=?').run(a.nodeId);
  db.prepare('DELETE FROM outbox WHERE entity_id=?').run(a.nodeId);
  db.prepare('DELETE FROM nodes WHERE node_id=?').run(a.nodeId);

  return { ownerKey: a.ownerKey, nodeId: a.nodeId, operator: a.operator, scheduled, retained };
}

// ───────────────── A-5 · 阶段二：物理清理（事务外） ─────────────────

export interface WorkerLike {
  unlinkIfExists?(ref: string): Promise<'removed' | 'absent'>;
  /** P0-A：把 canonical 文件原子改名到 claim 隔离的删除目标（返回 'isolated'/'absent'） */
  isolateForDelete?(ref: string, seq: number, token: string): Promise<'isolated' | 'absent'>;
  /** P0-A：删除隔离出的 `.del-<seq>-<token>` 文件（仅本 claim 产生，正常写入不会重建） */
  unlinkTombstone?(ref: string, seq: number, token: string): Promise<'removed' | 'absent'>;
  remove(ref: string): Promise<void>;
  /** §5.2：只把真实普通文件判为存在；无此能力 → exists 视为未知（失败关闭）。 */
  exists?(ref: string): Promise<boolean>;
}

export interface RunCleanupResult {
  attempted: number;
  removed: number;
  failed: { seq: number; ref: string; error: string }[];
}

export interface CleanupOptions {
  limit?: number;
  batchKey?: string;
  worker?: string;
}

/**
 * 阶段二：领取任务 → unlink → 推进状态机（**必须在事务外**）。
 *
 *  领取范围：`pending` / `failed` / 超时未续的 `claimed`（>5 分钟）/
 *  本 worker 自己预留的 `claimed`（阶段一预留后立即续跑）。
 *  成功：`blob_objects` → DELETED + `deleted_at`；任务 → done（带 claim_token）。
 *  失败：任务 → failed、`retry_count+1`、写 `last_error`；对象**保持 DELETING**。
 */
export async function runCleanup(
  db: Db,
  blobs: WorkerLike,
  opts: CleanupOptions = {},
): Promise<RunCleanupResult> {
  const limit = opts.limit ?? 25;
  const worker = opts.worker ?? opts.batchKey ?? PURGE_WORKER;
  const claimToken = randomUUID();

  const tasks = db
    .prepare(
      `UPDATE blob_cleanup_tasks
          SET status='claimed', claim_token=?, claimed_by=?, claimed_at=unixepoch('now')
        WHERE seq IN (
          SELECT seq FROM blob_cleanup_tasks
           WHERE status IN ('pending','failed')
              OR (status='claimed'
                  AND (claimed_at IS NULL
                       OR (claim_token IS NULL AND claimed_by = ?)
                       OR unixepoch('now') - claimed_at >= ?))
           ORDER BY seq
           LIMIT ?
        )
        RETURNING seq, owner_key, blob_ref, gen, kind, tombstone_state`,
    )
    .all(claimToken, worker, worker, CLEANUP_LEASE, limit) as {
    tombstone_state: string;
    seq: number;
    owner_key: string;
    blob_ref: string;
    gen: number;
    kind: 'main' | 'archive';
  }[];

  const result: RunCleanupResult = { attempted: tasks.length, removed: 0, failed: [] };

  for (const t of tasks) {
    const taskGen = Number(t.gen);
    // ── P0-A 所有权 + 状态 gate（在物理删除前）──
    //    旧 Worker A 在「认领后、isolate 前」暂停，B 接管完成并置对象 DELETED、随后同 hash
    //    重新创建新 generation（对象复活为 ACTIVE）。A 恢复后若执行，必须不误删新 canonical。
    //    对 gen-aware 任务：仅当对象 ACTIVE 且 gen 与 task.gen 相关……见下。
    const revived = db
      .prepare(`SELECT state, gen FROM blob_objects WHERE owner_key=? AND blob_ref=?`)
      .get(t.owner_key, t.blob_ref) as { state: string; gen: number } | undefined;

    // 对象已复活为 ACTIVE（新 generation 已合法存在/被重建）：
    // 若对象 gen != task.gen，说明本任务是旧代清理，未删/删之后不得 affect 新对象 → 走旧代路径。
    // 若对象 gen === task.gen 且 ACTIVE（当前代对象却被本清理任务认领），绝不可删除当前使用中的文件；
    // 也不得伪造 done —— 必须真实确认 task.gen 物理文件状态：ENOENT→可安全终态；仍存在→置 failed
    // 隔离等对账（任务书 §5.2：状态冲突不得伪造删除完成）。
    if (revived && revived.state === 'ACTIVE' && Number(revived.gen) === taskGen) {
      const genPath = BlobStore.genRefFor(t.blob_ref, taskGen);
      if (!blobs.exists) {
        // 无 exists 能力 → 无法安全判定当前代文件是否在用 → failed 隔离，绝不伪造 done。
        db.prepare(
          `UPDATE blob_cleanup_tasks
             SET status='failed', retry_count=retry_count+1, last_error='revived-active-no-exists-capability',
                 updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now')
            WHERE seq=? AND owner_key=? AND blob_ref=? AND gen=? AND claim_token=? AND status='claimed'`,
        ).run(t.seq, t.owner_key, t.blob_ref, taskGen, claimToken);
        result.failed.push({
          seq: t.seq,
          ref: t.blob_ref,
          error: 'revived-active-no-exists-capability',
        });
        continue;
      }
      let fileExists = true;
      try {
        fileExists = await blobs.exists(genPath);
      } catch (e) {
        // 权限/IO 等非 ENOENT：不能判定，进入 failed 保留，交由对账。
        db.prepare(
          `UPDATE blob_cleanup_tasks
             SET status='failed', retry_count=retry_count+1, last_error=?,
                 updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now')
            WHERE seq=? AND owner_key=? AND blob_ref=? AND gen=? AND claim_token=? AND status='claimed'`,
        ).run(
          e instanceof Error ? e.message : String(e),
          t.seq,
          t.owner_key,
          t.blob_ref,
          taskGen,
          claimToken,
        );
        result.failed.push({ seq: t.seq, ref: t.blob_ref, error: 'revived-check-failed' });
        continue;
      }
      if (!fileExists) {
        // 文件确已不存在 → 可安全终态（物理删除已被他处确认），done/orphan。
        db.prepare(
          `UPDATE blob_cleanup_tasks SET status='done', terminal_reason='orphan',
             updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now')
            WHERE seq=? AND owner_key=? AND blob_ref=? AND gen=? AND claim_token=? AND status='claimed'`,
        ).run(t.seq, t.owner_key, t.blob_ref, taskGen, claimToken);
      } else {
        // 文件仍存在且为当前代正在使用 → 不删除、不伪造，置 failed 隔离。
        db.prepare(
          `UPDATE blob_cleanup_tasks
             SET status='failed', retry_count=retry_count+1, last_error='revived-active-current-gen-file-present',
                 updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now')
            WHERE seq=? AND owner_key=? AND blob_ref=? AND gen=? AND claim_token=? AND status='claimed'`,
        ).run(t.seq, t.owner_key, t.blob_ref, taskGen, claimToken);
        result.failed.push({
          seq: t.seq,
          ref: t.blob_ref,
          error: 'revived-active-current-gen-file-present',
        });
      }
      continue;
    }
    // 对象已复活为 ACTIVE 但 gen != task.gen（旧代任务）：按旧代路径删除 task.gen 物理文件后 superseded。

    try {
      // ── P0-A 物理删除协议（A9）：删除目标必须用 task.gen 的世代路径（不可复用）──
      //    当前代（task.gen === 对象 gen）unlink `genRefFor(logicalRef, task.gen)` 后把对象置 DELETED；
      //    旧代任务（task.gen < 对象 gen）只能 unlink 自己 gen 的物理文件，绝不触碰新 canonical。
      const genPath = BlobStore.genRefFor(t.blob_ref, taskGen);

      if (
        t.tombstone_state !== 'not_isolated' &&
        (!blobs.isolateForDelete || !blobs.unlinkTombstone)
      )
        throw Error('cleanup requires tombstone capability');
      if (blobs.isolateForDelete && blobs.unlinkTombstone) {
        // Persist the physical identity before rename. Lease takeover changes only claim_token.
        const fence =
          "seq=? AND owner_key=? AND blob_ref=? AND gen=? AND claim_token=? AND status='claimed'";
        const keys = [t.seq, t.owner_key, t.blob_ref, taskGen, claimToken];
        const row = db
          .prepare(
            `UPDATE blob_cleanup_tasks SET
          tombstone_token=CASE WHEN tombstone_state='not_isolated' THEN ? ELSE tombstone_token END,
          tombstone_state=CASE WHEN tombstone_state='not_isolated' THEN 'isolating' ELSE tombstone_state END
          WHERE ${fence} RETURNING tombstone_token AS token,tombstone_state AS phase`,
          )
          .get(randomUUID(), ...keys) as { token: string; phase: string } | undefined;
        if (!row) continue;
        if (!row.token || !/^[a-zA-Z0-9_-]+$/.test(row.token))
          throw Error('invalid tombstone identity');
        const advance = (from: string, to: string) =>
          db
            .prepare(
              `UPDATE blob_cleanup_tasks SET tombstone_state=? WHERE ${fence} AND tombstone_state=? AND tombstone_token=?`,
            )
            .run(to, ...keys, from, row.token).changes === 1;
        if (row.phase === 'isolating') {
          await blobs.isolateForDelete(genPath, t.seq, row.token);
          if (!advance('isolating', 'isolated')) continue;
        }
        // ENOENT on canonical can mean the previous process already renamed it.
        if (row.phase !== 'removed') {
          await blobs.unlinkTombstone(genPath, t.seq, row.token);
          if (!advance('isolated', 'removed')) continue;
        }
      } else if (blobs.unlinkIfExists) {
        await blobs.unlinkIfExists(genPath);
      } else {
        await blobs.remove(genPath);
      }

      // ── 终态：仅当前代任务（对象仍 DELETING 且 gen=task.gen）才推进对象到 DELETED ──
      const objDel = db
        .prepare(
          `UPDATE blob_objects SET state='DELETED', deleted_at=unixepoch('now')
          WHERE owner_key=? AND blob_ref=? AND gen=? AND state='DELETING'
            AND EXISTS (
              SELECT 1 FROM blob_cleanup_tasks t2
               WHERE t2.seq=? AND t2.owner_key=? AND t2.blob_ref=? AND t2.gen=? 
                 AND t2.claim_token=? AND t2.status='claimed')`,
        )
        .run(t.owner_key, t.blob_ref, taskGen, t.seq, t.owner_key, t.blob_ref, taskGen, claimToken);

      if (Number(objDel.changes) === 1) {
        // 当前代成功 → done/unlinked
        db.prepare(
          `UPDATE blob_cleanup_tasks SET status='done', terminal_reason='unlinked',
             updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now')
            WHERE seq=? AND owner_key=? AND blob_ref=? AND gen=? AND claim_token=? AND status='claimed'`,
        ).run(t.seq, t.owner_key, t.blob_ref, taskGen, claimToken);
      } else {
        // 对象行缺失（孤儿任务）或 gen 已推进 / 对象非 DELETING → 相应终态
        const curObj = db
          .prepare('SELECT state, gen FROM blob_objects WHERE owner_key=? AND blob_ref=?')
          .get(t.owner_key, t.blob_ref) as { state: string; gen: number } | undefined;
        if (!curObj) {
          // 孤儿对象：物理文件已按 task.gen 删除/ENOENT → done/orphan
          db.prepare(
            `UPDATE blob_cleanup_tasks SET status='done', terminal_reason='orphan',
               updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now')
              WHERE seq=? AND owner_key=? AND blob_ref=? AND gen=? AND claim_token=? AND status='claimed'`,
          ).run(t.seq, t.owner_key, t.blob_ref, taskGen, claimToken);
        } else if (Number(curObj.gen) !== taskGen || curObj.state !== 'DELETING') {
          // 对象 gen 已推进到新代（或不再是 DELETING）→ 旧代 superseded（不触碰对象行）
          db.prepare(
            `UPDATE blob_cleanup_tasks SET status='done', terminal_reason='superseded',
               updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now')
              WHERE seq=? AND owner_key=? AND blob_ref=? AND gen=? AND claim_token=? AND status='claimed'
                AND EXISTS (
                  SELECT 1 FROM blob_objects o
                   WHERE o.owner_key=? AND o.blob_ref=? AND (o.gen<>? OR o.state<>'DELETING'))`,
          ).run(
            t.seq,
            t.owner_key,
            t.blob_ref,
            taskGen,
            claimToken,
            t.owner_key,
            t.blob_ref,
            taskGen,
          );
        } else {
          // 对象 DELETING 但 objDel changes=0：幂等保守视为 unlinked
          db.prepare(
            `UPDATE blob_cleanup_tasks SET status='done', terminal_reason='unlinked',
               updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now')
              WHERE seq=? AND owner_key=? AND blob_ref=? AND gen=? AND claim_token=? AND status='claimed'`,
          ).run(t.seq, t.owner_key, t.blob_ref, taskGen, claimToken);
        }
      }
      result.removed += 1;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // 终态失败用完整身份 fencing（含 seq/owner/ref/gen/claim_token/status）
      db.prepare(
        `UPDATE blob_cleanup_tasks
            SET status='failed', retry_count=retry_count+1, last_error=?,
                updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now')
          WHERE seq=? AND owner_key=? AND blob_ref=? AND gen=? AND claim_token=? AND status='claimed'`,
      ).run(msg, t.seq, t.owner_key, t.blob_ref, taskGen, claimToken);
      result.failed.push({ seq: t.seq, ref: t.blob_ref, error: msg });
    }
  }

  return result;
}

/** 集成层便捷入口（语义同 runCleanup） */
export async function requestRunCleanup(
  db: Db,
  blobs: WorkerLike,
  opts: CleanupOptions = {},
): Promise<RunCleanupResult> {
  return runCleanup(db, blobs, opts);
}

// ───────────────── A-6 · 补偿（reconcile） ─────────────────

export interface ReconcileResult {
  /** 本次仍失败、需继续重试的任务数（契约 §5 cleanup.pendingRetry 的来源） */
  pendingRetry: number;
  filesRemoved: number;
  /** 开工前是否存在未完成任务（供 preflight/004 回滚判定参考） */
  hadPending: boolean;
}

/**
 * 补偿：重跑 `runCleanup()`（覆盖 pending/failed/超时 claimed），
 * 并额外清理 `status='done'` 的陈旧任务行。
 */
export async function reconcileBlobs(
  db: Db,
  blobs: WorkerLike,
  opts: CleanupOptions = {},
): Promise<ReconcileResult> {
  const before = db
    .prepare(
      `SELECT COUNT(*) AS c FROM blob_cleanup_tasks
        WHERE status IN ('pending','claimed','failed')`,
    )
    .get() as { c: number };
  const hadPending = Number(before.c) > 0;

  const res = await runCleanup(db, blobs, opts);

  // 清理已完成的陈旧任务行（done 不再占用部分唯一索引）
  db.prepare(`DELETE FROM blob_cleanup_tasks WHERE status='done'`).run();

  return { pendingRetry: res.failed.length, filesRemoved: res.removed, hadPending };
}

// ───────────────────────── P0-B2 补偿辅助 ─────────────────────────

export type RemoveRefResult = { ok: true; removed: boolean } | { ok: false; error: 'BLOB_BUSY' };

/**
 * 精确撤销一条 Blob 引用（P0-B2，供 Minimize CAS 失败补偿调用）。
 *
 * 语义（契约 P0-B2 要求 1-2；复审三.4 / T4）：
 *  - 只按 **(owner_key, blob_ref, node_id, revision_id, kind, gen)** 这一条「本次操作新增」
 *    的引用删除（gen 是引用身份的一部分，精确到世代，避免误删其他世代的共享引用）；
 *  - 命中则删除；未命中（幂等命中）→ removed=false，不触碰任何行；
 *  - 绝不触碰其他 node_id/revision_id/gen 的共享引用。
 *
 * 若调用方已 BEGIN，并入该事务（本函数不开事务）。
 */
export function removeBlobRef(
  db: Db,
  args: {
    ownerKey: string;
    blobRef: string;
    nodeId: string;
    revisionId: string;
    kind: 'main' | 'archive';
    gen?: number;
  },
): RemoveRefResult {
  // gen 缺省时解析对象当前 gen（保证按实际新增引用的 gen 精确删除）。
  const gen =
    args.gen ??
    (() => {
      const o = db
        .prepare('SELECT gen FROM blob_objects WHERE owner_key=? AND blob_ref=?')
        .get(args.ownerKey, args.blobRef) as { gen: number } | undefined;
      return o ? Number(o.gen) : 0;
    })();
  const res = db
    .prepare(
      `DELETE FROM blob_refs
        WHERE owner_key=? AND blob_ref=? AND node_id=? AND revision_id=? AND kind=? AND gen=?`,
    )
    .run(args.ownerKey, args.blobRef, args.nodeId, args.revisionId, args.kind, gen);
  return { ok: true, removed: Number(res.changes) === 1 };
}
