import { archive, validateSource } from '../../src/host/source-package.ts';
import { exportFloor } from '../../src/storage/portable.ts';
import { expect, it, beforeEach, afterEach } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
  readdirSync,
  renameSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStorageProvider } from '../../src/storage/sqlite-provider.ts';
import { runMigrations } from '../../src/storage/migrate.ts';
import { sessionCommand } from '../../src/storage/persist.ts';
import {
  mergeBranches,
  handoff,
  receive,
  recoverHandoff,
  type Send,
} from '../../src/storage/portable.ts';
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
  const zip = archive([{name:'app.ts', bytes:Buffer.from('test')}]);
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

async function forkProject(second = false) {
  const old = await put('obsolete');
  const another = second ? await put('other') : old;
  const packet = await handoff(send);
  const base = { file: send.output, digest: packet.digest };
  async function branch(
    device: string,
    action: 'add' | 'purge' | 'hide' | 'other' = 'add',
    changeSource = false,
  ) {
    const destination = join(dir, device);
    await receive({ ...send, ...packet, file: base.file, destination });
    const options = {
      dbPath: join(destination, 'memory.sqlite'),
      blobRoot: join(destination, 'blobs'),
    };
    const target = new SqliteStorageProvider(options);
    try {
      provision(target);
      if (action === 'purge') {
        expect(
          (await target.purge(old.nodeId, a, 'user', { expectedRevision: old.revisionId })).ok,
        ).toBe(true);
        await target.reconcile();
      } else if (action === 'other') {
        expect(
          (await target.forget(another.nodeId, a, { expectedRevision: another.revisionId })).ok,
        ).toBe(true);
      } else if (action === 'hide') {
        expect((await target.forget(old.nodeId, a, { expectedRevision: old.revisionId })).ok).toBe(
          true,
        );
      } else await target.persistMemory(sessionCommand('o', 'p', device), principal);
    } finally {
      target.close();
    }
    const file = destination + '.pm';
    const sourceZip = join(destination, 'source.zip');
    if (changeSource) writeFileSync(sourceZip, archive([{name:'app.ts', bytes:Buffer.from(device)}]));
    const out = await handoff({
      ...send,
      ...options,
      device,
      output: file,
      sourceZip,
      approvedSourceHash: sha256(readFileSync(sourceZip)),
    });
    return { file, digest: out.digest };
  }
  return {
    branch,
    packet,
    merge: {
      ...send,
      base,
      origin: packet.origin,
      device: 'merge',
      output: join(dir, 'merged.pm'),
    },
  };
}
it('unites independent offline memories without reusing branch-local blob sequence numbers', async () => {
  const { branch, merge } = await forkProject();
  const left = await branch('alpha', 'add', true),
    right = await branch('bravo');
  const p = mergeBranches({ ...merge, left, right });
  const destination = join(dir, 'restored');
  expect(p.records).toBe(3);
  await receive({ ...send, ...p, destination, file: merge.output });
  expect(readFileSync(join(destination, 'source.zip'))).toEqual(
    readFileSync(join(dir, 'alpha', 'source.zip')),
  );
  const restored = new SqliteStorageProvider({
    dbPath: join(destination, 'memory.sqlite'),
    blobRoot: join(destination, 'blobs'),
  });
  try {
    provision(restored);
    for (const text of ['obsolete', 'alpha', 'bravo'])
      expect(await restored.query({ text }, a)).toHaveLength(1);
  } finally {
    restored.close();
  }
}, 60000);
it('rejects a stale package with a deletion floor and preserves a purge alongside a new memory', async () => {
  const { branch, packet, merge } = await forkProject();
  const right = await branch('right', 'purge'),
    left = await branch('newrecord');
  const destination = join(dir, 'restored');
  await expect(
    receive({ ...send, ...packet, file: send.output, destination, floor: right }),
  ).rejects.toThrow('STALE_DELETION_STATE');
  expect(existsSync(destination)).toBe(false);
  const p = mergeBranches({ ...merge, left, right, floor: right });
  await receive({ ...send, ...p, destination, file: merge.output, floor: right });
  const restored = new SqliteStorageProvider({
    dbPath: join(destination, 'memory.sqlite'),
    blobRoot: join(destination, 'blobs'),
  });
  try {
    provision(restored);
    expect(await restored.query({ text: 'obsolete' }, a)).toHaveLength(0);
    expect(await restored.query({ text: 'newrecord' }, a)).toHaveLength(1);
    await expect(
      restored.persistMemory(sessionCommand('o', 'p', 'obsolete'), principal),
    ).rejects.toThrow('MARKER_CONFLICT');
  } finally {
    restored.close();
  }
}, 60000);
it('isolates conflicting source snapshots, tampered inputs and competing lifecycle operations', async () => {
  const { branch, merge } = await forkProject();
  const left = await branch('alpha', 'hide', true),
    right = await branch('bravo', 'purge', true);
  expect(() => mergeBranches({ ...merge, left, right })).toThrow('SOURCE_CONFLICT');
  expect(() => mergeBranches({ ...merge, left, right: { ...right, digest: 'bad' } })).toThrow(
    'PACKAGE_MISMATCH',
  );
  const other = await branch('charlie', 'purge');
  expect(() => mergeBranches({ ...merge, left, right: other })).toThrow('HISTORY_CONFLICT');
  expect(existsSync(merge.output)).toBe(false);
}, 60000);
it('propagates encrypted forget markers without carrying the source pack', async () => {
  const { branch, packet } = await forkProject();
  const current = await branch('alpha', 'hide');
  const file = join(dir, 'deletions.df');
  const floor = { file, ...exportFloor({ ...send, ...current, output: file }) };
  expect(floor.bytes).toBeLessThan(readFileSync(current.file).length);
  const destination = join(dir, 'import');
  await expect(
    receive({ ...send, ...packet, file: send.output, destination, floor }),
  ).rejects.toThrow('STALE_DELETION_STATE');
  await expect(receive({ ...send, ...packet, ...floor, destination })).rejects.toThrow(
    'PACKAGE_MISMATCH',
  );
  expect(existsSync(destination)).toBe(false);
  await receive({
    ...send,
    ...current,
    destination,
    parent: packet.id,
    origin: packet.origin,
    floor,
  });
}, 60000);
it('publishes authenticated directory constraints and refuses stale, empty or tampered sets', async () => {
  const floorDir = mkdtempSync(join(dir, 'floor-'));
  send.floorDir = floorDir;
  const { branch, packet } = await forkProject();
  const current = await branch('east', 'hide');
  const destination = join(dir, 'new');
  await expect(receive({ ...send, ...packet, file: send.output, destination })).rejects.toThrow(
    'STALE_DELETION_STATE',
  );
  const opts = { ...send, ...current, destination, parent: packet.id, origin: packet.origin };
  await expect(receive({ ...opts, floorDir: mkdtempSync(join(dir, 'empty-')) })).rejects.toThrow(
    'EMPTY_FLOOR_DIRECTORY',
  );
  await receive(opts);
  const names = readdirSync(floorDir);
  expect(names).toHaveLength(2);
  writeFileSync(join(floorDir, names[0]), 'bad');
  await expect(receive({ ...opts, destination: destination + '2' })).rejects.toThrow(
    'PACKAGE_MISMATCH',
  );
}, 60000);
it('binds an explicit source resolution to both diverging snapshots and the approved replacement', async () => {
  const { branch, merge } = await forkProject();
  const left = await branch('one', 'add', true),
    right = await branch('two', 'add', true);
  const resolution = {
    file: send.sourceZip,
    digest: send.approvedSourceHash,
    left: sha256(readFileSync(join(dir, 'one', 'source.zip'))),
    right: sha256(readFileSync(join(dir, 'two', 'source.zip'))),
  };
  expect(() =>
    mergeBranches({ ...merge, left, right, resolution: { ...resolution, left: 'wrong' } }),
  ).toThrow('SOURCE_CONFLICT');
  const packet = mergeBranches({ ...merge, left, right, resolution });
  const destination = join(dir, 'new');
  await receive({ ...send, ...packet, file: merge.output, destination });
  expect(readFileSync(join(destination, 'source.zip'))).toEqual(readFileSync(send.sourceZip));
}, 60000);
it('preserves both independent offline forget decisions', async () => {
  const { branch, merge } = await forkProject(true);
  const left = await branch('east', 'hide'),
    right = await branch('west', 'other');
  const packet = mergeBranches({ ...merge, left, right });
  const destination = join(dir, 'final');
  await receive({ ...send, ...packet, file: merge.output, destination, floor: left });
  const target = new SqliteStorageProvider({
    dbPath: join(destination, 'memory.sqlite'),
    blobRoot: join(destination, 'blobs'),
  });
  try {
    expect(
      target.raw.prepare("SELECT * FROM nodes WHERE content_state='TOMBSTONE'").all(),
    ).toHaveLength(2);
    expect(target.raw.prepare('SELECT * FROM forgotten_nodes').all()).toHaveLength(2);
  } finally {
    target.close();
  }
}, 60000);

