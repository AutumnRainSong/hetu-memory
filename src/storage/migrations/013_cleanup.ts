import type { Migration } from '../migrate.ts';

// Keep the original status column for the v6 uniqueness constraint and rollback checks.
// job_state is the authoritative M2 state. seq is the stable job id, gen the target generation.
export const migration: Migration = {
  version: 13,
  name: 'cleanup-retry',
  up: `
 ALTER TABLE blob_cleanup_tasks ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count>=0);
 ALTER TABLE blob_cleanup_tasks ADD COLUMN next_attempt_at INTEGER;
 ALTER TABLE blob_cleanup_tasks ADD COLUMN dead_letter_at INTEGER;
 ALTER TABLE blob_cleanup_tasks ADD COLUMN completed_at INTEGER;
 ALTER TABLE blob_cleanup_tasks ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 5 CHECK(max_attempts>0);
 ALTER TABLE blob_cleanup_tasks ADD COLUMN job_state TEXT GENERATED ALWAYS AS (
 CASE status WHEN 'pending' THEN 'pending' WHEN 'claimed' THEN 'leased'
 WHEN 'done' THEN 'succeeded' WHEN 'failed' THEN CASE WHEN dead_letter_at IS NULL THEN 'retry_wait' ELSE 'dead_letter' END END) VIRTUAL;
 UPDATE blob_cleanup_tasks SET attempt_count=retry_count+(status='claimed'),
 dead_letter_at=CASE WHEN status='failed' AND retry_count>=5 THEN unixepoch() END,
 last_error=CASE WHEN last_error IS NOT NULL THEN 'LEGACY_ERROR' END,
 completed_at=CASE WHEN status='done' THEN unixepoch(updated_at) END;
 CREATE INDEX cleanup_due ON blob_cleanup_tasks(job_state,next_attempt_at,seq);
 CREATE INDEX cleanup_expired ON blob_cleanup_tasks(job_state,claimed_at);
 `,
  down(db) {
    if (
      db
        .prepare(
          "SELECT 1 FROM blob_cleanup_tasks WHERE job_state IN ('leased','dead_letter','retry_wait') LIMIT 1",
        )
        .get()
    )
      throw Error('MIGRATION_ABORTED: unresolved cleanup');
    db.exec('DROP INDEX cleanup_due; DROP INDEX cleanup_expired');
    for (const name of [
      'job_state',
      'max_attempts',
      'completed_at',
      'dead_letter_at',
      'next_attempt_at',
      'attempt_count',
    ])
      db.exec('ALTER TABLE blob_cleanup_tasks DROP COLUMN ' + name);
  },
};
