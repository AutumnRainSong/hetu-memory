import type { Migration } from '../migrate.ts';
export const migration: Migration = {
  version: 18,
  name: 'coordinated-work',
  up: `
 CREATE TABLE work_plans(id TEXT PRIMARY KEY,owner TEXT NOT NULL,project TEXT NOT NULL,request TEXT NOT NULL,leader TEXT NOT NULL,mode TEXT NOT NULL,source TEXT NOT NULL,fingerprint TEXT NOT NULL,UNIQUE(owner,project,request));
 CREATE TABLE work_items(plan TEXT NOT NULL REFERENCES work_plans(id),slot TEXT NOT NULL,task TEXT UNIQUE NOT NULL REFERENCES tasks(id),PRIMARY KEY(plan,slot));
 CREATE TABLE work_dependencies(task TEXT NOT NULL REFERENCES work_items(task), prerequisite TEXT NOT NULL REFERENCES work_items(task),PRIMARY KEY(task,prerequisite),CHECK(task<>prerequisite));
 `,
  down(db) {
    if (db.prepare('SELECT 1 FROM work_plans LIMIT 1').get())
      throw Error('MIGRATION_ABORTED: active plan history');
    db.exec('DROP TABLE work_dependencies;DROP TABLE work_items;DROP TABLE work_plans');
  },
};
