/** Migration 006（R4 P0-A）：Generation / Reservation / integer-time
 *
 *  真实 005 → 006 升级：
 *  - `blob_objects`：重建 —— 加 `WRITING` 状态 CHECK、`gen`(INTEGER 非负)、
 *    `reserve_token`、`reserve_at`(INTEGER)、`quarantine_reason`；主键不变。
 *  - `blob_refs`：**ADD COLUMN `gen`**（唯一键保持 005 的
 *    `(owner_key, blob_ref, revision_id, kind)` — A2 固定处理，不扩大/改变去重边界；
 *    seq / AUTOINCREMENT 保留）。
 *  - `blob_cleanup_tasks`：重建 —— `claimed_at` 改 INTEGER epoch、加 `gen`、
 *    `terminal_reason`；更换部分唯一索引；sqlite_sequence 高水位保留。
 *
 *  迁移在 Runner 的 `BEGIN IMMEDIATE` 事务内执行，失败整体回滚。
 */
import type { Db } from '../migrate.ts';

export const migration = {
  version: 6,
  name: 'generation-reservation',

  up(this: unknown, db: Db): void {
    // ── helper: 迁移前读取 AUTOINCREMENT 表的 sequence 高水位 ──
    const seqHighWater = (table: string): number => {
      const r = db.prepare('SELECT seq FROM sqlite_sequence WHERE name=?').get(table) as
        | { seq: number }
        | undefined;
      const mx = db.prepare(`SELECT MAX(seq) AS m FROM "${table}"`).get() as {
        m: number | null;
      };
      const maxId = mx?.m == null ? 0 : Number(mx.m);
      return Math.max(r !== undefined ? Number(r.seq) : 0, maxId);
    };

    // ── 1) blob_objects —— 重建（保留主键，改状态 CHECK，加列） ──
    db.exec(`CREATE TABLE blob_objects_v6 (
      owner_key         TEXT NOT NULL,
      blob_ref          TEXT NOT NULL,
      kind              TEXT NOT NULL CHECK (kind IN ('main','archive')),
      state             TEXT NOT NULL CHECK (state IN ('WRITING','ACTIVE','DELETING','DELETED')),
      content_hash      TEXT NOT NULL,
      size_bytes        INTEGER,
      gen               INTEGER NOT NULL DEFAULT 0 CHECK (typeof(gen)='integer' AND gen>=0),
      reserve_token     TEXT,
      reserve_at        INTEGER,
      quarantine_reason TEXT,
      created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
      deleted_at        TEXT,
      PRIMARY KEY       (owner_key, blob_ref),
      CHECK ( (state='WRITING'
                AND reserve_token IS NOT NULL AND length(trim(reserve_token))>0
                AND reserve_at IS NOT NULL AND typeof(reserve_at)='integer' )
           OR (state IN ('ACTIVE','DELETING','DELETED')
                AND reserve_token IS NULL AND reserve_at IS NULL ) )
    );`);

    // 旧数据迁移：gen=0，reserve/at=null，quarantine=null，保留 kind/hash/size/日期/state
    db.exec(`INSERT INTO blob_objects_v6(
        owner_key, blob_ref, kind, state, content_hash, size_bytes,
        gen, reserve_token, reserve_at, quarantine_reason, created_at, deleted_at)
      SELECT owner_key, blob_ref, kind, state, content_hash, size_bytes,
        0, NULL, NULL, NULL, created_at, deleted_at
      FROM blob_objects;`);

    db.exec(`DROP TABLE blob_objects;`);
    db.exec(`ALTER TABLE blob_objects_v6 RENAME TO blob_objects;`);
    db.exec(`CREATE INDEX idx_blob_objects_state ON blob_objects(state) WHERE state <> 'ACTIVE';`);
    db.exec(`CREATE INDEX idx_blob_writing ON blob_objects(state) WHERE state='WRITING';`);
    db.exec(`CREATE INDEX idx_blob_quarantine ON blob_objects(quarantine_reason) WHERE quarantine_reason IS NOT NULL;`);

    // ── 2) blob_refs —— 仅 ADD COLUMN（唯一键不变） ──
    db.exec(`ALTER TABLE blob_refs ADD COLUMN gen INTEGER NOT NULL DEFAULT 0
      CHECK (typeof(gen)='integer' AND gen>=0);`);
    db.exec(`CREATE INDEX idx_blob_refs_gen ON blob_refs(owner_key, blob_ref, gen);`);

    // ── 3) blob_cleanup_tasks —— 重建（claimed_at INTEGER epoch + gen + terminal_reason） ──
    const taskHw = seqHighWater('blob_cleanup_tasks');

    db.exec(`CREATE TABLE blob_cleanup_tasks_v6 (
      seq           INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_key     TEXT NOT NULL,
      blob_ref      TEXT NOT NULL,
      kind          TEXT NOT NULL CHECK (kind IN ('main','archive')),
      gen           INTEGER NOT NULL DEFAULT 0 CHECK (typeof(gen)='integer' AND gen>=0),
      status        TEXT NOT NULL CHECK (status IN ('pending','claimed','failed','done')),
      claim_token   TEXT,
      claimed_by    TEXT,
      claimed_at    INTEGER CHECK (claimed_at IS NULL OR typeof(claimed_at)='integer'),
      last_error    TEXT,
      terminal_reason TEXT,
      retry_count   INTEGER NOT NULL DEFAULT 0,
      created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
      updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
    );`);

    // a) 非 claimed（pending / failed / done）：保留 status，清空失效 claim 身份，claimed_at=NULL
    db.exec(`INSERT INTO blob_cleanup_tasks_v6(
        seq, owner_key, blob_ref, kind, gen, status, claim_token, claimed_by,
        claimed_at, last_error, terminal_reason, retry_count, created_at, updated_at)
      SELECT seq, owner_key, blob_ref, kind, 0, status, NULL, NULL,
        NULL, last_error, NULL, retry_count, created_at, updated_at
      FROM blob_cleanup_tasks WHERE status <> 'claimed';`);

    // b) claimed + 可解析时间戳 → claimed_at=INTEGER epoch
    db.exec(`INSERT INTO blob_cleanup_tasks_v6(
        seq, owner_key, blob_ref, kind, gen, status, claim_token, claimed_by,
        claimed_at, last_error, terminal_reason, retry_count, created_at, updated_at)
      SELECT seq, owner_key, blob_ref, kind, 0, 'claimed', claim_token, claimed_by,
        CAST(strftime('%s', claimed_at) AS INTEGER), NULL, NULL, retry_count, created_at, updated_at
      FROM blob_cleanup_tasks
      WHERE status='claimed'
        AND claimed_at IS NOT NULL
        AND strftime('%s', claimed_at) IS NOT NULL;`);

    // c) claimed + 时间戳 NULL/不可解析 → failed，清 claim 身份，retry+1，last_error
    db.exec(`INSERT INTO blob_cleanup_tasks_v6(
        seq, owner_key, blob_ref, kind, gen, status, claim_token, claimed_by,
        claimed_at, last_error, terminal_reason, retry_count, created_at, updated_at)
      SELECT seq, owner_key, blob_ref, kind, 0, 'failed', NULL, NULL,
        NULL, 'unparseable-claim-timestamp', NULL, retry_count + 1, created_at, updated_at
      FROM blob_cleanup_tasks
      WHERE status='claimed'
        AND (claimed_at IS NULL OR strftime('%s', claimed_at) IS NULL);`);

    db.exec(`DROP TABLE blob_cleanup_tasks;`);
    db.exec(`ALTER TABLE blob_cleanup_tasks_v6 RENAME TO blob_cleanup_tasks;`);
    db.exec(`CREATE UNIQUE INDEX idx_cleanup_active_v6
      ON blob_cleanup_tasks(owner_key, blob_ref, gen) WHERE status IN ('pending','claimed','failed');`);
    db.exec(`CREATE INDEX idx_cleanup_pickup ON blob_cleanup_tasks(status, seq);`);
    db.exec(`CREATE INDEX idx_cleanup_gen ON blob_cleanup_tasks(owner_key, blob_ref, gen);`);

    // ── 4) sqlite_sequence 高水位（只处理本次迁移临时名/目标名，禁止全局清理） ──
    const restoreSeq = (name: string, preHw: number): void => {
      db.exec(`DELETE FROM sqlite_sequence WHERE name IN ('blob_objects_v6','blob_cleanup_tasks_v6');`);
      const row = db.prepare('SELECT seq FROM sqlite_sequence WHERE name=?').get(name) as
        | { seq: number }
        | undefined;
      const cur = row ? Number(row.seq) : 0;
      const mx = db.prepare(`SELECT MAX(seq) AS m FROM "${name}"`).get() as { m: number | null };
      const maxId = mx?.m == null ? 0 : Number(mx.m);
      const target = Math.max(preHw, cur, maxId);
      if (!row) {
        db.prepare(`INSERT INTO sqlite_sequence(name, seq) VALUES(?, ?)`).run(name, target);
      } else if (cur < target) {
        db.prepare(`UPDATE sqlite_sequence SET seq=? WHERE name=?`).run(target, name);
      }
    };
    restoreSeq('blob_cleanup_tasks', taskHw);
    // blob_objects 非 AUTOINCREMENT；blob_refs 从未 RENAME（ADD COLUMN），sequence 天然保留。
  },

  down(this: unknown, db: Db): void {
    const n = (sql: string): number => {
      const r = db.prepare(sql).get() as { c: number | bigint } | undefined;
      return Number(r?.c ?? 0);
    };
    const objGen = n(`SELECT COUNT(*) c FROM blob_objects WHERE gen>0`);
    const objWriting = n(`SELECT COUNT(*) c FROM blob_objects WHERE state='WRITING'`);
    const objTok = n(`SELECT COUNT(*) c FROM blob_objects WHERE reserve_token IS NOT NULL`);
    const objQuar = n(`SELECT COUNT(*) c FROM blob_objects WHERE quarantine_reason IS NOT NULL`);
    const refGen = n(`SELECT COUNT(*) c FROM blob_refs WHERE gen>0`);
    const taskGen = n(`SELECT COUNT(*) c FROM blob_cleanup_tasks WHERE gen>0`);
    const taskOpen = n(`SELECT COUNT(*) c FROM blob_cleanup_tasks WHERE status IN ('pending','claimed','failed')`);
    if (
      objGen > 0 || objWriting > 0 || objTok > 0 || objQuar > 0 ||
      refGen > 0 || taskGen > 0 || taskOpen > 0
    ) {
      throw new Error(
        `MIGRATION_ABORTED: 006 回滚被拒绝 — gen>0(object=${objGen},ref=${refGen},task=${taskGen}) ` +
          `WRITING=${objWriting} reserve_token=${objTok} quarantine=${objQuar} open_tasks=${taskOpen}.`
      );
    }

    // blob_objects —— 重建回 005
    db.exec(`CREATE TABLE blob_objects_v5 (
      owner_key    TEXT NOT NULL,
      blob_ref     TEXT NOT NULL,
      kind         TEXT NOT NULL CHECK (kind IN ('main','archive')),
      state        TEXT NOT NULL CHECK (state IN ('ACTIVE','DELETING','DELETED')),
      content_hash TEXT NOT NULL,
      size_bytes   INTEGER,
      created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
      deleted_at   TEXT,
      PRIMARY KEY  (owner_key, blob_ref)
    );`);
    db.exec(`INSERT INTO blob_objects_v5(owner_key,blob_ref,kind,state,content_hash,size_bytes,created_at,deleted_at)
      SELECT owner_key,blob_ref,kind,state,content_hash,size_bytes,created_at,deleted_at FROM blob_objects;`);
    db.exec(`DROP TABLE blob_objects;`);
    db.exec(`ALTER TABLE blob_objects_v5 RENAME TO blob_objects;`);
    db.exec(`CREATE INDEX idx_blob_objects_state ON blob_objects(state) WHERE state <> 'ACTIVE';`);

    // blob_refs —— drop index + drop column
    db.exec(`DROP INDEX IF EXISTS idx_blob_refs_gen;`);
    db.exec(`ALTER TABLE blob_refs DROP COLUMN gen;`);

    // blob_cleanup_tasks —— 重建回 005
    const taskHw = (() => {
      const r = db.prepare('SELECT seq FROM sqlite_sequence WHERE name=?').get('blob_cleanup_tasks') as
        | { seq: number }
        | undefined;
      const mx = db.prepare('SELECT MAX(seq) AS m FROM blob_cleanup_tasks').get() as {
        m: number | null;
      };
      return Math.max(r ? Number(r.seq) : 0, mx?.m == null ? 0 : Number(mx.m));
    })();
    db.exec(`CREATE TABLE blob_cleanup_tasks_v5 (
      seq         INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_key   TEXT NOT NULL,
      blob_ref    TEXT NOT NULL,
      kind        TEXT NOT NULL CHECK (kind IN ('main','archive')),
      status      TEXT NOT NULL CHECK (status IN ('pending','claimed','failed','done')),
      claim_token TEXT,
      claimed_by  TEXT,
      claimed_at  TEXT,
      retry_count INTEGER NOT NULL DEFAULT 0,
      last_error  TEXT,
      created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
      updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
    );`);
    db.exec(`INSERT INTO blob_cleanup_tasks_v5(seq,owner_key,blob_ref,kind,status,claim_token,claimed_by,claimed_at,retry_count,last_error,created_at,updated_at)
      SELECT seq,owner_key,blob_ref,kind,status,
             claim_token, claimed_by,
             CASE WHEN claimed_at IS NULL THEN NULL
                  ELSE strftime('%Y-%m-%dT%H:%M:%SZ', claimed_at, 'unixepoch') END,
             retry_count,last_error,created_at,updated_at
      FROM blob_cleanup_tasks;`);
    db.exec(`DROP TABLE blob_cleanup_tasks;`);
    db.exec(`ALTER TABLE blob_cleanup_tasks_v5 RENAME TO blob_cleanup_tasks;`);
    db.exec(`CREATE UNIQUE INDEX idx_cleanup_active ON blob_cleanup_tasks(owner_key, blob_ref)
      WHERE status IN ('pending','claimed','failed');`);
    db.exec(`CREATE INDEX idx_cleanup_pickup ON blob_cleanup_tasks(status, seq);`);
    db.exec(`DELETE FROM sqlite_sequence WHERE name IN ('blob_objects_v5','blob_cleanup_tasks_v5');`);
    const row = db.prepare('SELECT seq FROM sqlite_sequence WHERE name=?').get('blob_cleanup_tasks') as
      | { seq: number }
      | undefined;
    if (!row) db.prepare(`INSERT INTO sqlite_sequence(name, seq) VALUES('blob_cleanup_tasks', ?)`).run(taskHw);
    else if (Number(row.seq) < taskHw)
      db.prepare(`UPDATE sqlite_sequence SET seq=? WHERE name='blob_cleanup_tasks'`).run(taskHw);
  },
};