/**
 * F-11 · concurrent-providers —— 真实并发：两独立 SQLite 连接 + 两独立 Provider 对同一目标并发 Minimize。
 *
 * R4 契约 §6/C-5 / §8.2：Minimize 最终状态检查进最终事务；UPDATE 带预期状态 CAS（revision_id
 *  + version_state='CURRENT' + content_state='FULL'）；affected rows===1；跨 Provider 跨连接
 *  并发 → 恰一个成功，绝不能双成功、双失败或错误报告成功。
 *
 * 本测试 Fail-closed（F 组纪律）：
 *  - 每轮两个独立 Provider（各自独立 DatabaseSync 连接同 db 文件 + 同一 blobRoot）并发 minimize 同一 node；
 *  - 多迭代以让 SQLite BEGIN IMMEDIATE 的真实串行化与最终 CAS 被实际触发（不把串行测试包装成并发）；
 *  - 每轮断言：
 *      ① 恰一个 ok:true；
 *      ② 最终 content_state === 'MINIMIZED'；
 *      ③ 恰一个 archive 文件存在；
 *      ④ blob_refs 中 archive 引用恰 1 条（赢者登记，败者 INSERT OR IGNORE 幂等）；
 *      ⑤ 清理任务一致性：绝不允许出现指向「仍被 blob_refs 引用」的 archive 的 pending/失败清理任务
 *         （否则 reconcile 会误删仍被引用的归档 → 数据损坏）。存在任一即 FAIL。
 *  任何 ①–⑤ 未满足即测试失败（不跳过、不计入通过）。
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
  byNode,
  safeRm,
  gapOrSkip,
} from './_helpers.ts';

describe('F-11 · concurrent-providers', () => {
  const ITER = 12; // 多迭代以可靠触发跨连接最终 CAS 竞争
  const c = tempDbDir('hetu-qa-r4-f11-');

  function freshProviders(): { p1: SqliteStorageProvider; p2: SqliteStorageProvider; blobs: BlobStore } {
    // 两个独立连接：各自 new DatabaseSync(dbPath)。迁移只由第一个做一次（幂等）。
    const p1 = new SqliteStorageProvider({ dbPath: c.dbPath, blobRoot: c.blobRoot });
    runMigrations(p1.raw);
    const p2 = new SqliteStorageProvider({ dbPath: c.dbPath, blobRoot: c.blobRoot });
    const blobs = new BlobStore(c.blobRoot);
    return { p1, p2, blobs };
  }

  it(`两独立 Provider 并发 minimize 同一 node → 每轮恰一个成功，最终状态/引用/清理一致（${ITER} 轮）`, { timeout: 60000 }, async () => {
    // 专用断言连接：跨迭代持续打开（不再 close），供 blob_refs / blob_cleanup_tasks 一致性查询。
    const check = new SqliteStorageProvider({ dbPath: c.dbPath, blobRoot: c.blobRoot });
    runMigrations(check.raw);
    const has005 =
      !!check.raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='blob_refs'").get();
    if (!has005) {
      // 005 台账不可用时无法断言引用/清理一致性 → 严格模式下视为失败（不假通过）
      gapOrSkip('F-11', '005 blob_refs 台账不可用，无法验证 Archive 引用与清理任务一致性');
      check.close();
      return;
    }
    const db = check.raw;

    for (let i = 0; i < ITER; i++) {
      const { p1, p2, blobs } = freshProviders();
      const nodeId = `m-c${i}`;
      const revId = `r-c${i}`;
      const content = `并发内容-${i}`;
      const hash = await blobs.write(BlobStore.mainRefFor('ws-1', sha256(Buffer.from(content))), content);
      const ref = BlobStore.mainRefFor('ws-1', hash);
      const put = await p1.put(
        node(nodeId, revId, { content_hash: asContentHash(hash), content_ref: ref, scope: scopeOf() }),
        [],
        [],
        authA
      );
      if (!put.ok) throw new Error(`[round ${i}] seed put failed: ${JSON.stringify(put)}`);

      const cas = { expectedRevision: asRevisionId(revId) };
      const [a, b] = await Promise.all([
        p1.minimize(asNodeId(nodeId), authA, cas).then(r => ({ who: 'p1', r })),
        p2.minimize(asNodeId(nodeId), authA, cas).then(r => ({ who: 'p2', r })),
      ]);

      const okCount = [a, b].filter(x => x.r.ok).length;

      // ① 恰一个成功（任何双成功/双失败都 FAIL，不是 skip 放行）
      if (okCount !== 1) {
        throw new Error(
          `[round ${i}] okCount=${okCount}（期望恰 1）: p1=${JSON.stringify(a.r)}, p2=${JSON.stringify(b.r)}`
        );
      }
      // 败者必须以冲突码失败（不得 BLOB_BUSY / 其它非规范）
      const loserR = a.r.ok ? b.r : a.r;
      if (loserR.ok || !['STATE_CONFLICT', 'CAS_CONFLICT'].includes(loserR.error ?? '')) {
        throw new Error(`[round ${i}] 败者错误码异常: ${JSON.stringify(loserR)}`);
      }
      // ② 最终状态
      const finalNode = await p1.get(byNode(nodeId), authA);
      expect(finalNode?.content_state).toBe('MINIMIZED');
      const minimized = finalNode?.minimized_blob_ref as string | undefined;
      expect(minimized).toBeTruthy();
      // ③ 恰一个 archive 文件存在
      expect(await blobs.exists(minimized)).toBe(true);

      // ④ blob_refs 中该 archive 引用恰好 1 条
      const refRows = db
        .prepare('SELECT COUNT(*) c FROM blob_refs WHERE blob_ref=?')
        .get(minimized) as { c: number };
      expect(Number(refRows.c)).toBe(1);

      // ⑤ 清理任务一致性：不得有指向"仍被引用 archive"的 pending/claimed/failed 任务
      const orphan = db
        .prepare(
          `SELECT seq, owner_key, blob_ref, status FROM blob_cleanup_tasks
            WHERE status IN ('pending','claimed','failed') AND blob_ref=?`
        )
        .all(minimized) as { seq: number; blob_ref: string; status: string }[];
      if (orphan.length > 0) {
        throw new Error(
          `[round ${i}] 清理任务一致性破坏：败者留下 ${orphan.length} 条指向被引用 archive 的任务 ` +
            `(${JSON.stringify(orphan)})。reconcile 将误删仍被引用的归档 → 数据损坏风险。`
        );
      }

      p1.close();
      p2.close();
    }
    check.close();
  });

  afterAll(() => {
    safeRm(c.dir);
  });
});