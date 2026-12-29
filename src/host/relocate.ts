import { readJsonFile } from './read-json.ts';
import { runMigrations } from '../storage/migrate.ts';
import { mainPath } from '../storage/persist.ts';
import { ownerKeyFor } from '../storage/blob-store.ts';
import { safeContext } from './guard.ts';
import { isolation } from './legacy-review.ts';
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

// Mixed legacy libraries require a separate, explicit choice. Build a fresh
// allow-listed database in memory. No private pages, old journals or unused
// attachments ever enter the worktree, even temporarily.
function copyShared(root: string, dir: string, file: string) {
  const { workspace, project } = readJsonFile(join(root, 'project.json'));
  const clean = new DatabaseSync(':memory:');
  const files = new Map<string, string>();
  try {
    runMigrations(clean);
    clean.prepare('ATTACH DATABASE ? AS old').run(file);
    // Preserve membership, revocations and deletion barriers. Never import
    // transcripts, task history, drafts, prior revisions or directed notes.
    for (const name of [
      'agent_state',
      'agent_membership',
      'token_revocation',
      'blocked_content',
      'purge_ledger',
    ])
      clean.exec('INSERT INTO main.' + name + ' SELECT * FROM old.' + name);
    clean
      .prepare(
        "INSERT INTO main.nodes SELECT n.* FROM old.nodes n WHERE n.owner_id=? AND n.project_id=? AND n.layer='project' AND n.agent_id IS NULL AND n.visibility='project_agents' AND n.version_state='CURRENT' AND n.content_state='FULL' AND n.minimized_blob_ref IS NULL AND NOT EXISTS(SELECT 1 FROM old.unavailable u WHERE u.revision_id=n.revision_id) AND NOT EXISTS(SELECT 1 FROM old.sensitivity_overlay s WHERE s.node_id=n.node_id AND s.value<>'normal') AND NOT EXISTS(SELECT 1 FROM old.derivations d WHERE d.target=n.revision_id)",
      )
      .run(workspace, project);
    clean.exec(
      'INSERT INTO main.sensitivity_overlay SELECT s.* FROM old.sensitivity_overlay s JOIN main.nodes n USING(node_id);' +
        "INSERT INTO main.blob_refs SELECT r.* FROM old.blob_refs r JOIN main.nodes n USING(revision_id,node_id) WHERE r.kind='main' AND r.blob_ref=n.content_ref;" +
        "INSERT INTO main.blob_objects SELECT b.* FROM old.blob_objects b WHERE b.kind='main' AND b.state='ACTIVE' AND b.quarantine_reason IS NULL AND EXISTS(SELECT 1 FROM main.blob_refs r WHERE r.owner_key=b.owner_key AND r.blob_ref=b.blob_ref AND r.gen=b.gen);" +
        'INSERT INTO main.search_terms SELECT t.* FROM old.search_terms t JOIN main.nodes n USING(revision_id);' +
        "INSERT INTO main.edges SELECT e.* FROM old.edges e WHERE e.type='link' AND e.[from] IN (SELECT node_id FROM main.nodes) AND e.[to] IN (SELECT node_id FROM main.nodes);",
    );
    clean.exec('INSERT INTO main.memory_priority SELECT p.* FROM old.memory_priority p JOIN main.nodes n ON n.revision_id=p.revision');
    clean.exec('DETACH DATABASE old');
    const base = join(root, 'blobs');
    mkdirSync(join(dir, 'blobs'), { mode: 0o700 });
    for (const r of clean
      .prepare(
        'SELECT n.content_hash,n.content_ref,b.gen,b.owner_key FROM nodes n LEFT JOIN blob_refs r USING(node_id,revision_id) LEFT JOIN blob_objects b ON b.owner_key=r.owner_key AND b.blob_ref=r.blob_ref AND b.gen=r.gen AND b.content_hash=n.content_hash',
      )
      .all()) {
      const hash = String(r.content_hash);
      if (
        typeof r.gen !== 'number' ||
        r.owner_key !== ownerKeyFor(workspace) ||
        !/^sha256:[a-f0-9]{64}$/.test(hash) ||
        r.content_ref !== mainPath(workspace, project, hash)
      )
        throw Error('VERIFY_FAILED');
      const key = BlobStore.genRefFor(String(r.content_ref), r.gen);
      if (files.has(key)) continue;
      const src = join(base, key),
        dest = join(dir, 'blobs', key);
      regular(src);
      if (realpathSync(src) !== src) throw Error('UNSAFE_FILE');
      const body = readFileSync(src);
      if (sha256(body) !== hash || !safeContext(body.toString('utf8')))
        throw Error('VERIFY_FAILED');
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      writeFileSync(dest, body, { flag: 'wx', mode: 0o600 });
      if (sha256(readFileSync(dest)) !== hash) throw Error('VERIFY_FAILED');
      files.set(key, hash);
    }
    clean.prepare('VACUUM INTO ?').run(join(dir, 'memory.sqlite'));
    verify(clean, dir, files);
  } finally {
    clean.close();
  }
}

// An exclusive writer reservation covers snapshot, attachment verification and the freeze.
// Only the committed source marker authorizes recovery to finish switching the pointer.
export function relocate(root: string, online: () => boolean, sharedOnly = false) {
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
    if (!sharedOnly && db.prepare('SELECT 1 FROM nodes WHERE ' + isolation + ' LIMIT 1').get())
      throw Error('PRIVATE_REVIEW');
    if (
      sharedOnly &&
      db.prepare("SELECT 1 FROM tasks WHERE state IN ('READY','RUNNING','WAITING')").get()
    )
      throw Error('MOVE_BUSY');
    dest = createWorkspace(folder);
    if (sharedOnly) copyShared(root, dest.dir, file);
    else {
      const reader = new DatabaseSync(file);
      try {
        reader.prepare('VACUUM INTO ?').run(join(dest.dir, 'memory.sqlite'));
      } finally {
        reader.close();
      }
      const files = new Map<string, string>();
      copyFiles(join(root, 'blobs'), join(dest.dir, 'blobs'), files);
      verify(db, dest.dir, files);
    }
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
