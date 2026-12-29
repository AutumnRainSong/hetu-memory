/** T3 · Reservation / Lifecycle 状态机原语集成测试（真实 node:sqlite + 006 schema）。
 *
 *  纯 SQL 原语在**外层 BEGIN IMMEDIATE 事务**内执行；本测试显式开启/回滚事务，
 *  验证 reserve/commit/takeover/abort/quarantine 各状态转换。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { DatabaseSync } from '../../src/storage/sqlite.ts';
import { runMigrations } from '../../src/storage/migrate.ts';
import {
  heartbeatWrites,
  reserveGeneration,
  commitReservation,
  takeoverReservation,
  abortReservation,
  quarantineReservation,
  clearQuarantine,
  leaseStatusOf,
  RESERVE_LEASE_SECONDS,
} from '../../src/storage/reservation.ts';
import { BlobStore, ownerKeyFor, sha256 } from '../../src/storage/blob-store.ts';

const OWNER = 'resv-owner';
const OK = ownerKeyFor(OWNER);
const HASH = sha256('resv-content');
const REF = BlobStore.mainRefFor(OWNER, HASH);

let db: InstanceType<typeof DatabaseSync>;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  runMigrations(db); // 001..006
});

function row(owner = OK, ref = REF): {
  state: string; gen: number; reserve_token: string | null; reserve_at: number | null;
  quarantine_reason: string | null; deleted_at: string | null;
} {
  return db
    .prepare('SELECT state, gen, reserve_token, reserve_at, quarantine_reason, deleted_at FROM blob_objects WHERE owner_key=? AND blob_ref=?')
    .get(owner, ref) as never;
}

function taskCount(owner = OK, ref = REF): number {
  return Number(
    (db.prepare('SELECT COUNT(*) c FROM blob_cleanup_tasks WHERE owner_key=? AND blob_ref=?').get(owner, ref) as { c: number }).c
  );
}

describe('T3 · Reservation 生命周期', () => {
  it('renews the actual handle and stops when its fenced identity no longer matches', () => {
    const identity = {owner_key:OK,blob_ref:REF,kind:'main' as const,content_hash:HASH};
    const r = reserveGeneration(db,identity);
    if (!r.ok || !('reserveToken' in r)) throw Error('missing handle');
    r.reserveAt -= 35;
    db.prepare('UPDATE blob_objects SET reserve_at=?').run(r.reserveAt);
    const old = r.reserveAt;
    vi.useFakeTimers({toFake:['setInterval','clearInterval']});
    const stop = heartbeatWrites(db,[{identity,r}]);
    try {
      vi.advanceTimersByTime(20000);
      expect(r.reserveAt).toBeGreaterThan(old);
      expect(row().reserve_at).toBe(r.reserveAt);
      db.prepare("UPDATE blob_objects SET reserve_at=?,reserve_token='replaced'").run(old);
      vi.advanceTimersByTime(20000);
      expect(row().reserve_at).toBe(old);
      expect(commitReservation(db,{...identity,...r,contentHash:HASH}).ok).toBe(false);
    } finally { stop(); vi.useRealTimers(); }
  });

  it('quarantines an implausible timestamp without replacing the writer', () => {
    const identity = {owner_key:OK,blob_ref:REF,kind:'main' as const,content_hash:HASH};
    reserveGeneration(db,identity);
    const token = row().reserve_token;
    db.exec('UPDATE blob_objects SET reserve_at=unixepoch()+3600');
    expect(reserveGeneration(db,identity)).toEqual({ok:false,error:'QUARANTINE'});
    expect(row()).toMatchObject({reserve_token:token,quarantine_reason:'INVALID_RESERVATION_TIME',gen:0});
    expect(taskCount()).toBe(0);
  });

  it('首写 reserve → gen0 WRITING（token + INTEGER reserve_at）', () => {
    db.exec('BEGIN IMMEDIATE');
    const r = reserveGeneration(db, { owner_key: OK, blob_ref: REF, kind: 'main', content_hash: HASH });
    db.exec('COMMIT');
    expect(r.ok).toBe(true);
    if (!r.ok || r.reused) throw new Error('unexpected');
    expect(r.gen).toBe(0);
    expect((r as { reserveAt: number }).reserveAt).toBeGreaterThan(0);
    const o = row();
    expect(o.state).toBe('WRITING');
    expect(Number(o.gen)).toBe(0);
    expect(o.reserve_token).toBe((r as { reserveToken: string }).reserveToken);
    expect(o.reserve_at).toBe((r as { reserveAt: number }).reserveAt);
  });

  it('commit 成功 → ACTIVE + token=NULL + at=NULL + deleted_at=NULL', () => {
    db.exec('BEGIN IMMEDIATE');
    const r = reserveGeneration(db, { owner_key: OK, blob_ref: REF, kind: 'main', content_hash: HASH });
    const c = commitReservation(db, {
      owner_key: OK, blob_ref: REF, kind: 'main', gen: 0,
      reserveToken: (r as { reserveToken: string }).reserveToken,
      reserveAt: (r as { reserveAt: number }).reserveAt, contentHash: HASH,
    });
    db.exec('COMMIT');
    expect(r.ok && !r.reused).toBe(true);
    expect(c).toEqual({ ok: true, gen: 0 });
    const o = row();
    expect(o.state).toBe('ACTIVE');
    expect(o.reserve_token).toBeNull();
    expect(o.reserve_at).toBeNull();
    expect(o.deleted_at).toBeNull();
  });

  it('token 不匹配 commit → 拒绝（NOT_OWNER/STATE_CONFLICT）', () => {
    db.exec('BEGIN IMMEDIATE');
    const r = reserveGeneration(db, { owner_key: OK, blob_ref: REF, kind: 'main', content_hash: HASH });
    const c = commitReservation(db, {
      owner_key: OK, blob_ref: REF, kind: 'main', gen: 0,
      reserveToken: 'WRONG', reserveAt: (r as { reserveAt: number }).reserveAt, contentHash: HASH,
    });
    db.exec('COMMIT');
    expect(r.ok && !r.reused).toBe(true);
    expect(c.ok).toBe(false);
    expect(row().state).toBe('WRITING');
  });

  it('过期边界（elapsed >= lease）→ commit 拒绝', () => {
    db.exec('BEGIN IMMEDIATE');
    // 直接构造一个已过期 WRITING 行（reserve_at 距 now >= lease）
    db.prepare(
      `INSERT INTO blob_objects(owner_key, blob_ref, kind, state, content_hash, gen, reserve_token, reserve_at)
       VALUES(?,?, 'main','WRITING', ?, 0, 'old-tok', unixepoch('now') - 600)`
    ).run(OK, REF, HASH);
    const c = commitReservation(db, {
      owner_key: OK, blob_ref: REF, kind: 'main', gen: 0,
      reserveToken: 'old-tok', reserveAt: Math.floor(Date.now() / 1000) - 600, contentHash: HASH,
    });
    db.exec('COMMIT');
    expect(c.ok).toBe(false);
    expect(leaseStatusOf(Math.floor(Date.now() / 1000) - 600)).toBe('EXPIRED');
  });

  it('未来时间（elapsed < -GRACE）→ QUARANTINE，commit 拒绝', () => {
    db.exec('BEGIN IMMEDIATE');
    const future = Math.floor(Date.now() / 1000) + 120;
    db.prepare(
      `INSERT INTO blob_objects(owner_key, blob_ref, kind, state, content_hash, gen, reserve_token, reserve_at)
       VALUES(?,?, 'main','WRITING', ?, 0, 'future-tok', ?)`
    ).run(OK, REF, HASH, future);
    const c = commitReservation(db, {
      owner_key: OK, blob_ref: REF, kind: 'main', gen: 0,
      reserveToken: 'future-tok', reserveAt: future, contentHash: HASH,
    });
    db.exec('COMMIT');
    expect(c).toEqual({ ok: false, error: 'QUARANTINE' });
    expect(leaseStatusOf(future)).toBe('QUARANTINE');
  });

  it('takeover：旧 WRITING 过期 → 换 gen + 清旧 token/at + 旧代 pending 任务', () => {
    db.exec('BEGIN IMMEDIATE');
    const oldAt = Math.floor(Date.now() / 1000) - 600;
    db.prepare(
      `INSERT INTO blob_objects(owner_key, blob_ref, kind, state, content_hash, gen, reserve_token, reserve_at)
       VALUES(?,?, 'main','WRITING', ?, 0, 'old-tok', ?)`
    ).run(OK, REF, HASH, oldAt);
    const tk = takeoverReservation(db, {
      owner_key: OK, blob_ref: REF, kind: 'main', expectedGen: 0,
      oldToken: 'old-tok', oldReserveAt: oldAt,
    });
    db.exec('COMMIT');
    expect(tk.ok).toBe(true);
    if (!tk.ok) throw new Error('unreachable');
    expect(tk.oldGen).toBe(0);
    expect(tk.newGen).toBe(1);
    const o = row();
    expect(o.state).toBe('WRITING');
    expect(Number(o.gen)).toBe(1);
    expect(o.reserve_token).toBe(tk.reserveToken);
    expect(o.reserve_at).toBe(tk.reserveAt);
    // 旧代 pending 任务（无 claim 身份）
    const t = db.prepare(
      'SELECT status, gen, claim_token, claimed_by, claimed_at FROM blob_cleanup_tasks WHERE owner_key=? AND blob_ref=?'
    ).get(OK, REF) as { status: string; gen: number; claim_token: string | null; claimed_by: string | null; claimed_at: number | null };
    expect(t.status).toBe('pending');
    expect(Number(t.gen)).toBe(0);
    expect(t.claim_token).toBeNull();
    expect(t.claimed_by).toBeNull();
    expect(t.claimed_at).toBeNull();
  });

  it('旧 Writer 接管后迟到 commit → 拒绝（gen/token/at 已不再匹配）', () => {
    db.exec('BEGIN IMMEDIATE');
    const oldAt = Math.floor(Date.now() / 1000) - 600;
    db.prepare(
      `INSERT INTO blob_objects(owner_key, blob_ref, kind, state, content_hash, gen, reserve_token, reserve_at)
       VALUES(?,?, 'main','WRITING', ?, 0, 'old-tok', ?)`
    ).run(OK, REF, HASH, oldAt);
    takeoverReservation(db, {
      owner_key: OK, blob_ref: REF, kind: 'main', expectedGen: 0,
      oldToken: 'old-tok', oldReserveAt: oldAt,
    });
    // 旧 writer 用旧 token 迟commit
    const c = commitReservation(db, {
      owner_key: OK, blob_ref: REF, kind: 'main', gen: 0,
      reserveToken: 'old-tok', reserveAt: oldAt, contentHash: HASH,
    });
    db.exec('COMMIT');
    expect(c.ok).toBe(false);
    expect(Number(row().gen)).toBe(1);
    expect(row().state).toBe('WRITING');
  });

  it('abort → 本人 WRITING → DELETING + pending 任务', () => {
    db.exec('BEGIN IMMEDIATE');
    const r = reserveGeneration(db, { owner_key: OK, blob_ref: REF, kind: 'main', content_hash: HASH });
    const res = abortReservation(db, {
      owner_key: OK, blob_ref: REF, kind: 'main', gen: 0,
      reserveToken: (r as { reserveToken: string }).reserveToken,
    });
    db.exec('COMMIT');
    expect(res).toEqual({ ok: true, gen: 0 });
    expect(row().state).toBe('DELETING');
    expect(taskCount()).toBe(1);
    expect(
      (db.prepare('SELECT status FROM blob_cleanup_tasks WHERE owner_key=? AND blob_ref=?').get(OK, REF) as { status: string }).status
    ).toBe('pending');
  });

  it('quarantine 不改 state；不被普通 commit/takeover 洗白；显式恢复换 gen+新 token+旧代 task', () => {
    db.exec('BEGIN IMMEDIATE');
    const r = reserveGeneration(db, { owner_key: OK, blob_ref: REF, kind: 'main', content_hash: HASH });
    quarantineReservation(db, { owner_key: OK, blob_ref: REF, reason: 'future' });
    const c = commitReservation(db, {
      owner_key: OK, blob_ref: REF, kind: 'main', gen: 0,
      reserveToken: (r as { reserveToken: string }).reserveToken,
      reserveAt: (r as { reserveAt: number }).reserveAt, contentHash: HASH,
    });
    db.exec('COMMIT');
    expect(c.ok).toBe(false);
    expect(row().state).toBe('WRITING');
    expect(row().quarantine_reason).toBe('future');
    // 显式恢复：必须带完整旧身份（gen/token/at），无 quarantine_reason 前缀时拒绝
    const wrong = clearQuarantine(db, {
      owner_key: OK, blob_ref: REF, kind: 'main', expectedGen: 0,
      oldToken: 'WRONG-TOKEN', oldReserveAt: (r as { reserveAt: number }).reserveAt,
    });
    expect(wrong.ok).toBe(false);
    expect(row().quarantine_reason).toBe('future'); // 未清除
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
    expect(row().quarantine_reason).toBeNull();
    // 旧代 pending task 已登记
    const t = db.prepare('SELECT status,gen FROM blob_cleanup_tasks WHERE owner_key=? AND blob_ref=?').get(OK, REF) as { status: string; gen: number };
    expect(t.status).toBe('pending');
    expect(Number(t.gen)).toBe(0);
  });

  it('RESERVE_LEASE_SECONDS 为 60（单源常量）', () => {
    expect(RESERVE_LEASE_SECONDS).toBe(60);
  });
});