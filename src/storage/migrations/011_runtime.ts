import type { Migration } from '../migrate.ts';
export const migration: Migration = {
  version: 11,
  name: 'session-and-projection',
  up: `
 CREATE TABLE session_sources(
 id TEXT PRIMARY KEY,stream TEXT NOT NULL,owner TEXT NOT NULL,project TEXT NOT NULL,
 seq INTEGER NOT NULL,hash TEXT NOT NULL,raw_id INTEGER UNIQUE REFERENCES raw_events(id) ON DELETE SET NULL,
 expires INTEGER NOT NULL,suppressed INTEGER NOT NULL DEFAULT 0,UNIQUE(stream,seq));
 CREATE TABLE digest_sources(
 id TEXT PRIMARY KEY REFERENCES session_sources(id), revision TEXT UNIQUE REFERENCES nodes(revision_id) ON DELETE SET NULL);
 CREATE TABLE embeddings(
 revision_id TEXT PRIMARY KEY REFERENCES nodes(revision_id) ON DELETE CASCADE,
 vector BLOB NOT NULL);
 CREATE TRIGGER drop_embedding AFTER UPDATE OF content_state,version_state ON nodes
 WHEN NEW.content_state<>'FULL' OR NEW.version_state<>'CURRENT'
 BEGIN DELETE FROM embeddings WHERE revision_id=NEW.revision_id; END;
 CREATE TRIGGER hide_embedding AFTER INSERT ON invalidated
 BEGIN DELETE FROM embeddings WHERE revision_id=NEW.revision_id; END;
 CREATE TRIGGER suppress_digest BEFORE DELETE ON nodes
 BEGIN UPDATE session_sources SET suppressed=1 WHERE id IN(SELECT id FROM digest_sources WHERE revision=OLD.revision_id); END;
 `,
  down(db) {
    if (db.prepare('SELECT 1 FROM session_sources LIMIT 1').get())
      throw Error('MIGRATION_ABORTED: session sources');
    db.exec(
      'DROP TRIGGER suppress_digest; DROP TRIGGER hide_embedding; DROP TRIGGER drop_embedding; DROP TABLE embeddings; DROP TABLE digest_sources; DROP TABLE session_sources',
    );
  },
};
