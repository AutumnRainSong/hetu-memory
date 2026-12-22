import { createHash } from 'node:crypto';
import type { Db } from '../storage/migrate.ts';
import type { openHost } from './runtime.ts';
import { safeContext } from './guard.ts';

export const build = '20261222.1';
type Host = ReturnType<typeof openHost>;
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export function access(db: Db, owner: string, project: string, agent: string) {
  return (
    db
      .prepare(
        'SELECT mode,capture,last_read,last_write,last_resume FROM memory_access WHERE owner=? AND project=? AND agent=?',
      )
      .get(owner, project, agent) ?? { mode: 'priority', capture: 0 }
  );
}
export function modeFor(host: Host) {
  const a = host.principal().authContext;
  return access(host.sp.raw, a.ownerId, host.project, a.agentId);
}

// Evidence of successful transport operations, never a claim that the model understood them.
export function seen(host: Host, kind: 'last_read' | 'last_write' | 'last_resume') {
  try {
    const a = host.principal().authContext;
    if (!a.capabilities.includes('memory:write')) return;
    host.sp.raw
      .prepare(
        `INSERT INTO memory_access(owner,project,agent,${kind}) VALUES(?,?,?,unixepoch())
 ON CONFLICT(owner,project,agent) DO UPDATE SET ${kind}=unixepoch() WHERE ${kind} IS NULL OR ${kind}<unixepoch()-5`,
      )
      .run(a.ownerId, host.project, a.agentId);
  } catch {
    /* a failed metric must not mask a committed write */
  }
}

export function captureTurn(
  host: Host,
  session: string,
  role: 'user' | 'assistant',
  text: string,
  revision?: string,
) {
  const { sp, project } = host;
  const a = host.principal().authContext;
  if (
    !session ||
    !text.trim() ||
    session.length > 512 ||
    !safeContext(text) ||
    !a.capabilities.includes('memory:write') ||
    process.env.HETU_AUTO_SAVE === '0'
  )
    return;
  const args = [a.ownerId, project, a.agentId, hash(session)];
  const db = sp.raw;
  db.exec('SAVEPOINT capture_turn');
  try {
    if (modeFor(host).capture === 1) {
      const id = db
        .prepare(
          'INSERT INTO original_turns(owner,project,agent,session,role,hash,body) VALUES(?,?,?,?,?,?,?)',
        )
        .run(...args, role, hash(text), text).lastInsertRowid;
      if (revision) {
        db.prepare('INSERT INTO original_links(turn,revision) VALUES(?,?)').run(id, revision);
        db.prepare(
          `INSERT OR IGNORE INTO original_links(turn,revision)
 SELECT id,? FROM original_turns WHERE owner=? AND project=? AND agent=? AND session=? AND role='user'
 AND id>coalesce((SELECT max(id) FROM original_turns WHERE owner=? AND project=? AND agent=? AND session=? AND role='assistant' AND id<?),0)`,
        ).run(revision, ...args, ...args, id);
      }
    }
    db.exec('RELEASE capture_turn');
  } catch (e) {
    db.exec('ROLLBACK TO capture_turn; RELEASE capture_turn');
    throw e;
  }
}
export function inspectTurns(
  db: Db,
  owner: string,
  project: string,
  agent: string,
  before: number,
) {
  const rows = db
    .prepare(
      `SELECT id,at,role,body,hash,(SELECT group_concat(revision) FROM original_links WHERE turn=t.id) AS revisions
 FROM original_turns t WHERE owner=? AND project=? AND agent=? AND id<? ORDER BY id DESC LIMIT 8`,
    )
    .all(owner, project, agent, before);
  if (rows.some((r) => hash(String(r.body)) !== r.hash)) throw Error('INVALID_SOURCE');
  return rows;
}
