import { readJsonFile } from './read-json.ts';
import { dataRoot } from './layout.ts';
// A personal archive is restored into a fresh directory, never merged or used as a transfer package.
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
  generateKeyPairSync,
} from 'node:crypto';
import { join, dirname, isAbsolute } from 'node:path';
import {
  lstatSync,
  openSync,
  readSync,
  closeSync,
  fstatSync,
  constants,
  writeFileSync,
  mkdirSync,
  rmSync,
  renameSync,
  mkdtempSync,
  existsSync,
} from 'node:fs';
import { DatabaseSync } from '../storage/sqlite.ts';
import type { Db } from '../storage/migrate.ts';
import { BlobStore, ownerKeyFor, sha256 } from '../storage/blob-store.ts';
import { mainPath } from '../storage/persist.ts';
import { runMigrations } from '../storage/migrate.ts';
import { checkFields } from './memory-fields.ts';
import { authorizedRoot, localPath } from './source-package.ts';
import { projects } from './workspaces.ts';
import { restrictNewDirectory, secureOutput } from './windows-permissions.ts';
import { openLocalProject } from './local-project.ts';

const marker = Buffer.from('HeTuPersonal1');
const limit = 64 * 1024 * 1024;
const safe = (s: string) =>
  s === 'project.json' ||
  s === 'memory.sqlite' ||
  s === 'original.key' ||
  (/^blobs(?:\/[A-Za-z0-9_.-]+)+$/.test(s) &&
    s
      .split('/')
      .every(
        (part) => !part.endsWith('.') && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(part),
      ));
