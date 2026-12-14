import type { Migration } from '../migrate.ts';
export const migration: Migration = {
  version: 10,
  name: 'visibility-and-lineage',
  up: `
 CREATE TABLE forgotten_nodes(
 node_id TEXT PRIMARY KEY,
 revision_id TEXT UNIQUE NOT NULL REFERENCES nodes(revision_id) ON DELETE CASCADE,
 previous TEXT NOT NULL CHECK(previous IN ('FULL','MINIMIZED','STUB')),
 archive_ref TEXT, archive_hash TEXT);
 -- Source IDs deliberately survive source removal. Deleting the target releases the manifest.
 CREATE TABLE derivations(
 source TEXT NOT NULL,
 target TEXT NOT NULL REFERENCES nodes(revision_id) ON DELETE CASCADE,
 PRIMARY KEY(source,target), CHECK(source<>target));
 CREATE INDEX by_derived_revision ON derivations(target);
 CREATE TABLE invalidated(
 revision_id TEXT PRIMARY KEY REFERENCES nodes(revision_id) ON DELETE CASCADE);
 CREATE TABLE blocked_content(
 owner TEXT NOT NULL, scope_key TEXT NOT NULL, hash TEXT NOT NULL,
 PRIMARY KEY(owner,scope_key,hash));
 CREATE TRIGGER guard_reimport BEFORE INSERT ON nodes
 WHEN EXISTS(SELECT 1 FROM blocked_content WHERE owner=NEW.owner_id
 AND scope_key=json_array(NEW.layer,NEW.project_id,NEW.agent_id) AND hash=NEW.content_hash)
 OR EXISTS(SELECT 1 FROM forgotten_nodes WHERE node_id=NEW.node_id)
 BEGIN SELECT RAISE(ABORT,'MARKER_CONFLICT'); END;
 CREATE VIEW unavailable AS
 SELECT revision_id FROM invalidated UNION SELECT revision_id FROM nodes WHERE content_state='TOMBSTONE'
 OR node_id IN (SELECT node_id FROM forgotten_nodes);
 `,
  down(db) {
    for (const table of ['forgotten_nodes', 'invalidated', 'blocked_content', 'derivations']) {
      if (db.prepare('SELECT 1 FROM ' + table + ' LIMIT 1').get())
        throw Error('MIGRATION_ABORTED: deletion metadata present');
    }
    db.exec(
      'DROP VIEW unavailable; DROP TRIGGER guard_reimport; DROP TABLE blocked_content; DROP TABLE invalidated; DROP TABLE derivations; DROP TABLE forgotten_nodes',
    );
  },
};
