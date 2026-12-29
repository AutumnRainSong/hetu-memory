/** Reservation / Lifecycle（R4 P0-A · T3）—— 世代化 Reservation 状态机原语。
 *
 *  本模块只提供「纯 SQL 原语」，在**调用方已持有的事务**（外层 BEGIN IMMEDIATE，
 *  例如 `sqlite-provider.withTx`）内操作；**绝不自行 BEGIN/COMMIT/ROLLBACK**。
 *
 *  契约来源：docs/R4-P0A-DESIGN-v2.4.0.md §2（时间/身份）、§1.3（世代状态机）、
 *            任务书 §1.2 / A7 / T3。
 *
 *  时间常量单源：
 *   - GRACE = 5 秒（容忍未来回拨抖动）
 *   - RESERVE_LEASE_SECONDS = 60 秒（Reservation 租约）
 */
import { hostname } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import type { Db } from './migrate.ts';

export const GRACE = 5;
export const RESERVE_LEASE_SECONDS = 60;

export type LeaseStatus = 'VALID' | 'EXPIRED' | 'QUARANTINE';
export type ReservationState = 'WRITING' | 'ACTIVE' | 'DELETING' | 'DELETED';

export interface BlobObjectRow {
  owner_key: string;
  blob_ref: string;
  kind: string;
  state: ReservationState;
  content_hash: string;
  size_bytes: number | null;
  gen: number;
  reserve_token: string | null;
  reserve_at: number | null;
  quarantine_reason: string | null;
}

type ReserveOk =
  | { ok: true; gen: number; reserveToken: string; reserveAt: number; inserted: boolean; reused: boolean }
  | { ok: true; reused: true; gen: number };
type ReserveResult = ReserveOk | { ok: false; error: 'IN_PROGRESS' | 'BLOB_BUSY' | 'QUARANTINE' };

export interface ReserveArgs {
  owner_key: string;
  blob_ref: string;
  kind: 'main' | 'archive';
  content_hash: string;
  size_bytes?: number | null;
}

function objectRow(db: Db, ownerKey: string, blobRef: string): BlobObjectRow | undefined {
  return db
    .prepare(
      `SELECT owner_key, blob_ref, kind, state, content_hash, size_bytes, gen,
              reserve_token, reserve_at, quarantine_reason
         FROM blob_objects WHERE owner_key=? AND blob_ref=?`
    )
    .get(ownerKey, blobRef) as BlobObjectRow | undefined;
}

function isExpired(reserveAt: number | null, now: number): boolean {
  return reserveAt === null || (now - reserveAt) >= RESERVE_LEASE_SECONDS;
}

export function leaseStatusOf(reserveAt: number | null, now: number = Math.floor(Date.now() / 1000)): LeaseStatus {
  if (reserveAt === null || reserveAt <= 0 || (reserveAt - now) > GRACE) return 'QUARANTINE';
  if ((now - reserveAt) >= RESERVE_LEASE_SECONDS) return 'EXPIRED';
  return 'VALID';
}

/** 生成一个随机 reservation token（不可复用、不可预测）。 */
const machine = createHash('sha256').update(hostname()).digest('hex').slice(0, 16);

