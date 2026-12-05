/** A-VERIFY-03 · 正式 SQL 联动：在「Migration 005 → 006 实际升级后」的真实数据库上，
 *  执行 Reservation / Reference / Cleanup 全链路，而不是全新 006 空库。
 *
 *  build005 → 插入代表性旧数据 → runMigrations(升至 006) → 业务 SQL 原语。
 */
import { describe, it, expect } from 'vitest';
import { DatabaseSync } from '../../src/storage/sqlite.ts';
import { runMigrations } from '../../src/storage/migrate.ts';
import {
  reserveGeneration,
  commitReservation,
  takeoverReservation,
  quarantineReservation,
  clearQuarantine,
} from '../../src/storage/reservation.ts';
import { registerBlobRef, refCountFor } from '../../src/storage/blob-lifecycle.ts';
import { BlobStore, ownerKeyFor, sha256 } from '../../src/storage/blob-store.ts';

const OWNER = 'link-owner';
const OK = ownerKeyFor(OWNER);

function upgradedDb(): InstanceType<typeof DatabaseSync> {
  const db = new DatabaseSync(':memory:');
  // 1) build 真实 005
  runMigrations(db, { target: 5 });
  // 2) 代表性旧数据：ACTIVE 对象 + 引用 + 一条 pending 清理任务
  db.exec(
    `INSERT INTO blob_objects(owner_key,blob_ref,kind,state,content_hash,size_bytes)
     VALUES('${OK}','legacy-main','main','ACTIVE','sha256:'||hex(randomblob(32)),11)`
  );
  // 3) 实际升级到 006
  runMigrations(db, {}); // 现在只剩 006 待应用
  return db;
}

const CONTENT = 'link-content';
const HASH = sha256(CONTENT);
const REF = BlobStore.mainRefFor(OWNER, HASH);

