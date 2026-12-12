import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStorageProvider } from '../../src/storage/sqlite-provider.ts';
import { BlobStore, ownerKeyFor, sha256 } from '../../src/storage/blob-store.ts';
import { runMigrations } from '../../src/storage/migrate.ts';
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
    const launch = (mode: string, arg: string, aud = 'hetu-digest') => {
      const data = Buffer.from(JSON.stringify({ ...principal(), aud })).toString('base64url');
      const grant =
        data + '.' + sign(null, Buffer.from(data), keys.privateKey).toString('base64url');
      return spawnSync(
        process.execPath,
        ['--experimental-transform-types', 'src/host/worker.ts', mode, arg],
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
    expect(launch('digest', '--once', 'hetu-stdio').status).toBe(1);
    const r = launch('digest', '--once');
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ processed: 1, failed: 0, stuck: 0 });
    expect(JSON.parse(launch('digest', '--once').stdout).processed).toBe(0);
    expect(db.prepare('SELECT project_id FROM nodes').all()).toEqual([{ project_id: 'p' }]);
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
    const listing = launch('dead-letters', '1');
    expect(listing.status).toBe(0);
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
