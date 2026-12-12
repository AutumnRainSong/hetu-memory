import { it, expect } from 'vitest';
import { DatabaseSync } from '../../src/storage/sqlite.ts';
import { runMigrations, rollbackTo } from '../../src/storage/migrate.ts';
import { deadLetters, requeueCleanup } from '../../src/storage/blob-lifecycle.ts';
it('012 upgrade keeps outstanding jobs, their physical identities and failure counts', () => {
  const db = new DatabaseSync(':memory:');
  try {
    runMigrations(db, { target: 12 });
    const insert = db.prepare(
      "INSERT INTO blob_cleanup_tasks(owner_key,blob_ref,kind,status,retry_count,last_error,tombstone_token,tombstone_state) VALUES('o',?,'main','failed',?,'private path',?,'isolated')",
    );
    insert.run('a', 4, 'aa');
    insert.run('b', 5, 'bb');
    runMigrations(db);
    runMigrations(db);
    expect(
      db
        .prepare(
          'SELECT job_state,attempt_count,last_error,tombstone_token FROM blob_cleanup_tasks ORDER BY seq',
        )
        .all(),
    ).toEqual([
      {
        job_state: 'retry_wait',
        attempt_count: 4,
        last_error: 'LEGACY_ERROR',
        tombstone_token: 'aa',
      },
      {
        job_state: 'dead_letter',
        attempt_count: 5,
        last_error: 'LEGACY_ERROR',
        tombstone_token: 'bb',
      },
    ]);
    expect(() => rollbackTo(db, 12)).toThrow('unresolved cleanup');
    expect(db.prepare('SELECT max(version) v FROM schema_migrations').get()?.v).toBe(15);
    expect(deadLetters(db)).toHaveLength(1);
    expect(requeueCleanup(db, 2)).toBe(true);
    expect(
      db.prepare('SELECT tombstone_token,retry_count FROM blob_cleanup_tasks WHERE seq=2').get(),
    ).toEqual({ tombstone_token: 'bb', retry_count: 5 });
  } finally {
    db.close();
  }
});
