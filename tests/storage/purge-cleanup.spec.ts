/** A-5 · runCleanup 阶段二：领取任务 → unlink → DELETING→DELETED + 任务 done；失败重试。
 *
 *  物理删除必须在事务外；只有持有 claim_token 的 worker 能推进状态（契约 §4.3）。
 *  真实文件 I/O 用 B 组 BlobStore（unlinkIfExists 为清理 worker 的正式入口）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, stateOf } from './helpers/a-group.ts';
import { runCleanup, PURGE_WORKER, type WorkerLike } from '../../src/storage/blob-lifecycle.ts';
import { BlobStore, ownerKeyFor, sha256 } from '../../src/storage/blob-store.ts';

const OWNER = 'cleanup-owner';
const OK = ownerKeyFor(OWNER);
const CONTENT = 'cleanup-content';
const HASH = sha256(CONTENT);

let db: ReturnType<typeof createDb>;
let root: string;
let blobs: BlobStore;

beforeEach(() => {
  db = createDb();
  root = mkdtempSync(join(tmpdir(), 'hetu-a5-'));
  blobs = new BlobStore(root);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** 造一个「已认领、待物理删除」的对象 + 任务行（claimed_at 为 INTEGER epoch 语义） */
function seedDeleting(ref: string, status = 'claimed', worker = PURGE_WORKER): number {
  db.prepare(
    `INSERT INTO blob_objects(owner_key, blob_ref, kind, state, content_hash)
     VALUES(?,?,'main','DELETING',?)`,
  ).run(OK, ref, HASH);
  return Number(
    db
      .prepare(
        `INSERT INTO blob_cleanup_tasks(owner_key, blob_ref, kind, status, claimed_by, claimed_at)
         VALUES(?,?,'main',?,?, unixepoch('now'))`,
      )
      .run(OK, ref, status, worker).lastInsertRowid,
  );
}

describe('A-5 · runCleanup 阶段二', () => {
  it('认领并删除：物理文件消失 + 对象 DELETED + deleted_at + 任务 done', async () => {
    const ref = BlobStore.mainRefFor(OWNER, HASH);
    await blobs.write(ref, CONTENT);
    seedDeleting(ref);

    const res = await runCleanup(db, blobs, { limit: 10 });
    expect(res.attempted).toBe(1);
    expect(res.removed).toBe(1);
    expect(res.failed).toEqual([]);

    expect(existsSync(join(root, ref))).toBe(false); // 真的删了
    expect(stateOf(db, OK, ref)).toBe('DELETED');
    const obj = db
      .prepare('SELECT deleted_at FROM blob_objects WHERE owner_key=? AND blob_ref=?')
      .get(OK, ref) as { deleted_at: string | null };
    expect(obj.deleted_at).toBeTruthy();
    const t = db
      .prepare('SELECT status, last_error FROM blob_cleanup_tasks WHERE blob_ref=?')
      .get(ref) as { status: string; last_error: string | null };
    expect(t.status).toBe('done');
    expect(t.last_error).toBeNull();
  });

  it('文件已不存在（ENOENT → absent）也视为删除成功', async () => {
    const ref = BlobStore.mainRefFor(OWNER, HASH); // 未写盘
    seedDeleting(ref);
    const res = await runCleanup(db, blobs, { limit: 10 });
    expect(res.removed).toBe(1);
    expect(stateOf(db, OK, ref)).toBe('DELETED');
  });

  it('★ unlink 失败 → 任务 failed + retry_count+1 + last_error，对象保持 DELETING', async () => {
    const ref = BlobStore.mainRefFor(OWNER, HASH);
    seedDeleting(ref);
    const failing: WorkerLike = {
      async unlinkIfExists() {
        throw new Error('EACCES: simulated permission failure');
      },
      async remove() {
        throw new Error('EACCES');
      },
    };
    const res = await runCleanup(db, failing, { limit: 10 });
    expect(res.attempted).toBe(1);
    expect(res.removed).toBe(0);
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0].error).toContain('EACCES');

    const t = db
      .prepare('SELECT status, retry_count, last_error FROM blob_cleanup_tasks WHERE blob_ref=?')
      .get(ref) as { status: string; retry_count: number; last_error: string };
    expect(t.status).toBe('failed');
    expect(Number(t.retry_count)).toBe(1);
    expect(t.last_error).toContain('EACCES');
    expect(stateOf(db, OK, ref)).toBe('DELETING'); // 保留待重试
  });

  it('failed 任务可在下一次 runCleanup 重试成功（可重试）', async () => {
    const ref = BlobStore.mainRefFor(OWNER, HASH);
    await blobs.write(ref, CONTENT);
    seedDeleting(ref, 'failed');
    db.prepare('UPDATE blob_cleanup_tasks SET retry_count=1 WHERE blob_ref=?').run(ref);

    const res = await runCleanup(db, blobs, { limit: 10 });
    expect(res.removed).toBe(1);
    expect(stateOf(db, OK, ref)).toBe('DELETED');
    const t = db
      .prepare('SELECT retry_count FROM blob_cleanup_tasks WHERE blob_ref=?')
      .get(ref) as { retry_count: number };
    expect(Number(t.retry_count)).toBe(1); // 成功后不再累加
  });

  it('pending 任务也能被领取执行', async () => {
    const ref = BlobStore.mainRefFor(OWNER, HASH);
    await blobs.write(ref, CONTENT);
    seedDeleting(ref, 'pending');
    const res = await runCleanup(db, blobs, { limit: 10 });
    expect(res.attempted).toBe(1);
    expect(res.removed).toBe(1);
  });

  it('其他 worker 的 claimed 任务不被抢占（未超 5 分钟）', async () => {
    const ref = BlobStore.mainRefFor(OWNER, HASH);
    await blobs.write(ref, CONTENT);
    seedDeleting(ref, 'claimed', 'someone-else');
    const res = await runCleanup(db, blobs, { limit: 10 });
    expect(res.attempted).toBe(0);
    expect(existsSync(join(root, ref))).toBe(true);
    expect(stateOf(db, OK, ref)).toBe('DELETING');
  });

  it('claimed 超 5 分钟 → 崩溃恢复时被接管', async () => {
    const ref = BlobStore.mainRefFor(OWNER, HASH);
    await blobs.write(ref, CONTENT);
    seedDeleting(ref, 'claimed', 'crashed-worker');
    db.prepare(
      `UPDATE blob_cleanup_tasks SET claimed_at=unixepoch('now')-600 WHERE blob_ref=?`,
    ).run(ref);
    const res = await runCleanup(db, blobs, { limit: 10 });
    expect(res.attempted).toBe(1);
    expect(res.removed).toBe(1);
  });

  it('claim_token 防越权：非本次 token 无法改写终态（changes===0）', async () => {
    const ref = BlobStore.mainRefFor(OWNER, HASH);
    await blobs.write(ref, CONTENT);
    const seq = seedDeleting(ref);
    await runCleanup(db, blobs, { limit: 10 });
    const upd = db
      .prepare(`UPDATE blob_cleanup_tasks SET status='done' WHERE seq=? AND claim_token=?`)
      .run(seq, 'WRONG-TOKEN');
    expect(Number(upd.changes)).toBe(0);
  });

  it('limit 生效：一次最多领取 limit 条', async () => {
    for (let i = 0; i < 4; i++) {
      const h = sha256('bulk-' + i);
      const ref = BlobStore.mainRefFor(OWNER, h);
      await blobs.write(ref, 'bulk-' + i);
      seedDeleting(ref);
      db.prepare('UPDATE blob_objects SET content_hash=? WHERE blob_ref=?').run(h, ref);
    }
    const res = await runCleanup(db, blobs, { limit: 2 });
    expect(res.attempted).toBe(2);
    expect(res.removed).toBe(2);
  });
});

