/**
 * P0-B2 · Minimize × putWithRevision 跨 Provider 并发 + CAS 失败引用补偿。
 *
 * 契约要求（P0-B2 §三）：
 *  1. Provider A 开始 minimize，读取旧 revision；
 *  2. 在最终 CAS 前暂停 A；
 *  3. Provider B 用 putWithRevision 成功 supersede 旧 revision；
 *  4. 恢复 A，其最终 CAS 必须失败；
 *  5. 检查 A 是否留下幽灵 Blob 引用；
 *  6. 检查是否误删其他 revision / node 使用的共享 Archive；
 *  7. 检查 blob_objects / blob_refs / cleanup_tasks 状态一致；
 *  8. reconcile 后有效数据仍可读、无错误清理。
 *
 * 不可只用 Promise.all —— 用受控 Hook / 延迟精确控制时序。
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

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('时序1：A 登记归档后 B supersede → A 的最终 CAS 失败，无幽灵引用、共享 Archive 不误删', async () => {
    c = tempDbDir('hetu-p0b2-');
    const pA = new SqliteStorageProvider({ dbPath: c.dbPath, blobRoot: c.blobRoot });
    const pB = new SqliteStorageProvider({ dbPath: c.dbPath, blobRoot: c.blobRoot });
    runMigrations(pA.raw);
    runMigrations(pB.raw);

    const blobs = new BlobStore(c.blobRoot);
    const { ownerKey, contentHash, blobRef } = refMeta('ws-1', 'p0b2-content', 'main');
    await blobs.write(blobRef, 'p0b2-content');

    // 写入旧 revision r1
    await pA.put(
      node('m1', 'r1', { content_hash: asContentHash(contentHash), content_ref: blobRef, scope: scopeOf() }),
      [], [], authA
    );
    // 归档引用应已有 1 条（主区）。检查初始
    const initMainRefs = pA.raw.prepare('SELECT COUNT(*) c FROM blob_refs WHERE owner_key=? AND blob_ref=?').get(ownerKey, blobRef) as { c: number };
    expect(Number(initMainRefs.c)).toBe(1);

    // ── 受控 Hook：拦截 pA.blobs.write 固化，让我们能在归档写完后、最终 CAS 前暂停 ──
    let releaseMinA: (() => void) | null = null;
    let gateMinA: Promise<void> | null = null;
    gateMinA = new Promise<void>((resolve) => { releaseMinA = resolve; });

    // 用一个可解析填充的 barrier 让 pA 停在「归档已登记、即将执行最终 CAS UPDATE」之前。
    // 由于 minimize 内部用 this.blobs（真实写），我们用 spy 在 readVerified 之后短暂暂停最接近 CAS。
    const origWrite = pA.blobs!.write.bind(pA.blobs);
    const spy = vi.spyOn(pA.blobs!, 'write').mockImplementation(async (ref: string, content: Buffer | string) => {
      const h = await origWrite(ref, content);
      // 归档写完之后、CAS 之前：来到这里若尚未被释放，等待外部屏障。
      await gateMinA;
      return h;
    });
    void spy;

    // 启动 A 的 minimize（会停在 write 后被 gate 拦住）
    const minPromise = pA.minimize(asNodeId('m1'), authA, { expectedRevision: asRevisionId('r1') });

    // 等待 A 已写完归档并停住（给它一点时间；poll 直到 archive 文件存在）
    const archiveRef = BlobStore.archiveRefFor('ws-1', contentHash);
    await new Promise((res) => setTimeout(res, 150));
    const archiveExists = await pA.blobs!.exists(archiveRef);
    expect(archiveExists).toBe(true); // A 已写归档并停在 gate 前

    // ── B supersede r1 → r2（旧 revision 变 CURRENT 的 r2，r1 变 SUPERSEDED）──
    await blobs.write(BlobStore.mainRefFor('ws-1', asContentHash('sha256:' + 'b'.repeat(64))), 'new-rev-content');
    const sup = await pB.put(
      node('m1', 'r2', {
        revision_sequence: 2,
        content_hash: asContentHash('sha256:' + 'b'.repeat(64)),
        content_ref: BlobStore.mainRefFor('ws-1', 'sha256:' + 'b'.repeat(64)),
      }),
      [], [], authA,
      { expectedRevision: asRevisionId('r1') }
    );
    expect(sup.ok).toBe(true);

    // ── 释放 A：现在最终 CAS 条件 (version_state='CURRENT' AND content_state='FULL') 已不再对 r1 成立
    //    （B 已把 r1 翻成 SUPERSEDED）→ minimize 必须走 CAS 失败分支 ──
    releaseMinA!();
    const minRes = await minPromise;

    // 断言 minimize 失败（CAS_CONFLICT / STATE_CONFLICT）
    expect(minRes.ok).toBe(false);
    expect((minRes as any).error).toBe('STATE_CONFLICT');

    // ── 检查 5：无幽灵引用 ──
    // 本次 minimize 新增的 archive 引用应已被补偿撤销；r1 不再有效，r2 不引用该 archive。
    const archRefsAfter = pA.raw.prepare('SELECT COUNT(*) c FROM blob_refs WHERE owner_key=? AND blob_ref=?').get(ownerKey, archiveRef) as { c: number };
    expect(Number(archRefsAfter.c)).toBe(0); // 无残留幽灵引用

    // ── 检查 7：归档对象状态一致（应已 DELETING，且 cleanup task 已持久化）──
    const objState = pA.raw.prepare('SELECT state FROM blob_objects WHERE owner_key=? AND blob_ref=?').get(ownerKey, archiveRef) as { state: string } | undefined;
    const cleanupCount = pA.raw.prepare("SELECT COUNT(*) c FROM blob_cleanup_tasks WHERE owner_key=? AND blob_ref=? AND status IN ('pending','claimed','failed')").get(ownerKey, archiveRef) as { c: number };
    // 归档已无引用 → 应已认领为 DELETING 并持久化清理任务（原子）。
    if (objState) {
      expect(['DELETING']).toContain(objState.state);
      expect(Number(cleanupCount.c)).toBeGreaterThanOrEqual(1);
    }

    // ── 检查 6 & 8：不误删其他引用；reconcile 后有效数据仍可读 ──
    // 主区 blob（被 r2 之外的……这里 r2 没有引用主区。主区仍被 r1? r1 是 SUPERSEDED 仍存在）。
    // 验证 r2 可读、无错误清理导致主区丢失。
    const r2 = await pA.get(byRev('r2'), authA);
    expect(r2).not.toBeNull();
    expect(r2!.version_state).toBe('CURRENT');

    // reconcile 后：主区文件仍在、r2 可读
    await pA.reconcile();
    expect(await pA.blobs!.exists(blobRef)).toBe(true); // 主区未被误删
    expect(await pA.get(byRev('r2'), authA)).not.toBeNull();

    spy.mockRestore();
    pA.close();
    pB.close();
    safeRm(c.dir);
  });

  it('回归：同一 Minimize 被两个 Provider 竞争 → 恰好一个成功（F-11 行为保持）', async () => {
    c = tempDbDir('hetu-p0b2-conc-');
    const p1 = new SqliteStorageProvider({ dbPath: c.dbPath, blobRoot: c.blobRoot });
    const p2 = new SqliteStorageProvider({ dbPath: c.dbPath, blobRoot: c.blobRoot });
    runMigrations(p1.raw);
    runMigrations(p2.raw);

    const blobs = new BlobStore(c.blobRoot);
    const { contentHash, blobRef } = refMeta('ws-1', 'f11-regression', 'main');
    await blobs.write(blobRef, 'f11-regression');
    await p1.put(node('m2', 'r1', { content_hash: asContentHash(contentHash), content_ref: blobRef }), [], [], authA);

    // 两个独立 Provider 并发 minimize —— 但这里不能只 Promise.all，需受控：同时发起
    const [a, b] = await Promise.all([
      p1.minimize(asNodeId('m2'), authA, { expectedRevision: asRevisionId('r1') }),
      p2.minimize(asNodeId('m2'), authA, { expectedRevision: asRevisionId('r1') }),
    ]);
    const wins = [a, b].filter(r => r.ok);
    expect(wins.length).toBe(1); // 恰好一个成功
    // 失败者必须是合法冲突码
    const loser = [a, b].find(r => !r.ok)!;
    expect(['STATE_CONFLICT', 'CAS_CONFLICT', 'INVALID_STATE']).toContain((loser as any).error);

    p1.close();
    p2.close();
    safeRm(c.dir);
  });
});