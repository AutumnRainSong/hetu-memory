import { join, dirname } from 'node:path';
import { existsSync, readFileSync, statfsSync, mkdtempSync, chmodSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
/** Migration 运行器：按版本号顺序回放（幂等），支持 up/down 函数形式与目标版本。
 *
 * up/down 可以是 SQL 字符串，也可以是函数（用于旧数据校验与回填 —— 迁移必须能
 * 在发现无法安全转换的历史数据时**明确中止并列出待处理记录**，而不是静默写入）。
 */
import { DatabaseSync } from './sqlite.ts';
import { migration as m001 } from './migrations/001_init.ts';
import { migration as m002 } from './migrations/002_scope_revision.ts';
import { migration as m003 } from './migrations/003_persona_private_edges.ts';
import { migration as m004 } from './migrations/004_purge_blob_marks.ts';
import { migration as m005 } from './migrations/005_blob_objects.ts';
import { migration as m006 } from './migrations/006_generation_reservation.ts';
import { preflight } from './preflight.ts';

export type Db = InstanceType<typeof DatabaseSync>;

import type { LegacyScopeEntry } from './migrations/002_scope_revision.ts';
import type { PreflightReport } from './preflight.ts';

export interface MigrationOptions {
  /** 旧数据回填 owner。未提供且存在旧数据时，迁移将中止并要求显式指定。 */
  legacyOwnerId?: string;
  /** 旧数据 Scope 显式映射（键 = revision_id） */
  legacyScopeManifest?: Record<string, LegacyScopeEntry>;
  /** 显式同意全部旧记录归入 project/default-project */
  acceptDefaultScopeMapping?: boolean;
  /** 只报告不写库（由 Runner 最外层拦截，任何情况下零写入） */
  dryRun?: boolean;
  /** 只升级到指定版本（测试用） */
  target?: number;
}

export interface DryRunReport {
  readonly kind: 'DRY_RUN_REPORT';
  readonly isFreshDatabase: boolean;
  readonly appliedVersions: number[];
  readonly pendingVersions: number[];
  readonly nodeCount: number;
  readonly mappedCount: number;
  readonly unmapped: string[];
  readonly legacySupersededPending: number;
  readonly ambiguous: string[];
  readonly dangling: string[];
  readonly cycles: string[];
  readonly legacyOwnerProvided: boolean;
  readonly text: string;
}

/**
 * 将 preflight() 的 PreflightReport 映射为旧 dryRun 的 DryRunReport 结构。
 * 保持既有 178 项回归所依赖的字段名/语义不变（R3 兼容）：
 *   mappedCount  = 显式 manifest 条数（旧语义）
 *   unmapped     = 未映射 revision 清单
 *   ambiguous    = superseded 歧义清单
 *   dangling     = superseded 悬空清单
 */
function toDryRunReport(p: PreflightReport, opts: MigrationOptions): DryRunReport {
  return {
    kind: 'DRY_RUN_REPORT',
    isFreshDatabase: p.isFreshDatabase,
    appliedVersions: p.appliedVersions,
    pendingVersions: p.pendingVersions,
    nodeCount: p.nodeCount,
    mappedCount: Object.keys(opts.legacyScopeManifest ?? {}).length,
    unmapped: p.unmappedRevisions,
    legacySupersededPending: p.supersededConvertible.length,
    ambiguous: p.supersededAmbiguous,
    dangling: p.supersededDangling,
    cycles: p.cycles,
    legacyOwnerProvided: !!opts.legacyOwnerId,
    text: p.text,
  };
}

export interface Migration {
  version: number;
  name: string;
  up: string | ((db: Db, opts: MigrationOptions) => void);
  down?: string | ((db: Db) => void);
}

import { migration as m007 } from './migrations/007_identity.ts';
import { migration as m008 } from './migrations/008_terms.ts';
import { migration as m009 } from './migrations/009_tombstone.ts';
import { migration as m010 } from './migrations/010_visibility.ts';
import { migration as m011 } from './migrations/011_runtime.ts';
import { migration as m012 } from './migrations/012_tasks.ts';
import { migration as m013 } from './migrations/013_cleanup.ts';
import { migration as m014 } from './migrations/014_digest.ts';
import { migration as m015 } from './migrations/015_batch.ts';
import { migration as m016 } from './migrations/016_embedding.ts';
import { migration as m017 } from './migrations/017_search.ts';
import { migration as m018 } from './migrations/018_plans.ts';
import { migration as m019 } from './migrations/019_dispatch.ts';
import { migration as m020 } from './migrations/020_collaboration.ts';
import { migration as m022 } from './migrations/022_memory_priority.ts';
import { migration as m021 } from './migrations/021_continuity.ts';
export const MIGRATIONS: Migration[] = [
  m001 as Migration,
  m002 as Migration,
  m003 as Migration,
  m004 as Migration,
  m005 as Migration,
  m006 as Migration,
  m007,
  m008,
  m009,
  m010,
  m011,
  m012,
  m013,
  m014,
  m015,
  m016,
  m017,
  m018,
  m019,
  m020,
  m021,
  m022,
];

function ensureMetaTable(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY, name TEXT NOT NULL,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')))`);
}

function appliedVersions(db: Db): Set<number> {
  const rows = db.prepare('SELECT version FROM schema_migrations').all() as { version: number }[];
  return new Set(rows.map((r) => r.version));
}

declare global {
  namespace NodeJS {
    interface ProcessEnv {
      HETU_DB?: string;
    }
  }
}

function checkDatabase(db: Db) {
  if (
    db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' ||
    db.prepare('PRAGMA foreign_key_check').get()
  )
    throw Error('INVALID_DATABASE');
}
// Called under a reserved write lock. A second reader sees the last committed WAL snapshot.
function snapshotBeforeUpgrade(db: Db, from: number) {
  checkDatabase(db);
  const file = String(
    db.prepare("SELECT file FROM pragma_database_list WHERE name='main'").get()?.file ?? '',
  );
  if (!file) return;
  const free = statfsSync(dirname(file));
  const bytes =
    Number(db.prepare('PRAGMA page_count').get()?.page_count) *
    Number(db.prepare('PRAGMA page_size').get()?.page_size);
  if (free.bavail * free.bsize < bytes * 2 + 8 * 1024 * 1024) throw Error('UPGRADE_DISK_SPACE');
  const dir = mkdtempSync(join(dirname(file), '.hetu-before-' + from + '-'));
  const path = join(dir, 'memory.sqlite');
  const reader = new DatabaseSync(file);
  try {
    reader.prepare('VACUUM INTO ?').run(path);
  } finally {
    reader.close();
  }
  chmodSync(path, 0o600);
  const copy = new DatabaseSync(path, { readOnly: true });
  try {
    checkDatabase(copy);
    if (!appliedVersions(copy).has(from)) throw Error('INVALID_BACKUP');
  } finally {
    copy.close();
  }
}

/** 运行未应用的 migration；target 用于测试（只升级到指定版本）。 */
export function runMigrations(
  db: Db,
  opts: MigrationOptions = {},
): { applied: number[] } | DryRunReport {
  // ── P1-D：dryRun 必须在 Runner 最外层拦截，早于 schema_migrations 创建与任何 Migration ──
  if (opts.dryRun) {
    return toDryRunReport(preflight(db, opts), opts);
  }

  ensureMetaTable(db);
  // ── A6：迁移写事务使用 BEGIN IMMEDIATE + busy_timeout，取得写锁后重读版本，防双进程重复 ──
  db.exec('PRAGMA busy_timeout=5000;');
  const applied = appliedVersions(db);
  if ([...applied].some((v) => !MIGRATIONS.some((m) => m.version === v)))
    throw Error('NEWER_SCHEMA');
  const ran: number[] = [];
  const target = Math.min(opts.target ?? 22, 22);
  if (applied.has(19) && !applied.has(target) && target >= 21) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const seen = appliedVersions(db);
      if (!seen.has(target)) {
        snapshotBeforeUpgrade(db, seen.has(21) ? 21 : seen.has(20) ? 20 : 19);
        for (const m of [m020, m021, m022]) {
          if (m.version > target || seen.has(m.version)) continue;
          if (typeof m.up === 'function') m.up(db, opts);
          else db.exec(m.up);
          db.prepare('INSERT INTO schema_migrations(version,name) VALUES(?,?)').run(
            m.version,
            m.name,
          );
          ran.push(m.version);
        }
        checkDatabase(db);
      }
      db.exec('COMMIT');
      return { applied: ran };
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    if (opts.target !== undefined && m.version > opts.target) break;
    db.exec('BEGIN IMMEDIATE');
    try {
      // 取得写锁后重读 schema_migrations：另一个进程可能在等锁期间已注册本版本
      if (appliedVersions(db).has(m.version)) {
        db.exec('COMMIT');
        continue;
      }
      if (typeof m.up === 'function') m.up(db, opts);
      else db.exec(m.up);
      db.prepare('INSERT INTO schema_migrations(version,name) VALUES(?,?)').run(m.version, m.name);
      db.exec('COMMIT');
    } catch (e) {
      // 应用层显式事务标记：node:sqlite 在 DDL（ALTER/DROP/RENAME）后 isInTransaction 可能
      // 不可靠（设计 §21 D5）。用 db.isTransactionOpen 尽力判定，失败则保守回滚。
      try {
        db.exec('ROLLBACK');
      } catch {
        /* 已无活动事务 */
      }
      throw e;
    }
    ran.push(m.version);
  }
  return { applied: ran };
}

