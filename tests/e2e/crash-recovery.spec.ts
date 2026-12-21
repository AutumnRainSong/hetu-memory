import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from '../../src/storage/sqlite.ts';
import { runMigrations, rollbackTo } from '../../src/storage/migrate.ts';
import { BlobStore, ownerKeyFor, sha256 } from '../../src/storage/blob-store.ts';
import { runCleanup } from '../../src/storage/blob-lifecycle.ts';

it('真实子进程在 rename 后、isolated 提交前中断，重启更换租约后续删', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hetu-crash-'));
  const path = join(root, 'db');
  const hash = sha256('x'),
    owner = ownerKeyFor('o'),
    ref = BlobStore.mainRefFor('o', hash);
  const store = new BlobStore(root);
  let db = new DatabaseSync(path);
  try {
    runMigrations(db);
    db.prepare(
      "INSERT INTO blob_objects(owner_key,blob_ref,kind,state,content_hash) VALUES(?,?,'main','DELETING',?)",
    ).run(owner, ref, hash);
    db.prepare(
      "INSERT INTO blob_cleanup_tasks(owner_key,blob_ref,kind,status) VALUES(?,?,'main','pending')",
    ).run(owner, ref);
    await store.write(ref, 'x');
    db.close();
    const child = spawnSync(
      process.execPath,
      [
        '--experimental-transform-types',
        '--input-type=module',
        '-e',
        `
 import {DatabaseSync} from './src/storage/sqlite.ts';
 import {BlobStore} from './src/storage/blob-store.ts';
 import {runCleanup} from './src/storage/blob-lifecycle.ts';
 const store=new BlobStore(process.env.TEST_ROOT);
 const isolate=store.isolateForDelete.bind(store);
 store.isolateForDelete=async(...args)=>{
 await isolate(...args);
 process.kill(process.pid,'SIGKILL');
 };
 await runCleanup(new DatabaseSync(process.env.TEST_DB),store);
 `,
      ],
      { env: { ...process.env, TEST_ROOT: root, TEST_DB: path }, timeout: 10000, encoding: 'utf8' },
    );
    db = new DatabaseSync(path);
    expect(child.error).toBeUndefined();
    expect(child.status).not.toBe(0);
    const task = db.prepare('SELECT * FROM blob_cleanup_tasks').get()!;
    expect(task.tombstone_state, child.stderr).toBe('isolating');
    const tomb = join(root, ref + '.del-' + task.seq + '-' + task.tombstone_token);
    expect(existsSync(tomb)).toBe(true);
    expect(() => rollbackTo(db, 8)).toThrow('unresolved cleanup');
    expect(db.prepare('SELECT max(version) v FROM schema_migrations').get()?.v).toBe(20);
    runMigrations(db);
    db.exec('UPDATE blob_cleanup_tasks SET claimed_at=0');
    expect((await runCleanup(db, store, { worker: 'second' })).removed).toBe(1);
    expect(existsSync(tomb)).toBe(false);
    expect((await runCleanup(db, store)).attempted).toBe(0);
  } finally {
    if (db.isOpen) db.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);

it('queues only expired unreferenced main writes, and cleans exactly the abandoned generation', async () => {
  const { reapExpired } = await import('../../src/storage/reap-expired.ts');
  const root = mkdtempSync(join(tmpdir(), 'hetu-abort-'));
  const db = new DatabaseSync(join(root, 'db'));
  try {
    runMigrations(db);
    const store = new BlobStore(root);
    for (const name of ['expired', 'live', 'isolated']) {
      const hash = sha256(name),
        ref = BlobStore.mainRefFor('o', hash);
      db.prepare(
        "INSERT INTO blob_objects(owner_key,blob_ref,kind,state,content_hash,gen,reserve_token,reserve_at,quarantine_reason) VALUES(?,?,'main','WRITING',?,1,?,unixepoch()-?,?)",
      ).run(
        ownerKeyFor('o'),
        ref,
        hash,
        name,
        name === 'live' ? 0 : 601,
        name === 'isolated' ? 'review' : null,
      );
      await store.write(BlobStore.genRefFor(ref, 1), name);
    }
    expect(reapExpired(db)).toBe(1);
    expect(reapExpired(db)).toBe(0);
    expect((await runCleanup(db, store)).failed).toHaveLength(0);
    for (const name of ['expired', 'live', 'isolated']) {
      const ref = BlobStore.mainRefFor('o', sha256(name));
      expect(existsSync(join(root, BlobStore.genRefFor(ref, 1)))).toBe(name !== 'expired');
    }
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('does not consume a different pending cleanup when rolling back a checkpoint', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hetu-abort-scope-'));
  const db = new DatabaseSync(join(root, 'db'));
  try {
    runMigrations(db);
    const store = new BlobStore(root);
    const owner = ownerKeyFor('scope');
    const jobs = [];
    for (const name of ['other', 'checkpoint']) {
      const hash = sha256(name),
        ref = BlobStore.mainRefFor('scope', hash);
      db.prepare(
        "INSERT INTO blob_objects(owner_key,blob_ref,kind,state,content_hash,gen) VALUES(?,?,'main','DELETING',?,1)",
      ).run(owner, ref, hash);
      const seq = Number(
        db
          .prepare(
            "INSERT INTO blob_cleanup_tasks(owner_key,blob_ref,kind,status,gen) VALUES(?,?,'main','pending',1)",
          )
          .run(owner, ref).lastInsertRowid,
      );
      await store.write(BlobStore.genRefFor(ref, 1), name);
      jobs.push({ seq, owner, ref, gen: 1 });
    }
    expect((await runCleanup(db, store, { aborted: { ...jobs[1], gen: 2 } })).attempted).toBe(0);
    expect((await runCleanup(db, store, { aborted: jobs[1] })).removed).toBe(1);
    expect(existsSync(join(root, BlobStore.genRefFor(jobs[0].ref, 1)))).toBe(true);
    expect(db.prepare("SELECT seq FROM blob_cleanup_tasks WHERE status='pending'").all()).toEqual([
      { seq: jobs[0].seq },
    ]);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
