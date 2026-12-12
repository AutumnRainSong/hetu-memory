import type { Migration } from '../migrate.ts';

function rebuild(unique: boolean) {
  return `
 DROP TRIGGER suppress_digest;
 CREATE TABLE digest_links(
 id TEXT PRIMARY KEY REFERENCES session_sources(id),
 revision TEXT ${unique ? 'UNIQUE' : ''} REFERENCES nodes(revision_id) ON DELETE SET NULL);
 INSERT INTO digest_links SELECT id,revision FROM digest_sources;
 DROP TABLE digest_sources;
 ALTER TABLE digest_links RENAME TO digest_sources;
 CREATE TRIGGER suppress_digest BEFORE DELETE ON nodes
 BEGIN UPDATE session_sources SET suppressed=1 WHERE id IN(SELECT id FROM digest_sources WHERE revision=OLD.revision_id); END;
 `;
}
export const migration: Migration = {
  version: 15,
  name: 'session-digest-batches',
  up:
    rebuild(false) +
    `
 CREATE INDEX digest_revision ON digest_sources(revision);
 CREATE INDEX pending_digest ON outbox(entity_id,seq) WHERE kind='digest' AND consumed_at IS NULL;`,
  down(db) {
    if (
      db
        .prepare(
          'SELECT revision FROM digest_sources WHERE revision IS NOT NULL GROUP BY revision HAVING count(*)>1 LIMIT 1',
        )
        .get()
    )
      throw Error('MIGRATION_ABORTED: shared digest');
    if (
      db
        .prepare(
          "SELECT 1 FROM outbox o JOIN digest_watermarks w ON w.session_id=o.entity_id WHERE o.kind='digest' AND o.consumed_at IS NULL AND o.seq<=w.watermark LIMIT 1",
        )
        .get()
    )
      throw Error('MIGRATION_ABORTED: pending rebuild');
    db.exec('DROP INDEX pending_digest;' + rebuild(true));
  },
};
