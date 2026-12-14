// Independent labels stay outside the index. Only anonymous aggregate scores are printed.
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { SqliteStorageProvider } from '../src/storage/sqlite-provider.ts';
import { runMigrations } from '../src/storage/migrate.ts';
import { sessionCommand } from '../src/storage/persist.ts';
import { offlineModel } from '../src/host/offline.ts';
import { hybridRecall } from '../src/storage/fusion.ts';
const input = readFileSync(process.argv[2]);
const { docs, queries } = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(input));
const valid = (t) => typeof t === 'string' && t.trim() && t.length <= 2048;
assert(
  Array.isArray(docs) &&
    docs.length >= 3 &&
    docs.every(valid) &&
    new Set(docs).size === docs.length,
);
assert(
  Array.isArray(queries) &&
    queries.length > 0 &&
    queries.every(
      ({ text, expected }) =>
        valid(text) && Number.isSafeInteger(expected) && expected >= 0 && expected < docs.length,
    ),
);
assert(new Set(queries.map((q) => q.text)).size === queries.length);
const model = offlineModel();
const dir = mkdtempSync(join(tmpdir(), 'hetu-eval-'));
const authContext = {
  ownerId: 'o',
  agentId: 'a',
  projectIds: ['p'],
  maxSensitivity: 'restricted',
  canReadGlobal: false,
  capabilities: ['memory:write'],
};
const resolve = () => ({ authContext, jti: 'evaluation', exp: 4102444800 });
const sp = new SqliteStorageProvider({ dbPath: join(dir, 'db'), blobRoot: join(dir, 'files') });
try {
  runMigrations(sp.raw);
  sp.raw.exec(
    "INSERT INTO agent_state(agent_id,owner_id) VALUES('a','o');INSERT INTO agent_membership VALUES('a','p')",
  );
  const ids = [];
  for (const doc of docs)
    ids.push((await sp.persistMemory(sessionCommand('o', 'p', doc), resolve)).revisionId);
  for (let n = 0; n < docs.length;) {
    const batch = await sp.embedPending('p', resolve, model);
    assert(batch.processed > 0 && !batch.failed);
    n += batch.processed;
  }
  const score = () => ({ top1: 0, top3: 0, misses: [] });
  const bm25 = score(),
    hybrid = score();
  for (const [i, { text, expected }] of queries.entries()) {
    const record = (stats, hits) => {
      const rank = hits.slice(0, 3).findIndex((hit) => hit.revision_id === ids[expected]);
      if (rank === 0) stats.top1++;
      if (rank >= 0) stats.top3++;
      else stats.misses.push(i);
    };
    record(bm25, await sp.query({ text }, authContext));
    record(
      hybrid,
      await hybridRecall(sp, authContext, text, await model.encode(text), 3, {
        project: 'p',
        model: model.id,
      }),
    );
  }
  console.log(
    JSON.stringify({
      dataset: createHash('sha256').update(input).digest('hex'),
      model: model.id,
      documents: docs.length,
      questions: queries.length,
      bm25,
      hybrid,
    }),
  );
} finally {
  sp.close();
  rmSync(dir, { recursive: true, force: true });
}
