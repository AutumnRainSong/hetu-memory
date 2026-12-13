import { expect, it, beforeEach, afterEach } from 'vitest';
import { randomBytes } from 'node:crypto';
import { renameSync, mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStorageProvider } from '../../src/storage/sqlite-provider.ts';
import { runMigrations } from '../../src/storage/migrate.ts';
import { sessionCommand } from '../../src/storage/persist.ts';
import { handoff, receive, recoverHandoff, type Send } from '../../src/storage/portable.ts';
import { sha256 } from '../../src/storage/blob-store.ts';
import { TaskBoard } from '../../src/coordination/tasks.ts';
import type { AuthContext } from '../../src/auth/context.ts';
const a: AuthContext = {
  ownerId: 'o',
  agentId: 'a',
  projectIds: ['p'],
  maxSensitivity: 'restricted',
  canReadGlobal: false,
  capabilities: [
    'memory:write',
    'memory:minimize',
    'memory:revive',
    'memory:forget',
    'memory:purge',
  ],
};
const principal = () => ({ authContext: a, jti: 'j', exp: 4102444800 });
let dir: string, sp: SqliteStorageProvider, send: Send;
const provision = (db: SqliteStorageProvider) =>
  db.raw.exec(
    "INSERT INTO agent_state(agent_id,owner_id) VALUES('a','o');INSERT INTO agent_membership VALUES('a','p')",
  );