// Local consents and in-flight state are never portable, even for an
// authenticated archive. Validate its schema before executing any writes.
function resetLocal(db: Db) {
  db.exec(`BEGIN IMMEDIATE;
    ${db.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_hits'").get() ? 'DELETE FROM memory_hits;' : ''}
    DELETE FROM observation; DELETE FROM observed_files;
    DELETE FROM work_presence; DELETE FROM work_drafts; DELETE FROM memory_access;
    UPDATE memory_basis SET fetched=NULL,ticket=NULL,execution=NULL;
    COMMIT;`);
}
function verifySchema(db: Db) {
  const expected = new DatabaseSync(':memory:');
  try {
    // Older 021 archives must match the full historical schema before any upgrade writes.
    const version = db.prepare('SELECT max(version) v FROM schema_migrations').get()?.v;
    if (version !== 21 && version !== 22) throw Error('INVALID_BACKUP');
    runMigrations(expected,{target:version});
    const shape = (d: Db) =>
      d
        .prepare(
          "SELECT type,name,sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' AND name<>'lineage' ORDER BY type,name",
        )
        .all();
    const lineage = db.prepare("SELECT sql FROM sqlite_master WHERE name='lineage'").get();
    if (
      (lineage &&
        lineage.sql !==
          'CREATE TABLE lineage(id TEXT PRIMARY KEY,origin TEXT NOT NULL,owner TEXT NOT NULL,project TEXT NOT NULL,digest TEXT NOT NULL)') ||
      JSON.stringify(shape(db)) !== JSON.stringify(shape(expected))
    )
      throw Error('INVALID_BACKUP');
  } finally {
    expected.close();
  }
}
function referenced(db: Db, root: string) {
  const { workspace, project } = readJsonFile(join(root, 'project.json'));
  const invalid = () => {
    throw Error('INVALID_BACKUP');
  };
  if (
    typeof workspace !== 'string' ||
    typeof project !== 'string' ||
    db
      .prepare(
        "SELECT 1 FROM nodes WHERE owner_id IS NOT ? OR project_id IS NOT ? OR layer<>'project' OR agent_id IS NOT NULL OR visibility NOT IN ('owner','shared_list','project_agents') LIMIT 1",
      )
      .get(workspace, project) ||
    db.prepare('SELECT 1 FROM agent_state WHERE owner_id IS NOT ? LIMIT 1').get(workspace) ||
    db.prepare('SELECT 1 FROM agent_membership WHERE project_id IS NOT ? LIMIT 1').get(project) ||
    db
      .prepare('SELECT 1 FROM original_turns WHERE owner IS NOT ? OR project IS NOT ? LIMIT 1')
      .get(workspace, project) ||
    db.prepare('SELECT 1 FROM nodes n JOIN purge_ledger p USING(node_id) LIMIT 1').get() ||
    db
      .prepare(
        "SELECT 1 FROM nodes n LEFT JOIN forgotten_nodes f USING(revision_id) WHERE (n.content_state='TOMBSTONE') IS NOT (f.node_id IS NOT NULL) OR (f.node_id IS NOT NULL AND f.node_id<>n.node_id) LIMIT 1",
      )
      .get()
  )
    invalid();
  if (
    db
      .prepare(
        "SELECT 1 FROM blob_objects WHERE state NOT IN ('ACTIVE','DELETED') OR quarantine_reason IS NOT NULL LIMIT 1",
      )
      .get() ||
    db.prepare("SELECT 1 FROM blob_cleanup_tasks WHERE status<>'done' LIMIT 1").get() ||
    db.prepare("SELECT 1 FROM purge_blob_marks WHERE status<>'done' LIMIT 1").get()
  )
    throw Error('CLEANUP_PENDING');
  const files = new Map<string, string>();
  for (const n of db.prepare('SELECT provenance,ingested_at,stub_summary FROM nodes').iterate())
    checkFields(n);
  for (const row of db
    .prepare(
      `SELECT r.*, b.content_hash AS hash,b.state,n.content_hash AS expected
    FROM blob_refs r LEFT JOIN blob_objects b USING(owner_key,blob_ref,gen,kind)
    LEFT JOIN nodes n USING(node_id,revision_id)`,
    )
    .iterate()) {
    const hash = String(row.hash);
    if (
      !/^sha256:[0-9a-f]{64}$/.test(hash) ||
      hash !== row.expected ||
      row.owner_key !== ownerKeyFor(workspace) ||
      row.state !== 'ACTIVE' ||
      !Number.isSafeInteger(row.gen)
    )
      invalid();
    const main = mainPath(workspace, project, hash);
    const ref = row.kind === 'main' ? main : main.replace('/blobs/', '/archive/');
    if (ref !== row.blob_ref) invalid();
    files.set('blobs/' + BlobStore.genRefFor(ref, Number(row.gen)), hash);
  }
  if (
    db
      .prepare(
        `SELECT 1 FROM nodes n LEFT JOIN forgotten_nodes f USING(revision_id)
    WHERE (coalesce(f.previous,n.content_state)='FULL' AND NOT EXISTS(SELECT 1 FROM blob_refs r WHERE r.revision_id=n.revision_id AND r.kind='main' AND r.blob_ref=n.content_ref))
    OR (coalesce(f.previous,n.content_state)='MINIMIZED' AND NOT EXISTS(SELECT 1 FROM blob_refs r WHERE r.revision_id=n.revision_id AND r.kind='archive' AND r.blob_ref=coalesce(n.minimized_blob_ref,f.archive_ref))) LIMIT 1`,
      )
      .get()
  )
    invalid();
  return files;
}
function read(file: string, max: number, keyFile = false) {
  if (!localPath(file)) throw Error('INVALID_PATH');
  const st = lstatSync(file);
  if (!isAbsolute(file) || !st.isFile() || st.nlink !== 1) throw Error('INVALID_PATH');
  if (keyFile && st.size !== 32) throw Error('INVALID_KEY');
  if (st.size > max) throw Error('BACKUP_SIZE');
  const fd = openSync(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const same = () => {
      const current = fstatSync(fd);
      if (
        !current.isFile() ||
        current.nlink !== 1 ||
        st.dev !== current.dev ||
        st.ino !== current.ino ||
        st.size !== current.size ||
        st.ctimeMs !== current.ctimeMs
      )
        throw Error('INVALID_PATH');
    };
    same();
    const buf = Buffer.alloc(st.size);
    for (let at = 0; at < buf.length;) {
      const len = readSync(fd, buf, at, buf.length - at, at);
      if (!len) throw Error('INVALID_PATH');
      at += len;
    }
    same();
    return buf;
  } finally {
    closeSync(fd);
  }
}
export function savePersonal(db: Db, root: string, folder: string) {
  const destination = authorizedRoot(folder, root);
  const scratch = mkdtempSync(join(root, '.snapshot-'));
  const keys = join(root, 'transfer-keys');
  secureOutput(keys);
  if (!lstatSync(keys).isDirectory()) throw Error('INVALID_PATH');
  const id = randomUUID(),
    keyPath = join(keys, id + '.key'),
    file = join(destination, 'HeTu-' + id + '.hetubak');
  const key = randomBytes(32);
  try {
    const entries: [string, string][] = [];
    let used = 0;
    function include(name: string, from = root, hash?: string) {
      if (!safe(name) || entries.length >= 10000) throw Error('BACKUP_SIZE');
      const bytes = read(join(from, name), limit - used);
      if (hash && sha256(bytes) !== hash) throw Error('INVALID_BLOB');
      used += bytes.length;
      entries.push([name, bytes.toString('base64')]);
    }
    const storage = dataRoot(root);
    db.exec('BEGIN IMMEDIATE');
    try {
      if (db.prepare("SELECT 1 FROM tasks WHERE state='RUNNING' LIMIT 1").get())
        throw Error('OPEN_TASKS');
      const connection = new DatabaseSync(join(dataRoot(root), 'memory.sqlite'));
      try {
        connection.prepare('VACUUM INTO ?').run(join(scratch, 'memory.sqlite'));
      } finally {
        connection.close();
      }
      const snapshot = new DatabaseSync(join(scratch, 'memory.sqlite'));
      try {
        snapshot.exec('PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON');
        verifySchema(snapshot);
        resetLocal(snapshot);
        for (const [name, hash] of referenced(snapshot, root)) {
          let path = storage;
          for (const part of name.split('/').slice(0, -1)) {
            path = join(path, part);
            if (!lstatSync(path).isDirectory()) throw Error('INVALID_PATH');
          }
          include(name, storage, hash);
        }
      } finally {
        snapshot.close();
      }
      include('memory.sqlite', scratch);
      include('project.json');
      if (existsSync(join(root, 'original.key'))) include('original.key');
    } finally {
      db.exec('ROLLBACK');
    }
    const iv = randomBytes(12),
      c = createCipheriv('aes-256-gcm', key, iv);
    c.setAAD(marker);
    const data = Buffer.concat([c.update(JSON.stringify(entries), 'utf8'), c.final()]);
    writeFileSync(keyPath, key, { flag: 'wx', mode: 0o600 });
    writeFileSync(file, Buffer.concat([marker, iv, c.getAuthTag(), data]), {
      flag: 'wx',
      mode: 0o600,
    });
    return { file, keyPath, message: '个人记忆备份已生成。请分开保管备份和密钥，仅限本人恢复。' };
  } finally {
    key.fill(0);
    rmSync(scratch, { recursive: true, force: true });
  }
}
export function restorePersonal(file: string, keyPath: string) {
  const bytes = read(file, 96 * 1024 * 1024),
    key = read(keyPath, 32, true);
  const n = marker.length;
  let entries;
  try {
    if (!bytes.subarray(0, n).equals(marker)) throw Error('INVALID_BACKUP');
    const d = createDecipheriv('aes-256-gcm', key, bytes.subarray(n, n + 12));
    d.setAAD(marker);
    d.setAuthTag(bytes.subarray(n + 12, n + 28));
    entries = JSON.parse(
      Buffer.concat([d.update(bytes.subarray(n + 28)), d.final()]).toString('utf8'),
    );
    if (!Array.isArray(entries) || entries.length > 10000) throw Error('INVALID_BACKUP');
  } catch {
    throw Error('INVALID_BACKUP');
  } finally {
    key.fill(0);
  }
  mkdirSync(projects(), { recursive: true, mode: 0o700 });
  const temp = mkdtempSync(join(projects(), '.restore-')),
    target = join(projects(), 'restored-' + randomUUID());
  try {
    restrictNewDirectory(temp);
    mkdirSync(join(temp, 'blobs'), { mode: 0o700 });
    const attachments = new Map<string, string>();
    let total = 0;
    for (const [name, value] of entries) {
      if (typeof name !== 'string' || typeof value !== 'string' || !safe(name))
        throw Error('INVALID_BACKUP');
      const path = join(temp, name),
        data = Buffer.from(value, 'base64');
      if (name.startsWith('blobs/')) attachments.set(name, sha256(data));
      if (name === 'original.key' && data.length !== 32) throw Error('INVALID_BACKUP');
      total += data.length;
      if (total > limit) throw Error('BACKUP_SIZE');
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, data, { flag: 'wx', mode: 0o600 });
    }
    const db = new DatabaseSync(join(temp, 'memory.sqlite'));
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON');
      verifySchema(db);
      if (
        db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' ||
        db.prepare('PRAGMA foreign_key_check').get() ||
        db.prepare("SELECT 1 FROM sqlite_master WHERE name='transferred'").get()
      )
        throw Error('INVALID_BACKUP');
      // The exact built-in migration triggers call hetu_writer21(), a local
      // SQLite function which requires trusted_schema during this transaction.
      db.exec('PRAGMA trusted_schema=ON');
      resetLocal(db);
      db.exec('PRAGMA trusted_schema=OFF');
      const files = referenced(db, temp);
      if (
        files.size !== attachments.size ||
        [...files].some(([name, hash]) => attachments.get(name) !== hash)
      )
        throw Error('INVALID_BACKUP');
    } finally {
      db.close();
    }
    const pair = generateKeyPairSync('ed25519');
    writeFileSync(
      join(temp, 'project-signing-key.pem'),
      pair.privateKey.export({ format: 'pem', type: 'pkcs8' }),
      { mode: 0o600, flag: 'wx' },
    );
    writeFileSync(
      join(temp, 'public.pem'),
      pair.publicKey.export({ format: 'pem', type: 'spki' }),
      { flag: 'wx' },
    );
    openLocalProject(temp);
    renameSync(temp, target);
    return { target, message: '已恢复为独立记忆库。请核对内容、重新关联工作目录并授权 Agent。' };
  } finally {
    rmSync(temp, { force: true, recursive: true });
  }
}
