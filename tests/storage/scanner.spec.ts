/** T5 · Scanner（P0-05）—— 孤儿登记 + kind/gen 冲突 fail-closed。 */
import { describe, it, expect, beforeEach } from 'vitest';
import { DatabaseSync } from '../../src/storage/sqlite.ts';
import { runMigrations } from '../../src/storage/migrate.ts';
import { registerOrphanTask, reconcileKnownFiles } from '../../src/storage/scanner.ts';
import { BlobStore, ownerKeyFor, sha256 } from '../../src/storage/blob-store.ts';

const OWNER = 'scanner-owner';
const OK = ownerKeyFor(OWNER);
const HASH = sha256('scanner-content');
const REF = BlobStore.mainRefFor(OWNER, HASH);
const ARCH = BlobStore.archiveRefFor(OWNER, HASH);

let db: InstanceType<typeof DatabaseSync>;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  runMigrations(db); // 001..006
});

describe('T5 · Scanner 孤儿登记与冲突 fail-closed', () => {
  it('首次登记孤儿 → enqueued=true', () => {
    const r = registerOrphanTask(db, { owner_key: OK, blob_ref: REF, gen: 0, kind: 'main' });
    expect(r).toEqual({ ok: true, enqueued: true });
  });

  it('同 (owner,ref,gen,kind) 重复登记 → 幂等 enqueued=false（不新增行）', () => {
    registerOrphanTask(db, { owner_key: OK, blob_ref: REF, gen: 0, kind: 'main' });
    const r = registerOrphanTask(db, { owner_key: OK, blob_ref: REF, gen: 0, kind: 'main' });
    expect(r).toEqual({ ok: true, enqueued: false });
    const c = db.prepare('SELECT COUNT(*) c FROM blob_cleanup_tasks WHERE owner_key=? AND blob_ref=?').get(OK, REF) as { c: number };
    expect(Number(c.c)).toBe(1);
  });

  it('kind 冲突 → fail-closed（conflict=kind），不静默覆盖', () => {
    registerOrphanTask(db, { owner_key: OK, blob_ref: REF, gen: 0, kind: 'main' });
    // 同一 (owner,ref,gen) 但 kind=archive → 权限完整异常，必须 fail-closed
    const r = registerOrphanTask(db, { owner_key: OK, blob_ref: REF, gen: 0, kind: 'archive' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.conflict).toBe('kind');
    // 原任务不被覆盖
    expect(
      (db.prepare('SELECT kind FROM blob_cleanup_tasks WHERE owner_key=? AND blob_ref=? AND gen=0').get(OK, REF) as { kind: string }).kind
    ).toBe('main');
  });

  it('不同 gen 可并存（gen 是身份的一部分），不误判 conflict', () => {
    registerOrphanTask(db, { owner_key: OK, blob_ref: REF, gen: 0, kind: 'main' });
    const r = registerOrphanTask(db, { owner_key: OK, blob_ref: REF, gen: 1, kind: 'main' });
    expect(r).toEqual({ ok: true, enqueued: true });
  });

  it('claim 身份已变更的活动行命中幂等 → fail-closed（不静默再过写权）', () => {
    // （§5.4：同类 (owner,ref,gen) 但 claim 身份/status 已变化时，绝不能静默视为本次孤儿登记成功。）
    registerOrphanTask(db, { owner_key: OK, blob_ref: REF, gen: 0, kind: 'main' });
    // 该 pending 行已被某 Worker 原子认领为 claimed（仍占用部分唯一索引 → 二次登记 INSERT OR IGNORE changes=0）
    db.prepare(
      `UPDATE blob_cleanup_tasks SET status='claimed', claim_token='tok-x', claimed_by='w',
         claimed_at=unixepoch('now') WHERE owner_key=? AND blob_ref=? AND gen=0`
    ).run(OK, REF);
    const r = registerOrphanTask(db, { owner_key: OK, blob_ref: REF, gen: 0, kind: 'main' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.conflict).toBe('identity');
  });

  it('reconcileKnownFiles：无对象行 → 登记孤儿；kind 不一致 → conflict', () => {
    const res = reconcileKnownFiles(db, OK, [
      { ref: REF, kind: 'main', gen: 0 }, // 无对象 → orphan
      { ref: ARCH, kind: 'main', gen: 0 }, // 无对象 → orphan
    ]);
    expect(res.enqueued).toBe(2);
    expect(res.conflicts).toHaveLength(0);
    // 造对象行 kind=main gen=1 的 ACTIVE（对象与文件 gen 冲突时走登记），再对账一个 gen=0 kind=archive 同 ref → kind conflict
    db.prepare(
      `INSERT INTO blob_objects(owner_key,blob_ref,kind,state,content_hash,gen) VALUES(?,?,'main','ACTIVE',?,1)`
    ).run(OK, REF, HASH);
    const res2 = reconcileKnownFiles(db, OK, [{ ref: REF, kind: 'archive', gen: 0 }]);
    expect(res2.conflicts.length).toBeGreaterThan(0);
    expect(res2.conflicts[0]).toMatchObject({ ok: false, conflict: 'kind' });
  });

  it('未知文件绝不自动删除：reconcileKnownFiles 只登记可解析条目，不 unlink', () => {
    // 本原语不接触文件系统；仅 DB 侧登记，物理删除由 runCleanup 统一执行。
    const res = reconcileKnownFiles(db, OK, [{ ref: REF, kind: 'main', gen: 0 }]);
    expect(res.enqueued).toBe(1);
    expect(
      (db.prepare('SELECT status,gen FROM blob_cleanup_tasks WHERE owner_key=? AND blob_ref=?').get(OK, REF) as { status: string; gen: number })
    ).toEqual({ status: 'pending', gen: 0 });
  });
});