import { it, expect } from 'vitest';
import { sha256 } from '../../src/storage/blob-store.ts';
import { DatabaseSync } from '../../src/storage/sqlite.ts';
import { runMigrations } from '../../src/storage/migrate.ts';
import { append, digestHealth, summarize } from '../../src/storage/session.ts';
it('preserves the decision and final action within the Unicode limit', () => {
  const text = '开始。' + '甲'.repeat(300) + '决定保留原文。' + '乙'.repeat(300) + '🚀明天复查';
  const hash = sha256(JSON.stringify(['user', text]));
  const result = summarize({
    stream: 't',
    token: 'a',
    items: [{ role: 'user', id: 'i', seq: 1, text, hash }],
  });
  expect(result).toContain('决定保留原文');
  expect(result.endsWith('🚀明天复查')).toBe(true);
  expect(Array.from(result.slice(5)).length).toBeLessThanOrEqual(240);
});
it('alerts on project-local delay or backlog and clears after consumption', () => {
  const db = new DatabaseSync(':memory:');
  try {
    runMigrations(db);
    append(
      db,
      'o',
      { project: 'p', session: 's', key: 'k', role: 'user', text: 'm' },
      { quota: 20, ttlSeconds: 60 },
    );
    expect(digestHealth(db, 'o', 'q', 1, 1).alert).toBe(0);
    expect(digestHealth(db, 'o', 'p', 1, 300).alert).toBe(1);
    db.exec("UPDATE outbox SET created_at=datetime('now','-1 hour')");
    expect(digestHealth(db, 'o', 'p', 2, 300).alert).toBe(1);
    db.exec('UPDATE outbox SET consumed_at=CURRENT_TIMESTAMP');
    expect(digestHealth(db, 'o', 'p', 1, 300).alert).toBe(0);
  } finally {
    db.close();
  }
});
