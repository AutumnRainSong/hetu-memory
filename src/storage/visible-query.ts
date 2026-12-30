import {
  type AuthContext,
  SENSITIVITY_LEVEL,
  assertValidAuth,
  isVisible,
} from '../auth/context.ts';
import type { RevisionId, MemoryNode, Scope } from './types.ts';
import type { Hit } from './spi.ts';
import type { Db } from './migrate.ts';
import { tokens } from './persist.ts';
export interface NodeRow {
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

export async function visibleQuery(
  db: Db,
  q: { text?: string; scope?: Partial<Scope>; limit?: number; memoryFilter?: string; memoryOffset?: number },
  auth: AuthContext,
  changes: { after: RevisionId | null } | undefined,
  decode: (row: NodeRow) => MemoryNode,
  anchorFor: (id: RevisionId, auth: AuthContext) => Promise<MemoryNode | null>,
  visibilityScope: (node: MemoryNode) => Scope,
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
      const anchor = await anchorFor(changes.after, a);
      if (
        !anchor ||
        anchor.scope.layer !== 'project' ||
        anchor.scope.project_id !== sc.project_id ||
        anchor.version_state !== 'CURRENT' ||
        anchor.content_state !== 'FULL'
      )
        throw Error('RESET_CONTEXT');
      where.push('n.rowid > (SELECT rowid FROM nodes WHERE revision_id=?)');
      params.push(changes.after);
    }
  }
  // Dashboard-only metadata is filtered before ranking and pagination. Retain
  // every visibility predicate above, including for full-text queries.
  if (q.memoryFilter) {
    if (changes || sc.layer !== 'project' || !sc.project_id) throw Error('INVALID_SCAN');
    if (q.memoryFilter === 'pinned') {
      where.push('EXISTS (SELECT 1 FROM memory_priority f WHERE f.revision=n.revision_id AND f.pinned=1)');
    } else {
      where.push("COALESCE((SELECT category FROM memory_priority f WHERE f.revision=n.revision_id),'note')=?");
      params.push(q.memoryFilter);
    }
  }
  const terms = [...new Set(tokens(q.text ?? ''))].slice(0, 8);
  // Keep incremental scans chronological and searches relevance-ranked.
  const rankedHistory =
    !changes &&
    !terms.length &&
    sc.layer === 'project' &&
    !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_priority'").get();
  const order = changes
    ? 'n.rowid ASC'
    : (rankedHistory
        ? "COALESCE(pr.pinned,0) DESC, CASE WHEN pr.category='progress' AND unixepoch(n.ingested_at)<unixepoch()-14*86400 THEN 1 ELSE 0 END, "
        : '') + 'n.ingested_at DESC,n.rowid DESC';
  const from = `FROM nodes n LEFT JOIN sensitivity_overlay so ON so.node_id=n.node_id
      ${rankedHistory ? 'LEFT JOIN memory_priority pr ON pr.revision=n.revision_id' : ''}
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
          ORDER BY score DESC,n.content_hash,r.revision_id LIMIT ? OFFSET ?)
        SELECT n.*,so.value AS sensitivity_value,b.score FROM best b JOIN nodes n USING(revision_id)
          LEFT JOIN sensitivity_overlay so ON so.node_id=n.node_id
          ORDER BY b.score DESC,b.content_hash,b.revision_id`
    : `SELECT n.*,so.value AS sensitivity_value ${from} ORDER BY ${order} LIMIT ? OFFSET ?`;
  const limit =
    !changes && Number.isSafeInteger(q.limit) && q.limit! > 0 ? Math.min(q.limit!, 100) : 100;
  const offset = !changes && Number.isSafeInteger(q.memoryOffset) && q.memoryOffset! > 0
    ? Math.min(q.memoryOffset!, 10000000) : 0;
  const rows = db.prepare(sql).all(...params, ...terms, limit, offset) as unknown as (NodeRow & {
    score?: number;
  })[];
  return rows
    .map((r) => ({ node: decode(r), score: r.score ?? 1 }))
    .filter(({ node }) => isVisible(a, visibilityScope(node), node.sensitivity))
    .map(({ node, score }) => ({
      node_id: node.node_id,
      revision_id: node.revision_id,
      scope: node.scope,
      score,
    }));
}