it.each(['isolating', 'isolated'])('接管 %s 任务时续删已重命名文件', async (phase) => {
  const ref = BlobStore.mainRefFor(OWNER, HASH);
  await blobs.write(ref, CONTENT);
  const seq = seedDeleting(ref);
  db.prepare(
    "UPDATE blob_cleanup_tasks SET tombstone_state=?,tombstone_token='stable',claim_token='old',claimed_at=0",
  ).run(phase);
  await blobs.isolateForDelete(ref, seq, 'stable');
  expect((await runCleanup(db, blobs, { worker: 'replacement' })).removed).toBe(1);
  expect(existsSync(join(root, ref + '.del-' + seq + '-stable'))).toBe(false);
  expect(
    db.prepare('SELECT status,tombstone_state,tombstone_token FROM blob_cleanup_tasks').get(),
  ).toMatchObject({ status: 'done', tombstone_state: 'removed', tombstone_token: 'stable' });
});

it('同名 worker 不抢有效租约', async () => {
  const ref = BlobStore.mainRefFor(OWNER, HASH);
  seedDeleting(ref);
  db.exec("UPDATE blob_cleanup_tasks SET claim_token='live'");
  expect((await runCleanup(db, blobs)).attempted).toBe(0);
});

it('隔离后 unlink 失败，换 worker 重试沿用物理身份', async () => {
  const ref = BlobStore.mainRefFor(OWNER, HASH);
  await blobs.write(ref, CONTENT);
  const seq = seedDeleting(ref);
  const broken = {
    remove: blobs.remove.bind(blobs),
    isolateForDelete: blobs.isolateForDelete.bind(blobs),
    async unlinkTombstone(): Promise<never> {
      throw Error('EIO');
    },
  };
  expect((await runCleanup(db, broken)).failed).toHaveLength(1);
  const row = db.prepare('SELECT tombstone_token FROM blob_cleanup_tasks').get() as {
    tombstone_token: string;
  };
  const file = join(root, ref + '.del-' + seq + '-' + row.tombstone_token);
  expect(existsSync(file)).toBe(true);
  db.prepare('UPDATE blob_cleanup_tasks SET next_attempt_at=unixepoch() WHERE seq=?').run(seq);
  expect((await runCleanup(db, blobs, { worker: 'B' })).removed).toBe(1);
  expect(existsSync(file)).toBe(false);
});