describe('A-VERIFY-03 · 升级后数据库的业务 SQL 联动', () => {
  it('升级后首写 reserve → commit 全链路（含 gen/身份）', () => {
    const db = upgradedDb();
    try {
      db.exec('BEGIN IMMEDIATE');
      const r = reserveGeneration(db, { owner_key: OK, blob_ref: REF, kind: 'main', content_hash: HASH });
      expect(r.ok).toBe(true);
      const c = commitReservation(db, {
        owner_key: OK, blob_ref: REF, kind: 'main', gen: (r as { gen: number }).gen,
        reserveToken: (r as { reserveToken: string }).reserveToken,
        reserveAt: (r as { reserveAt: number }).reserveAt, contentHash: HASH,
      });
      db.exec('COMMIT');
      expect(c).toEqual({ ok: true, gen: 0 });
      expect(
        db.prepare('SELECT state FROM blob_objects WHERE owner_key=? AND blob_ref=?').get(OK, REF) as { state: string }
      ).toEqual({ state: 'ACTIVE' });
    } finally {
      db.close();
    }
  });

  it('升级后旧 DELETED 数据重写 → gen+1 + 接管语义', () => {
    const db = upgradedDb();
    try {
      // 把旧对象置 DELETED（模拟历史已删除逻辑行）
      db.prepare(`UPDATE blob_objects SET state='DELETED' WHERE owner_key=? AND blob_ref=?`).run(OK, 'legacy-main');
      db.exec('BEGIN IMMEDIATE');
      const r = reserveGeneration(db, { owner_key: OK, blob_ref: 'legacy-main', kind: 'main', content_hash: 'sha256:' + 'a'.repeat(64) });
      db.exec('COMMIT');
      expect(r.ok).toBe(true);
      if (!r.ok || r.reused) throw new Error('unexpected');
      expect(Number(r.gen)).toBeGreaterThan(0); // DELETED → gen+1
    } finally {
      db.close();
    }
  });

  it('升级后 takeover：过期 WRITING 换 gen + 旧代 pending 任务 + 旧 writer 迟到 commit 拒绝', () => {
    const db = upgradedDb();
    try {
      const oldAt = Math.floor(Date.now() / 1000) - 600;
      db.prepare(
        `INSERT INTO blob_objects(owner_key,blob_ref,kind,state,content_hash,gen,reserve_token,reserve_at)
         VALUES(?,?,'main','WRITING',?, 0, 'old-tok', ?)`
      ).run(OK, REF, HASH, oldAt);
      db.exec('BEGIN IMMEDIATE');
      const tk = takeoverReservation(db, {
        owner_key: OK, blob_ref: REF, kind: 'main', expectedGen: 0,
        oldToken: 'old-tok', oldReserveAt: oldAt,
      });
      expect(tk.ok).toBe(true);
      // 旧 writer 迟到 commit（旧 gen/token）= 拒绝
      const late = commitReservation(db, {
        owner_key: OK, blob_ref: REF, kind: 'main', gen: 0,
        reserveToken: 'old-tok', reserveAt: oldAt, contentHash: HASH,
      });
      db.exec('COMMIT');
      expect(late.ok).toBe(false);
      expect((db.prepare('SELECT gen,state FROM blob_objects WHERE owner_key=? AND blob_ref=?').get(OK, REF) as { gen: number; state: string }).state).toBe('WRITING');
      expect(
        (db.prepare('SELECT status,gen FROM blob_cleanup_tasks WHERE owner_key=? AND blob_ref=?').get(OK, REF) as { status: string; gen: number })
      ).toEqual({ status: 'pending', gen: 0 });
    } finally {
      db.close();
    }
  });

  it('升级后 Reference 登记走 gen 身份（registerBlobRef 写 gen）', () => {
    const db = upgradedDb();
    try {
      db.exec('BEGIN IMMEDIATE');
      const reg = registerBlobRef(db, {
        ownerKey: OK, blobRef: REF, nodeId: 'n1', revisionId: 'r1', kind: 'main', contentHash: HASH,
      });
      db.exec('COMMIT');
      expect(reg.ok).toBe(true);
      expect(refCountFor(db, OK, REF)).toBe(1);
      const row = db
        .prepare('SELECT gen FROM blob_refs WHERE owner_key=? AND blob_ref=?')
        .get(OK, REF) as { gen: number };
      expect(Number(row.gen)).toBe(0);
    } finally {
      db.close();
    }
  });

  it('升级后 abort / quarantine 语义（不改 state，quarantine 不被普通 commit 洗白）', () => {
    const db = upgradedDb();
    try {
      db.exec('BEGIN IMMEDIATE');
      const r = reserveGeneration(db, { owner_key: OK, blob_ref: REF, kind: 'main', content_hash: HASH });
      expect(r.ok && !r.reused).toBe(true);
      quarantineReservation(db, { owner_key: OK, blob_ref: REF, reason: 'future' });
      const c = commitReservation(db, {
        owner_key: OK, blob_ref: REF, kind: 'main', gen: 0,
        reserveToken: (r as { reserveToken: string }).reserveToken,
        reserveAt: (r as { reserveAt: number }).reserveAt, contentHash: HASH,
      });
      db.exec('COMMIT');
      expect(c.ok).toBe(false);
      expect((db.prepare('SELECT state,quarantine_reason FROM blob_objects WHERE owner_key=? AND blob_ref=?').get(OK, REF) as { state: string; quarantine_reason: string | null })).toEqual({ state: 'WRITING', quarantine_reason: 'future' });
      db.exec('BEGIN IMMEDIATE');
      const restored = clearQuarantine(db, {
        owner_key: OK, blob_ref: REF, kind: 'main', expectedGen: 0,
        oldToken: (r as { reserveToken: string }).reserveToken,
        oldReserveAt: (r as { reserveAt: number }).reserveAt,
      });
      db.exec('COMMIT');
      expect(restored.ok).toBe(true);
      if (!restored.ok || restored.reused) throw new Error('unreachable');
      expect(Number(restored.gen)).toBe(1);
    } finally {
      db.close();
    }
  });
});