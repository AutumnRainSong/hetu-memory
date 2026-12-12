// Disposable local smoke benchmark with synthetic inputs. This is not a production load test.
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStorageProvider } from '../src/storage/sqlite-provider.ts';
import { runMigrations } from '../src/storage/migrate.ts';
import { sessionCommand } from '../src/storage/persist.ts';
const dir = mkdtempSync(join(tmpdir(), 'hetu-bench-'));
const sp = new SqliteStorageProvider({ dbPath: join(dir, 'bench.db'), blobRoot: dir });
const writer = {
  ownerId: 'o',
  agentId: 'a',
  projectIds: ['p', 'q'],
  maxSensitivity: 'restricted',
  canReadGlobal: false,
  capabilities: ['memory:write'],
};
const reader = {
  ...writer,
  agentId: 'b',
  projectIds: ['p'],
  maxSensitivity: 'normal',
  capabilities: [],
};
const write = [],
  read = [];
const ranges = (values) => {
  const ordered = [...values].sort((a, b) => a - b);
  return {
    n: values.length,
    p95_ms: Number(ordered[Math.ceil(ordered.length * 0.95) - 1].toFixed(2)),
  };
};
try {
  runMigrations(sp.raw);
  sp.raw.exec(
    "INSERT INTO agent_state(agent_id,owner_id) VALUES('a','o'),('b','o'); INSERT INTO agent_membership VALUES('a','p'),('a','q'),('b','p')",
  );
  for (let i = 0; i < 500; i++) {
    const c = sessionCommand(
      'o',
      i % 4 === 0 ? 'q' : 'p',
      'memory canary' + i + ' ' + '记录'.repeat(128),
    );
    if (i % 4 !== 1) c.sensitivity = 'normal';
    if (i % 4 === 2) {
      c.scope.visibility = 'shared_list';
      c.scope.shared_with = ['a'];
    }
    const t = performance.now();
    await sp.persistMemory(c, () => ({ authContext: writer, jti: 'bench', exp: 4102444800 }));
    write.push(performance.now() - t);
  }
  for (let i = 0; i < 500; i++) {
    const t = performance.now();
    const result = await sp.query({ text: 'canary' + i }, reader);
    read.push(performance.now() - t);
    assert.equal(result.length, i % 4 === 3 ? 1 : 0);
  }
  assert.equal(sp.raw.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.deepEqual(sp.raw.prepare('PRAGMA foreign_key_check').all(), []);
  console.log(
    JSON.stringify({
      node: process.version,
      platform: process.platform,
      write: ranges(write),
      query: ranges(read),
      denied: 375,
      allowed: 125,
    }),
  );
} finally {
  sp.close();
  rmSync(dir, { recursive: true, force: true });
}
