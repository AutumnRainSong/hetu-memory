import { lstatSync, realpathSync } from 'node:fs';
import { readSignal } from './context-policy.ts';
import { writeJson } from './local-project.ts';
import { join } from 'node:path';
import type { Db } from '../storage/migrate.ts';
import { omit, allowed, authorizedRoot, localPath } from './source-package.ts';

// The grant lives in the local control directory, never inside a workspace or backup.
const controls = new WeakMap<Db, string>();
export function approvedFolder(db: Db, owner: string, project: string, control = controls.get(db)) {
  if (!control) return '';
  const grant = readSignal(join(control, 'observation-grant.json'));
  if (!grant || grant.owner !== owner || grant.project !== project || !localPath(grant.folder))
    return '';
  const row = db
    .prepare('SELECT folder FROM observation WHERE owner=? AND project=?')
    .get(owner, project);
  return row && row.folder === grant.folder ? String(row.folder) : '';
}
export function authorizeObservation(
  db: Db,
  owner: string,
  project: string,
  root: string,
  folder: string,
) {
  const path = folder ? authorizedRoot(folder, root) : '';
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM observed_files WHERE owner=? AND project=?').run(owner, project);
    db.prepare('DELETE FROM observation WHERE owner=? AND project=?').run(owner, project);
    if (path) db.prepare('INSERT INTO observation VALUES(?,?,?)').run(owner, project, path);
    writeJson(join(root, 'observation-grant.json'), { owner, project, folder: path });
    controls.set(db, root);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
function stamp(root: string, topic: string) {
  const components = topic.split('/');
  if (
    topic !== '.git/HEAD' &&
    ((!allowed.test(topic) && !topic.endsWith('.sql')) ||
      components.some((p) => !p || omit.test(p)))
  )
    return;
  if (components.length > 16) return;
  let path = root;
  for (const part of components) {
    path = join(path, part);
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st) return 'missing';
    if (st.isSymbolicLink() || (!st.isDirectory() && (!st.isFile() || st.nlink !== 1))) return;
  }
  if (realpathSync(path) !== path) return;
  const file = lstatSync(path);
  if (file.isFile()) return [file.ino, file.size, file.mtimeMs, file.ctimeMs].join('/');
}
// Inspect only metadata for active paths plus Git HEAD. Never guess who wrote a file.
export function observe(db: Db, owner: string, project: string, control?: string) {
  const root = approvedFolder(db, owner, project, control);
  if (!root || realpathSync(root) !== root) return;
  const topics = new Set(['.git/HEAD']);
  for (const row of db
    .prepare(
      'SELECT scope FROM work_presence WHERE owner=? AND project=? AND expires>unixepoch() LIMIT 64',
    )
    .all(owner, project)) {
    const f = JSON.parse(String(row.scope));
    for (const t of [...f.workingOn, ...f.provides, ...f.dependsOn])
      if (topics.size < 256) topics.add(t);
  }
  const store = db.prepare(`INSERT INTO observed_files VALUES(?,?,?,?,NULL)
 ON CONFLICT(owner,project,topic) DO UPDATE SET stamp=excluded.stamp,changed=unixepoch()
 WHERE observed_files.stamp<>excluded.stamp`);
  const get = db.prepare(
    'SELECT stamp FROM observed_files WHERE owner=? AND project=? AND topic=?',
  );
  for (const t of topics) {
    try {
      const current = stamp(root, t);
      if (current && get.get(owner, project, t)?.stamp !== current)
        store.run(owner, project, t, current);
    } catch {
      /* inaccessible paths cannot be attributed */
    }
  }
  const old = db
    .prepare('SELECT topic FROM observed_files WHERE owner=? AND project=?')
    .all(owner, project);
  for (const r of old)
    if (!topics.has(String(r.topic)))
      db.prepare('DELETE FROM observed_files WHERE owner=? AND project=? AND topic=?').run(
        owner,
        project,
        r.topic,
      );
}

export function changes(db: Db, owner: string, project: string) {
  return db
    .prepare(
      'SELECT topic,changed FROM observed_files WHERE owner=? AND project=? AND changed IS NOT NULL ORDER BY changed DESC LIMIT 256',
    )
    .all(owner, project);
}
