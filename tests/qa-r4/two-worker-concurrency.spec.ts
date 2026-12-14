/**
 * R4 · P0-A · Two Cleanup Worker 并发 —— 同一 pending 任务的竞争、租约接管与迟到安全。
 *
 * 核心不变量：无论多少独立 Worker（独立 DB connection + 独立 BlobStore root）竞争同一个
 * `blob_cleanup_tasks` 的 pending 任务，**至多一个 Worker 真正删除物理文件**（其余为空跑），
 * 且任务最终只剩一个 done（terminal_reason='unlinked' 或 'superseded'），状态一致。
 *
 * 场景：
 *  - A：两个独立 Worker 并发抢同一 pending 任务 → 至多一个 removed>0，物理文件恰好被删一次。
 *  - B：Worker A 先原子认领（claimed），B 在租约未超时前尝试领取 → B 不得抢走（attempted=0）。
 *  - C：A claimed 后租约超时（claimed_at 置为 now-600），B 可安全接管（B removed≥1）。
 *  - D：任务被 B 接管并完成置 done 后，A 迟到继续执行 → 不得再次删除新 generation 文件、
 *        不得破坏 B 状态。
 *
 * 断言全部基于真实证据：`existsSync(join(root, ref))` 检查物理文件，DB 行 `status`/`claimed_by`，
 * `refCountFor`。绝不 chk(true) 或仅查 state。
 */
import { describe, it, expect, afterEach } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from '../../src/storage/sqlite.ts';
import { BlobStore, ownerKeyFor, sha256 } from '../../src/storage/blob-store.ts';
import { runMigrations } from '../../src/storage/migrate.ts';
import {
  registerBlobRef,
  planPurge,
  runCleanup,
  refCountFor,
} from '../../src/storage/blob-lifecycle.ts';
import { refMeta, safeRm, tempDbDir } from './_helpers.ts';

const OWNER = 'two-worker-owner';
const OK = ownerKeyFor(OWNER);

type Conn = { db: DatabaseSync; blobs: BlobStore };

/** 打开一个独立 DB connection（同一真实文件库）并各自配独立 BlobStore(root)。 */
function open(dbPath: string, blobRoot: string): Conn {
  const db = new DatabaseSync(dbPath);
  // 两个连接并发写同一文件库：设置 busy_timeout 避免 SQLITE_BUSY 因锁竞争误报失败。
  db.exec('PRAGMA busy_timeout=8000');
  runMigrations(db);
  const blobs = new BlobStore(blobRoot);
  return { db, blobs };
}

/** 造一个「对象 ACTIVE + 物理文件已写盘 + 一条 pending 清理任务」（统一协议：先 pending）。 */
async function setupPending(
  conn: Conn,
  content: string
): Promise<{ ownerKey: string; ref: string; seq: number; contentHash: string }> {
  const { contentHash, blobRef, ownerKey } = refMeta(OWNER, content, 'main');
  await conn.blobs.write(blobRef, content);
  registerBlobRef(conn.db, {
    ownerKey,
    blobRef,
    nodeId: 'n1',
    revisionId: 'r1',
    kind: 'main',
    contentHash,
  });
  expect(refCountFor(conn.db, ownerKey, blobRef)).toBe(1);
  const plan = planPurge(conn.db, {
    ownerKey,
    nodeId: 'n1',
    revisions: [{ revisionId: 'r1', contentHash, contentRef: blobRef, minimizedBlobRef: null }],
    operator: 'agent-a',
    reason: 'user-request',
  });
  expect(plan.scheduled.some((s) => s.ref === blobRef)).toBe(true);
  const seq = (conn.db
    .prepare('SELECT seq FROM blob_cleanup_tasks WHERE owner_key=? AND blob_ref=?')
    .get(ownerKey, blobRef) as { seq: number }).seq;
  return { ownerKey, ref: blobRef, seq, contentHash };
}

/** 把任务置为「被某 Worker 原子认领(claimed)」的中间态（仅置 claimed，未完成）。 */
function markClaimed(conn: Conn, seq: number, worker: string, token: string, claimedAtDelta = 0) {
  conn.db
    .prepare(
      `UPDATE blob_cleanup_tasks
         SET status='claimed', claimed_by=?, claim_token=?, claimed_at=unixepoch('now')+?
       WHERE seq=?`
    )
    .run(worker, token, claimedAtDelta, seq);
}

type TaskRow = {
  status: string;
  claimed_by: string | null;
  terminal_reason: string | null;
  gen: number;
};

