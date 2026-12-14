// Snapshot the source through SQLite (including committed WAL pages), upgrade only the copy.
import { backup, DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMigrations, MIGRATIONS } from '../src/storage/migrate.ts';
const [file, manifest] = process.argv.slice(2);
if (!file) throw Error('EXPECTED_EXISTING_DATABASE');
const opts = {
  legacyOwnerId: process.env.HETU_LEGACY_OWNER,
  legacyScopeManifest: manifest
    ? JSON.parse(readFileSync(manifest, 'utf8').replace(/^\uFEFF/, ''))
    : undefined,
};
const dir = mkdtempSync(join(tmpdir(), 'hetu-rehearsal-'));
try {
  const path = join(dir, 'copy.db');
  const src = new DatabaseSync(file, { readOnly: true });
  try {
    await backup(src, path);
  } finally {
    src.close();
  }
  const db = new DatabaseSync(path);
  try {
    const versions = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all();
    if (!versions.length || versions.some(({ version }, i) => version !== MIGRATIONS[i]?.version))
      throw Error('UNSUPPORTED_SCHEMA');
    const ids = () =>
      db.prepare('SELECT node_id,revision_id,content_hash FROM nodes ORDER BY revision_id').all();
    const before = ids();
    const result = runMigrations(db, opts);
    if (JSON.stringify(before) !== JSON.stringify(ids())) throw Error('IDENTITY_CHANGED');
    if (
      db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get()
    )
      throw Error('BROKEN_COPY');
    if (runMigrations(db, opts).applied.length) throw Error('NOT_IDEMPOTENT');
    console.log(
      JSON.stringify({
        from: versions.length,
        to: MIGRATIONS.at(-1).version,
        applied: result.applied,
        verified: before.length,
        integrity: 'ok',
      }),
    );
  } finally {
    db.close();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
