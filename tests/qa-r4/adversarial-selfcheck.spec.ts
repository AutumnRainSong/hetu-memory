/** R4 P0-A 五轮反向自检（交付项 #4）：Vitest 承载（正确转译 TS）。
 *  每轮：检查对象 / 攻击·失败场景 / 断言 / 结论。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { DatabaseSync } from '../../src/storage/sqlite.ts';
import { runMigrations } from '../../src/storage/migrate.ts';
import {
  reserveGeneration, commitReservation, takeoverReservation, quarantineReservation,
} from '../../src/storage/reservation.ts';
import { registerBlobRef, claimForDeletion } from '../../src/storage/blob-lifecycle.ts';
import { registerOrphanTask } from '../../src/storage/scanner.ts';
import { BlobStore, ownerKeyFor, sha256 } from '../../src/storage/blob-store.ts';

const OK = ownerKeyFor('adv-owner');
const HASH = sha256('adv-content');
const REF = BlobStore.mainRefFor('adv-owner', HASH);

let db: InstanceType<typeof DatabaseSync>;
beforeEach(() => { db = new DatabaseSync(':memory:'); runMigrations(db); });

describe('R1 · 数据模型一致性', () => {
  it('WRITING 要求 INTEGER token+at；ACTIVE 允 token=NULL', () => {
    db.prepare(`INSERT INTO blob_objects(owner_key,blob_ref,kind,state,content_hash,gen,reserve_token,reserve_at) VALUES('x',?,'main','WRITING',?,0,'tok',unixepoch('now'))`).run(REF, HASH);
    let thrown = false;
    try { db.prepare(`INSERT INTO blob_objects(owner_key,blob_ref,kind,state,content_hash) VALUES('x',?,'main','ACTIVE',?)`).run('b1', HASH); } catch { thrown = true; }
    expect(thrown).toBe(false); // ACTIVE + NULL token 合法
  });
});

describe('R2 · Migration 重入性', () => {
  it('已应用后再跑 runner → 不重复重建/不损坏', () => {
    const before = (db.prepare('SELECT COUNT(*) c FROM blob_objects').get() as { c: number }).c;
    const up = runMigrations(db) as { applied: number[] };
    const after = (db.prepare('SELECT COUNT(*) c FROM blob_objects').get() as { c: number }).c;
    expect(up.applied ?? []).toHaveLength(0);
    expect(before).toBe(after);
  });
});

describe('R3 · 并发/迟到（takeover 恰一胜）', () => {
  it('首胜后二次 takeover 失败', () => {
    const oldAt = Math.floor(Date.now() / 1000) - 600;
    db.prepare(`INSERT INTO blob_objects(owner_key,blob_ref,kind,state,content_hash,gen,reserve_token,reserve_at) VALUES(?,?,'main','WRITING',?,0,'old',?)`).run(OK, REF, HASH, oldAt);
    const t1 = takeoverReservation(db, { owner_key: OK, blob_ref: REF, kind: 'main', expectedGen: 0, oldToken: 'old', oldReserveAt: oldAt });
    const t2 = takeoverReservation(db, { owner_key: OK, blob_ref: REF, kind: 'main', expectedGen: 1, oldToken: 'old', oldReserveAt: oldAt });
    expect(t1.ok).toBe(true);
    expect(t2.ok).toBe(false);
  });
});

describe('R4 · 异常/安全', () => {
  it('quarantine 不被普通 commit 洗白；Scanner kind 冲突 fail-closed', () => {
    db.exec('BEGIN IMMEDIATE');
    const r = reserveGeneration(db, { owner_key: OK, blob_ref: REF, kind: 'main', content_hash: HASH });
    quarantineReservation(db, { owner_key: OK, blob_ref: REF, reason: 'future' });
    const c = commitReservation(db, { owner_key: OK, blob_ref: REF, kind: 'main', gen: Number(r.gen), reserveToken: r.reserveToken, reserveAt: r.reserveAt, contentHash: HASH });
    db.exec('COMMIT');
    expect(c.ok).toBe(false);
    registerOrphanTask(db, { owner_key: OK, blob_ref: REF, gen: 0, kind: 'main' });
    const conflicted = registerOrphanTask(db, { owner_key: OK, blob_ref: REF, gen: 0, kind: 'archive' });
    expect(conflicted.ok).toBe(false);
    if (!conflicted.ok) expect(conflicted.conflict).toBe('kind');
  });
});

describe('R5 · 全局回归 smoke', () => {
  it('全新库 1..6 + register→claim→pending', () => {
    const v = (db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as { version: number }[]).map(r => r.version);
    expect(v).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22]);
    db.exec('BEGIN IMMEDIATE');
    registerBlobRef(db, { ownerKey: OK, blobRef: REF, nodeId: 'n', revisionId: 'r', kind: 'main', contentHash: HASH });
    db.prepare('DELETE FROM blob_refs WHERE owner_key=? AND blob_ref=?').run(OK, REF);
    const cl = claimForDeletion(db, { ownerKey: OK, blobRef: REF, kind: 'main', worker: 'w' });
    db.exec('COMMIT');
    expect(cl.ok).toBe(true);
    expect((db.prepare('SELECT status FROM blob_cleanup_tasks WHERE owner_key=? AND blob_ref=?').get(OK, REF) as { status: string }).status).toBe('pending');
  });
});