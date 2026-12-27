import { checkFields } from '../host/memory-fields.ts';
import { validateSource } from '../host/source-package.ts';
import { safeContext } from '../host/guard.ts';
/** Offline administrator operation for one dedicated project database. No MCP access. */
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  lstatSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from './sqlite.ts';
import type { Db } from './blob-lifecycle.ts';
import { BlobStore, sha256, ownerKeyFor } from './blob-store.ts';
import { mainPath, indexText } from './persist.ts';
import { runMigrations, MIGRATIONS } from './migrate.ts';

const magic = Buffer.from('HETUPM01');
// Migration 020 adds local, expiring state only. Keep v1.1.2 packages interoperable.
const schema = 19;
const tables = [
  'nodes',
  'sensitivity_overlay',
  'edges',
  'derivations',
  'forgotten_nodes',
  'invalidated',
  'blocked_content',
  'purge_ledger',
  'blob_objects',
  'blob_refs',
  'raw_events',
  'session_sources',
  'digest_sources',
  'digest_watermarks',
  'outbox',
  'tasks',
  'executions',
  'task_journal',
  'host_commands',
  'host_inbox',
  'host_bindings',
  'proposals',
  'proposal_history',
  'work_plans',
  'work_items',
  'work_dependencies',
  'rounds',
  'submissions',
  'ballots',
] as const;
type Row = Record<string, string | number | null>;
type Data = Record<(typeof tables)[number], Row[]>;
type Scope = { owner: string; project: string };
type Manifest = Scope & {
  parentDigest?: string;
  mergedFrom?: string[];
  id: string;
  origin: string;
  parent: string | null;
  device: string;
  created: string;
  schema: number;
  sourceHash: string;
  source: string;
  data: Data;
  blobs: Record<string, string>;
};
const quote = (s: string) => '"' + s.replaceAll('"', '""') + '"';
function columns(db: Db, t: string) {
  return db
    .prepare('PRAGMA table_info(' + quote(t) + ')')
    .all()
    .map((r) => String(r.name));
}
function version(db: Db) {
  const rows = db.prepare('SELECT version,name FROM schema_migrations ORDER BY version').all();
  if (
    rows.length !== MIGRATIONS.length ||
    rows.some((r, i) => r.version !== MIGRATIONS[i].version || r.name !== MIGRATIONS[i].name)
  )
    throw Error('SCHEMA_MISMATCH');
}
function validate(db: Db, { owner, project }: Scope) {
  version(db);
  if (
    !owner ||
    !project ||
    db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' ||
    db.prepare('PRAGMA foreign_key_check').get()
  )
    throw Error('INVALID_DATABASE');
  const reject = (sql: string, ...args: string[]) => {
    if (db.prepare('SELECT 1 FROM ' + sql + ' LIMIT 1').get(...args))
      throw Error('PROJECT_ISOLATION_REQUIRED');
  };
  reject(
    "nodes WHERE owner_id IS NOT ? OR project_id IS NOT ? OR layer<>'project' OR visibility='owner' OR agent_id IS NOT NULL",
    owner,
    project,
  );
  for (const table of ['tasks', 'session_sources', 'work_plans', 'proposals'])
    reject(table + ' WHERE owner<>? OR project<>?', owner, project);
  reject(
    "blocked_content WHERE owner<>? OR scope_key<>json_array('project',?,NULL)",
    owner,
    project,
  );
  reject('agent_state WHERE owner_id<>?', owner);
  reject('agent_membership WHERE project_id<>?', project);
  reject(
    'raw_events WHERE NOT EXISTS(SELECT 1 FROM session_sources WHERE raw_id=raw_events.id AND stream=raw_events.session_id)',
  );
  reject(
    "blob_objects WHERE owner_key<>? OR state NOT IN ('ACTIVE','DELETED') OR quarantine_reason IS NOT NULL",
    ownerKeyFor(owner),
  );
  reject("blob_cleanup_tasks WHERE status<>'done'");
  reject("purge_blob_marks WHERE status<>'done'");
  reject("host_commands WHERE state IN ('UNKNOWN','PENDING')");
  reject("executions WHERE state='RUNNING'");
  reject("tasks WHERE state='RUNNING'");
  reject(
    "forgotten_nodes f LEFT JOIN nodes n USING(revision_id) WHERE n.node_id IS NOT f.node_id OR n.content_state IS NOT 'TOMBSTONE' OR n.version_state IS NOT 'CURRENT'",
  );
  reject(
    "nodes n LEFT JOIN forgotten_nodes f USING(revision_id) WHERE n.content_state='TOMBSTONE' AND f.node_id IS NULL",
  );
  reject(
    'purge_ledger p LEFT JOIN blocked_content b ON b.hash=p.content_hash WHERE b.hash IS NULL',
  );
  for (const row of db
    .prepare('SELECT provenance,ingested_at,stub_summary,content_hash FROM nodes')
    .iterate()) {
    checkFields(row);
    if (typeof row.content_hash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(row.content_hash))
      throw Error('INVALID_HASH');
  }
  reject('nodes n JOIN purge_ledger p ON n.node_id=p.node_id');
  reject('nodes n JOIN blocked_content b ON b.hash=n.content_hash');
  reject('digest_jobs WHERE token IS NOT NULL AND expires>unixepoch()');
  reject(
    "outbox o WHERE kind='digest' AND NOT EXISTS(SELECT 1 FROM session_sources s WHERE s.stream=o.entity_id AND s.seq=o.seq)",
  );
  reject(
    "outbox o WHERE kind<>'digest' AND entity_id<>? AND NOT EXISTS(SELECT 1 FROM nodes n WHERE n.node_id=o.entity_id)",
    project,
  );
  reject("nodes n WHERE n.content_state='MINIMIZED' AND n.minimized_blob_ref IS NULL");
  reject(
    "nodes n JOIN forgotten_nodes f ON f.revision_id=n.revision_id WHERE f.previous='FULL' AND NOT EXISTS(SELECT 1 FROM blob_refs r WHERE r.revision_id=n.revision_id AND r.kind='main')",
  );
  reject(
    'session_sources s LEFT JOIN raw_events r ON s.raw_id=r.id WHERE s.suppressed=0 AND s.raw_id IS NOT NULL AND r.session_id IS NOT s.stream',
  );
  for (const row of db
    .prepare(
      'SELECT s.hash,r.role,r.text FROM raw_events r JOIN session_sources s ON r.id=s.raw_id',
    )
    .iterate()) {
    if (sha256(JSON.stringify([row.role, row.text])) !== row.hash)
      throw Error('SOURCE_HASH_MISMATCH');
  }
  reject(`blob_refs r LEFT JOIN blob_objects b ON b.blob_ref=r.blob_ref AND b.owner_key=r.owner_key AND b.gen=r.gen AND b.kind=r.kind
 LEFT JOIN nodes n ON n.revision_id=r.revision_id AND n.node_id=r.node_id
 WHERE b.state IS NOT 'ACTIVE' OR n.content_hash IS NOT b.content_hash`);
  reject(
    `nodes n WHERE n.content_state='FULL' AND NOT EXISTS(SELECT 1 FROM blob_refs r WHERE r.revision_id=n.revision_id AND r.kind='main' AND r.blob_ref=n.content_ref)`,
  );
  reject(`nodes n LEFT JOIN forgotten_nodes f ON f.revision_id=n.revision_id
 WHERE coalesce(n.minimized_blob_ref,f.archive_ref) IS NOT NULL AND NOT EXISTS(SELECT 1 FROM blob_refs r WHERE r.revision_id=n.revision_id AND r.kind='archive' AND r.blob_ref=coalesce(n.minimized_blob_ref,f.archive_ref))`);
}
function physical(row: Row, s: Scope) {
  const hash = String(row.content_hash);
  if (!/^sha256:[0-9a-f]{64}$/.test(hash)) throw Error('INVALID_HASH');
  const main = mainPath(s.owner, s.project, hash);
  const ref = row.kind === 'main' ? main : main.replace('/blobs/', '/archive/');
  if (row.blob_ref !== ref || row.owner_key !== ownerKeyFor(s.owner))
    throw Error('INVALID_BLOB_SCOPE');
  return BlobStore.genRefFor(ref, Number(row.gen));
}
function readData(db: Db) {
  const data = {} as Data;
  for (const t of tables) {
    const filter =
      t === 'blob_objects'
        ? " WHERE state='ACTIVE' AND EXISTS(SELECT 1 FROM blob_refs r WHERE r.blob_ref=blob_objects.blob_ref AND r.owner_key=blob_objects.owner_key)"
        : '';
    data[t] = db.prepare('SELECT * FROM ' + quote(t) + filter).all() as Row[];
  }
  return data;
}
function insertRows(db: Db, m: Manifest) {
  for (const t of tables) {
    const names = columns(db, t);
    const insert = db.prepare(
      'INSERT INTO ' +
        quote(t) +
        '(' +
        names.map(quote).join(',') +
        ') VALUES(' +
        names.map(() => '?').join(',') +
        ')',
    );
    for (const row of m.data[t]) {
      if (Object.keys(row).length !== names.length || names.some((n) => !Object.hasOwn(row, n)))
        throw Error('INVALID_COLUMNS');
      insert.run(...names.map((n) => row[n]));
    }
  }
  validate(db, m);
  checkFloor(m, m);
  for (const n of m.data.nodes) {
    // An unattested summary is a separate text channel. Accept only the native
    // minimizer's placeholder, or text authenticated by the node's own hash.
    if (
      n.stub_summary !== null &&
      n.stub_summary !== '精简：' + String(n.content_hash).slice(0, 24) &&
      sha256(String(n.stub_summary)) !== n.content_hash
    )
      throw Error('INVALID_SUMMARY');
  }
}
function lock(db: Db, id: string, digest: string) {
  db.exec('CREATE TABLE transferred(id TEXT PRIMARY KEY,digest TEXT NOT NULL)');
  db.prepare('INSERT INTO transferred VALUES(?,?)').run(id, digest);
  freezeTables(db);
}

