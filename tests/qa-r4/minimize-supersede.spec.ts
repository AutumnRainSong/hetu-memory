/**
 * F-15 · minimize-supersede —— P0-B2 竞争：两独立 Provider，一个 Minimize、一个 putWithRevision(supersede) 同 revision。
 *
 * 审查要求的风险场景：Minimize 先读到某 FULL 当前 revision，另一个 Provider 通过 putWithRevision
 * 把它 supersede 成历史版本；随后 Minimize 进入最终事务：
 *   1. registerArchiveForMinimize() 为该**旧** revision 登记 archive 引用；
 *   2. 最终 CAS（WHERE version_state='CURRENT' AND content_state='FULL'）因旧 revision 已非 CURRENT 失败；
 *   3. 若直接 COMMIT → 残留一条「不对应有效 MINIMIZED 状态」的虚假 archive 引用（账本不准确 / Blob 泄漏）。
 *
 * P0-B2 修复后必须满足的不变量（任一违反即 FAIL，不跳过）：
 *   A) 最终 CURRENT 唯一，且其 content_state ∈ {FULL(未向 minimizer 交出), MINIMIZED}；
 *   B) 不存在「指向非 MINIMIZED 节点的 archive」blob_refs 行（无虚假引用）；
 *   C) 不存在指向「仍被引用 archive」的 pending/claimed/failed 清理任务（reconcile 不得误删共享归档）；
 *   D) 若 supersede 先赢（旧 revision 未 MINIMIZED），该 archive 不得残留任何 blob_refs 行。
 * 两 Provider 使用独立 DatabaseSync 连接（同 db 文件 + 同 blobRoot），真实跨连接并发。
 */
import { describe, it, expect, afterAll } from 'vitest';
import {
  SqliteStorageProvider,
  BlobStore,
  sha256,
  asContentHash,
  asNodeId,
  asRevisionId,
  runMigrations,
  tempDbDir,
  scopeOf,
  node,
  authA,
  safeRm,
} from './_helpers.ts';

describe('F-15 · minimize-supersede (P0-B2)', () => {
  const ITER = 16;
  const c = tempDbDir('hetu-qa-r4-f15-');

  it(`Minimize × putWithRevision(supersede) 跨连接竞争：无虚假 archive 引用、无误删共享归档（${ITER} 轮）`, { timeout: 60000 }, async () => {
    // 独立断言连接（持续开启）
    const check = new SqliteStorageProvider({ dbPath: c.dbPath, blobRoot: c.blobRoot });
    runMigrations(check.raw);
    const has005 =
      !!check.raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='blob_refs'").get();
    if (!has005) {
      expect.fail('F-15: 005 blob_refs 台账不可用 —— 必测场景前置条件不足，判为失败');
      check.close();
      return;
    }
    const db = check.raw;

    for (let i = 0; i < ITER; i++) {
      const p1 = new SqliteStorageProvider({ dbPath: c.dbPath, blobRoot: c.blobRoot });
      runMigrations(p1.raw);
      const p2 = new SqliteStorageProvider({ dbPath: c.dbPath, blobRoot: c.blobRoot });
      const blobs = new BlobStore(c.blobRoot);

      const nodeId = `m-ms${i}`;
      const oldRev = `r-old${i}`;
      const newRev = `r-new${i}`;
      const content = `minimize-supersede-${i}`;
      const hash = await blobs.write(
        BlobStore.mainRefFor('ws-1', sha256(Buffer.from(content))),
        content
      );
      const seed = await p1.put(
        node(nodeId, oldRev, {
          content_hash: asContentHash(hash),
          content_ref: BlobStore.mainRefFor('ws-1', hash),
          scope: scopeOf(),
        }),
        [],
        [],
        authA
      );
      if (!seed.ok) throw new Error(`[round ${i}] seed put failed`);

      const casOld = { expectedRevision: asRevisionId(oldRev) };
      const [min, sup] = await Promise.all([
        p1.minimize(asNodeId(nodeId), authA, casOld),
        p2.put(
          node(nodeId, newRev, {
            revision_sequence: 2,
            content_hash: asContentHash('sha256:' + 'c'.repeat(64)),
            version_state: 'CURRENT',
            scope: scopeOf(),
          }),
          [],
          [],
          authA,
          casOld
        ),
      ]);
      // 竞态：至少一方生效（minimize 成功 或 supersede 成功），但都允许（不同提交顺序）。
      // 不允许 both 失败 = 状态机损坏。
      if (!min.ok && !sup.ok) {
        throw new Error(`[round ${i}] 双失败：min=${JSON.stringify(min)} sup=${JSON.stringify(sup)}`);
      }

      // A) 唯一 CURRENT
      const current = db
        .prepare("SELECT revision_id FROM nodes WHERE node_id=? AND version_state='CURRENT'")
        .all(nodeId) as { revision_id: string }[];
      expect(current.length).toBe(1);

      // 查找是否存在 archive 引用，及其指向的节点是否 MINIMIZED
      const archiveRefs = db
        .prepare(
          `SELECT b.node_id, b.revision_id, b.blob_ref, n.content_state
             FROM blob_refs b
             LEFT JOIN nodes n ON n.revision_id = b.revision_id
            WHERE b.owner_key=(SELECT owner_key FROM blob_objects b2 WHERE b2.blob_ref=b.blob_ref LIMIT 1)
              AND b.kind='archive'`
        )
        .all() as { node_id: string; revision_id: string; blob_ref: string; content_state: string | null }[];

      for (const ar of archiveRefs) {
        if (ar.node_id !== nodeId) continue; // 只核查本次记忆
        // B) 不得存在指向非 MINIMIZED 节点的 archive 引用（CURRENT/FULL/历史但未 minimized → 虚假引用）
        if (ar.content_state !== 'MINIMIZED') {
          throw new Error(
            `[round ${i}] 虚假 archive 引用：blob_ref=${ar.blob_ref} 指向 content_state=${ar.content_state} ` +
              `(应为 MINIMIZED) → 账本泄漏`
          );
        }
        // C) 该 archive 仍被引用 ⇒ 不得有指向它的 pending/claimed/failed 清理任务
        const orphan = db
          .prepare(
            `SELECT seq FROM blob_cleanup_tasks
              WHERE blob_ref=? AND status IN ('pending','claimed','failed')`
          )
          .all(ar.blob_ref) as { seq: number }[];
        if (orphan.length > 0) {
          throw new Error(
            `[round ${i}] 清理任务指向仍被引用的 archive ${ar.blob_ref}: ${JSON.stringify(orphan)} → reconcile 将误删`
          );
        }
      }
      // D) 若 supersede 先赢（该 archive 不应存在任何 blob_refs 行）：兜底复查本次记忆无多余 archive
      const mine = archiveRefs.filter((a) => a.node_id === nodeId);
      // 至多 1 条 archive 引用（该内容 hash 同 owner 内唯一归档），且若存在必须是 MINIMIZED（已由 B 保证）
      expect(mine.length).toBeLessThanOrEqual(1);

      p1.close();
      p2.close();
    }
    check.close();
  });

  afterAll(() => {
    safeRm(c.dir);
  });
});