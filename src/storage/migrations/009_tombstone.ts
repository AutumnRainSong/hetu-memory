import type { Migration } from '../migrate.ts';
export const migration: Migration = {
  version: 9,
  name: 'tombstone',
  up: `ALTER TABLE blob_cleanup_tasks ADD COLUMN tombstone_token TEXT;
ALTER TABLE blob_cleanup_tasks ADD COLUMN tombstone_state TEXT NOT NULL DEFAULT 'not_isolated'
  CHECK (tombstone_state IN ('not_isolated','isolating','isolated','removed'));
CREATE INDEX idx_cleanup_tombstone ON blob_cleanup_tasks(seq) WHERE tombstone_state IN ('isolating','isolated');
UPDATE blob_cleanup_tasks SET tombstone_token=claim_token,tombstone_state='isolating'
 WHERE status IN ('claimed','failed') AND claim_token IS NOT NULL;`,
  down(db) {
    if (
      db
        .prepare(
          "SELECT 1 FROM blob_cleanup_tasks WHERE tombstone_state IN ('isolating','isolated')",
        )
        .get()
    )
      throw Error('MIGRATION_ABORTED: cleanup in progress');
    db.exec(
      'DROP INDEX idx_cleanup_tombstone; ALTER TABLE blob_cleanup_tasks DROP COLUMN tombstone_state; ALTER TABLE blob_cleanup_tasks DROP COLUMN tombstone_token',
    );
  },
};
