import type { Migration } from '../migrate.ts';
export const migration: Migration = {
  version: 14,
  name: 'digest-leases',
  up: `
 CREATE TABLE digest_jobs(
 source_id TEXT PRIMARY KEY REFERENCES session_sources(id) ON DELETE CASCADE,
 token TEXT, expires INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
 due INTEGER NOT NULL DEFAULT 0, last_error TEXT,
 CHECK((token IS NULL)=(expires IS NULL)));
 CREATE TRIGGER cancel_digest AFTER UPDATE OF suppressed ON session_sources WHEN NEW.suppressed=1
 BEGIN DELETE FROM digest_jobs WHERE source_id=NEW.id; END;
 CREATE INDEX digest_stream_order ON session_sources(owner,project,stream,seq) WHERE suppressed=0;
 `,
  down(db) {
    if (db.prepare('SELECT 1 FROM digest_jobs LIMIT 1').get())
      throw Error('MIGRATION_ABORTED: unresolved digest jobs');
    db.exec('DROP TRIGGER cancel_digest; DROP INDEX digest_stream_order; DROP TABLE digest_jobs');
  },
};
