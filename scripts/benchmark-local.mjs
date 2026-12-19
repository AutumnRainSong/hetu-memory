// Local synthetic benchmark. Writes only to an isolated temporary project.
// Run with Node 24: node --experimental-transform-types scripts/benchmark-local.mjs
import { createHash } from 'node:crypto';
import { SqliteStorageProvider } from '../src/storage/sqlite-provider.ts';
import { runMigrations } from '../src/storage/migrate.ts';
import { sessionCommand, unit } from '../src/storage/persist.ts';
import { dot } from '../src/storage/hnsw.ts';
import { hybridRecall } from '../src/storage/fusion.ts';
import { bindings } from '../src/host/connections.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const root = mkdtempSync(join(tmpdir(), 'hetu-bench-'));
const opts = { dbPath: join(root, 'bench.db'), blobRoot: root };
let sp = new SqliteStorageProvider(opts);
const auth = {
  ownerId: 'o',
  agentId: 'a',
  projectIds: ['p'],
  maxSensitivity: 'restricted',
  capabilities: ['memory:write'],
  canReadGlobal: false,
};
const principal = () => ({ authContext: auth, jti: 'bench', exp: 4102444800 });
const scope = { layer: 'project', project_id: 'p' };
const rows = 1000,
  queries = 120;
let seed = 973;
const next = () =>
  unit(
    Float32Array.from(
      { length: 64 },
      () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32 - 0.5,
    ),
  );
const data = Array.from({ length: rows + queries }, next);
const timings = {};
async function measure(label, fn) {
  const t = performance.now();
  const r = await fn();
  (timings[label] ??= []).push(performance.now() - t);
  return r;
}
const summarize = () =>
  Object.fromEntries(
    Object.entries(timings).map(([k, l]) => {
      const sorted = l.slice().sort((a, b) => a - b);
      const p = (x) => Number(sorted[Math.ceil(x * l.length) - 1].toFixed(3));
      return [k, [p(0.5), p(0.95), p(0.99)]];
    }),
  );
const texts = [
  '退款金额核对完成，订单导出保留旧字段 total，新增 amount。',
  '重新生成库存同步报表，检查库存变动、出库时间。',
  '更新发票验证规则后，复核重复开票的客户清单。',
  '发货状态已经更新，下个会话继续处理超时重试。',
];
const ids = [];
const checks = [];
let immediateSelf = 0;
try {
  runMigrations(sp.raw);
  sp.raw.exec(
    "INSERT INTO agent_state(agent_id,owner_id) VALUES('a','o');INSERT INTO agent_membership VALUES('a','p')",
  );
  for (let i = 0; i < rows; i++) {
    const text =
      texts[i % 4] +
      ' 订单 ' +
      i +
      ' batch' +
      (i % 37) +
      ' ' +
      Array.from({ length: 24 }, (_, j) => 'field' + ((i + j) % 80)).join(' ');
    const { revisionId } = await measure('write', () =>
      sp.persistMemory(sessionCommand('o', 'p', text), principal),
    );
    ids.push(revisionId);
    await measure('index', () => sp.indexVector(revisionId, data[i], auth));
    if (i % 10 === 9) {
      const visible = await measure('immediate', () =>
        sp.vectorSearch(data[i], 8, auth, { model: 'manual', project: 'p' }),
      );
      if (visible.some((h) => h.revision_id === revisionId)) immediateSelf++;
    }
  }
  sp.close();
  sp = new SqliteStorageProvider(opts);
  const quantized = new SqliteStorageProvider({ ...opts, vectorInt8: true });
  try {
    const idsMap = new Map(ids.map((v, i) => [v, i]));
    const db = sp.raw;
    const options = { model: 'manual', project: 'p' };
    await sp.query({ text: '退款', scope }, auth);
    await sp.vectorSearch(data[0], 8, auth, options);
    let correct = 0,
      hybridCorrect = 0;
    for (let i = 0; i < queries; i++) {
      const q = data[rows + i];
      const truth = data
        .slice(0, rows)
        .map((x, k) => ({ k, v: dot(x, q) }))
        .sort((a, b) => b.v - a.v)
        .slice(0, 8);
      const text = [
        '退款 amount',
        'batch' + (i % 37),
        'missing',
        '订单',
        '库存 报表',
        'field' + (i % 80),
      ][i % 6];
      const lex = await measure('bm25', () => sp.query({ text, scope }, auth));

      checks.push(lex.map((h) => [idsMap.get(h.revision_id), Number(h.score.toPrecision(12))]));
      assert.equal(lex.length === 0, text === 'missing');
      const baseline = () => measure('vector', () => sp.vectorSearch(q, 8, auth, options));
      const accelerated = () =>
        measure('vectorInt8', () => quantized.vectorSearch(q, 8, auth, options));
      // Alternate which connection runs first to avoid a consistent warm-cache advantage.
      const [hits, filtered] =
        i % 2 ? [await baseline(), await accelerated()] : [await accelerated(), await baseline()];
      assert.deepEqual(filtered, hits);
      const hybrid = await measure('hybridVectorOnly', () =>
        hybridRecall(sp, auth, 'missing', q, 8, options),
      );
      await measure('hybridMixed', () => hybridRecall(sp, auth, text, q, 8, options));
      correct += truth.filter((p) => hits.some((h) => ids[p.k] === h.revision_id)).length;
      hybridCorrect += truth.filter((p) => hybrid.some((h) => ids[p.k] === h.revision_id)).length;
      await measure('get', () => sp.get({ kind: 'revision', revisionId: ids[i] }, auth));
    }
    for (let i = 0; i < 32; i++) {
      const alias = 'client' + i;
      writeFileSync(
        join(root, 'binding-mcp-' + alias + '.json'),
        JSON.stringify({ id: alias, alias, client: 'mcp' }),
      );
      writeFileSync(
        join(root, 'mcp-' + (90000000 + i) + '.lease'),
        JSON.stringify({ id: alias, at: Date.now() - 60000 }),
      );
    }
    writeFileSync(
      join(root, 'mcp-' + process.pid + '.lease'),
      JSON.stringify({ id: 'client0', at: Date.now() }),
    );
    for (let i = 0; i < queries; i++) {
      const links = await measure('bindings32', () => bindings(root, 'agent'));
      assert.equal(links.filter((l) => l.status === 'MCP 通道在线').length, 1);
    }
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

    console.log(
      JSON.stringify({
        rows,
        queries,
        identicalInt8Queries: queries,
        immediateSelfOf100: immediateSelf,
        node: process.version,
        order: 'p50/p95/p99 ms',
        ms: summarize(),
        bm25Checksum: createHash('sha256').update(JSON.stringify(checks)).digest('hex'),
        recallAt8: correct / (queries * 8),
        hybridRecallAt8: hybridCorrect / (queries * 8),
      }),
    );
  } finally {
    quantized.close();
  }
} finally {
  sp.close();
  rmSync(root, { force: true, recursive: true });
}
