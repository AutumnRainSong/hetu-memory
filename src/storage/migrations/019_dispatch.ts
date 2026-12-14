import type { Migration } from '../migrate.ts';
export const migration: Migration = {
  version: 19,
  name: 'host-binding-and-voting',
  up: `CREATE TABLE host_bindings(
 command TEXT PRIMARY KEY REFERENCES host_commands(id), adapter TEXT NOT NULL, instance TEXT NOT NULL,
 key_id TEXT NOT NULL, host_run TEXT, UNIQUE(adapter,instance,host_run));
 CREATE TABLE rounds(plan TEXT PRIMARY KEY REFERENCES work_plans(id),deadline INTEGER NOT NULL,high_risk INTEGER NOT NULL,extended INTEGER NOT NULL DEFAULT 0,state TEXT NOT NULL,rule TEXT NOT NULL,winner TEXT);
 CREATE TABLE submissions(plan TEXT REFERENCES rounds(plan),id TEXT UNIQUE NOT NULL,execution TEXT UNIQUE REFERENCES executions(id),author TEXT NOT NULL,fingerprint TEXT NOT NULL,cost INTEGER NOT NULL,qualified INTEGER NOT NULL,PRIMARY KEY(plan,author),UNIQUE(plan,fingerprint));
 CREATE TABLE ballots(plan TEXT REFERENCES rounds(plan),agent TEXT NOT NULL,vote TEXT NOT NULL,PRIMARY KEY(plan,agent));`,
  down(db) {
    if (db.prepare('SELECT 1 FROM host_bindings LIMIT 1').get())
      throw Error('MIGRATION_ABORTED: host bindings');
    if (db.prepare('SELECT 1 FROM rounds LIMIT 1').get())
      throw Error('MIGRATION_ABORTED: round history');
    db.exec('DROP TABLE ballots;DROP TABLE submissions;DROP TABLE rounds;DROP TABLE host_bindings');
  },
};
