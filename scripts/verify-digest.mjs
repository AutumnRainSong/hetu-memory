// Synthetic session workload. Keep the same database across all batches.
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { strict as assert } from 'node:assert';
import { setTimeout as wait } from 'node:timers/promises';
import { SqliteStorageProvider } from '../src/storage/sqlite-provider.ts';
import { runMigrations } from '../src/storage/migrate.ts';
import { digestHealth } from '../src/storage/session.ts';
const duration = Number(process.argv[2] ?? 10);
if (!Number.isSafeInteger(duration) || duration < 1 || duration > 604800)
  throw Error('EXPECTED_SECONDS');
const dir = mkdtempSync(join(tmpdir(), 'digest-soak-'));
const options = { dbPath: join(dir, 'db'), blobRoot: join(dir, 'files') };
const authContext = {
  ownerId: 'qa',
  agentId: 'writer',
  projectIds: ['p'],
  maxSensitivity: 'restricted',
  canReadGlobal: false,
  capabilities: ['memory:write'],
};
const principal = () => ({ authContext, jti: 'soak', exp: 4102444800 });
let sp = new SqliteStorageProvider(options);
try {
  runMigrations(sp.raw);
  sp.raw.exec(
    "INSERT INTO agent_state(agent_id,owner_id) VALUES('writer','qa');INSERT INTO agent_membership VALUES('writer','p')",
  );
  const start = performance.now();
  let batches = 0,
    latencies = [];
  do {
    const turnStart = performance.now();
    for (let n = 0; n < 8; n++) {
      const marker = 'action' + batches + 'x' + n;
      const text =
        '上下文。' +
        '内容'.repeat(150) +
        '决定执行 ' +
        marker +
        '。' +
        '说明'.repeat(160) +
        '下一轮复查。';
      await sp.ingestEvent(
        { role: n % 2 ? 'assistant' : 'user', session: 'stable', project: 'p', key: marker, text },
        { quota: 1024 ** 3, ttlSeconds: 86400 },
        principal,
      );
    }
    assert.equal(digestHealth(sp.raw, 'qa', 'p', 8, 300).alert, 1);
    const digest = await sp.digestNext('p', principal);
    assert(digest);
    assert.equal(digestHealth(sp.raw, 'qa', 'p', 8, 300).pending, 0);
    for (const n of [0, 7])
      assert.equal(
        (await sp.query({ text: 'action' + batches + 'x' + n }, authContext))[0]?.revision_id,
        digest.revisionId,
      );
    latencies.push(performance.now() - turnStart);
    batches++;
    const elapsed = (performance.now() - start) / 1000;
    if (batches % 60 === 0 || elapsed >= duration) {
      latencies.sort((a, b) => a - b);
      console.log(
        JSON.stringify({
          seconds: Math.round(elapsed),
          batches,
          events: batches * 8,
          windowP95ms: Math.round(latencies[Math.ceil(latencies.length * 0.95) - 1]),
          rss: process.memoryUsage().rss,
          dbBytes:
            sp.raw.prepare('PRAGMA page_count').get().page_count *
            sp.raw.prepare('PRAGMA page_size').get().page_size,
        }),
      );
      latencies = [];
    }
    if (elapsed >= duration) break;
    await wait(Math.min(1000, Math.max(0, (duration - elapsed) * 1000)));
  } while (true);
  sp.close();
  sp = new SqliteStorageProvider(options);
  assert.equal(sp.raw.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.deepEqual(sp.raw.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(
    sp.raw.prepare('SELECT count(*) n FROM digest_sources WHERE revision IS NOT NULL').get().n,
    batches * 8,
  );
  assert.equal(await sp.digestNext('p', principal), null);
} finally {
  sp.close();
  rmSync(dir, { recursive: true, force: true });
}