it('rejects a visible copy of withdrawn content, even under a different record ID', async () => {
  const old = await put('withdrawn project note');
  const copy = await put('withdrawn project note');
  expect(copy.nodeId).not.toEqual(old.nodeId);
  sp.raw.prepare('INSERT INTO invalidated VALUES(?)').run(old.revisionId);
  await expect(handoff(send)).rejects.toThrow('STALE_DELETION_STATE');
  expect(existsSync(send.output)).toBe(false);
});
it('rejects live duplicates of hidden content and malformed deletion history', async () => {
  const old = await put('hidden original');
  await put('hidden original');
  expect((await sp.forget(old.nodeId,a,{expectedRevision:old.revisionId})).ok).toBe(true);
  await expect(handoff(send)).rejects.toThrow('STALE_DELETION_STATE');
  sp.raw.exec('DELETE FROM forgotten_nodes');
  await expect(handoff(send)).rejects.toThrow('PROJECT_ISOLATION_REQUIRED');
});
it('requires a matching content block for each purge record', async () => {
  sp.raw.prepare("INSERT INTO purge_ledger(node_id,content_hash,operator,reason_category) VALUES('missing',?,'a','user')").run(sha256('deleted'));
  await expect(handoff(send)).rejects.toThrow('PROJECT_ISOLATION_REQUIRED');
});
it('checks the source directory, entry names and CRC as well as its digest', () => {
  const entry={name:'src/main.ts',bytes:Buffer.from('hello')};
  expect(()=>validateSource(archive([entry]))).not.toThrow();
  for(const name of ['../file.ts','/file.ts','D:/file.ts','src/MAIN.ts']){
    expect(()=>validateSource(archive([entry,{...entry,name}]))).toThrow('INVALID_SOURCE_ZIP');
  }
  const altered=archive([entry]);
  altered[altered.length-22-entry.name.length-5]=0xa0;
  expect(()=>validateSource(altered)).toThrow('INVALID_SOURCE_ZIP');
  expect(()=>validateSource(altered.subarray(0,30))).toThrow('INVALID_SOURCE_ZIP');
});

it('refuses a branch addition with the same bytes as a concurrent withdrawal',async()=>{
  const {branch,merge}=await forkProject();
  const left=await branch('obsolete','add'),right=await branch('removed','hide');
  expect(()=>mergeBranches({...merge,left,right})).toThrow('STALE_DELETION_STATE');
  expect(existsSync(merge.output)).toBe(false);
});