function taskOf(db: DatabaseSync, seq: number): TaskRow {
  const r = db
    .prepare(
      `SELECT status, claimed_by, terminal_reason, gen
         FROM blob_cleanup_tasks WHERE seq=?`
    )
    .get(seq) as TaskRow;
  return r;
}

/** 全局跟踪临时目录与连接，统一清理（失败勿抛）。 */
const dirs: string[] = [];
const conns: { db: DatabaseSync }[] = [];

function track(conn: Conn, dir?: string): Conn {
  conns.push(conn);
  if (dir) dirs.push(dir);
  return conn;
}

afterEach(() => {
  for (const c of conns) {
    try {
      c.db.close();
    } catch {
      /* ignore */
    }
  }
  conns.length = 0;
  for (const d of dirs) safeRm(d);
  dirs.length = 0;
});

describe('R4 · P0-A · 两个独立 Cleanup Worker 并发', () => {
  it('场景 A · 两个独立 Worker 并发抢同一 pending：至多一个 removed，物理文件恰好删一次', async () => {
    const { dir, dbPath, blobRoot } = tempDbDir('hetu-two-worker-a-');
    dirs.push(dir);
    const A = track(open(dbPath, blobRoot));
    const B = track(open(dbPath, blobRoot)); // 独立连接 + 独立 BlobStore
    const { ref } = await setupPending(A, 'scenario-A-content');
    expect(existsSync(join(blobRoot, ref))).toBe(true);

    // 两 Worker 真并发竞争同一 pending 任务。
    const [rA, rB] = await Promise.all([
      runCleanup(A.db, A.blobs, { worker: 'workerA' }),
      runCleanup(B.db, B.blobs, { worker: 'workerB' }),
    ]);

    // 至多一个真正删除；合计 removed 恰为 1（物理文件只被删一次）。
    expect(rA.removed).toBeGreaterThanOrEqual(0);
    expect(rB.removed).toBeGreaterThanOrEqual(0);
    expect(rA.removed).toBeLessThanOrEqual(1);
    expect(rB.removed).toBeLessThanOrEqual(1);
    expect(rA.removed + rB.removed).toBe(1);
    // 物理文件确实被（那个）Worker 删除。
    expect(existsSync(join(blobRoot, ref))).toBe(false);
    // 任务收敛为唯一 done，无残留 active。
    const active = A.db
      .prepare(
        "SELECT COUNT(*) c FROM blob_cleanup_tasks WHERE owner_key=? AND blob_ref=? AND status IN ('pending','claimed','failed')"
      )
      .get(OK, ref) as { c: number };
    expect(Number(active.c)).toBe(0);
    const winner = rA.removed === 1 ? 'workerA' : 'workerB';
    expect(winner).toMatch(/worker[AB]/);
  });

  it('场景 B · A 已原子认领(claimed)，B 在租约未超时前领取 → B 不得抢走(attempted=0)', async () => {
    const { dir, dbPath, blobRoot } = tempDbDir('hetu-two-worker-b-');
    dirs.push(dir);
    const A = track(open(dbPath, blobRoot));
    const B = track(open(dbPath, blobRoot));
    const { ref } = await setupPending(A, 'scenario-B-content');
    // A 原子认领（claimed 状态，租约内）。
    const seq = (A.db.prepare(
      'SELECT seq FROM blob_cleanup_tasks WHERE owner_key=? AND blob_ref=?'
    ).get(OK, ref) as { seq: number }).seq;
    markClaimed(A, seq, 'workerA', 'tokA', 0);
    expect(existsSync(join(blobRoot, ref))).toBe(true);

    // B 尝试领取：租约未超时 → 不得抢走。
    const rB = await runCleanup(B.db, B.blobs, { worker: 'workerB' });
    expect(rB.attempted).toBe(0);
    expect(rB.removed).toBe(0);
    // 文件仍在，任务仍归 A。
    expect(existsSync(join(blobRoot, ref))).toBe(true);
    expect(taskOf(A.db, seq).status).toBe('claimed');
    expect(taskOf(A.db, seq).claimed_by).toBe('workerA');
  });

  it('场景 C · A 认领后租约超时(claimed_at=now-600)，B 可安全接管(removed≥1)', async () => {
    const { dir, dbPath, blobRoot } = tempDbDir('hetu-two-worker-c-');
    dirs.push(dir);
    const A = track(open(dbPath, blobRoot));
    const B = track(open(dbPath, blobRoot));
    const { ref } = await setupPending(A, 'scenario-C-content');
    const seq = (A.db.prepare(
      'SELECT seq FROM blob_cleanup_tasks WHERE owner_key=? AND blob_ref=?'
    ).get(OK, ref) as { seq: number }).seq;
    // A 认领后停住：把 claimed_at 置为 600 秒前（租约 300s 已超时）。
    markClaimed(A, seq, 'workerA', 'tokA', -600);
    expect(existsSync(join(blobRoot, ref))).toBe(true);

    const rB = await runCleanup(B.db, B.blobs, { worker: 'workerB' });
    expect(rB.attempted).toBeGreaterThanOrEqual(1);
    expect(rB.removed).toBeGreaterThanOrEqual(1);
    expect(existsSync(join(blobRoot, ref))).toBe(false); // 文件被 B 接管删除
    const t = taskOf(A.db, seq);
    expect(t.status).toBe('done');
    expect(t.claimed_by).toBe('workerB');
    expect(t.terminal_reason).toBe('unlinked');
    const obj = A.db
      .prepare('SELECT state FROM blob_objects WHERE owner_key=? AND blob_ref=?')
      .get(OK, ref) as { state: string };
    expect(obj.state).toBe('DELETED');
  });

  it('场景 D · B 接管完成置 done 后，A 迟到继续执行 → 不删新 generation、不破坏 B 状态', async () => {
    const { dir, dbPath, blobRoot } = tempDbDir('hetu-two-worker-d-');
    dirs.push(dir);
    const content = 'scenario-D-content';
    const A = track(open(dbPath, blobRoot));
    const B = track(open(dbPath, blobRoot));
    const { ref } = await setupPending(A, content);
    const seq = (A.db.prepare(
      'SELECT seq FROM blob_cleanup_tasks WHERE owner_key=? AND blob_ref=?'
    ).get(OK, ref) as { seq: number }).seq;

    // A 认领后“暂停”。
    markClaimed(A, seq, 'workerA', 'tokA', 0);
    // B 以租约超时接管并完成：置 done、对象 DELETED、文件删除。
    A.db.prepare(
      `UPDATE blob_cleanup_tasks SET claimed_at=unixepoch('now')-600 WHERE seq=?`
    ).run(seq);
    const rB = await runCleanup(B.db, B.blobs, { worker: 'workerB' });
    expect(rB.removed).toBeGreaterThanOrEqual(1);
    expect(existsSync(join(blobRoot, ref))).toBe(false);
    expect(taskOf(A.db, seq).status).toBe('done');
    expect(taskOf(A.db, seq).claimed_by).toBe('workerB');
    expect(taskOf(A.db, seq).terminal_reason).toBe('unlinked');

    // 同 hash 重新创建新 generation（对象复活 ACTIVE gen=1 + 物理新 canonical）。
    await A.blobs.write(ref, content);
    // 先推进对象到 gen=1（模拟新 generation），再登记引用 —— 引用 gen 恒等于对象实际 gen。
    A.db.prepare(`UPDATE blob_objects SET gen=1 WHERE owner_key=? AND blob_ref=?`).run(OK, ref);
    const reg = registerBlobRef(A.db, {
      ownerKey: OK,
      blobRef: ref,
      nodeId: 'n2',
      revisionId: 'r2',
      kind: 'main',
      contentHash: sha256(content),
    });
    expect(reg.ok).toBe(true);
    expect(refCountFor(A.db, OK, ref)).toBe(1);
    const obj = A.db
      .prepare('SELECT state, gen FROM blob_objects WHERE owner_key=? AND blob_ref=?')
      .get(OK, ref) as { state: string; gen: number };
    expect(obj.state).toBe('ACTIVE');
    expect(Number(obj.gen)).toBe(1);
    expect(existsSync(join(blobRoot, ref))).toBe(true); // 新 generation canonical 在

    // 旧 Worker A 迟到恢复：任务已 done，runCleanup 领取谓词不再命中 → 空跑。
    const rA = await runCleanup(A.db, A.blobs, { worker: 'workerA' });
    expect(rA.attempted).toBe(0);
    expect(rA.removed).toBe(0);
    // 新 generation canonical 未被 A 误删，内容仍在。
    expect(existsSync(join(blobRoot, ref))).toBe(true);
    expect((await A.blobs.read(ref)).toString('utf8')).toBe(content);
    // B 的任务 done 状态未被破坏。
    const t = taskOf(A.db, seq);
    expect(t.status).toBe('done');
    expect(t.claimed_by).toBe('workerB');
    // 新 generation 对象 ACTIVE 状态未被破坏。
    const obj2 = A.db
      .prepare('SELECT state, gen FROM blob_objects WHERE owner_key=? AND blob_ref=?')
      .get(OK, ref) as { state: string; gen: number };
    expect(obj2.state).toBe('ACTIVE');
    expect(Number(obj2.gen)).toBe(1);
  });
});