/**
 * P0-A · Cleanup Worker stale unlink 安全性 —— 物理隔离删除协议故障注入。
 *
 * 竞态：旧 Worker A 认领任务 → unlink 前暂停 → 租约过期 → Worker B 接管 → 同 hash 重新创建
 * 新 generation → A 恢复。A 绝不能误删新 generation，也不能破坏 B 的任务状态。
 *
 * 方案（物理隔离）：删除目标用每次 claim 唯一且不可复写的 tombstone 路径 `.del-<seq>-<token>`；
 * 先原子 rename canonical→tombstone，使 canonical 即刻清空（新 generation 只能在 canonical 重建），
 * 再只 unlink 自己的 tombstone。旧 worker 的删除目标永非新 generation 的 canonical 路径。
 * 另加所有权 gate（claim_token + 对象 DELETING）在物理删除前收紧。
 *
 * 本测试不依赖 Provider 的自动 phase2，直接用 blob-lifecycle 原语构造确定性的认领/接管/重建时序。
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from '../../src/storage/sqlite.ts';
import { BlobStore, ownerKeyFor, sha256 } from '../../src/storage/blob-store.ts';
import { runMigrations } from '../../src/storage/migrate.ts';
import {
  registerBlobRef, planPurge, runCleanup, refCountFor,
} from '../../src/storage/blob-lifecycle.ts';

const OWNER = 'ws-1';
const OK = ownerKeyFor(OWNER);
const CONTENT = 'p0a-shared-content';
const HASH = sha256(CONTENT);

type Conn = { db: DatabaseSync; blobs: BlobStore };

function open(dbPath: string, blobRoot: string): Conn {
  const db = new DatabaseSync(dbPath);
  runMigrations(db);
  const blobs = new BlobStore(blobRoot);
  return { db, blobs };
}

async function primeCleanupTask(conn: Conn): Promise<{ seq: number; ref: string }> {
  const { db, blobs } = conn;
  const ref = BlobStore.mainRefFor(OWNER, HASH);
  await blobs.write(ref, CONTENT);
  registerBlobRef(db, { ownerKey: OK, blobRef: ref, nodeId: 'n1', revisionId: 'r1', kind: 'main', contentHash: HASH });
  expect(refCountFor(db, OK, ref)).toBe(1);
  const plan = planPurge(db, {
    ownerKey: OK,
    nodeId: 'n1',
    revisions: [{ revisionId: 'r1', contentHash: HASH, contentRef: ref, minimizedBlobRef: null }],
    operator: 'agent-a',
    reason: 'user-request',
  });
  expect(plan.scheduled.map(s => s.ref)).toContain(ref);
  const seq = (db.prepare('SELECT seq FROM blob_cleanup_tasks WHERE owner_key=? AND blob_ref=?').get(OK, ref) as { seq: number }).seq;
  // planPurge 把任务初始 claim 成 purge-worker；为构造「A 认领后暂停」由测试显式接管。
  return { seq, ref };
}

function resetTaskPending(conn: Conn, seq: number) {
  conn.db.prepare(
    `UPDATE blob_cleanup_tasks SET status='pending', claimed_by=NULL, claim_token=NULL, claimed_at=NULL WHERE seq=?`
  ).run(seq);
}

describe('P0-A · Cleanup Worker stale unlink 安全（隔离删除协议）', () => {
  afterEach(() => { /* per-test rm */ });

  it('A 失去执行权后恢复：不误删新 generation canonical，不破坏 B 的任务状态', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hetu-p0a-stale-'));
    const dbPath = join(dir, 'shared.db');
    const blobRoot = join(dir, 'blobs');
    const A = open(dbPath, blobRoot);   // 旧 Worker A
    const B = open(dbPath, blobRoot);   // Worker B（同一 db 共享）
    const { seq, ref } = await primeCleanupTask(A);

    // ── 阶段 A：旧 Worker A 认领任务（独立连接 B 之外；A 先 claim 并"暂停"──
    //    真实 A 用独立 token 认领；因为任务 pending，A 可领取。
    //    构造 A 已认领但停住：直接把 pending 置为 A 的 claimed（claimed_at 已超时，模拟 A 暂停很久）
    resetTaskPending(A, seq);
    const tokenA = 'tok-stale-A';
    A.db.prepare(
      `UPDATE blob_cleanup_tasks SET status='claimed', claim_token=?, claimed_by='workerA', claimed_at=unixepoch('now')-600 WHERE seq=?`
    ).run(tokenA, seq);
    // canonical 存在
    expect(await A.blobs.exists(ref)).toBe(true);

    // ── 阶段 B：Worker B 通过"独立连接"而非 A 的 worker 接管（A 租约过期 >5min）──
    const resB = await runCleanup(B.db, B.blobs, { worker: 'purge-worker' });
    expect(resB.attempted).toBeGreaterThanOrEqual(1);
    expect(resB.removed).toBeGreaterThanOrEqual(1);
    // B 隔离并删除 canonical
    expect(await B.blobs.exists(ref)).toBe(false);
    const tB = B.db.prepare(`SELECT status, claimed_by FROM blob_cleanup_tasks WHERE seq=?`).get(seq) as { status: string; claimed_by: string };
    expect(tB.status).toBe('done');
    expect(tB.claimed_by).toBe('purge-worker');

    // ── 阶段 C：同 hash 重新创建新 generation（canonical 重建）──
    const newHash = await B.blobs.write(ref, CONTENT);
    expect(newHash).toBe(HASH);
    expect(await B.blobs.exists(ref)).toBe(true);
    expect((await B.blobs.read(ref)).toString('utf8')).toBe(CONTENT);

    // ── 阶段 D：旧 Worker A 恢复，再次清理。──
    //    任务已被 B 置 done，runCleanup 领取谓词只取 pending/failed/超时 claimed → A 空跑，绝不动 canonical。
    const resA = await runCleanup(A.db, A.blobs, { worker: 'workerA' });
    void resA;
    // canonical（新 generation）仍在、内容正确（A 未误删）
    expect(await A.blobs.exists(ref)).toBe(true);
    expect((await A.blobs.read(ref)).toString('utf8')).toBe(CONTENT);

    // ── 阶段 E：reconcile（再跑一次 client cleanup）幂等；无 active 任务残留 ──
    await runCleanup(B.db, B.blobs, { worker: 'purge-worker' });
    const active = B.db.prepare(
      "SELECT COUNT(*) c FROM blob_cleanup_tasks WHERE owner_key=? AND blob_ref=? AND status IN ('pending','claimed','failed')"
    ).get(OK, ref) as { c: number };
    expect(Number(active.c)).toBe(0);
    // 新 generation 合法存在（未被误删）
    expect(await B.blobs.exists(ref)).toBe(true);

    A.db.close(); B.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('多 Worker 竞争唯一任务：至多一个完成，其余空跑，不破坏一致性', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hetu-p0a-multi-'));
    const C = open(join(dir, 'shared.db'), join(dir, 'blobs'));
    const { seq, ref } = await primeCleanupTask(C);
    resetTaskPending(C, seq); // 任一 worker 都可争抢

    const results = await Promise.all(
      ['w0', 'w1', 'w2', 'w3', 'w4'].map((w) => runCleanup(C.db, C.blobs, { worker: w }))
    );
    const removals = results.filter(r => r.removed > 0);
    expect(removals.length).toBeLessThanOrEqual(1); // 至多一个 worker 真正删除
    expect(await C.blobs.exists(ref)).toBe(false);   // 文件已被（那个 worker）删除
    const active = C.db.prepare("SELECT COUNT(*) c FROM blob_cleanup_tasks WHERE seq=? AND status IN ('pending','claimed','failed')").get(seq) as { c: number };
    expect(Number(active.c)).toBe(0);
    C.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('物理 unlink 失败：任务 failed + retry，可 reconcile 重试，不产生幽灵', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hetu-p0a-uf-'));
    const C = open(join(dir, 'shared.db'), join(dir, 'blobs'));
    const { seq, ref } = await primeCleanupTask(C);
    resetTaskPending(C, seq);

    const failingBlobs = {
      isolateForDelete: async () => { throw Object.assign(new Error('EIO sim'), { code: 'EIO' }); },
      unlinkTombstone: async () => 'absent' as const,
    };
    const r1 = await runCleanup(C.db, failingBlobs as never, { worker: 'wf' });
    expect(r1.failed.length).toBeGreaterThanOrEqual(1);
    const t1 = C.db.prepare(`SELECT status, retry_count FROM blob_cleanup_tasks WHERE seq=?`).get(seq) as { status: string; retry_count: number };
    expect(t1.status).toBe('failed');
    expect(t1.retry_count).toBeGreaterThanOrEqual(1);
    expect(await C.blobs.exists(ref)).toBe(true); // canonical 未删（失败保留）

    C.db.prepare("UPDATE blob_cleanup_tasks SET next_attempt_at=unixepoch() WHERE seq=?").run(seq);
    const r2 = await runCleanup(C.db, C.blobs, { worker: 'wf2' });
    expect(r2.removed).toBeGreaterThanOrEqual(1);
    expect(await C.blobs.exists(ref)).toBe(false);
    const t2 = C.db.prepare(`SELECT status FROM blob_cleanup_tasks WHERE seq=?`).get(seq) as { status: string };
    expect(t2.status).toBe('done');
    C.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('其他有效引用仍存在时：claim 拒绝（HAS_REFS），不产生任务、不删文件（共享保护）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hetu-p0a-shared-'));
    const C = open(join(dir, 'shared.db'), join(dir, 'blobs'));
    const ref = BlobStore.mainRefFor(OWNER, HASH);
    await C.blobs.write(ref, CONTENT);
    registerBlobRef(C.db, { ownerKey: OK, blobRef: ref, nodeId: 'n1', revisionId: 'r1', kind: 'main', contentHash: HASH });
    registerBlobRef(C.db, { ownerKey: OK, blobRef: ref, nodeId: 'n2', revisionId: 'r2', kind: 'main', contentHash: HASH });
    expect(refCountFor(C.db, OK, ref)).toBe(2);
    const plan = planPurge(C.db, {
      ownerKey: OK,
      nodeId: 'n1',
      revisions: [{ revisionId: 'r1', contentHash: HASH, contentRef: ref, minimizedBlobRef: null }],
      operator: 'agent-a',
      reason: 'user',
    });
    expect(plan.scheduled).toEqual([]);
    expect(plan.retained.some(r => r.ref === ref && r.refCount === 1)).toBe(true);
    const tasks = C.db.prepare('SELECT COUNT(*) c FROM blob_cleanup_tasks WHERE owner_key=? AND blob_ref=?').get(OK, ref) as { c: number };
    expect(Number(tasks.c)).toBe(0);
    expect(await C.blobs.exists(ref)).toBe(true);
    expect(refCountFor(C.db, OK, ref)).toBe(1);
    C.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
});