import type { openHost } from './runtime.ts';
import type { Db } from '../storage/migrate.ts';
import { asRevisionId } from '../storage/types.ts';
import { readSource } from './recall.ts';

type Host = ReturnType<typeof openHost>;
export const categories = {
  note: '项目记录',
  decision: '架构决定',
  convention: '开发约定',
  progress: '阶段进度',
  incident: '排障记录',
};
export function pinnedRefs(host: Host) {
  const { ownerId } = host.principal().authContext;
  return host.sp.raw
    .prepare(
      `SELECT p.revision FROM memory_priority p JOIN nodes n ON n.revision_id=p.revision
    LEFT JOIN sensitivity_overlay s ON s.node_id=n.node_id
    WHERE p.pinned=1 AND n.owner_id=? AND n.project_id=? AND n.layer='project'
    AND n.visibility='project_agents' AND COALESCE(s.value,'normal')='normal'
    AND n.version_state='CURRENT' AND n.content_state='FULL'
    AND NOT EXISTS(SELECT 1 FROM unavailable u WHERE u.revision_id=p.revision)
    AND NOT EXISTS(SELECT 1 FROM proposals WHERE intent=p.revision)
    ORDER BY p.changed DESC,p.revision LIMIT 3`,
    )
    .all(ownerId, host.project)
    .map((r) => String(r.revision));
}
export function prioritize(host: Host, input: Record<string, unknown>) {
  const { revision, category, pinned } = input;
  if (
    typeof revision !== 'string' ||
    typeof category !== 'string' ||
    !Object.hasOwn(categories, category) ||
    typeof pinned !== 'boolean'
  )
    throw Error('INVALID_ACTION');
  const db = host.sp.raw;
  db.exec('BEGIN IMMEDIATE');
  try {
    const p = host.principal();
    if (
      p.authContext.agentId !== 'dashboard-operator' ||
      !p.tasks?.includes('local') ||
      !p.authContext.capabilities.includes('memory:write') ||
      db.prepare("SELECT 1 FROM sqlite_master WHERE name='transferred'").get()
    )
      throw Error('DENIED');
    const ref = readSource(host, asRevisionId(revision));
    if (
      !ref ||
      ref.n.scope.visibility !== 'project_agents' ||
      ref.n.sensitivity !== 'normal' ||
      db.prepare('SELECT 1 FROM proposals WHERE intent=?').get(revision)
    )
      throw Error('STALE_WORK');
    const before = db.prepare('SELECT changed FROM memory_priority WHERE revision=?').get(revision);
    if ((before?.changed ?? 0) !== input.expected) throw Error('SOURCE_CHANGED');
    const active = pinnedRefs(host);
    if (pinned && !active.includes(revision) && active.length >= 3) throw Error('PIN_LIMIT');
    if (category === 'note' && !pinned)
      db.prepare('DELETE FROM memory_priority WHERE revision=?').run(revision);
    else
      db.prepare(
        `INSERT INTO memory_priority VALUES(?,?,?,?)
       ON CONFLICT(revision) DO UPDATE SET category=excluded.category,pinned=excluded.pinned,changed=excluded.changed`,
      ).run(
        revision,
        category,
        Number(pinned),
        Math.max(Date.now(), Number(before?.changed ?? 0) + 1),
      );
    db.exec('COMMIT');
    return { message: '已更新记忆分类和置顶。' };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// Called only after a successful, budgeted response. A busy writer takes
// precedence over analytics. Do not record private notes, prefixes or candidates.
export function recordHits(host: Host, name: string, response: unknown) {
  if (!['recall', 'recall_full', 'sync_context'].includes(name)) return;
  const rows = name === 'sync_context' ? (response as { items?: unknown[] })?.items : response;
  const result = Array.isArray(rows) ? rows : (response as { items?: unknown[] })?.items;
  if (!Array.isArray(result) || !result.length) return;
  const ids = [...new Set(result.map((r) => r?.revisionId).filter((id) => typeof id === 'string'))];
  if (!ids.length) return;
  const db = host.sp.raw;
  let wait: number | undefined;
  try {
    if (db.isTransaction) return;
    const a = host.principal().authContext;
    if (!a.capabilities.includes('memory:write')) return;
    wait = Number(db.prepare('PRAGMA busy_timeout').get()?.timeout);
    if (!Number.isSafeInteger(wait)) {
      wait = undefined;
      return;
    }
    db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='transferred'").get())
        throw Error('HANDOFF_READ_ONLY');
      db.prepare(
        `INSERT INTO memory_hits(revision,day,agent,hits,last_at)
        SELECT n.revision_id,unixepoch()/86400,?,1,? FROM nodes n
        WHERE n.owner_id=? AND n.project_id=? AND n.layer='project' AND n.visibility='project_agents'
        AND n.version_state='CURRENT' AND n.content_state='FULL'
        AND NOT EXISTS(SELECT 1 FROM sensitivity_overlay s WHERE s.node_id=n.node_id AND s.value<>'normal')
        AND n.revision_id IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM unavailable WHERE revision_id=n.revision_id)
        ON CONFLICT(revision,day,agent) DO UPDATE SET hits=hits+1,last_at=excluded.last_at`,
      ).run(a.agentId, Date.now(), a.ownerId, host.project, JSON.stringify(ids));
      db.exec('DELETE FROM memory_hits WHERE day<unixepoch()/86400-6; COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  } catch {
    /* Best effort. A metric must not change the response. */
  } finally {
    try {
      if (wait !== undefined) db.exec('PRAGMA busy_timeout=' + wait);
    } catch {
      /* closed */
    }
  }
}

export function cardDetails(db: Db, visible: string[]) {
  const ids = JSON.stringify(visible);
  const rows = db
    .prepare(
      `WITH visible(rev) AS (SELECT value FROM json_each(?)),
    stats AS (SELECT revision,agent,SUM(hits) OVER (PARTITION BY revision) total,
      ROW_NUMBER() OVER (PARTITION BY revision ORDER BY last_at DESC,agent) rank
      FROM memory_hits WHERE day BETWEEN unixepoch()/86400-6 AND unixepoch()/86400
      AND revision IN (SELECT rev FROM visible))
    SELECT rev,category,pinned,changed,total,agent FROM visible
    LEFT JOIN memory_priority p ON p.revision=rev LEFT JOIN stats s ON s.revision=rev AND rank=1`,
    )
    .all(ids);
  return new Map(
    rows.map((r) => [
      String(r.rev),
      {
        category: r.category ?? 'note',
        pinned: r.pinned === 1,
        expected: r.changed ?? 0,
        hits: r.total ?? 0,
        lastAgent: r.agent ?? '',
      },
    ]),
  );
}
