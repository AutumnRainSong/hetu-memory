// Use only an isolated disposable directory created by this script.
import { mkdirSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { SqliteStorageProvider } from '../src/storage/sqlite-provider.ts';
import { runMigrations } from '../src/storage/migrate.ts';
import { sessionCommand } from '../src/storage/persist.ts';
import { BlobStore, sha256 } from '../src/storage/blob-store.ts';
const [mode, root, arg] = process.argv.slice(2);
assert(['write', 'check'].includes(mode) && root);
const dbPath = join(root, 'test.db'),
  blobRoot = join(root, 'files'),
  flag = join(root, 'recovery-id');
if (mode === 'write') {
  mkdirSync(root);
  mkdirSync(blobRoot);
  writeFileSync(flag, randomUUID(), { flag: 'wx' });
} else assert(existsSync(dbPath) && existsSync(blobRoot) && existsSync(flag));
const batch = readFileSync(flag, 'utf8');
const sp = new SqliteStorageProvider({ dbPath, blobRoot });
const authContext = {
  ownerId: 'o',
  agentId: 'a',
  projectIds: ['p'],
  maxSensitivity: 'restricted',
  canReadGlobal: false,
  capabilities: ['memory:write'],
};
const text = (i) => 'recoverycanary' + i + ' ' + batch + ' ' + '验'.repeat(1024);
try {
  if (mode === 'write') {
    const n = Number(arg ?? 5000);
    assert(Number.isSafeInteger(n) && n > 0 && n <= 100000);
    runMigrations(sp.raw);
    sp.raw.exec(
      "INSERT INTO agent_state(agent_id,owner_id) VALUES('a','o');INSERT INTO agent_membership VALUES('a','p')",
    );
    for (let i = 1; i <= n; i++) {
      await sp.persistMemory(sessionCommand('o', 'p', text(i)), () => ({
        authContext,
        jti: 'recover',
        exp: 4102444800,
      }));
      console.log(JSON.stringify({ batch, committed: i }));
    }
  } else {
    const receipt = JSON.parse(
      arg.startsWith('@') ? readFileSync(arg.slice(1), 'utf8').replace(/^\uFEFF/, '') : arg,
    );
    assert(
      receipt.batch === batch &&
        Number.isSafeInteger(receipt.committed) &&
        receipt.committed > 0 &&
        receipt.committed <= 100000,
    );
    const db = sp.raw;
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    const rows = db
      .prepare(
        "SELECT n.revision_id,n.content_hash,n.content_ref,b.gen FROM nodes n JOIN blob_refs r ON r.revision_id=n.revision_id AND r.blob_ref=n.content_ref JOIN blob_objects b ON b.owner_key=r.owner_key AND b.blob_ref=r.blob_ref AND r.gen=b.gen WHERE b.state='ACTIVE' AND r.kind='main'",
      )
      .all();
    assert.equal(rows.length, db.prepare('SELECT count(*) n FROM nodes').get().n);
    assert(rows.length >= receipt.committed);
    const expected = new Map(
      Array.from({ length: rows.length }, (_, i) => [sha256(text(i + 1)), i + 1]),
    );
    const store = new BlobStore(blobRoot);
    const indexed = db.prepare('SELECT 1 FROM search_terms WHERE revision_id=? AND term=?');
    for (const row of rows) {
      const i = expected.get(row.content_hash);
      assert(i);
      await store.readVerified(BlobStore.genRefFor(row.content_ref, row.gen), row.content_hash);
      assert(indexed.get(row.revision_id, 'recoverycanary' + i));
      expected.delete(row.content_hash);
    }
    assert.equal(expected.size, 0);
    assert.equal(
      (await sp.query({ text: 'recoverycanary' + receipt.committed }, authContext)).length,
      1,
    );
    const pending = db.prepare("SELECT count(*) n FROM blob_objects WHERE state='WRITING'").get().n;
    console.log(
      JSON.stringify({ batch, confirmed: receipt.committed, verified: rows.length, pending }),
    );
    if (pending) process.exitCode = 2;
  }
} finally {
  sp.close();
}
