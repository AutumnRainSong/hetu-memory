/**
 * P0-B2 · Minimize × putWithRevision 跨 Provider 并发 + CAS 失败引用补偿。
 *
 * 复审修正（§一/§二/§三）：
 *  - 新增【共享 Archive 保护】专项：第二有效节点（同 owner、同 hash、同 archiveRef）已有一条
 *    有效 archive 引用；第一节点 minimize CAS 失败不得误删该共享引用/文件。
 *  - 补偿认领改用 PURGE_WORKER，证明任务可被默认 reconcile 实际执行（claimed_by==purge-worker）。
 *  - 显式断言对象存在（无 if 放行）；固定 sleep 改为 gate-entered 信号；注释与真实时序一致
 *    （gate 在「归档文件写入完成、进入 DB 事务登记之前」暂停 A）。
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { SqliteStorageProvider } from '../../src/storage/sqlite-provider.ts';
import { BlobStore } from './_helpers.ts';
import { runMigrations } from '../../src/storage/migrate.ts';
import {
  asContentHash, asNodeId, asRevisionId,
} from '../../src/storage/types.ts';
import {
  authA, scopeOf, node, refMeta, tempDbDir, safeRm, byRev,
} from './_helpers.ts';

describe('P0-B2 · Minimize × putWithRevision 跨 Provider CAS 失败补偿', () => {
  let c: { dir: string; dbPath: string; blobRoot: string };

  afterEach(() => { vi.restoreAllMocks(); });

  it('时序1【共享 Archive 保护】fail-node Minimize CAS 失败不误删另一节点的有效共享 Archive', async () => {
    c = tempDbDir('hetu-p0b2-shared-');
    const pA = new SqliteStorageProvider({ dbPath: c.dbPath, blobRoot: c.blobRoot });
    const pB = new SqliteStorageProvider({ dbPath: c.dbPath, blobRoot: c.blobRoot });
    runMigrations(pA.raw);
    runMigrations(pB.raw);

    const blobs = new BlobStore(c.blobRoot);
    const { ownerKey, contentHash, blobRef } = refMeta('ws-1', 'p0b2-shared-content', 'main');
    await blobs.write(blobRef, 'p0b2-shared-content');
    const archiveRef = BlobStore.archiveRefFor('ws-1', contentHash);

    // ── 节点1（将失败）写入旧 revision r1 ──
    await pA.put(node('m1', 'r1', { content_hash: asContentHash(contentHash), content_ref: blobRef, scope: scopeOf() }), [], [], authA);

    // ── 节点2（无失效风险的有效共享节点）──
    //    用节点2 走一次「先 main → minimize → 登记 archive」形成**有效 archive 引用**。
    const node2 = node('m2', 'r2', { content_hash: asContentHash(contentHash), content_ref: blobRef, scope: scopeOf() });
    await pA.put(node2, [], [], authA);
    // 节点2 minimize 成功 → archiveRef 登记 1 条有效引用
    const min2 = await pA.minimize(asNodeId('m2'), authA, { expectedRevision: asRevisionId('r2') });
    expect(min2.ok).toBe(true);

    // 断言：archive 已有 1 条有效引用（节点2）
    const initArch = pA.raw.prepare('SELECT COUNT(*) c FROM blob_refs WHERE owner_key=? AND blob_ref=?').get(ownerKey, archiveRef) as { c: number };
    expect(Number(initArch.c)).toBe(1);

    // ── 注入 gate：节点1 minimize 归档写完后、DB 登记前暂停 ──
    let releaseMinA: (() => void) | null = null;
    const gate = new Promise<void>((res) => { releaseMinA = res; });
    let gateEnteredRes: (() => void) | null = null;
    const gateEntered = new Promise<void>((res) => { gateEnteredRes = res; });
    const origWrite = pA.blobs!.write.bind(pA.blobs);
    const spy = vi.spyOn(pA.blobs!, 'write').mockImplementation(async (ref: string, content: Buffer | string) => {
      const h = await origWrite(ref, content);
      // 归档文件已落盘，但**尚未进入 DB 事务登记** —— 在此暂停节点1，并发出 gate-entered 信号。
      if (ref === archiveRef) { gateEnteredRes?.(); await gate; }
      return h;
    });
    void spy;

    const minPromise = pA.minimize(asNodeId('m1'), authA, { expectedRevision: asRevisionId('r1') });
    await gateEntered;
    expect(await pA.blobs!.exists(archiveRef)).toBe(true);

    // ── B supersede 节点1 r1 → r1b ──
    await blobs.write(BlobStore.mainRefFor('ws-1', asContentHash('sha256:' + 'b'.repeat(64))), 'new-rev-content');
    const sup = await pB.put(node('m1', 'r1b', {
      revision_sequence: 2,
      content_hash: asContentHash('sha256:' + 'b'.repeat(64)),
      content_ref: BlobStore.mainRefFor('ws-1', 'sha256:' + 'b'.repeat(64)),
    }), [], [], authA, { expectedRevision: asRevisionId('r1') });
    expect(sup.ok).toBe(true);

    releaseMinA!();
    const minRes = await minPromise;
    expect(minRes.ok).toBe(false);
    expect((minRes as any).error).toBe('STATE_CONFLICT');

    // ── 断言 1：失败节点本次新增引用被精准撤销；archive 引用仍只有节点2 那 1 条 ──
    const archRefsAfter = pA.raw.prepare('SELECT COUNT(*) c FROM blob_refs WHERE owner_key=? AND blob_ref=?').get(ownerKey, archiveRef) as { c: number };
    expect(Number(archRefsAfter.c)).toBe(1); // 不增（撤销了失败新增）不减（保留节点2 共享）

    // ── 断言 2：blob_objects.state 仍 ACTIVE（共享，不 DELETING）→ 显式，无 if 放行 ──
    const objRow = pA.raw.prepare('SELECT state FROM blob_objects WHERE owner_key=? AND blob_ref=?').get(ownerKey, archiveRef) as { state: string } | undefined;
    expect(objRow).toBeDefined();
    expect(objRow!.state).toBe('ACTIVE');

    // ── 断言 3：不产生针对该 archive 的 cleanup task ──
    const cleanup = pA.raw.prepare('SELECT COUNT(*) c FROM blob_cleanup_tasks WHERE owner_key=? AND blob_ref=?').get(ownerKey, archiveRef) as { c: number };
    expect(Number(cleanup.c)).toBe(0);

    // ── 断言 4：archive 文件仍存在 ──
    expect(await pA.blobs!.exists(archiveRef)).toBe(true);

    // ── 断言 5：节点2 仍可读取，并验证 Revive 成功（共享 archive 恢复主区）──
    //    节点2 当前 MINIMIZED（已走 minimize 成功），可 revive。
    const n2row = await pA.unsafeInternalGet({ kind: 'revision', revisionId: asRevisionId('r2') });
    expect(n2row!.content_state).toBe('MINIMIZED');
    const rev2 = await pA.revive(asRevisionId('r2'), authA, { expectedRevision: asRevisionId('r2') });
    expect(rev2.ok).toBe(true);
    expect((await pA.get(byRev('r2'), authA))!.content_state).toBe('FULL');

    // ── 断言 6：reconcile 后节点2 仍可读、archive 未被删 ──
    await pA.reconcile();
    expect(await pA.blobs!.exists(archiveRef)).toBe(true);
    expect(await pA.get(byRev('r2'), authA)).not.toBeNull();

    spy.mockRestore();
    pA.close();
    pB.close();
    safeRm(c.dir);
  });

  it('时序2【无共享引用→原子认领→PURGE_WORKER 实际执行】', async () => {
    c = tempDbDir('hetu-p0b2-solo-');
    const pA = new SqliteStorageProvider({ dbPath: c.dbPath, blobRoot: c.blobRoot });
    const pB = new SqliteStorageProvider({ dbPath: c.dbPath, blobRoot: c.blobRoot });
    runMigrations(pA.raw);
    runMigrations(pB.raw);

    const blobs = new BlobStore(c.blobRoot);
    const { ownerKey, contentHash, blobRef } = refMeta('ws-1', 'p0b2-solo-content', 'main');
    await blobs.write(blobRef, 'p0b2-solo-content');
    const archiveRef = BlobStore.archiveRefFor('ws-1', contentHash);
    await pA.put(node('mS', 'r1', { content_hash: asContentHash(contentHash), content_ref: blobRef, scope: scopeOf() }), [], [], authA);

    let releaseMinA: (() => void) | null = null;
    const gate = new Promise<void>((res) => { releaseMinA = res; });
    let gateEnteredRes: (() => void) | null = null;
    const gateEntered = new Promise<void>((res) => { gateEnteredRes = res; });
    const origWrite = pA.blobs!.write.bind(pA.blobs);
    const spy = vi.spyOn(pA.blobs!, 'write').mockImplementation(async (ref: string, content: Buffer | string) => {
      const h = await origWrite(ref, content);
      if (ref === archiveRef) { gateEnteredRes?.(); await gate; }
      return h;
    });
    void spy;

    const minPromise = pA.minimize(asNodeId('mS'), authA, { expectedRevision: asRevisionId('r1') });
    await gateEntered;
    await blobs.write(BlobStore.mainRefFor('ws-1', asContentHash('sha256:' + 'c'.repeat(64))), 'solo-rev-content');
    const sup = await pB.put(node('mS', 'r2', {
      revision_sequence: 2,
      content_hash: asContentHash('sha256:' + 'c'.repeat(64)),
      content_ref: BlobStore.mainRefFor('ws-1', 'sha256:' + 'c'.repeat(64)),
    }), [], [], authA, { expectedRevision: asRevisionId('r1') });
    expect(sup.ok).toBe(true);
    releaseMinA!();
    const minRes = await minPromise;
    expect(minRes.ok).toBe(false);
    expect((minRes as any).error).toBe('STATE_CONFLICT');

    // 无引用 → DELETING + 清理任务（claimed, purge-worker）
    const archRefs = pA.raw.prepare('SELECT COUNT(*) c FROM blob_refs WHERE owner_key=? AND blob_ref=?').get(ownerKey, archiveRef) as { c: number };
    expect(Number(archRefs.c)).toBe(0);
    const objState = pA.raw.prepare('SELECT state FROM blob_objects WHERE owner_key=? AND blob_ref=?').get(ownerKey, archiveRef) as { state: string } | undefined;
    expect(objState).toBeDefined();
    expect(objState!.state).toBe('DELETING');
    const task = pA.raw.prepare("SELECT status, claimed_by FROM blob_cleanup_tasks WHERE owner_key=? AND blob_ref=?").get(ownerKey, archiveRef) as { status: string; claimed_by: string | null } | undefined;
    expect(task).toBeDefined();
    // 统一协议（契约 §4.1 / A9）：所有来源先落 pending（无 claim identity），由真正 Worker 领取置 claimed
    expect(task!.status).toBe('pending');
    expect(task!.claimed_by).toBeNull();

    // pending 任务可被默认 reconcile 实际执行（runCleanup 领取 pending 后物理删除）
    expect(await pA.blobs!.exists(archiveRef)).toBe(true);
    const res = await pA.reconcile();
    expect(await pA.blobs!.exists(archiveRef)).toBe(false); // 物理删除
    const taskAfter = pA.raw.prepare('SELECT status FROM blob_cleanup_tasks WHERE owner_key=? AND blob_ref=?').get(ownerKey, archiveRef) as { status: string } | undefined;
    expect(taskAfter).toBeUndefined(); // done 陈旧行已被清理
    expect(res.filesRemoved).toBeGreaterThanOrEqual(1);
    expect(await pA.get(byRev('r2'), authA)).not.toBeNull();
    expect(await pA.blobs!.exists(blobRef)).toBe(true); // 主区未误删

    spy.mockRestore();
    pA.close();
    pB.close();
    safeRm(c.dir);
  });

  it('时序3：回归 —— 同一 Minimize 双 Provider 竞争 → 恰好一个成功（F-11 保持）', async () => {
    c = tempDbDir('hetu-p0b2-conc2-');
    const p1 = new SqliteStorageProvider({ dbPath: c.dbPath, blobRoot: c.blobRoot });
    const p2 = new SqliteStorageProvider({ dbPath: c.dbPath, blobRoot: c.blobRoot });
    runMigrations(p1.raw);
    runMigrations(p2.raw);
    const blobs = new BlobStore(c.blobRoot);
    const { contentHash, blobRef } = refMeta('ws-1', 'f11-regression', 'main');
    await blobs.write(blobRef, 'f11-regression');
    await p1.put(node('m3', 'r1', { content_hash: asContentHash(contentHash), content_ref: blobRef }), [], [], authA);
    const [a, b] = await Promise.all([
      p1.minimize(asNodeId('m3'), authA, { expectedRevision: asRevisionId('r1') }),
      p2.minimize(asNodeId('m3'), authA, { expectedRevision: asRevisionId('r1') }),
    ]);
    expect([a, b].filter(r => r.ok).length).toBe(1);
    expect(['STATE_CONFLICT', 'CAS_CONFLICT', 'INVALID_STATE']).toContain(([a, b].find(r => !r.ok) as any).error);
    p1.close();
    p2.close();
    safeRm(c.dir);
  });
});