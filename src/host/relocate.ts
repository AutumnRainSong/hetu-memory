import { join, dirname, sep } from 'node:path';
import {
  copyFileSync,
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { DatabaseSync } from '../storage/sqlite.ts';
import { BlobStore, sha256 } from '../storage/blob-store.ts';
import { freezeTables } from '../storage/portable.ts';
import { createWorkspace, location, regular, workspaceData } from './layout.ts';
import { homedir } from 'node:os';

function copyFiles(from: string, to: string, files: Map<string, string>, prefix = '') {
  if (!lstatSync(from).isDirectory()) throw Error('UNSAFE_DIRECTORY');
  mkdirSync(to, { mode: 0o700 });
  for (const name of readdirSync(from)) {
    const src = join(from, name),
      dest = join(to, name);
    if (lstatSync(src).isDirectory()) copyFiles(src, dest, files, prefix + name + '/');
    else {
      regular(src);
      copyFileSync(src, dest, constants.COPYFILE_EXCL);
      const hash = sha256(readFileSync(src));
      if (hash !== sha256(readFileSync(dest))) throw Error('VERIFY_FAILED');
      files.set(prefix + name, hash);
    }
  }
}

function verify(source: DatabaseSync, dir: string, files: Map<string, string>) {
  const snapshot = new DatabaseSync(join(dir, 'memory.sqlite'), { readOnly: true });
  try {
    if (
      snapshot.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' ||
      snapshot.prepare('PRAGMA foreign_key_check').get()
    )
      throw Error('VERIFY_FAILED');
    for (const { name } of source
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all()) {
      const sql = 'SELECT count(*) AS n FROM "' + String(name).replaceAll('"', '""') + '"';
      if (source.prepare(sql).get()?.n !== snapshot.prepare(sql).get()?.n)
        throw Error('VERIFY_FAILED');
    }
    if (
      snapshot
        .prepare(
          "SELECT 1 FROM blob_refs r LEFT JOIN blob_objects b ON r.owner_key=b.owner_key AND r.blob_ref=b.blob_ref AND r.gen=b.gen WHERE b.state IS NOT 'ACTIVE' LIMIT 1",
        )
        .get()
    )
      throw Error('VERIFY_FAILED');
    for (const row of snapshot
      .prepare("SELECT blob_ref,gen,content_hash FROM blob_objects WHERE state='ACTIVE'")
      .all()) {
      const path = BlobStore.genRefFor(String(row.blob_ref), Number(row.gen));
      if (files.get(path) !== row.content_hash) throw Error('VERIFY_FAILED');
    }
  } finally {
    snapshot.close();
  }
}

// An exclusive writer reservation covers snapshot, attachment verification and the freeze.
// Only the committed source marker authorizes recovery to finish switching the pointer.
export function relocate(root: string, online: () => boolean) {
  const { folder, localId } = location(root);
  const home = join(homedir(), '.hetu');
  if (
    !folder ||
    localId ||
    folder === dirname(folder) ||
    realpathSync(folder) !== folder ||
    folder.split(sep).some((p) => p.toLowerCase() === '.hetu') ||
    [home, realpathSync(root)].some(
      (p) => p === folder || p.startsWith(folder + sep) || folder.startsWith(p + sep),
    )
  )
    throw Error('INVALID_FOLDER');
  const file = join(root, 'memory.sqlite');
  regular(file);
  const db = new DatabaseSync(file);
  let dest: ReturnType<typeof createWorkspace> | undefined;
  let committed = false;
  const pending = join(root, 'relocation.pending.json');
  try {
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch {
      throw Error('MOVE_BUSY');
    }
    if (
      online() ||
      db.prepare('SELECT 1 FROM work_presence WHERE expires>unixepoch()').get() ||
      db.prepare("SELECT 1 FROM tasks WHERE state='RUNNING'").get() ||
      db.prepare("SELECT 1 FROM blob_objects WHERE state IN ('WRITING','DELETING')").get() ||
      db.prepare("SELECT 1 FROM sqlite_master WHERE name IN ('transferred','hetu_relocated')").get()
    )
      throw Error('MOVE_BUSY');
    if (
      db.prepare("SELECT 1 FROM nodes WHERE layer<>'project' OR visibility='owner' LIMIT 1").get()
    )
      throw Error('PRIVATE_REVIEW');
    dest = createWorkspace(folder);
    const reader = new DatabaseSync(file);
    try {
      reader.prepare('VACUUM INTO ?').run(join(dest.dir, 'memory.sqlite'));
    } finally {
      reader.close();
    }
    const files = new Map<string, string>();
    copyFiles(join(root, 'blobs'), join(dest.dir, 'blobs'), files);
    verify(db, dest.dir, files);
    workspaceData(folder, dest.localId);
    if (online()) throw Error('MOVE_BUSY');
    const pointer = JSON.stringify({ folder, localId: dest.localId });
    const next = pending + '.' + dest.localId;
    writeFileSync(next, pointer, { mode: 0o600, flush: true, flag: 'wx' });
    renameSync(next, pending);
    db.exec('CREATE TABLE hetu_relocated(id TEXT PRIMARY KEY)');
    db.prepare('INSERT INTO hetu_relocated VALUES(?)').run(dest.localId);
    freezeTables(db);
    db.exec('COMMIT');
    committed = true;
    renameSync(pending, join(root, 'worktree.json'));
  } finally {
    db.close();
    if (
      dest &&
      !committed &&
      lstatSync(dest.dir).isDirectory() &&
      readFileSync(join(dest.dir, 'workspace.id'), 'utf8') === dest.localId
    ) {
      rmSync(dest.dir, { recursive: true, force: true });
    }
  }
}
