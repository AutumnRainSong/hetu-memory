-- P0-A v2.4.0 rev7 正式 DDL（P0-A 实施定稿；与 006 目标 Schema 逐字一致）
-- A2 关键修正（本表与 docs/R4-P0A-DESIGN-v2.4.0.md §6.1 同步）：
--   blob_refs 唯一键保留 Migration 005 原有四字段 (owner_key, blob_ref, revision_id, kind)，
--   不把 node_id 纳入唯一键 —— A2 固定处理：现有生产数据库已具备该约束，未证明改变语义
--   必要之前不扩大/改变去重边界；node_id 不一致由 registerBlobRef 应用层二次核验 fail-closed。
CREATE TABLE blob_objects (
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
);

CREATE TABLE blob_refs (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_key   TEXT NOT NULL,
  blob_ref    TEXT NOT NULL,
  node_id     TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('main','archive')),
  gen         INTEGER NOT NULL DEFAULT 0 CHECK (typeof(gen)='integer' AND gen>=0),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  -- A2：唯一键保持 005 语义 (owner_key, blob_ref, revision_id, kind)；node_id 不在其中
  UNIQUE (owner_key, blob_ref, revision_id, kind)
);
CREATE INDEX idx_blob_refs_gen ON blob_refs(owner_key, blob_ref, gen);
CREATE INDEX idx_blob_refs_count ON blob_refs(owner_key, blob_ref);

CREATE TABLE blob_cleanup_tasks (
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
);
CREATE UNIQUE INDEX idx_cleanup_active_v6
  ON blob_cleanup_tasks(owner_key, blob_ref, gen) WHERE status IN ('pending','claimed','failed');
CREATE INDEX idx_cleanup_pickup ON blob_cleanup_tasks(status, seq);
CREATE INDEX idx_cleanup_gen ON blob_cleanup_tasks(owner_key, blob_ref, gen);
