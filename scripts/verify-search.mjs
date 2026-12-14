// Deterministic retrieval benchmark, no external services or user data.
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SqliteStorageProvider } from '../src/storage/sqlite-provider.ts';
import { runMigrations } from '../src/storage/migrate.ts';
import { sessionCommand, unit } from '../src/storage/persist.ts';
import { hybridRecall } from '../src/storage/fusion.ts';
import { dot } from '../src/storage/hnsw.ts';
const dir = mkdtempSync(join(tmpdir(), 'hetu-graph-'));
const opts = { dbPath: join(dir, 'test.db'), blobRoot: dir };
let sp = new SqliteStorageProvider(opts);
const auth = {
  ownerId: 'o',
  agentId: 'a',
  projectIds: ['p'],
  maxSensitivity: 'restricted',
  capabilities: ['memory:write'],
  canReadGlobal: false,
};
const resolve = () => ({ authContext: auth, jti: 'benchmark', exp: 4102444800 });
let seed = 973;
const vector = () =>
  unit(
    Float32Array.from(
      { length: 64 },
      () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32 - 0.5,
    ),
  );
const samples = [],
  write = [],
  read = [];
const p95 = (a) => Number(a.sort((x, y) => x - y)[Math.ceil(0.95 * a.length) - 1].toFixed(2));
try {
  runMigrations(sp.raw);
  sp.raw.exec(
    "INSERT INTO agent_state(agent_id,owner_id) VALUES('a','o');INSERT INTO agent_membership VALUES('a','p')",
  );
  for (let i = 0; i < 300; i++) {
    const { revisionId } = await sp.persistMemory(sessionCommand('o', 'p', 'item ' + i), resolve);
    const v = vector(),
      start = performance.now();
    await sp.indexVector(revisionId, v, auth);
    write.push(performance.now() - start);
    samples.push({ revisionId, v });
  }
  sp.close();
  sp = new SqliteStorageProvider(opts);
  let correct = 0;
  for (let i = 0; i < 100; i++) {
    const q = vector(),
      start = performance.now();
    const hits = await hybridRecall(sp, auth, 'absent', q, 8, { project: 'p', model: 'manual' });
    read.push(performance.now() - start);
    const oracle = samples
      .map((s) => ({ id: s.revisionId, score: dot(s.v, q) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 8);
    correct += oracle.filter((p) => hits.some((h) => h.revision_id === p.id)).length;
  }
  assert.deepEqual(sp.raw.prepare('PRAGMA foreign_key_check').all(), []);
  console.log(
    JSON.stringify({
      node: process.version,
      rows: samples.length,
      queries: read.length,
      first_ms: read[0],
      recallAt8: correct / 800,
      hybrid_p95_ms: p95(read),
      index_p95_ms: p95(write),
    }),
  );
  assert.ok(correct >= 760);
} finally {
  sp.close();
  rmSync(dir, { recursive: true, force: true });
}
