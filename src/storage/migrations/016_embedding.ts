import type { Migration } from '../migrate.ts';
export const migration: Migration = {
  version: 16,
  name: 'embedding-model-identity',
  up: `CREATE TABLE embedding_retry(revision_id TEXT PRIMARY KEY REFERENCES nodes(revision_id) ON DELETE CASCADE,model TEXT NOT NULL,due INTEGER NOT NULL);
 ALTER TABLE embeddings ADD COLUMN model TEXT NOT NULL DEFAULT 'manual';`,
  down(db) {
    // Older readers compare by dimension alone. Discard regenerable projections.
    db.exec(
      "DROP TABLE embedding_retry; DELETE FROM embeddings WHERE model<>'manual'; ALTER TABLE embeddings DROP COLUMN model",
    );
  },
};