import {deadLetters,requeueCleanup} from '../../src/storage/blob-lifecycle.ts';

it('DEL-35/44: durable backoff, capped delay, redacted dead letters and manual recovery',async()=>{
 const ref=BlobStore.mainRefFor(OWNER,HASH);
 await blobs.write(ref,CONTENT);
 const seq=seedDeleting(ref,'pending');
 const fault={remove:blobs.remove.bind(blobs),isolateForDelete:blobs.isolateForDelete.bind(blobs),async unlinkTombstone():Promise<never>{throw Error('EIO: PRIVATE PAYLOAD');}};
 const read=()=>db.prepare("SELECT *,next_attempt_at-unixepoch() delay FROM blob_cleanup_tasks WHERE seq=?").get(seq)!;
 const options={baseSeconds:30,capSeconds:45,maxAttempts:3};
 expect(requeueCleanup(db,seq)).toBe(false);
 for(let i=1;i<=3;i++){
 const first=await runCleanup(db,fault,options);
 expect(first.failed.map(f=>f.error)).toEqual(['EIO']);
 const row=read();
 expect(row.attempt_count).toBe(i);
 expect(row.last_error).toBe('EIO');
 expect(row.job_state).toBe(i===3?'dead_letter':'retry_wait');
 expect((await runCleanup(db,blobs,{worker:'other'})).attempted).toBe(0);
 if(i<3){
 expect(Number(row.delay)).toBeGreaterThanOrEqual((i===1?30:45)-2);
 expect(Number(row.delay)).toBeLessThanOrEqual(i===1?30:45);
 db.prepare("UPDATE blob_cleanup_tasks SET next_attempt_at=unixepoch() WHERE seq=?").run(seq);
 }
 }
 const prior=read();
 expect(deadLetters(db)).toMatchObject([{job_id:seq,last_error:'EIO',attempt_count:3}]);
 expect(JSON.stringify(deadLetters(db))).not.toContain(ref);
 expect(requeueCleanup(db,seq)).toBe(true);
 expect(requeueCleanup(db,seq)).toBe(false);
 expect(read()).toMatchObject({job_state:'pending',tombstone_token:prior.tombstone_token,attempt_count:0,retry_count:3});
 expect((await runCleanup(db,blobs)).removed).toBe(1);
 expect(read()).toMatchObject({job_state:'succeeded',last_error:null});
 expect(read().completed_at).toBeTypeOf('number');
 expect(deadLetters(db)).toEqual([]);
 expect(existsSync(join(root,ref+'.del-'+seq+'-'+prior.tombstone_token))).toBe(false);
});

it('expired final lease enters dead letter; stale worker cannot overwrite requeued result',async()=>{
 const ref=BlobStore.mainRefFor(OWNER,HASH);
 const seq=seedDeleting(ref,'pending');
 const stale:WorkerLike={async remove(){
 db.prepare('UPDATE blob_cleanup_tasks SET claimed_at=0 WHERE seq=?').run(seq);
 expect((await runCleanup(db,blobs)).attempted).toBe(0);
 expect(deadLetters(db)).toMatchObject([{job_id:seq,last_error:'LEASE_EXPIRED'}]);
 expect(requeueCleanup(db,seq)).toBe(true);
 expect((await runCleanup(db,blobs)).removed).toBe(1);
 throw Error('private worker diagnostics');
 }};
 const old=await runCleanup(db,stale,{maxAttempts:1});
 expect(old).toMatchObject({removed:0,failed:[]});
 expect(db.prepare('SELECT job_state FROM blob_cleanup_tasks WHERE seq=?').get(seq)?.job_state).toBe('succeeded');
});

it('an injected failure between terminal writes rolls back the job and permits recovery',async()=>{
 const ref=BlobStore.mainRefFor(OWNER,HASH);
 seedDeleting(ref,'pending');
 db.exec("CREATE TRIGGER break_finish BEFORE UPDATE ON blob_objects WHEN NEW.state='DELETED' BEGIN SELECT RAISE(ABORT,'private'); END");
 expect((await runCleanup(db,blobs)).failed[0].error).toBe('CLEANUP_IO_ERROR');
 expect(db.prepare('SELECT job_state FROM blob_cleanup_tasks').get()?.job_state).toBe('retry_wait');
 expect(stateOf(db,OK,ref)).toBe('DELETING');
 db.exec('DROP TRIGGER break_finish; UPDATE blob_cleanup_tasks SET next_attempt_at=0');
 expect((await runCleanup(db,blobs)).removed).toBe(1);
});