/** 回滚到目标版本（不含 target 本身之后的全部回滚，逆序执行 down）。
 *
 *  R4 §9（裁决 6）：回滚会丢弃 blob 清理队列所在结构（005.down 先于 004.down 执行），
 *  因此存在未完成清理任务时必须拒绝回滚并列出任务 —— 由统一的 preflight() 只读判定，
 *  不让 Runner 与 004.down 各自实现一套（避免逻辑漂移）。
 */
export function rollbackTo(db: Db, targetVersion: number): { rolledBack: number[] } {
  ensureMetaTable(db);
  // Down is atomic across versions: a late guard must not leave an older partial schema.
  db.exec('BEGIN IMMEDIATE');
  try {
    const applied = appliedVersions(db);

    // 只有当本次回滚会触及 004/005（即 target < 5）时，清理队列才可能被丢弃
    const wouldDropCleanupQueue = targetVersion < 5 && applied.has(5);
    if (wouldDropCleanupQueue) {
      const p = preflight(db, {});
      if (p.cleanupTasksIncomplete > 0) {
        const rows = db
          .prepare(
            `SELECT seq, owner_key, blob_ref, status FROM blob_cleanup_tasks
            WHERE status IN ('pending','claimed','failed')
            ORDER BY seq LIMIT 50`,
          )
          .all() as { seq: number; owner_key: string; blob_ref: string; status: string }[];
        const lines = rows
          .map((t) => `  [${t.status}] ${t.owner_key} ${t.blob_ref} (seq=${t.seq})`)
          .join('\n');
        throw new Error(
          `MIGRATION_ABORTED: 存在 ${p.cleanupTasksIncomplete} 个未完成的 Blob 清理任务，拒绝回滚（target=${targetVersion}）。\n` +
            `未完成任务：\n${lines}\n` +
            `请先运行 reconcileBlobs() 完成物理清理后再重试回滚。`,
        );
      }
    }

    const rolled: number[] = [];
    const toRollback = MIGRATIONS.filter(
      (m) => m.version > targetVersion && applied.has(m.version),
    ).sort((a, b) => b.version - a.version);
    for (const m of toRollback) {
      if (!m.down) throw Error('missing down script: ' + m.version);
      if (typeof m.down === 'function') m.down(db);
      else db.exec(m.down);
      if (m.version !== 1)
        db.prepare('DELETE FROM schema_migrations WHERE version=?').run(m.version);
      rolled.push(m.version);
    }
    db.exec('COMMIT');
    return { rolledBack: rolled };
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* SQLite may already have rolled back. */
    }
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { lifecycle, log } = await import('../host/log.ts');
  lifecycle('migration');
  const dryRun = process.argv.includes('--dry-run');
  const mapping = process.env.HETU_LEGACY_MANIFEST;
  const legacyScopeManifest = mapping
    ? JSON.parse(readFileSync(mapping, 'utf8').replace(/^\uFEFF/, ''))
    : undefined;
  const path = process.env.HETU_DB ?? 'hetu.db';
  const fresh = dryRun && !existsSync(path);
  const db = new DatabaseSync(fresh ? ':memory:' : path, { readOnly: dryRun && !fresh });
  const result = runMigrations(db, {
    legacyOwnerId: process.env.HETU_LEGACY_OWNER,
    legacyScopeManifest,
    dryRun,
  });
  if ('kind' in result && result.kind === 'DRY_RUN_REPORT') {
    log('migration.preview');
    console.log(result.text);
  } else {
    const applied = (result as { applied: number[] }).applied;
    log('migration.apply', 'ok', { count: applied.length });
    console.log(
      applied.length ? `applied migrations: ${applied.join(', ')}` : 'already up to date',
    );
  }
}
