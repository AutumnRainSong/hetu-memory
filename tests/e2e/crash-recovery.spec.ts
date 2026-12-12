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
    expect(() => rollbackTo(db, 8)).toThrow('cleanup in progress');
    expect(db.prepare('SELECT max(version) v FROM schema_migrations').get()?.v).toBe(12);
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
