import type { Db } from '../storage/migrate.ts';
import type { openHost } from './runtime.ts';
import { asRevisionId } from '../storage/types.ts';
import { sessionCommand } from '../storage/persist.ts';
import { readSource } from './recall.ts';
import { safeContext } from './guard.ts';

// The correction is independent evidence. Never label it as derived from the retracted text.
export function retract(db: Db, owner: string, project: string, revision: string) {
  db.prepare(
    `WITH RECURSIVE stale(id) AS (
        SELECT revision_id FROM nodes WHERE revision_id=? AND owner_id=? AND project_id=?
        UNION SELECT target FROM derivations JOIN stale ON source=stale.id)
        INSERT OR IGNORE INTO invalidated SELECT id FROM stale`,
  ).run(revision, owner, project);
  db.exec('DELETE FROM search_terms WHERE revision_id IN (SELECT revision_id FROM invalidated)');
}
function ordinary(host: ReturnType<typeof openHost>, id: string) {
  const { sp, principal } = host;
  const p = principal();
  if (
    p.authContext.agentId !== 'dashboard-operator' ||
    !p.tasks?.includes('local') ||
    !p.authContext.capabilities.includes('memory:write') ||
    sp.raw.prepare("SELECT 1 FROM sqlite_master WHERE name='transferred'").get()
  )
    throw Error('DENIED');
  const ref = readSource(host, asRevisionId(id));
  if (!ref || ref.n.scope.visibility !== 'project_agents' || ref.n.sensitivity !== 'normal')
    throw Error('STALE_WORK');
  const used = sp.raw
    .prepare(
      `WITH RECURSIVE refs(id) AS (
 SELECT ? UNION SELECT d.target FROM derivations d JOIN refs r ON r.id=d.source)
 SELECT 1 FROM tasks WHERE goal IN refs OR checkpoint IN refs
 UNION ALL SELECT 1 FROM proposals WHERE intent IN refs
 UNION ALL SELECT 1 FROM digest_sources WHERE revision IN refs LIMIT 1`,
    )
    .get(id);
  if (used) throw Error('LINKED_MEMORY');
  return ref.n;
}
export async function repair(host: ReturnType<typeof openHost>, input: Record<string, unknown>) {
  const { sp, principal, project } = host,
    db = sp.raw;
  const id = String(input.revision),
    prev = ordinary(host, id);
  if (input.action === 'purgeMemory' && input.confirm === '删除记忆') {
    const result = await sp.purge(
      prev.node_id,
      principal().authContext,
      'user-request',
      { expectedRevision: prev.revision_id },
      () => {
        ordinary(host, id);
      },
    );
    if (!result.ok) throw Error('STALE_WORK');
    return {
      message:
        '已从项目移除。附件清理状态 ' + result.cleanup.status + '。外部副本和备份需单独处理。',
    };
  }
  if(input.action==='correctMemory'&&typeof input.text==='string'&&!safeContext(input.text)) throw Error('UNSAFE_CONTEXT');
  if (
    input.action !== 'correctMemory' ||
    typeof input.text !== 'string' ||
    !input.text.trim() ||
    input.text.length > 4000
  )
    throw Error('INVALID_ACTION');
  const owner = principal().authContext.ownerId;
  const cmd = sessionCommand(owner, project, input.text.trim());
  cmd.sensitivity = 'normal';
  await sp.persistMemory(cmd, principal, (revision) => {
    ordinary(host, id);
    const replacement = db
      .prepare('SELECT node_id,content_hash FROM nodes WHERE revision_id=?')
      .get(revision);
    if (!replacement || replacement.content_hash === prev.content_hash) throw Error('UNCHANGED');
    // Keep only user-confirmed explicit relationships, never inferred or supersession edges.
    if (input.keepLinks === true) {
      for (const col of ['"from"', '"to"']) {
        db.prepare(
          `UPDATE edges SET ${col}=? WHERE ${col}=? AND type='link' AND link_class IN ('pinned','explicit')`,
        ).run(replacement.node_id, prev.node_id);
      }
    }
    db.prepare(`DELETE FROM edges WHERE type<>'supersedes' AND ("from"=? OR "to"=?)`).run(
      prev.node_id,
      prev.node_id,
    );
    retract(db, owner, project, id);
  });
  return { message: '已纠正。旧内容和依赖它的派生记录已退出召回。' };
}