const board = (db: SqliteStorageProvider) =>
  new TaskBoard(db.raw, 'o', 'p', () => ({ auth: a, grants: ['read', 'create'], instance: 'i' }));
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pm-'));
  const zip = Buffer.from('PK\x03\x04test');
  send = {
    dbPath: join(dir, 'a.db'),
    blobRoot: join(dir, 'blobs'),
    sourceZip: join(dir, 'a.zip'),
    approvedSourceHash: sha256(zip),
    output: join(dir, 'a.pm'),
    key: randomBytes(32),
    device: 'a',
    owner: 'o',
    project: 'p',
  };
  writeFileSync(send.sourceZip, zip);
  sp = new SqliteStorageProvider(send);
  runMigrations(sp.raw);
  provision(sp);
});
afterEach(() => {
  sp.close();
  rmSync(dir, { recursive: true, force: true });
});
const put = (s: string) => sp.persistMemory(sessionCommand('o', 'p', s), principal);
it('offline round trip with graph, archive, hidden source, project history and persistent write lock', async () => {
  const first = await put('可携带的记录');
  const cmd = sessionCommand('o', 'p', 'derived');
  cmd.provenance.source_refs = [first.revisionId];
  cmd.relations = [
    { type: 'link', to: first.nodeId, weight: 1, link_class: 'explicit' },
  ] as typeof cmd.relations;
  await sp.persistMemory(cmd, principal);
  const task = board(sp).create('goal', first.revisionId);
  const arc = await put('archive sample'),
    hidden = await put('hidden sample');
  expect((await sp.minimize(arc.nodeId, a, { expectedRevision: arc.revisionId })).ok).toBe(true);
  expect((await sp.forget(hidden.nodeId, a, { expectedRevision: hidden.revisionId })).ok).toBe(
    true,
  );
  await sp.ingestEvent(
    { session: 's', key: 'k', project: 'p', role: 'user', text: 'digest text' },
    { quota: 300, ttlSeconds: 60 },
    principal,
  );
  await sp.digestNext('p', principal);
  const packet = await handoff(send);
  expect(readFileSync(send.output).includes('可携带的记录')).toBe(false);
  await expect(put('forbidden')).rejects.toThrow('HANDOFF_READ_ONLY');
  const destination = join(dir, 'b');
  const take = { ...send, ...packet, file: send.output, destination, parent: null };
  await receive(take);
  await expect(receive(take)).rejects.toThrow('DESTINATION_EXISTS');
  const b = { dbPath: join(destination, 'memory.sqlite'), blobRoot: join(destination, 'blobs') };
  const target = new SqliteStorageProvider(b);
  try {
    expect(target.raw.prepare('SELECT count(*) n FROM agent_state').get()?.n).toBe(0);
    provision(target);
    expect(board(target).snapshot(task.id).goal).toBe(first.revisionId);
    expect((await target.query({ text: '携带' }, a))[0].revision_id).toBe(first.revisionId);
    expect(target.raw.prepare('SELECT count(*) n FROM edges').get()?.n).toBe(1);
    expect(await target.get({ kind: 'revision', revisionId: hidden.revisionId }, a)).toBeNull();
    expect(await target.digestNext('p', principal)).toBeNull();
    expect((await target.revive(arc.revisionId, a, { expectedRevision: arc.revisionId })).ok).toBe(
      true,
    );
    const later = await target.persistMemory(sessionCommand('o', 'p', 'later'), principal);
    const output = join(dir, 'b.pm');
    const second = await handoff({
      ...send,
      ...b,
      sourceZip: join(destination, 'source.zip'),
      output,
      device: 'b',
    });
    const back = join(dir, 'return');
    await expect(receive({ ...take, destination: back, parent: packet.id })).rejects.toThrow(
      'LINEAGE_MISMATCH',
    );
    await receive({ ...take, ...second, destination: back, file: output, parent: packet.id });
    const c = new SqliteStorageProvider({
      dbPath: join(back, 'memory.sqlite'),
      blobRoot: join(back, 'blobs'),
    });
    try {
      provision(c);
      expect((await c.query({ text: 'later' }, a))[0].revision_id).toBe(later.revisionId);
    } finally {
      c.close();
    }
  } finally {
    target.close();
  }
}, 30_000);
it('rejects stale digest, wrong key and wrong project before creating a target', async () => {
  await put('test');
  const p = await handoff(send),
    destination = join(dir, 'b');
  const take = { ...send, ...p, file: send.output, destination, parent: null };
  await expect(receive({ ...take, key: randomBytes(32) })).rejects.toThrow();
  await expect(receive({ ...take, project: 'other' })).rejects.toThrow('LINEAGE_MISMATCH');
  const data = readFileSync(send.output);
  data[42] ^= 1;
  writeFileSync(send.output, data);
  await expect(receive(take)).rejects.toThrow('PACKAGE_MISMATCH');
  expect(existsSync(destination)).toBe(false);
});
it('fails closed for mixed databases and leaves source writable', async () => {
  sp.raw.exec("INSERT INTO agent_membership VALUES('a','q')");
  await expect(handoff(send)).rejects.toThrow('PROJECT_ISOLATION_REQUIRED');
  expect(existsSync(send.output)).toBe(false);
  await put('ok');
});
it('recovers a committed transfer with a missing output link and does not export purged content', async () => {
  const deleted = await put('deleted text');
  expect(
    (await sp.purge(deleted.nodeId, a, 'user', { expectedRevision: deleted.revisionId })).ok,
  ).toBe(true);
  await sp.reconcile();
  const p = await handoff(send);
  renameSync(send.output, send.output + '.' + p.id + '.partial');
  expect(recoverHandoff(send.dbPath, send.output, send.key).digest).toBe(p.digest);
  expect(recoverHandoff(send.dbPath, send.output, send.key).id).toBe(p.id);
  const destination = join(dir, 'next');
  await receive({ ...send, ...p, file: send.output, destination, parent: null });
  const restored = new SqliteStorageProvider({
    dbPath: join(destination, 'memory.sqlite'),
    blobRoot: join(destination, 'blobs'),
  });
  try {
    provision(restored);
    expect(await restored.query({}, a)).toHaveLength(0);
    expect(restored.raw.prepare('SELECT node_id FROM purge_ledger').get()?.node_id).toBe(
      deleted.nodeId,
    );
    await expect(
      restored.persistMemory(sessionCommand('o', 'p', 'deleted text'), principal),
    ).rejects.toThrow('MARKER_CONFLICT');
  } finally {
    restored.close();
  }
});
it('does not freeze the source on a missing attachment', async () => {
  const n = await put('lost');
  const obj = sp.raw.prepare('SELECT blob_ref,gen FROM blob_objects').get()!;
  const { BlobStore } = await import('../../src/storage/blob-store.ts');
  rmSync(join(send.blobRoot, BlobStore.genRefFor(String(obj.blob_ref), Number(obj.gen))));
  await expect(handoff(send)).rejects.toThrow();
  expect(existsSync(send.output)).toBe(false);
  expect(board(sp).create('still writable', n.revisionId).state).toBe('READY');
});
it('requires an authenticated parent and reuses unchanged rows, attachments and source', async () => {
  const first = await put('original');
  const packet = await handoff(send),
    destination = join(dir, 'b');
  await receive({ ...send, ...packet, file: send.output, destination });
  const b = { dbPath: join(destination, 'memory.sqlite'), blobRoot: join(destination, 'blobs') };
  const target = new SqliteStorageProvider(b);
  try {
    provision(target);
    await target.persistMemory(sessionCommand('o', 'p', 'additional'), principal);
  } finally {
    target.close();
  }
  const base = { file: send.output, digest: packet.digest };
  const next = { ...send, ...b, device: 'b', base, output: join(dir, 'delta.pm') };
  await expect(handoff({ ...next, base: { ...base, digest: 'wrong' } })).rejects.toThrow(
    'BASE_MISMATCH',
  );
  const delta = await handoff(next);
  expect(delta.reusedRows).toBeGreaterThan(0);
  expect(delta.reusedBlobs).toBe(1);
  const take = { ...send, ...delta, file: next.output, destination: join(dir, 'back') };
  await expect(receive(take)).rejects.toThrow('BASE_REQUIRED');
  await expect(receive({ ...take, base: { ...base, file: next.output } })).rejects.toThrow(
    'PACKAGE_MISMATCH',
  );
  expect(existsSync(take.destination)).toBe(false);
  expect(recoverHandoff(b.dbPath, next.output, send.key, base).id).toBe(delta.id);
  await receive({ ...take, base });
  expect(readFileSync(join(take.destination, 'source.zip'))).toEqual(readFileSync(send.sourceZip));
  const c = new SqliteStorageProvider({
    dbPath: join(take.destination, 'memory.sqlite'),
    blobRoot: join(take.destination, 'blobs'),
  });
  try {
    provision(c);
    expect((await c.query({ text: 'original' }, a))[0].revision_id).toBe(first.revisionId);
    expect(await c.query({ text: 'additional' }, a)).toHaveLength(1);
  } finally {
    c.close();
  }
}, 30000);
