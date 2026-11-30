/**
 * F-12 · lifecycle-cross —— Minimize/Revive/Supersede/Purge 交叉并发。
 *
 * R4 契约 §6/C-6：Minimize×Supersede、Revive×Purge 等交叉并发必须满足状态机一致：
 * 最终状态由 CAS 单一成功决定，不产生双链尾、不产生孤儿文件、Purge 后不可复活。
 *
 * F 组纪律（P0-B1）：不调用 skipReason / gapOrSkip 放行。业务操作失败一律进入真实断言；
 * 必测场景缺前置条件时直接 expect.fail（判为失败，不得计为通过）。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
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
  byRev,
  safeRm,
} from './_helpers.ts';

describe('F-12 · lifecycle-cross', () => {
  let c: { dir: string; dbPath: string; blobRoot: string };

  beforeAll(() => {
    c = tempDbDir('hetu-qa-r4-f12-');
  });

  it('Minimize × Supersede 并发：最终唯一 CURRENT，无双链尾', async () => {
    const p = new SqliteStorageProvider({ dbPath: c.dbPath, blobRoot: c.blobRoot });
    runMigrations(p.raw);
    const blobs = new BlobStore(c.blobRoot);
    const hash = await blobs.write(
      BlobStore.mainRefFor('ws-1', sha256(Buffer.from(CONT))),
      CONT
    );
    const put0 = await p.put(
      node('m1', 'r1a', {
        content_hash: asContentHash(hash),
        content_ref: BlobStore.mainRefFor('ws-1', hash),
        scope: scopeOf(),
      }),
      [],
      [],
      authA
    );
    expect(put0.ok).toBe(true);

    const casR1 = { expectedRevision: asRevisionId('r1a') };
    const [min, sup] = await Promise.all([
      p.minimize(asNodeId('m1'), authA, casR1),
      p.put(
        node('m1', 'r2a', {
          revision_sequence: 2,
          content_hash: asContentHash('sha256:' + 'b'.repeat(64)),
          version_state: 'CURRENT',
          scope: scopeOf(),
        }),
        [],
        [],
        authA,
        casR1
      ),
    ]);
    // 至少有一个成功（双失败 = 状态机损坏，必须失败而非跳过）
    expect(min.ok || sup.ok).toBe(true);
    // 唯一 CURRENT（不得出现双链尾）
    const cur = p.raw
      .prepare("SELECT revision_id FROM nodes WHERE node_id='m1' AND version_state='CURRENT'")
      .all() as { revision_id: string }[];
    expect(cur.length).toBe(1);
    const curNode = await p.get(byRev(cur[0].revision_id), authA);
    expect(curNode).not.toBeNull();
    p.close();
  });

  it('Revive × Purge：恰好一方生效，最终状态一致且无残留文件', async () => {
    const p = new SqliteStorageProvider({ dbPath: c.dbPath, blobRoot: c.blobRoot });
    runMigrations(p.raw);
    const blobs = new BlobStore(c.blobRoot);
    const hash = await blobs.write(
      BlobStore.mainRefFor('ws-1', sha256(Buffer.from(CONT2))),
      CONT2
    );
    const ref = BlobStore.mainRefFor('ws-1', hash);
    const put = await p.put(
      node('m2', 'r2b', { content_hash: asContentHash(hash), content_ref: ref, scope: scopeOf() }),
      [],
      [],
      authA
    );
    expect(put.ok).toBe(true);
    const min = await p.minimize(asNodeId('m2'), authA, { expectedRevision: asRevisionId('r2b') });
    expect(min.ok).toBe(true);
    const minimized = await p.unsafeInternalGet({
      kind: 'revision',
      revisionId: asRevisionId('r2b'),
    });
    const archiveRef = minimized?.minimized_blob_ref!;
    expect(archiveRef).toBeTruthy();

    const [revive, purge] = await Promise.all([
      p.revive(asRevisionId('r2b'), authA, { expectedRevision: asRevisionId('r2b') }),
      p.purge(asNodeId('m2'), authA, 'user-request', {
        expectedRevision: asRevisionId('r2b'),
      }),
    ]);

    // 并发里谁先提交都可能；真正的状态机不变量：
    //  - 不可双失败（状态机损坏）
    //  - 不可双成功（数据损坏：既 purge 又 revive 成功）
    //  - purge 生效 ⇒ 此后任何 revive 必须失败、节点不可读、归档文件被清理
    //  - revive 生效 ⇒ 节点回到 FULL，可读
    const okCount = [revive.ok, purge.ok].filter(Boolean).length;
    expect(okCount).toBeGreaterThan(0);
    expect(okCount).toBeLessThan(2);

    if (purge.ok) {
      const afterPurge = await p.revive(asRevisionId('r2b'), authA, {
        expectedRevision: asRevisionId('r2b'),
      });
      expect(afterPurge.ok).toBe(false);
      expect(await p.get(byRev('r2b'), authA)).toBeNull();
      expect(await blobs.exists(archiveRef)).toBe(false);
    } else {
      expect(revive.ok).toBe(true);
      const n2 = await p.get(byRev('r2b'), authA);
      expect(n2).not.toBeNull();
      expect(n2?.content_state).toBe('FULL');
    }
    p.close();
  });

  it('Revive 对已 SUPERSEDED 版本拒绝（R3 已实现）', async () => {
    const p = new SqliteStorageProvider({ dbPath: c.dbPath, blobRoot: c.blobRoot });
    runMigrations(p.raw);
    const blobs = new BlobStore(c.blobRoot);
    const hash = await blobs.write(
      BlobStore.mainRefFor('ws-1', sha256(Buffer.from(CONT3))),
      CONT3
    );
    const put = await p.put(
      node('m3', 'r3c', {
        content_hash: asContentHash(hash),
        content_ref: BlobStore.mainRefFor('ws-1', hash),
        scope: scopeOf(),
      }),
      [],
      [],
      authA
    );
    expect(put.ok).toBe(true);
    const min = await p.minimize(asNodeId('m3'), authA, { expectedRevision: asRevisionId('r3c') });
    expect(min.ok).toBe(true);
    // supersede r3 → 新增 r4 current
    const sup = await p.put(
      node('m3', 'r4c', {
        revision_sequence: 2,
        content_hash: asContentHash('sha256:' + 'e'.repeat(64)),
        scope: scopeOf(),
      }),
      [],
      [],
      authA,
      { expectedRevision: asRevisionId('r3c') }
    );
    expect(sup.ok).toBe(true);
    const rv = await p.revive(asRevisionId('r3c'), authA, { expectedRevision: asRevisionId('r3c') });
    expect(rv.ok).toBe(false);
    expect((rv as { error?: string }).error).toBe('INVALID_STATE');
    p.close();
  });

  afterAll(() => {
    safeRm(c.dir);
  });
});

const CONT = 'lifecycle-cross-minimize-supersede';
const CONT2 = 'lifecycle-cross-revive-purge';
const CONT3 = 'lifecycle-cross-superseded-revive';