export function freezeTables(db: Db) {
  const names = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all();
  for (const { name } of names)
    for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
      db.exec(
        `CREATE TRIGGER ${quote('freeze_' + event + '_' + name)} BEFORE ${event} ON ${quote(String(name))} BEGIN SELECT RAISE(ABORT,'HANDOFF_READ_ONLY'); END;`,
      );
    }
}
function durable(path: string, bytes: Buffer) {
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function syncDirectory(path: string) {
  // Windows does not support opening a directory for fsync via this API.
  if (process.platform === 'win32') return;
  const fd = openSync(dirname(path), 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
type Base = { file: string; digest: string };
type Wire = Omit<Manifest, 'data' | 'source'> & {
  baseHash?: string;
  source: string | null;
  data: Record<keyof Data, (Row | number)[]>;
};
// References are positions in an authenticated, immutable parent. Only the new
// snapshot decides which rows survive. Never append the rest of the parent.
function compact(m: Manifest, parent: Manifest, baseHash: string): Wire {
  const data = {} as Wire['data'];
  for (const t of tables) {
    const positions = new Map(parent.data[t].map((row, i) => [JSON.stringify(row), i]));
    data[t] = m.data[t].map((row) => positions.get(JSON.stringify(row)) ?? row);
  }
  const blobs = Object.fromEntries(
    Object.entries(m.blobs).filter(([hash]) => !Object.hasOwn(parent.blobs, hash)),
  );
  return {
    ...m,
    baseHash,
    data,
    blobs,
    source: m.sourceHash === parent.sourceHash ? null : m.source,
  };
}
function expand(w: Wire, key: Buffer, base?: Base): Manifest {
  if (w.baseHash === undefined) return w as Manifest;
  if (!base || w.baseHash !== base.digest) throw Error('BASE_REQUIRED');
  // No recursive chains. A delta always depends on one complete package.
  const prev = decrypt(base.file, key, base.digest);
  if (
    prev.id !== w.parent ||
    prev.origin !== w.origin ||
    prev.owner !== w.owner ||
    prev.project !== w.project
  )
    throw Error('BASE_MISMATCH');
  const data = {} as Data;
  for (const t of tables)
    data[t] = w.data[t].map((row) => {
      if (typeof row !== 'number') return row;
      if (!Number.isSafeInteger(row) || !prev.data[t][row]) throw Error('INVALID_REFERENCE');
      return prev.data[t][row];
    });
  const blobs: Record<string, string> = {};
  for (const row of data.blob_objects) {
    const hash = String(row.content_hash);
    const value = w.blobs[hash] ?? prev.blobs[hash];
    if (typeof value !== 'string' || sha256(Buffer.from(value, 'base64')) !== hash)
      throw Error('INVALID_BLOB');
    blobs[hash] = value;
  }
  return { ...w, source: w.source ?? prev.source, data, blobs };
}
const floorMagic = Buffer.from('HETUDF01');
type Floor = Scope & {
  origin: string;
  data: Pick<
    Data,
    'purge_ledger' | 'forgotten_nodes' | 'blocked_content' | 'invalidated' | 'session_sources'
  >;
};
function encrypt(m: Wire | Floor, key: Buffer, header = magic) {
  const iv = randomBytes(12),
    c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(header);
  const ciphertext = Buffer.concat([c.update(JSON.stringify(m), 'utf8'), c.final()]);
  return Buffer.concat([header, iv, c.getAuthTag(), ciphertext]);
}
function readPacket(file: string, expected: string) {
  const bytes = readFileSync(file);
  if (sha256(bytes) !== expected || bytes.length < 36) throw Error('PACKAGE_MISMATCH');
  return bytes;
}
function openPacket(bytes: Buffer, key: Buffer, header: Buffer): unknown {
  if (!bytes.subarray(0, 8).equals(header)) throw Error('PACKAGE_MISMATCH');
  const c = createDecipheriv('aes-256-gcm', key, bytes.subarray(8, 20));
  c.setAAD(header);
  c.setAuthTag(bytes.subarray(20, 36));
  const data = c.update(bytes.subarray(36));
  let tail: Buffer;
  try {
    tail = c.final();
  } catch {
    // A mismatched key and a damaged packet require the same recovery steps.
    // Don't translate unrelated filesystem, migration or validation failures.
    throw Error('PACKAGE_MISMATCH');
  }
  return JSON.parse(Buffer.concat([data, tail]).toString('utf8'));
}
function decrypt(file: string, key: Buffer, expected: string, base?: Base): Manifest {
  const m = expand(openPacket(readPacket(file, expected), key, magic) as Wire, key, base);
  if (
    m.schema !== schema ||
    !m.id ||
    !m.origin ||
    !m.device ||
    sha256(Buffer.from(m.source, 'base64')) !== m.sourceHash
  )
    throw Error('INVALID_MANIFEST');
  validateSource(Buffer.from(m.source, 'base64'));
  return m;
}
export type Send = Scope & {
  floorDir?: string;
  base?: Base;
  dbPath: string;
  blobRoot: string;
  device: string;
  sourceZip: string;
  approvedSourceHash: string;
  output: string;
  key: Buffer;
};
export function handoff(o: Send) {
  return publish(o, true);
}
// A copy is a separate snapshot. Never silently downgrade a handoff to a copy.
export function snapshotCopy(o: Send) {
  return publish(o, false);
}
async function publish(o: Send, freeze: boolean) {
  if (!existsSync(o.dbPath) || !existsSync(o.blobRoot) || !o.device || existsSync(o.output))
    throw Error('INVALID_PATH');
  const source = readFileSync(o.sourceZip);
  validateSource(source);
  if (sha256(source) !== o.approvedSourceHash || source.readUInt32LE(0) !== 0x04034b50)
    throw Error('UNAPPROVED_SOURCE');
  const db = new DatabaseSync(o.dbPath),
    id = randomUUID(),
    temp = o.output + '.' + id + '.partial';
  let commit = false;
  try {
    db.exec('PRAGMA foreign_keys=ON;PRAGMA synchronous=FULL;BEGIN IMMEDIATE');
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='transferred'").get())
      throw Error('HANDOFF_READ_ONLY');
    validate(db, o);
    const prev = db.prepare("SELECT 1 FROM sqlite_master WHERE name='lineage'").get()
      ? db.prepare('SELECT * FROM lineage').get()
      : undefined;
    if (prev && (prev.owner !== o.owner || prev.project !== o.project))
      throw Error('PROJECT_MISMATCH');
    const data = readData(db);
    for (const event of data.outbox)
      if (event.payload !== null) throw Error('UNREVIEWED_OUTBOX_PAYLOAD');
    const store = new BlobStore(o.blobRoot),
      blobs: Record<string, string> = {};
    for (const row of data.blob_objects) {
      const path = physical(row, o);
      const bytes = await store.readVerified(path, String(row.content_hash));
      if (!safeContext(bytes.toString('utf8'))) throw Error('UNSAFE_CONTEXT');
      blobs[String(row.content_hash)] = bytes.toString('base64');
    }
    const origin = prev ? String(prev.origin) : randomUUID();
    const manifest: Manifest = {
      id,
      origin,
      parent: prev ? String(prev.id) : null,
      parentDigest: prev?.digest ? String(prev.digest) : undefined,
      owner: o.owner,
      project: o.project,
      device: o.device,
      created: new Date().toISOString(),
      schema,
      sourceHash: o.approvedSourceHash,
      source: source.toString('base64'),
      data,
      blobs,
    };
    let wire: Wire = manifest;
    if (o.base) {
      if (!prev || !prev.digest || prev.digest !== o.base.digest) throw Error('BASE_MISMATCH');
      const ancestor = decrypt(o.base.file, o.key, o.base.digest);
      wire = compact(manifest, ancestor, o.base.digest);
    }
    const packet = encrypt(wire, o.key);
    const digest = sha256(packet);
    durable(temp, packet);
    syncDirectory(temp);
    const check = decrypt(temp, o.key, digest, o.base);
    const verifyDb = new DatabaseSync(':memory:');
    try {
      verifyDb.exec('PRAGMA foreign_keys=ON');
      runMigrations(verifyDb);
      verifyDb.exec('BEGIN;PRAGMA defer_foreign_keys=ON');
      insertRows(verifyDb, check);
      verifyDb.exec('COMMIT');
    } finally {
      verifyDb.close();
    }
    if (o.floorDir) inspectDirectory(check, o.floorDir, o.key, !!prev);
    if (freeze) lock(db, id, digest);
    db.exec('COMMIT');
    commit = true;
    linkSync(temp, o.output);
    syncDirectory(o.output);
    rmSync(temp);
    if (o.floorDir) publishFloor(check, o.floorDir, o.key);
    return {
      id,
      origin,
      digest,
      parent: check.parent,
      records: data.nodes.length,
      blobs: Object.keys(blobs).length,
      reusedBlobs: Object.keys(blobs).length - Object.keys(wire.blobs).length,
      reusedRows: tables.reduce(
        (n, t) => n + wire.data[t].filter((row) => typeof row === 'number').length,
        0,
      ),
      bytes: packet.length,
    };
  } catch (e) {
    if (commit) throw Error(freeze ? 'HANDOFF_COMMITTED_USE_RECOVER' : 'COPY_PUBLISH_FAILED');
    if (!commit) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      rmSync(temp, { force: true });
    }
    throw e;
  } finally {
    db.close();
  }
}
export type Receive = Scope & {
  floor?: Base;
  floorDir?: string;
  base?: Base;
  file: string;
  destination: string;
  key: Buffer;
  digest: string;
  origin: string;
  parent: string | null;
};
export async function receive(o: Receive) {
  if (existsSync(o.destination)) throw Error('DESTINATION_EXISTS');
  const m = decrypt(o.file, o.key, o.digest, o.base);
  if (
    m.owner !== o.owner ||
    m.project !== o.project ||
    m.origin !== o.origin ||
    m.parent !== o.parent
  )
    throw Error('LINEAGE_MISMATCH');
  if (o.floor) checkFloor(m, readFloor(o.floor, o.key));
  if (o.floorDir) inspectDirectory(m, o.floorDir, o.key, true);
  const dir = mkdtempSync(join(dirname(o.destination), '.hetu-stage-'));
  try {
    const root = join(dir, 'blobs');
    mkdirSync(root, { mode: 0o700 });
    const db = new DatabaseSync(join(dir, 'memory.sqlite'));
    try {
      db.exec('PRAGMA foreign_keys=ON;PRAGMA synchronous=FULL');
      runMigrations(db);
      db.exec('BEGIN IMMEDIATE;PRAGMA defer_foreign_keys=ON');
      insertRows(db, m);
      const store = new BlobStore(root);
      for (const row of m.data.blob_objects) {
        const path = physical(row, o),
          hash = String(row.content_hash),
          bytes = Buffer.from(m.blobs[hash], 'base64');
        if (sha256(bytes) !== hash) throw Error('INVALID_BLOB');
        if (!safeContext(bytes.toString('utf8'))) throw Error('UNSAFE_CONTEXT');
        await store.writeAtomic(path, bytes);
        await store.readVerified(path, hash);
      }
      for (const n of m.data.nodes)
        if (
          n.version_state === 'CURRENT' &&
          !db.prepare('SELECT 1 FROM unavailable WHERE revision_id=?').get(n.revision_id)
        ) {
          if (n.content_state === 'FULL')
            indexText(
              db,
              String(n.revision_id),
              Buffer.from(m.blobs[String(n.content_hash)], 'base64').toString('utf8'),
            );
          else if (n.stub_summary) indexText(db, String(n.revision_id), String(n.stub_summary));
        }
      db.exec(
        'CREATE TABLE lineage(id TEXT PRIMARY KEY,origin TEXT NOT NULL,owner TEXT NOT NULL,project TEXT NOT NULL,digest TEXT NOT NULL)',
      );
      db.prepare('INSERT INTO lineage VALUES(?,?,?,?,?)').run(
        m.id,
        m.origin,
        m.owner,
        m.project,
        o.digest,
      );
      db.exec('COMMIT');
    } finally {
      db.close();
    }
    durable(join(dir, 'source.zip'), Buffer.from(m.source, 'base64'));
    if (existsSync(o.destination)) throw Error('DESTINATION_EXISTS');
    if (o.floorDir) inspectDirectory(m, o.floorDir, o.key, true);
    renameSync(dir, o.destination);
    return { id: m.id, origin: m.origin, records: m.data.nodes.length };
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

// A process can exit between the SQLite commit and publishing the hard link.
export function recoverHandoff(
  dbPath: string,
  output: string,
  key: Buffer,
  base?: Base,
  floorDir?: string,
) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare('SELECT id,digest FROM transferred').get();
    if (!row || !/^[-a-f0-9]{36}$/.test(String(row.id))) throw Error('NO_HANDOFF');
    const temp = output + '.' + row.id + '.partial',
      published = existsSync(output);
    const packet = decrypt(published ? output : temp, key, String(row.digest), base);
    if (packet.id !== row.id) throw Error('PACKAGE_MISMATCH');
    if (!published) {
      linkSync(temp, output);
      syncDirectory(output);
      rmSync(temp);
    }
    if (floorDir) publishFloor(packet, floorDir, key);
    return { id: packet.id, origin: packet.origin, digest: row.digest, parent: packet.parent };
  } finally {
    db.close();
  }
}
// The administrator pins the digest separately. Distinct authenticated headers
// prevent a deletion-only packet from being restored as a project.
export function exportFloor(
  o: Scope & { file: string; digest: string; key: Buffer; output: string; base?: Base },
) {
  const m = decrypt(o.file, o.key, o.digest, o.base);
  if (m.owner !== o.owner || m.project !== o.project) throw Error('LINEAGE_MISMATCH');
  const packet = encodeFloor(m, o.key);
  durable(o.output, packet);
  syncDirectory(o.output);
  return { origin: m.origin, source: m.id, digest: sha256(packet), bytes: packet.length };
}
// A deletion constraint is scoped to one project and lineage. Include the
// revision and content identity even when emitting a compact offline floor.
function constraints(m: Manifest): Floor {
  const { owner, project, origin, data } = m;
  const hidden = new Set(data.forgotten_nodes.map((r) => r.node_id));
  const invalid = new Set(data.invalidated.map((r) => r.revision_id));
  const identity = ({ node_id, revision_id, content_hash }: Row) => ({
    node_id,
    revision_id,
    content_hash,
  });
  return {
    owner,
    project,
    origin,
    data: {
      purge_ledger: data.purge_ledger.map(({ node_id, content_hash }) => ({
        node_id,
        content_hash,
      })),
      forgotten_nodes: data.nodes.filter((r) => hidden.has(r.node_id)).map(identity),
      invalidated: data.nodes.filter((r) => invalid.has(r.revision_id)).map(identity),
      blocked_content: data.blocked_content.map(({ hash }) => ({ hash })),
      session_sources: data.session_sources
        .filter((r) => r.suppressed === 1)
        .map(({ id, hash }) => ({ id, hash, suppressed: 1 })),
    },
  };
}
function encodeFloor(m: Manifest, key: Buffer) {
  return encrypt(constraints(m), key, floorMagic);
}
// A trusted directory is dedicated to one lineage. Keep every observed constraint.
function inspectDirectory(m: Manifest, dir: string, key: Buffer, required: boolean) {
  if (!lstatSync(dir).isDirectory()) throw Error('INVALID_FLOOR_DIRECTORY');
  const files = readdirSync(dir).filter((x) => x.toLowerCase().endsWith('.df'));
  if (required && !files.length) throw Error('EMPTY_FLOOR_DIRECTORY');
  for (const name of files) {
    const file = join(dir, name);
    if (!/^[a-f0-9]{64}\.df$/.test(name) || !lstatSync(file).isFile())
      throw Error('INVALID_FLOOR_FILE');
    const bytes = readPacket(file, 'sha256:' + name.slice(0, 64));
    checkFloor(m, openPacket(bytes, key, floorMagic) as Floor);
  }
}
function publishFloor(m: Manifest, dir: string, key: Buffer) {
  inspectDirectory(m, dir, key, false);
  const bytes = encodeFloor(m, key),
    file = join(dir, sha256(bytes).slice(7) + '.df');
  const tmp = file + '.partial';
  durable(tmp, bytes);
  try {
    linkSync(tmp, file);
    syncDirectory(file);
  } finally {
    rmSync(tmp, { force: true });
  }
}
function readFloor(ref: Base, key: Buffer): Floor {
  const bytes = readPacket(ref.file, ref.digest);
  if (bytes.subarray(0, 8).equals(floorMagic)) return openPacket(bytes, key, floorMagic) as Floor;
  return decrypt(ref.file, key, ref.digest);
}
function checkFloor(m: Manifest, floor: Floor) {
  if (m.owner !== floor.owner || m.origin !== floor.origin || m.project !== floor.project)
    throw Error('LINEAGE_MISMATCH');
  const incoming = constraints(m).data;
  const prior = 'nodes' in floor.data ? constraints(floor as Manifest).data : floor.data;
  const pair = (r: Row) => JSON.stringify([r.node_id, r.content_hash]);
  const triple = (r: Row) => JSON.stringify([r.node_id, r.revision_id, r.content_hash]);
  const source = (r: Row) => JSON.stringify([r.id, r.hash]);
  const purged = new Set(incoming.purge_ledger.map(pair));
  const hidden = new Set(incoming.forgotten_nodes.map(triple));
  const invalid = new Set(incoming.invalidated.map(triple));
  const blocked = new Set(incoming.blocked_content.map((r) => r.hash));
  const suppressed = new Set(incoming.session_sources.map(source));
  const stale = () => {
    throw Error('STALE_DELETION_STATE');
  };
  // A legacy ID-only floor cannot attest to the deleted bytes. Require a
  // trusted full package or regenerate its floor, never silently downgrade.
  if (
    prior.purge_ledger.some((r) => !purged.has(pair(r))) ||
    prior.forgotten_nodes.some((r) => !hidden.has(triple(r)) && !purged.has(pair(r))) ||
    prior.invalidated.some((r) => !invalid.has(triple(r)) && !purged.has(pair(r))) ||
    prior.blocked_content.some((r) => !blocked.has(r.hash)) ||
    prior.session_sources.some((r) => !suppressed.has(source(r)))
  )
    stale();
  const denied = new Set([
    ...blocked,
    ...incoming.forgotten_nodes.map((r) => r.content_hash),
    ...incoming.invalidated.map((r) => r.content_hash),
    ...incoming.purge_ledger.map((r) => r.content_hash),
  ]);
  const withdrawn = new Set(incoming.session_sources.map((r) => r.hash));
  if (m.data.session_sources.some((r) => r.suppressed !== 1 && withdrawn.has(r.hash))) stale();
  for (const r of m.data.nodes) {
    if (r.version_state !== 'CURRENT' || hidden.has(triple(r)) || invalid.has(triple(r))) continue;
    if (
      denied.has(r.content_hash) ||
      (r.stub_summary && denied.has(sha256(String(r.stub_summary))))
    )
      stale();
    const bytes = m.blobs[String(r.content_hash)];
    if (
      bytes &&
      denied.has(
        sha256(
          Buffer.from(bytes, 'base64').toString('utf8').normalize('NFC').replace(/\r\n?/g, '\n'),
        ),
      )
    )
      stale();
  }
}
type Merge = Scope & {
  resolution?: Base & { left: string; right: string };
  base: Base;
  left: Base;
  right: Base;
  key: Buffer;
  origin: string;
  device: string;
  output: string;
  floor?: Base;
  floorDir?: string;
};
const appendTables = new Set([
  'nodes',
  'blob_refs',
  'blob_objects',
  'sensitivity_overlay',
  'outbox',
]);
// Only rebase independent new memories. Never guess the ordering of edits,
// task journals, elections, session cursors, visibility changes or deletes.
function additions(base: Manifest, side: Manifest) {
  const extra = {} as Data;
  for (const t of tables) {
    const rows = new Map(side.data[t].map((row) => [JSON.stringify(row), row]));
    for (const r of base.data[t]) if (!rows.delete(JSON.stringify(r))) return null;
    if (rows.size && !appendTables.has(t)) return null;
    extra[t] = [...rows.values()];
  }
  const ids = new Set(extra.nodes.map((n) => n.node_id));
  if (
    base.data.nodes.some((n) => ids.has(n.node_id)) ||
    ids.size !== extra.nodes.length ||
    extra.nodes.some(
      (n) =>
        n.content_state !== 'FULL' ||
        n.version_state !== 'CURRENT' ||
        n.revision_sequence !== 1 ||
        JSON.parse(String(n.provenance)).source_refs?.length,
    ) ||
    extra.sensitivity_overlay.some((r) => !ids.has(r.node_id)) ||
    extra.blob_refs.some((r) => !ids.has(r.node_id)) ||
    extra.outbox.some((r) => !ids.has(r.entity_id) || r.kind !== 'index')
  )
    return null;
  return extra;
}

// For concurrent forget operations the only permissible changes are tombstones,
// their recovery rows and monotonic invalidations. Never infer an unforget.
function unionForgets(base: Manifest, left: Manifest, right: Manifest): Data {
  const data = structuredClone(base.data);
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const fail = () => {
    throw Error('HISTORY_CONFLICT');
  };
  const originals = new Map(base.data.nodes.map((n) => [n.revision_id, n]));
  const merged = new Map(data.nodes.map((n) => [n.revision_id, n]));
  for (const side of [left, right]) {
    for (const t of tables) {
      if (t === 'nodes') continue;
      if (t !== 'forgotten_nodes' && t !== 'invalidated') {
        if (t === 'outbox') {
          const hidden = new Set(side.data.forgotten_nodes.map((n) => n.node_id));
          const remaining = new Set(side.data.outbox.map((r) => JSON.stringify(r)));
          for (const row of base.data.outbox)
            if (
              !remaining.delete(JSON.stringify(row)) &&
              (row.kind !== 'index' || !hidden.has(row.entity_id))
            )
              fail();
          if (remaining.size) fail();
          const pending = new Set(side.data.outbox.map((r) => JSON.stringify(r)));
          data.outbox = data.outbox.filter((r) => pending.has(JSON.stringify(r)));
          continue;
        }
        if (!same(side.data[t], base.data[t])) fail();
        continue;
      }
      const rows = new Map(side.data[t].map((n) => [n.revision_id, n]));
      const union = new Map(data[t].map((n) => [n.revision_id, n]));
      for (const old of base.data[t]) if (!same(rows.get(old.revision_id), old)) fail();
      for (const [id, row] of rows) {
        if (union.has(id) && !same(union.get(id), row)) fail();
        if (!union.has(id)) data[t].push(row);
      }
    }
    if (side.data.nodes.length !== originals.size) fail();
    const hidden = new Map(side.data.forgotten_nodes.map((n) => [n.revision_id, n]));
    for (const n of side.data.nodes) {
      const id = n.revision_id,
        old = originals.get(id),
        marker = hidden.get(id);
      if (same(n, old)) continue;
      if (
        !old ||
        !marker ||
        marker.node_id !== old.node_id ||
        marker.previous !== old.content_state ||
        !same(n, {
          ...old,
          content_state: 'TOMBSTONE',
          minimized_blob_ref: null,
          minimized_blob_hash: null,
        })
      )
        fail();
      Object.assign(merged.get(id)!, n);
    }
  }
  return data;
}

export function mergeBranches(o: Merge) {
  if (!o.device || existsSync(o.output)) throw Error('INVALID_PATH');
  const base = decrypt(o.base.file, o.key, o.base.digest);
  const left = decrypt(o.left.file, o.key, o.left.digest, o.base);
  const right = decrypt(o.right.file, o.key, o.right.digest, o.base);
  if (
    [left, right, base].some(
      (m) => m.owner !== o.owner || m.project !== o.project || m.origin !== o.origin,
    ) ||
    left.id === right.id ||
    left.device === right.device ||
    [left, right].some((m) => m.parent !== base.id || m.parentDigest !== o.base.digest)
  )
    throw Error('LINEAGE_MISMATCH');
  let source = left.sourceHash === base.sourceHash ? right : left;
  if (
    left.sourceHash !== base.sourceHash &&
    right.sourceHash !== base.sourceHash &&
    left.sourceHash !== right.sourceHash
  ) {
    const decision = o.resolution;
    if (!decision || decision.left !== left.sourceHash || decision.right !== right.sourceHash)
      throw Error('SOURCE_CONFLICT');
    const bytes = readFileSync(decision.file);
    if (
      sha256(bytes) !== decision.digest ||
      bytes.length < 4 ||
      bytes.readUInt32LE(0) !== 0x04034b50
    )
      throw Error('UNAPPROVED_SOURCE');
    source = { ...source, source: bytes.toString('base64'), sourceHash: decision.digest };
  }
  let target = left,
    other = right,
    extra = additions(base, right);
  if (!extra) {
    target = right;
    other = left;
    extra = additions(base, left);
  }
  const data = extra ? structuredClone(target.data) : unionForgets(base, left, right);
  if (extra) {
    const existing = new Set(data.nodes.map((r) => r.node_id));
    const revisions = new Set(data.nodes.map((r) => r.revision_id));
    const denied = new Set(data.blocked_content.map((r) => r.hash));
    const refs = new Set(data.blob_objects.map((r) => r.blob_ref));
    if (
      extra.nodes.some(
        (r) =>
          existing.has(r.node_id) || revisions.has(r.revision_id) || denied.has(r.content_hash),
      ) ||
      extra.blob_objects.some((r) => refs.has(r.blob_ref))
    )
      throw Error('MEMORY_CONFLICT');
    let seq = data.blob_refs.reduce((max, r) => Math.max(max, Number(r.seq)), 0);
    for (const r of extra.blob_refs) r.seq = ++seq;
    for (const t of tables) for (const row of extra[t]) data[t].push(row);
  }
  const blobs: Record<string, string> = {};
  for (const row of data.blob_objects) {
    physical(row, o);
    const hash = String(row.content_hash);
    const value = target.blobs[hash] ?? other.blobs[hash];
    if (typeof value !== 'string' || sha256(Buffer.from(value, 'base64')) !== hash)
      throw Error('INVALID_BLOB');
    blobs[hash] = value;
  }
  const m: Manifest = {
    id: randomUUID(),
    origin: o.origin,
    project: o.project,
    owner: o.owner,
    device: o.device,
    created: new Date().toISOString(),
    schema,
    parent: base.id,
    parentDigest: o.base.digest,
    mergedFrom: [o.left.digest, o.right.digest],
    source: source.source,
    sourceHash: source.sourceHash,
    data,
    blobs,
  };
  validateSource(Buffer.from(m.source, 'base64'));
  checkFloor(m, base);
  checkFloor(m, other);
  checkFloor(m, target);
  if (o.floor) checkFloor(m, readFloor(o.floor, o.key));
  if (o.floorDir) inspectDirectory(m, o.floorDir, o.key, true);
  const db = new DatabaseSync(':memory:');
  try {
    runMigrations(db);
    db.exec('PRAGMA foreign_keys=ON;BEGIN;PRAGMA defer_foreign_keys=ON');
    insertRows(db, m);
    db.exec('COMMIT');
  } catch {
    throw Error('HISTORY_CONFLICT');
  } finally {
    db.close();
  }
  const packet = encrypt(m, o.key),
    digest = sha256(packet);
  const tmp = o.output + '.' + m.id + '.partial';
  durable(tmp, packet);
  try {
    decrypt(tmp, o.key, digest);
    if (o.floorDir) publishFloor(m, o.floorDir, o.key);
    linkSync(tmp, o.output);
    syncDirectory(o.output);
  } finally {
    rmSync(tmp, { force: true });
  }
  return {
    id: m.id,
    origin: m.origin,
    parent: m.parent,
    digest,
    mergedFrom: m.mergedFrom,
    records: data.nodes.length,
  };
}
