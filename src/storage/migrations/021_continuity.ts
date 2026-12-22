import type { Migration } from '../migrate.ts';

// Only project-local operational data. Never mix private inputs into portable project rows.
export const migration: Migration = {
  version: 21,
  name: 'memory-continuity',
  up(db) {
    db.exec(`
 CREATE TABLE memory_basis(
 task TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, topic TEXT NOT NULL,
 accepted TEXT NOT NULL, fetched TEXT, ticket TEXT, execution TEXT,
 PRIMARY KEY(task,topic));
 CREATE INDEX by_topic ON memory_basis(topic,task);
 CREATE TRIGGER clear_basis AFTER UPDATE OF state ON tasks WHEN NEW.state IN ('CANCELLED','COMPLETED')
 BEGIN DELETE FROM memory_basis WHERE task=NEW.id; END;
 CREATE TABLE memory_access(
 owner TEXT NOT NULL, project TEXT NOT NULL, agent TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'priority',
 capture INTEGER NOT NULL DEFAULT 0, last_read INTEGER, last_write INTEGER, last_resume INTEGER,
 PRIMARY KEY(owner,project,agent));
 CREATE TABLE original_turns(
 id INTEGER PRIMARY KEY, owner TEXT NOT NULL, project TEXT NOT NULL, agent TEXT NOT NULL, session TEXT NOT NULL,
 role TEXT NOT NULL, hash TEXT NOT NULL, body TEXT NOT NULL, at INTEGER DEFAULT(unixepoch()));
 CREATE INDEX original_by_session ON original_turns(owner,project,agent,session,id);
 CREATE TABLE original_links(turn INTEGER REFERENCES original_turns(id) ON DELETE CASCADE, revision TEXT NOT NULL,
 PRIMARY KEY(turn,revision));
 CREATE INDEX original_by_revision ON original_links(revision);
 CREATE TRIGGER remove_original AFTER DELETE ON nodes BEGIN
 DELETE FROM original_turns WHERE id IN(SELECT turn FROM original_links WHERE revision=OLD.revision_id)
 AND NOT EXISTS(SELECT 1 FROM original_links l WHERE l.turn=original_turns.id AND l.revision<>OLD.revision_id);
 DELETE FROM original_links WHERE revision=OLD.revision_id;
 END;
 CREATE TRIGGER remove_identity AFTER UPDATE OF disabled ON agent_state WHEN NEW.disabled=1 BEGIN
 DELETE FROM memory_access WHERE owner=NEW.owner_id AND agent=NEW.agent_id;
 DELETE FROM original_turns WHERE owner=NEW.owner_id AND agent=NEW.agent_id;
 END;
 CREATE TABLE observed_files(owner TEXT,project TEXT,topic TEXT,stamp TEXT,changed INTEGER,
 PRIMARY KEY(owner,project,topic));
 CREATE TABLE observation(owner TEXT,project TEXT,folder TEXT,PRIMARY KEY(owner,project));
 CREATE TABLE semantic_hints(owner TEXT,project TEXT,pair TEXT,score REAL,at INTEGER,PRIMARY KEY(owner,project,pair));
 `);
    // Fail closed for binaries predating this schema, including already-open SQLite connections.
    for (const table of db
      .prepare(
        "SELECT name FROM pragma_table_list WHERE schema='main' AND type='table' AND name NOT LIKE 'sqlite_%'",
      )
      .all()) {
      const t = String(table.name);
      if (!/^[a-zA-Z0-9_]+$/.test(t)) throw Error('INVALID_SCHEMA');
      for (const op of ['INSERT', 'UPDATE', 'DELETE'])
        db.exec(`CREATE TRIGGER writer21_${op}_${t} BEFORE ${op} ON "${t}"
      WHEN hetu_writer21()<>21 BEGIN SELECT RAISE(ABORT,'UPGRADE_REQUIRED'); END`);
    }
  },
  down(db) {
    if (
      db.prepare('SELECT 1 FROM original_turns UNION ALL SELECT 1 FROM memory_basis LIMIT 1').get()
    )
      throw Error('MIGRATION_ABORTED: active memory or original sources');
    for (const row of db
      .prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND name GLOB 'writer21_*'")
      .all())
      db.exec('DROP TRIGGER "' + String(row.name).replaceAll('"', '""') + '"');
    db.exec(
      'DROP TRIGGER remove_identity; DROP TRIGGER remove_original; DROP TRIGGER clear_basis; DROP TABLE original_links; DROP TABLE original_turns; DROP TABLE memory_access; DROP TABLE memory_basis; DROP TABLE observed_files; DROP TABLE observation; DROP TABLE semantic_hints;',
    );
  },
};
