import type { Migration } from '../migrate.ts';

// Local, short-lived coordination data. Only user-approved decisions enter the portable journal.
export const migration: Migration = {
  version: 20,
  name: 'local-work-and-drafts',
  up: `
    CREATE TABLE work_presence(
      owner TEXT NOT NULL, project TEXT NOT NULL, agent TEXT NOT NULL, instance TEXT NOT NULL,
      version TEXT NOT NULL, scope TEXT NOT NULL, expires INTEGER NOT NULL, grant_id TEXT NOT NULL,
      execution TEXT, PRIMARY KEY(owner,project,agent,instance),
      FOREIGN KEY(agent,project) REFERENCES agent_membership(agent_id,project_id) ON DELETE CASCADE);
    CREATE INDEX presence_expiry ON work_presence(owner,project,expires);
    CREATE TABLE work_drafts(
      owner TEXT NOT NULL, project TEXT NOT NULL, topic TEXT NOT NULL, agent TEXT NOT NULL,
      version TEXT UNIQUE NOT NULL, base TEXT NOT NULL, body TEXT NOT NULL, expires INTEGER NOT NULL, grant_id TEXT NOT NULL,
      PRIMARY KEY(owner,project,topic,agent),
      FOREIGN KEY(agent,project) REFERENCES agent_membership(agent_id,project_id) ON DELETE CASCADE);
    CREATE INDEX draft_expiry ON work_drafts(owner,project,expires);
    CREATE TRIGGER retire_work AFTER UPDATE OF disabled ON agent_state WHEN NEW.disabled=1 BEGIN
      DELETE FROM work_presence WHERE agent=NEW.agent_id;
      DELETE FROM work_drafts WHERE agent=NEW.agent_id;
    END;
    CREATE TRIGGER release_work AFTER UPDATE OF state ON executions WHEN NEW.state<>'RUNNING' BEGIN
      DELETE FROM work_presence WHERE execution=NEW.id;
    END;`,
  down(db) {
    if (
      db
        .prepare(
          'SELECT 1 FROM work_drafts WHERE expires>unixepoch() UNION ALL SELECT 1 FROM work_presence WHERE expires>unixepoch() LIMIT 1',
        )
        .get()
    )
      throw Error('MIGRATION_ABORTED: unresolved collaboration');
    db.exec(
      'DROP TRIGGER release_work; DROP TRIGGER retire_work; DROP TABLE work_drafts; DROP TABLE work_presence;',
    );
  },
};