export function writerExited(token: string) {
  const match = /^tok-[0-9a-f-]{36}\.([0-9a-f]{16})\.(\d{1,10})$/.exec(token);
  if (!match || match[1] !== machine) return false;
  const pid = Number(match[2]);
  if (!pid || pid > 2147483647 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

// Renew only a matching, still-live write, never a generation taken over by another writer.
// One timer per operation (including batch imports). A stalled process gets a bounded extension.
export function heartbeatWrites(db: Db, writes: {
  identity: Pick<ReserveArgs, 'owner_key'|'blob_ref'|'kind'|'content_hash'>;
  r: {gen: number; reserveToken?: string; reserveAt?: number};
}[]) {
  const pending = writes.filter(({r}) => r.reserveToken);
  if (!pending.length) return () => {};
  const start = performance.now();
  const timer = setInterval(() => {
    if (performance.now()-start >= 300_000) return clearInterval(timer);
    if (db.isTransaction) return;
    try {
      const update = db.prepare(
        "UPDATE blob_objects SET reserve_at=unixepoch() WHERE owner_key=? AND blob_ref=? AND kind=? AND content_hash=? " +
        "AND state='WRITING' AND gen=? AND reserve_token=? AND reserve_at=? AND quarantine_reason IS NULL " +
        "AND reserve_at>unixepoch()-? AND reserve_at<=unixepoch()+? RETURNING reserve_at");
      for (const {identity:i, r} of pending) {
        const row = update.get(i.owner_key,i.blob_ref,i.kind,i.content_hash,r.gen,r.reserveToken!,r.reserveAt!,
          RESERVE_LEASE_SECONDS,GRACE);
        if (row) r.reserveAt = Number(row.reserve_at);
      }
    } catch {
      // Busy or stopped. Normal expiry and the final CAS still guard the commit.
    }
  }, 20_000);
  timer.unref();
  return () => clearInterval(timer);
}

export function newReserveToken(): string {
  return 'tok-' + randomUUID() + '.' + machine + '.' + process.pid;
}

/**
 * 首写 / 重写 Reservation。返回 WRITING 世代（含 token + reserve_at），或复用既有 ACTIVE。
 *
 * 状态机（§1.2）：
 *   无行 → gen0 WRITING；DELETED → gen+1 WRITING；ACTIVE → Reuse（不换 gen）；
 *   WRITING 他人未过期 → IN_PROGRESS；WRITING 他人已过期 → 由调用方转入 takeover（本原语
 *   不在此直接推进，保持单源推进语义——见 takeoverReservation）。
 */
export function reserveGeneration(db: Db, a: ReserveArgs): ReserveResult {
  const curr = objectRow(db, a.owner_key, a.blob_ref);

  if (!curr) {
    const token = newReserveToken();
    const now = Math.floor(Date.now() / 1000);
    db.prepare(
      `INSERT INTO blob_objects(owner_key, blob_ref, kind, state, gen,
         content_hash, size_bytes, reserve_token, reserve_at, quarantine_reason)
       VALUES(?,?,?,'WRITING',0,?,?,?,?,NULL)`
    ).run(a.owner_key, a.blob_ref, a.kind, a.content_hash, a.size_bytes ?? null, token, now);
    return { ok: true, gen: 0, reserveToken: token, reserveAt: now, inserted: true, reused: false };
  }

  if (curr.state === 'ACTIVE') {
    // 内容寻址下同 ref 同一内容，直接复用既有 ACTIVE（不换 gen、不新建 WRITING）。
    return { ok: true, reused: true, gen: Number(curr.gen) };
  }

  if (curr.state === 'DELETED') {
    // gen 只前进；旧世代物理文件已（或应）由 Cleanup 处理，新建更高 gen 的 WRITING。
    const token = newReserveToken();
    const now = Math.floor(Date.now() / 1000);
    const res = db
      .prepare(
        `UPDATE blob_objects
            SET gen=gen+1, state='WRITING', content_hash=?, size_bytes=COALESCE(?, size_bytes),
                reserve_token=?, reserve_at=?, quarantine_reason=NULL, deleted_at=NULL
          WHERE owner_key=? AND blob_ref=? AND state='DELETED'`
      )
      .run(a.content_hash, a.size_bytes ?? null, token, now, a.owner_key, a.blob_ref);
    if (Number(res.changes) !== 1) {
      // 并发下已被他人改状态：保守失败关闭
      return { ok: false, error: 'BLOB_BUSY' };
    }
    const row = objectRow(db, a.owner_key, a.blob_ref);
    return { ok: true, gen: Number(row!.gen), reserveToken: token, reserveAt: now, inserted: false, reused: false };
  }

  if (curr.state === 'WRITING') {
    const now = Math.floor(Date.now() / 1000);
    if (curr.quarantine_reason !== null) return { ok: false, error: 'QUARANTINE' };
    if (leaseStatusOf(curr.reserve_at, now) === 'QUARANTINE') {
      db.prepare("UPDATE blob_objects SET quarantine_reason='INVALID_RESERVATION_TIME' " +
        "WHERE owner_key=? AND blob_ref=? AND state='WRITING' AND gen=? AND reserve_token=? AND reserve_at IS ? AND quarantine_reason IS NULL")
        .run(a.owner_key, a.blob_ref, curr.gen, curr.reserve_token, curr.reserve_at);
      return { ok: false, error: 'QUARANTINE' };
    }
    if (isExpired(curr.reserve_at, now)) {
      // 交由 take over 处理，本原语返回 IN_PROGRESS 表示「存在他人未过期写权」，不自行推进。
      // 过期接管必须走 takeoverReservation（清除旧身份 + 换 gen + 旧代 task pending）。
      return { ok: false, error: 'IN_PROGRESS' };
    }
    return { ok: false, error: 'IN_PROGRESS' };
  }

  if (curr.state === 'DELETING') return { ok: false, error: 'BLOB_BUSY' };
  return { ok: false, error: 'BLOB_BUSY' };
}

export type CommitArgs = {
  owner_key: string;
  blob_ref: string;
  kind: 'main' | 'archive';
  gen: number;
  reserveToken: string;
  reserveAt: number;
  contentHash: string;
};

export type CommitResult =
  | { ok: true; gen: number }
  | { ok: false; error: 'EXPIRED' | 'QUARANTINE' | 'NOT_OWNER' | 'STATE_CONFLICT' };

/**
 * Commit：精确身份校验 owner/ref/gen/kind/token/content_hash/state='WRITING'/
 * `reserve_at = :handle_reserve_at` / `quarantine_reason IS NULL` / 有效窗口。changes===1 才成功。
 */
export function commitReservation(db: Db, a: CommitArgs): CommitResult {
  const now = Math.floor(Date.now() / 1000);
  const status = leaseStatusOf(a.reserveAt, now);
  if (status === 'EXPIRED') return { ok: false, error: 'EXPIRED' };
  if (status === 'QUARANTINE') return { ok: false, error: 'QUARANTINE' };

  const res = db
    .prepare(
      `UPDATE blob_objects
          SET state='ACTIVE', reserve_token=NULL, reserve_at=NULL,
              quarantine_reason=NULL, deleted_at=NULL
        WHERE owner_key=:owner AND blob_ref=:ref AND gen=:gen AND kind=:kind
          AND state='WRITING' AND reserve_token=:tok AND content_hash=:hash
          AND quarantine_reason IS NULL
          AND reserve_at = :handle_reserve_at
          AND reserve_at <= unixepoch('now') + :grace
          AND reserve_at >  unixepoch('now') - :lease`
    )
    .run({
      owner: a.owner_key,
      ref: a.blob_ref,
      gen: a.gen,
      kind: a.kind,
      tok: a.reserveToken,
      hash: a.contentHash,
      handle_reserve_at: a.reserveAt,
      grace: GRACE,
      lease: RESERVE_LEASE_SECONDS,
    });

  if (Number(res.changes) !== 1) return { ok: false, error: 'STATE_CONFLICT' };
  return { ok: true, gen: a.gen };
}

export type TakeoverArgs = {
  owner_key: string;
  blob_ref: string;
  kind: 'main' | 'archive';
  expectedGen: number;
  oldToken: string;
  oldReserveAt: number;
};

export type TakeoverResult =
  | { ok: true; oldGen: number; newGen: number; reserveToken: string; reserveAt: number }
  | { ok: false; error: 'EXPIRED' | 'NOT_OWNER' | 'QUARANTINE' | 'STATE_CONFLICT' };

/**
 * Takeover（A7 修正）：仅当旧 WRITING 已过期或本机写入进程退出且非隔离时，同事务
 *   ① 旧 WRITING→DELETING，并同步清旧 token/at（满足正式 CHECK）
 *   ② 同对象 gen+1 → 新 WRITING（新 token/新 at）
 *   ③ 旧代 Cleanup task 以 **pending** 入库（gen=oldGen，无 claim 身份）
 * 每步 changes===1，任一失败向外抛错（外层回滚）。旧 Writer/旧 Proof/旧 Handle 不再有新一代写权。
 */
export function takeoverReservation(db: Db, a: TakeoverArgs): TakeoverResult {
  const now = Math.floor(Date.now() / 1000);
  const status = leaseStatusOf(a.oldReserveAt, now);
  if (status === 'QUARANTINE') return { ok: false, error: 'QUARANTINE' };
  if (status !== 'EXPIRED' && !writerExited(a.oldToken)) return { ok: false, error: 'EXPIRED' };

  // ② 旧 WRITING → DELETING（清 token/at），精确身份 + 非隔离 + 可接管
  const step1 = db
    .prepare(
      `UPDATE blob_objects
          SET state='DELETING', reserve_token=NULL, reserve_at=NULL
        WHERE owner_key=:owner AND blob_ref=:ref AND gen=:oldGen AND kind=:kind
          AND state='WRITING' AND reserve_token=:oldTok
          AND reserve_at = :oldAt
          AND quarantine_reason IS NULL`
    )
    .run({
      owner: a.owner_key,
      ref: a.blob_ref,
      oldGen: a.expectedGen,
      kind: a.kind,
      oldTok: a.oldToken,
      oldAt: a.oldReserveAt,
    });
  if (Number(step1.changes) !== 1) return { ok: false, error: 'STATE_CONFLICT' };

  // ② 推进 gen+1 → 新 WRITING
  const token = newReserveToken();
  const step2 = db
    .prepare(
      `UPDATE blob_objects
          SET gen=gen+1, state='WRITING', reserve_token=:newTok, reserve_at=:now,
              quarantine_reason=NULL, deleted_at=NULL
        WHERE owner_key=:owner AND blob_ref=:ref AND gen=:oldGen AND kind=:kind AND state='DELETING'`
    )
    .run({ owner: a.owner_key, ref: a.blob_ref, oldGen: a.expectedGen, kind: a.kind, newTok: token, now });
  if (Number(step2.changes) !== 1) {
    throw new Error(
      `RESERVATION_TAKEOVER_ABORTED: gen advance failed for ${a.owner_key}/${a.blob_ref} (oldGen=${a.expectedGen})`
    );
  }
  const newGen = a.expectedGen + 1;

  // ③ 旧代 Cleanup task：pending（无 claim 身份）
  db.prepare(
    `INSERT INTO blob_cleanup_tasks(owner_key, blob_ref, kind, gen, status,
        claim_token, claimed_by, claimed_at, created_at, updated_at)
     VALUES(?,?,?,?, 'pending', NULL, NULL, NULL, strftime('%Y-%m-%dT%H:%M:%SZ','now'),
            strftime('%Y-%m-%dT%H:%M:%SZ','now'))`
  ).run(a.owner_key, a.blob_ref, a.kind, a.expectedGen);

  return { ok: true, oldGen: a.expectedGen, newGen, reserveToken: token, reserveAt: now };
}

export type AbortArgs = {
  owner_key: string;
  blob_ref: string;
  kind: 'main' | 'archive';
  gen: number;
  reserveToken: string;
};

export type AbortResult = { ok: true; gen: number } | { ok: false; error: 'NOT_OWNER' | 'STATE_CONFLICT' };

/** Abort：本人 WRITING + token 匹配 → DELETING + 旧代 task pending（供清理）。 */
export function abortReservation(db: Db, a: AbortArgs): AbortResult {
  const res = db
    .prepare(
      `UPDATE blob_objects SET state='DELETING', reserve_token=NULL, reserve_at=NULL
        WHERE owner_key=? AND blob_ref=? AND gen=? AND kind=? AND state='WRITING'
          AND reserve_token=?`
    )
    .run(a.owner_key, a.blob_ref, a.gen, a.kind, a.reserveToken);
  if (Number(res.changes) !== 1) return { ok: false, error: 'STATE_CONFLICT' };

  db.prepare(
    `INSERT INTO blob_cleanup_tasks(owner_key, blob_ref, kind, gen, status,
        claim_token, claimed_by, claimed_at, created_at, updated_at)
     VALUES(?,?,?,?, 'pending', NULL, NULL, NULL, strftime('%Y-%m-%dT%H:%M:%SZ','now'),
            strftime('%Y-%m-%dT%H:%M:%SZ','now'))`
  ).run(a.owner_key, a.blob_ref, a.kind, a.gen);

  return { ok: true, gen: a.gen };
}

export type QuarantineArgs = { owner_key: string; blob_ref: string; reason: string };
export type QuarantineResult = { ok: true } | { ok: false; error: 'NOT_FOUND' | 'STATE_CONFLICT' };

/** Quarantine：写入 quarantine_reason（不改 state），旧凭据隔离即失效。 */
export function quarantineReservation(db: Db, a: QuarantineArgs): QuarantineResult {
  const res = db
    .prepare(`UPDATE blob_objects SET quarantine_reason=? WHERE owner_key=? AND blob_ref=? AND state='WRITING'`)
    .run(a.reason, a.owner_key, a.blob_ref);
  return Number(res.changes) === 1 ? { ok: true } : { ok: false, error: 'STATE_CONFLICT' };
}

/** 显式恢复：仅当确实处于隔离（quarantine_reason 非空）时，撤旧写权 + 换 gen + 新 token，
   *  并为旧 gen 同事务登记 pending Cleanup Task。绝不经普通 commit/takeover 洗白 quarantine。 */
export function clearQuarantine(
  db: Db,
  a: { owner_key: string; blob_ref: string; kind: 'main' | 'archive'; expectedGen: number; oldToken: string; oldReserveAt: number }
): ReserveResult {
  const curr = objectRow(db, a.owner_key, a.blob_ref);
  // 必须：对象存在、state=WRITING、隔离非空、预期旧 gen/token/at 精确匹配。
  if (!curr || curr.state !== 'WRITING') return { ok: false, error: 'BLOB_BUSY' };
  if (curr.quarantine_reason === null || curr.quarantine_reason === '') return { ok: false, error: 'BLOB_BUSY' };
  if (Number(curr.gen) !== Number(a.expectedGen)) return { ok: false, error: 'BLOB_BUSY' };
  if (curr.reserve_token !== a.oldToken) return { ok: false, error: 'BLOB_BUSY' };
  if (curr.reserve_at !== a.oldReserveAt) return { ok: false, error: 'BLOB_BUSY' };

  const token = newReserveToken();
  const now = Math.floor(Date.now() / 1000);
  const oldGen = Number(curr.gen);
  const res = db
    .prepare(
      `UPDATE blob_objects
          SET gen=gen+1, reserve_token=?, reserve_at=?, quarantine_reason=NULL, deleted_at=NULL
        WHERE owner_key=? AND blob_ref=? AND kind=? AND state='WRITING'
          AND gen=? AND reserve_token=? AND reserve_at=?
          AND quarantine_reason IS NOT NULL`
    )
    .run(token, now, a.owner_key, a.blob_ref, a.kind, a.expectedGen, a.oldToken, a.oldReserveAt);
  if (Number(res.changes) !== 1) return { ok: false, error: 'BLOB_BUSY' };

  // 旧世代 pending Cleanup Task 同事务登记（旧 commit/旧 proof 永久失效）。
  db.prepare(
    `INSERT INTO blob_cleanup_tasks(owner_key, blob_ref, kind, gen, status,
        claim_token, claimed_by, claimed_at, created_at, updated_at)
     VALUES(?,?,?,?, 'pending', NULL, NULL, NULL, strftime('%Y-%m-%dT%H:%M:%SZ','now'),
            strftime('%Y-%m-%dT%H:%M:%SZ','now'))`
  ).run(a.owner_key, a.blob_ref, a.kind, oldGen);

  const row = objectRow(db, a.owner_key, a.blob_ref);
  return { ok: true, gen: Number(row!.gen), reserveToken: token, reserveAt: now, inserted: false, reused: false };
}