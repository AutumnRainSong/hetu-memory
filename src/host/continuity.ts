import { join, dirname } from 'node:path';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto';
import type { Db } from '../storage/migrate.ts';
import type { openHost } from './runtime.ts';
import { safeContext } from './guard.ts';

export const build = '20261226.1';
type Host = ReturnType<typeof openHost>;
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
function turnKey(root: string, create = false) {
  const file = join(root, 'original.key');
  if (create && !lstatSync(file, { throwIfNoEntry: false })) {
    try {
      writeFileSync(file, randomBytes(32), { flag: 'wx', mode: 0o600 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size !== 32) throw Error('ORIGINAL_KEY_REQUIRED');
  return readFileSync(file);
}
function protect(root: string, text: string, scope: string[]) {
  const key = turnKey(root, true);
  try {
    const iv = randomBytes(12),
      cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(JSON.stringify(scope)));
    const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return 'hetu-gcm1.' + Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
  } finally {
    key.fill(0);
  }
}
function reveal(root: string, body: string, scope: string[]) {
  const key = turnKey(root);
  try {
    const bytes = Buffer.from(body.slice('hetu-gcm1.'.length), 'base64');
    const c = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    c.setAAD(Buffer.from(JSON.stringify(scope)));
    c.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([c.update(bytes.subarray(28)), c.final()]).toString('utf8');
  } catch {
    throw Error('INVALID_SOURCE');
  } finally {
    key.fill(0);
  }
}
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
        .run(
          ...args,
          role,
          hash(text),
          protect((process.env.HETU_CONTROL || dirname(process.env.HETU_DB!)), text, [...args, role, hash(text)]),
        ).lastInsertRowid;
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
  root: string,
) {
  const rows = db
    .prepare(
      `SELECT id,at,role,session,body,hash,(SELECT group_concat(revision) FROM original_links WHERE turn=t.id) AS revisions
 FROM original_turns t WHERE owner=? AND project=? AND agent=? AND id<? ORDER BY id DESC LIMIT 8`,
    )
    .all(owner, project, agent, before);
  return rows.map(({ session, ...r }) => {
    const body = String(r.body);
    if (hash(body) !== r.hash && body.startsWith('hetu-gcm1.'))
      r.body = reveal(root, body, [
        owner,
        project,
        agent,
        String(session),
        String(r.role),
        String(r.hash),
      ]);
    if (hash(String(r.body)) !== r.hash) throw Error('INVALID_SOURCE');
    return r;
  });
}
