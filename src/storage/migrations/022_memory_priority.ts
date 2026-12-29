import type { Migration } from '../migrate.ts';

// Revision-scoped presentation metadata. Never put text, authorization or
// credentials here. The portable interchange format deliberately excludes it.
export const migration: Migration = {
  version: 22,
  name: 'memory-priority',
  up(db) {
    db.exec(`
      CREATE TABLE memory_priority(
        revision TEXT PRIMARY KEY REFERENCES nodes(revision_id) ON DELETE CASCADE,
        category TEXT NOT NULL CHECK(category IN ('note','decision','convention','progress','incident')),
        pinned INTEGER NOT NULL CHECK(pinned IN (0,1)), changed INTEGER NOT NULL);
      CREATE INDEX memory_priority_order ON memory_priority(pinned,changed DESC);
      CREATE TABLE memory_hits(
        revision TEXT NOT NULL REFERENCES nodes(revision_id) ON DELETE CASCADE,
        day INTEGER NOT NULL, agent TEXT NOT NULL, hits INTEGER NOT NULL, last_at INTEGER NOT NULL,
        PRIMARY KEY(revision,day,agent));
      CREATE INDEX memory_hits_expiry ON memory_hits(day);
      CREATE TRIGGER clear_memory_flags AFTER UPDATE OF version_state,content_state ON nodes
        WHEN NEW.version_state<>'CURRENT' OR NEW.content_state<>'FULL' BEGIN
        DELETE FROM memory_priority WHERE revision=OLD.revision_id;
        DELETE FROM memory_hits WHERE revision=OLD.revision_id;
      END;
      CREATE TRIGGER purge_flags AFTER DELETE ON nodes BEGIN
        DELETE FROM memory_priority WHERE revision=OLD.revision_id;
        DELETE FROM memory_hits WHERE revision=OLD.revision_id;
      END;
      CREATE TRIGGER retract_flags AFTER INSERT ON invalidated BEGIN
        DELETE FROM memory_priority WHERE revision=NEW.revision_id;
        DELETE FROM memory_hits WHERE revision=NEW.revision_id;
      END;
      CREATE TRIGGER remove_agent_hits AFTER UPDATE OF disabled ON agent_state WHEN NEW.disabled=1 BEGIN
        DELETE FROM memory_hits WHERE agent=NEW.agent_id AND revision IN
          (SELECT revision_id FROM nodes WHERE owner_id=NEW.owner_id);
      END;
    `);
    for (const op of ['INSERT', 'UPDATE'])
      db.exec(`CREATE TRIGGER restrict_flags_${op} AFTER ${op} ON sensitivity_overlay
        WHEN NEW.value<>'normal' BEGIN
        DELETE FROM memory_priority WHERE revision IN (SELECT revision_id FROM nodes WHERE node_id=NEW.node_id);
        DELETE FROM memory_hits WHERE revision IN (SELECT revision_id FROM nodes WHERE node_id=NEW.node_id);
      END;`);
    for (const table of ['memory_priority', 'memory_hits'])
      for (const op of ['INSERT', 'UPDATE', 'DELETE'])
        db.exec(`CREATE TRIGGER writer21_${op}_${table} BEFORE ${op} ON ${table}
          WHEN hetu_writer21()<>21 BEGIN SELECT RAISE(ABORT,'UPGRADE_REQUIRED'); END`);
  },
  down(db) {
    if (db.prepare('SELECT 1 FROM memory_priority LIMIT 1').get())
      throw Error('MIGRATION_ABORTED: memory priorities still in use');
    db.exec(
      'DROP TRIGGER restrict_flags_INSERT; DROP TRIGGER restrict_flags_UPDATE; DROP TRIGGER clear_memory_flags; DROP TRIGGER purge_flags; DROP TRIGGER retract_flags; DROP TRIGGER remove_agent_hits; DROP TABLE memory_hits; DROP TABLE memory_priority;',
    );
  },
};
