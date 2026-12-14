import type { Migration } from '../migrate.ts';
export const migration: Migration = {
  version: 12,
  name: 'sequential-tasks',
  up: `
 CREATE TABLE tasks(
 id TEXT PRIMARY KEY,owner TEXT NOT NULL,project TEXT NOT NULL,request_id TEXT NOT NULL,
 goal TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 1,fence INTEGER NOT NULL DEFAULT 0,
 state TEXT NOT NULL CHECK(state IN ('READY','RUNNING','WAITING','CANCELLED','COMPLETED')),
 assigned TEXT,checkpoint TEXT,UNIQUE(owner,project,request_id));
 CREATE TABLE executions(
 id TEXT PRIMARY KEY,task TEXT NOT NULL REFERENCES tasks(id),agent TEXT NOT NULL,
 instance TEXT NOT NULL,fence INTEGER NOT NULL,state TEXT NOT NULL
 CHECK(state IN ('RUNNING','HANDED_OFF','SUCCEEDED','CANCELLED')),
 UNIQUE(task,fence));
 CREATE UNIQUE INDEX one_active ON executions(task) WHERE state='RUNNING';
 CREATE TABLE task_journal(
 seq INTEGER PRIMARY KEY AUTOINCREMENT,task TEXT NOT NULL REFERENCES tasks(id),
 revision INTEGER NOT NULL,agent TEXT NOT NULL,action TEXT NOT NULL,
 at INTEGER NOT NULL DEFAULT(unixepoch()),UNIQUE(task,revision));
 CREATE TABLE host_commands(
 id TEXT PRIMARY KEY,task TEXT NOT NULL REFERENCES tasks(id),revision INTEGER NOT NULL,
 agent TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('PENDING','UNKNOWN','ACK','REVOKED')),
 UNIQUE(task,revision));
 CREATE TABLE host_inbox(
 event TEXT PRIMARY KEY,command TEXT NOT NULL UNIQUE REFERENCES host_commands(id),
 execution TEXT NOT NULL REFERENCES executions(id));
 `,
  down(db) {
    if (db.prepare('SELECT 1 FROM tasks LIMIT 1').get())
      throw Error('MIGRATION_ABORTED: task journal');
    db.exec(
      'DROP TABLE host_inbox; DROP TABLE host_commands; DROP TABLE task_journal; DROP TABLE executions; DROP TABLE tasks',
    );
  },
};
