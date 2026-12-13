import type { Migration } from '../migrate.ts';
export const migration: Migration = {
  version: 17,
  name: 'persistent-neighbors-and-proposals',
  up: `
CREATE TABLE ann_vertices(id TEXT PRIMARY KEY REFERENCES embeddings(revision_id) ON DELETE CASCADE, bucket TEXT NOT NULL, height INTEGER NOT NULL);
CREATE INDEX ann_entry ON ann_vertices(bucket,height DESC,id);
CREATE TABLE ann_edges(src TEXT REFERENCES ann_vertices(id) ON DELETE CASCADE,level INTEGER,dst TEXT REFERENCES ann_vertices(id) ON DELETE CASCADE,PRIMARY KEY(src,level,dst),CHECK(src<>dst));
CREATE INDEX ann_reverse ON ann_edges(dst);
CREATE TABLE proposals(seq INTEGER PRIMARY KEY,id TEXT UNIQUE NOT NULL,owner TEXT NOT NULL,project TEXT NOT NULL,logical TEXT NOT NULL,operation TEXT NOT NULL,author TEXT NOT NULL,base TEXT NOT NULL,intent TEXT NOT NULL,expires INTEGER NOT NULL,status TEXT NOT NULL,reviewer TEXT);
CREATE INDEX proposal_queue ON proposals(owner,project,logical,seq);
CREATE TABLE proposal_history(seq INTEGER PRIMARY KEY,proposal TEXT REFERENCES proposals(id),actor TEXT NOT NULL,event TEXT NOT NULL,evidence TEXT,at INTEGER DEFAULT(unixepoch()));
`,
  down(db) {
    if (db.prepare('SELECT 1 FROM proposals LIMIT 1').get())
      throw Error('MIGRATION_ABORTED: proposal history');
    db.exec(
      'DROP TABLE proposal_history;DROP TABLE proposals;DROP TABLE ann_edges;DROP TABLE ann_vertices',
    );
  },
};
