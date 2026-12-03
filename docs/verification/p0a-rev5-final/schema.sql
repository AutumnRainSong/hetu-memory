-- P0-A v2.4.0 rev6 正式 DDL（与 docs/R4-P0A-DESIGN-v2.4.0.md §6.1 逐字一致）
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
  kind        TEXT NOT NULL,
  gen         INTEGER NOT NULL DEFAULT 0 CHECK (typeof(gen)='integer' AND gen>=0),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  UNIQUE (owner_key, blob_ref, node_id, revision_id, kind)
);
CREATE INDEX idx_blob_refs_gen ON blob_refs(owner_key, blob_ref, gen);

CREATE TABLE blob_cleanup_tasks (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_key     TEXT NOT NULL,
  blob_ref      TEXT NOT NULL,
  kind          TEXT NOT NULL,
  gen           INTEGER NOT NULL DEFAULT 0 CHECK (typeof(gen)='integer' AND gen>=0),
  status        TEXT NOT NULL CHECK (status IN ('pending','claimed','failed','done')),
  claim_token   TEXT,
  claimed_by    TEXT,
  claimed_at    INTEGER CHECK (claimed_at IS NULL OR typeof(claimed_at)='integer'),
  last_error    TEXT,
  terminal_reason TEXT,
  retry_count   INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at    TEXT
);
CREATE UNIQUE INDEX idx_cleanup_active_v6
  ON blob_cleanup_tasks(owner_key, blob_ref, gen) WHERE status IN ('pending','claimed','failed');
