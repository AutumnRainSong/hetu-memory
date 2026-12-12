import type { Migration } from '../migrate.ts';
export const migration: Migration = {
  version: 8,
  name: 'terms',
  up: `CREATE TABLE search_terms (
  term TEXT NOT NULL, revision_id TEXT NOT NULL, tf INTEGER NOT NULL,
  PRIMARY KEY (term, revision_id),
  FOREIGN KEY (revision_id) REFERENCES nodes(revision_id) ON DELETE CASCADE);
CREATE INDEX idx_search_terms_rev ON search_terms(revision_id);

`,
  down(db) {
    db.exec('DROP TABLE search_terms');
  },
};
