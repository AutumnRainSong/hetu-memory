import { expect, it } from 'vitest';
import { spawnSync, spawn } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStorageProvider } from '../../src/storage/sqlite-provider.ts';
import { BlobStore, ownerKeyFor, sha256 } from '../../src/storage/blob-store.ts';
import { runMigrations } from '../../src/storage/migrate.ts';
import { previewSource, purgeSource } from '../../src/storage/source-purge.ts';
import type { AuthContext } from '../../src/auth/context.ts';

it('standalone workers: distinct audiences, project isolation, revocation and dead-letter recovery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hetu-jobs-'));
  const dbPath = join(dir, 'jobs.db'),
    blobRoot = join(dir, 'blobs'),
    pub = join(dir, 'public.pem');
  mkdirSync(blobRoot);
  const sp = new SqliteStorageProvider({ dbPath, blobRoot });
  try {
    const db = sp.raw;
    runMigrations(db);
    db.exec(
      "INSERT INTO agent_state(agent_id,owner_id) VALUES('a','o');INSERT INTO agent_membership VALUES('a','p'),('a','q')",
    );
    const authContext: AuthContext = {
      agentId: 'a',
      ownerId: 'o',
      projectIds: ['p', 'q'],
      maxSensitivity: 'restricted',
      capabilities: ['memory:write'],
      canReadGlobal: false,
    };
    const principal = () => ({ authContext, jti: 'a1', exp: 4102444800 });
    const keys = generateKeyPairSync('ed25519');
    writeFileSync(pub, keys.publicKey.export({ type: 'spki', format: 'pem' }));
    const launch = (mode: string, arg?: string, aud = 'hetu-digest') => {
      const data = Buffer.from(JSON.stringify({ ...principal(), aud })).toString('base64url');
      const grant =
        data + '.' + sign(null, Buffer.from(data), keys.privateKey).toString('base64url');
      return spawnSync(
        process.execPath,
        ['--experimental-transform-types', 'src/host/worker.ts', mode, ...(arg ? [arg] : [])],
        {
          timeout: 8000,
          encoding: 'utf8',
          env: {
            ...process.env,
            HETU_DB: dbPath,
            HETU_BLOBS: blobRoot,
            HETU_OWNER: 'o',
            HETU_PROJECT: 'p',
            HETU_GRANT: grant,
            HETU_PUBLIC_KEY: pub,
          },
        },
      );
    };
    for (const project of ['p', 'q'])
      await sp.ingestEvent(
        { session: 'one', key: 'k', role: 'user', project, text: 'private text' },
        { quota: 500, ttlSeconds: 600 },
        principal,
      );
    const turn = await sp.ingestEvent(
      { session: 'one', key: 'reply', role: 'assistant', project: 'p', text: 'ephemeral' },
      { quota: 500, ttlSeconds: 600 },
      principal,
    );
    expect(launch('digest', '--once', 'hetu-stdio').status).toBe(1);
    const r = launch('digest', '--once');
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      processed: 1,
      failed: 0,
      stuck: 0,
      pending: 0,
      oldestSeconds: 0,
      alert: 0,
    });
    expect(JSON.parse(launch('digest', '--once').stdout).processed).toBe(0);
    expect(db.prepare('SELECT project_id FROM nodes').all()).toEqual([{ project_id: 'p' }]);
    const admin = () => 'admin';
    const approval = previewSource(db, 'o', 'p', turn.id, admin);
    expect(approval.rebuild).toHaveLength(1);
    purgeSource(db, approval, admin);
    expect(await sp.query({ text: 'private' }, authContext)).toEqual([]);
    expect(JSON.parse(launch('digest', '--once').stdout).processed).toBe(1);
    expect(await sp.query({ text: 'private' }, authContext)).toHaveLength(1);
    expect(await sp.query({ text: 'ephemeral' }, authContext)).toEqual([]);
    db.exec("INSERT INTO token_revocation VALUES('a1',1,4102444800)");
    expect(launch('digest', '--once').status).toBe(1);
    const store = new BlobStore(blobRoot),
      hash = sha256('unreferenced'),
      ref = BlobStore.mainRefFor('o', hash);
    await store.write(ref, 'unreferenced');
    db.prepare(
      "INSERT INTO blob_objects(owner_key,blob_ref,kind,state,content_hash) VALUES(?,?,'main','DELETING',?)",
    ).run(ownerKeyFor('o'), ref, hash);
    const job = db
      .prepare(
        "INSERT INTO blob_cleanup_tasks(owner_key,blob_ref,kind,status,dead_letter_at) VALUES(?,?,'main','failed',unixepoch())",
      )
      .run(ownerKeyFor('o'), ref).lastInsertRowid;
    const listing = launch('dead-letters');
    expect(listing.status).toBe(0);
    expect(JSON.parse(listing.stdout)).toMatchObject([{ job_id: job }]);
    expect(listing.stdout).not.toContain(ref);
    expect(JSON.parse(launch('cleanup', '--once').stdout).dead).toBe(1);
    expect(await store.exists(ref)).toBe(true);
    expect(launch('requeue', String(job)).status).toBe(0);
    expect(launch('requeue', String(job)).status).toBe(2);
    expect(JSON.parse(launch('cleanup', '--once').stdout).removed).toBe(1);
    expect(await store.exists(ref)).toBe(false);
  } finally {
    sp.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 45000);

it('resident cleanup observes a new job after startup and never touches archived content without a job', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hetu-poll-'));
  const dbPath = join(dir, 'db'),
    blobRoot = join(dir, 'blobs');
  mkdirSync(blobRoot);
  const sp = new SqliteStorageProvider({ dbPath, blobRoot });
  const db = sp.raw;
  runMigrations(db);
  const store = new BlobStore(blobRoot);
  const hash = sha256('test'),
    ref = BlobStore.mainRefFor('o', hash),
    archive = BlobStore.archiveRefFor('o', hash);
  await store.write(ref, 'test');
  await store.write(archive, 'test');
  const child = spawn(
    process.execPath,
    ['--experimental-transform-types', 'src/host/worker.ts', 'cleanup'],
    {
      env: { ...process.env, HETU_DB: dbPath, HETU_BLOBS: blobRoot, HETU_POLL_MS: '100' },
      timeout: 12000,
    },
  );
  const exit = new Promise((resolve) => child.once('close', resolve));
  try {
    const { createInterface } = await import('node:readline');
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    expect(JSON.parse((await lines.next()).value).attempted).toBe(0);
    db.prepare(
      "INSERT INTO blob_objects(owner_key,blob_ref,kind,state,content_hash) VALUES(?,?,'main','DELETING',?)",
    ).run(ownerKeyFor('o'), ref, hash);
    db.prepare(
      "INSERT INTO blob_cleanup_tasks(owner_key,blob_ref,kind,status) VALUES(?,?,'main','pending')",
    ).run(ownerKeyFor('o'), ref);
    expect(JSON.parse((await lines.next()).value).removed).toBe(1);
    expect(await store.exists(ref)).toBe(false);
    expect(await store.exists(archive)).toBe(true);
  } finally {
    child.kill('SIGTERM');
    const status = await exit;
    sp.close();
    rmSync(dir, { recursive: true, force: true });
    if (process.platform !== 'win32') expect(status).toBe(0);
  }
}, 20000);
