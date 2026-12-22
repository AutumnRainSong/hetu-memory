// Snapshot the source through SQLite (including committed WAL pages), upgrade only the copy.
import { BlobStore, ownerKeyFor } from '../src/storage/blob-store.ts';
import { lstatSync } from 'node:fs';
import { backup } from 'node:sqlite';
import { DatabaseSync } from '../src/storage/sqlite.ts';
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
    const root = process.env.HETU_AUDIT_BLOBS;
    let attachments = null;
    if (root !== undefined) {
      if (!lstatSync(root).isDirectory()) throw Error('INVALID_BLOB_ROOT');
      const store = new BlobStore(root);
      if (
        db
          .prepare(
            `SELECT 1 FROM nodes n LEFT JOIN forgotten_nodes f ON n.revision_id=f.revision_id
        WHERE (coalesce(f.previous,n.content_state)='FULL' AND NOT EXISTS
        (SELECT 1 FROM blob_refs r WHERE r.revision_id=n.revision_id AND r.kind='main' AND r.blob_ref=n.content_ref))
        OR (coalesce(f.previous,n.content_state)='MINIMIZED' AND NOT EXISTS
        (SELECT 1 FROM blob_refs r WHERE r.revision_id=n.revision_id AND r.kind='archive' AND r.blob_ref=coalesce(n.minimized_blob_ref,f.archive_ref)))`,
          )
          .get()
      )
        throw Error('MISSING_REFERENCE');
      const checked = new Set();
      for (const r of db
        .prepare(
          `SELECT r.*,n.owner_id,n.content_hash AS expected,b.state,b.content_hash AS actual,b.quarantine_reason
        FROM blob_refs r LEFT JOIN nodes n ON n.node_id=r.node_id AND n.revision_id=r.revision_id
        LEFT JOIN blob_objects b ON b.owner_key=r.owner_key AND b.blob_ref=r.blob_ref AND b.gen=r.gen AND b.kind=r.kind`,
        )
        .iterate()) {
        if (
          !r.owner_id ||
          r.owner_key !== ownerKeyFor(r.owner_id) ||
          r.state !== 'ACTIVE' ||
          r.quarantine_reason !== null ||
          r.expected !== r.actual
        )
          throw Error('INVALID_REFERENCE');
        const path = BlobStore.genRefFor(r.blob_ref, r.gen);
        if (!checked.has(path)) await store.readVerified(path, r.expected);
        checked.add(path);
      }
      attachments = checked.size;
    }
    console.log(
      JSON.stringify({
        from: versions.length,
        to: MIGRATIONS.at(-1).version,
        applied: result.applied,
        verified: before.length,
        attachments,
        integrity: 'ok',
      }),
    );
  } finally {
    db.close();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
