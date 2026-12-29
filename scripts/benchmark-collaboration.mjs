// Run with node --experimental-transform-types scripts/benchmark-collaboration.mjs [rounds].
// Independent stdio clients and a throwaway project, no model or user data.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
// From the repository root, run the same workload against a compiled package
// with HeTu/runtime/node scripts/benchmark-collaboration.mjs 12 --bundle.
import { fileURLToPath } from 'node:url';
const packaged=process.argv[3]==='--bundle';
const entry=name=>new URL((packaged?'../HeTu/src/':'../src/')+name+(packaged?'.mjs':'.ts'),import.meta.url);
const {openLocalProject,defaultProjectSettings}=await import(entry('host/local-project'));
const {DatabaseSync}=await import(entry('storage/sqlite'));
const runtime=packaged?[]:['--experimental-transform-types'];

const rounds = Number(process.argv[2] ?? 8);
assert.ok(Number.isSafeInteger(rounds) && rounds > 0 && rounds <= 500);
const dir = mkdtempSync(join(tmpdir(), 'hetu-parallel-'));
const root = join(dir, 'project');
const children = [],
  notices = [];
let retries = 0;
function sample() {
  if (process.platform !== 'linux') return;
  try {
    let rssKiB = 0,
      cpuTicks = 0;
    for (const { proc } of children) {
      const base = '/proc/' + proc.pid;
      rssKiB += Number(readFileSync(base + '/status', 'utf8').match(/VmRSS:\s+(\d+)/)[1]);
      const row = readFileSync(base + '/stat', 'utf8')
        .split(') ')[1]
        .split(' ');
      cpuTicks += Number(row[11]) + Number(row[12]);
    }
    return { rssKiB, cpuTicks };
  } catch {
    return;
  }
}
function client(i) {
  const { agentEnv } = openLocalProject(root, undefined, 'mcp', true, 'dev' + i);
  const proc = spawn(process.execPath, [...runtime,fileURLToPath(entry('host/stdio'))], {
    env: { ...process.env, ...agentEnv, HETU_LOCAL_MCP: '1' },
    timeout: 300000,
  });
  const closed = once(proc, 'close');
  children.push({ proc, closed });
  let id = 0;
  const replies = new Map();
  createInterface({ input: proc.stdout }).on('line', (line) => {
    const frame = JSON.parse(line);
    if (frame.method) {
      assert.deepEqual(frame, {
        jsonrpc: '2.0',
        method: 'notifications/resources/updated',
        params: { uri: 'hetu://project/work' },
      });
      notices.push(i);
      return;
    }
    const pending = replies.get(frame.id);
    assert.ok(pending);
    replies.delete(frame.id);
    if (frame.error) pending.reject(Error(frame.error.message));
    else pending.resolve(frame.result);
  });
  let stopped;
  const stop = (error) => {
    stopped ??= error;
    for (const pending of replies.values()) pending.reject(stopped);
    replies.clear();
  };
  proc.stdin.on('error',stop);
  proc.on('close', (code) => stop(Error('worker closed: '+code)));

  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      if(stopped)return reject(stopped);
      replies.set(++id, { resolve, reject });
      proc.stdin.write(JSON.stringify({ id, jsonrpc: '2.0', method, params }) + '\n');
    });
  async function tool(name, args = {}, reject = false) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const r = await rpc('tools/call', { name, arguments: args });
      if (reject) {
        assert.equal(r.isError, true);
        return;
      }
      if (!r.isError) return JSON.parse(r.content[0].text);
      if (!r.content[0].text.startsWith('CONTEXT_CHANGED_RETRY'))
        throw Error(name + ': ' + r.content[0].text);
      retries++;
      await sleep(10 + attempt * 10);
    }
    throw Error('retries exhausted');
  }
  return { tool, rpc, proc, closed };
}
const stats = (values) => ({
  count: values.length,
  p95ms: Math.round(values.sort((x, y) => x - y)[Math.ceil(values.length * 0.95) - 1]),
});
async function timed(samples, call) {
  const t = performance.now();
  const result = await call();
  samples.push(performance.now() - t);
  return result;
}
try {
  openLocalProject(root, defaultProjectSettings);
  const clients = Array.from({ length: 10 }, (_, i) => client(i));
  await Promise.all(clients.map((c) => c.rpc('initialize')));
  const [writer, reader, unrelated, second] = clients;
  const topic = 'GET /orders';
  const reports = await Promise.all(
    clients.map((c, i) =>
      c.tool(
        'report_work',
        i === 0 || i === 3
          ? { workingOn: ['src/orders.ts'], provides: [topic] }
          : i === 1
            ? { dependsOn: [topic] }
            : { workingOn: ['src/worker' + i + '.ts'] },
      ),
    ),
  );
  assert.equal((await reader.tool('work_status')).alerts.length, 2);
  assert.equal(
    (await writer.tool('work_status')).alerts.filter((a) => a.kind === 'overlap').length,
    2,
  );
  await Promise.all(
    [reader, unrelated].map((c) => c.rpc('resources/subscribe', { uri: 'hetu://project/work' })),
  );
  await Promise.all(
    [writer, second].map((c, i) =>
      c.tool('propose_change', { topic, base: '', text: 'candidate ' + i }),
    ),
  );
  for (let i = 0; i < 60 && !notices.includes(1); i++) await sleep(100);
  assert.ok(notices.includes(1));
  const ctx = await reader.tool('sync_context', { session: 'same' });
  assert.equal(ctx.collaboration.alerts[0].kind, 'conflict');
  assert.ok(!JSON.stringify(ctx).includes('candidate'));
  const reused = await reader.tool('sync_context', {
    session: 'same',
    known: [ctx.collaboration.key],
  });
  assert.deepEqual(reused.retain, [ctx.collaboration.key]);
  assert.equal(reused.collaboration, undefined);
  assert.deepEqual((await unrelated.tool('work_status')).alerts, []);
  await writer.tool('finish_work', { version: reports[1].version }, true);
  const ids = new Set(),
    results = [];
  for (const count of [5, 10]) {
    const writes = [],
      reads = [];
    const group = clients.slice(0, count);
    const start = performance.now(),
      baseline = sample();
    let peak = 0;
    for (let r = 0; r < rounds; r++) {
      await Promise.all(
        group.map(async (c, i) => {
          const w = async () => {
            const result = await timed(writes, () =>
              c.tool('remember', { text: 'parallel ' + count + ' writer ' + i + ' round ' + r }),
            );
            assert.ok(result.revisionId);
            ids.add(result.revisionId);
          };
          const read = async () => {
            const status = await timed(reads, () =>
              c.tool('sync_context', { query: 'parallel', session: 'dev' + i }),
            );
            assert.ok(Array.isArray(status.items));
          };
          if (i % 2) {
            await w();
            await read();
          } else {
            await read();
            await w();
          }
        }),
      );
      peak = Math.max(peak, sample()?.rssKiB ?? 0);
    }
    const final = sample();
    const ms = Math.round(performance.now() - start);
    const measurements =
      baseline && final
        ? {
            sampledTotalPeakMiB: Math.round(peak / 1024),
            childCpuSeconds:
              (final.cpuTicks - baseline.cpuTicks) /
              Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' })),
          }
        : {};
    results.push({ count, ms, writes: stats(writes), reads: stats(reads), ...measurements });
  }
  assert.equal(ids.size, 15 * rounds);
  const recovered = new Set();
  let after;
  do {
    const page = await reader.tool('memory_changes', after ? { after } : {});
    assert.ok(!page.reset && !page.blocked);
    for (const item of page.items) {
      assert.ok(!recovered.has(item.revisionId) && ids.has(item.revisionId));
      recovered.add(item.revisionId);
    }
    if (!page.more) break;
    assert.ok(page.cursor && after !== page.cursor);
    after = page.cursor;
  } while (true);
  assert.equal(recovered.size, ids.size);
  assert.ok(!notices.includes(2), 'unrelated worker received a change');
  // A crash must bypass the new graceful signal handler.
  second.proc.kill('SIGKILL');
  await second.closed;
  const dbFile = join(root, 'memory.sqlite');
  const db = new DatabaseSync(dbFile);
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM nodes').get().n, ids.size);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
    if (process.platform !== 'win32') {
      unrelated.proc.kill('SIGTERM');
      await unrelated.closed;
      assert.equal(db.prepare('SELECT count(*) AS n FROM work_presence WHERE version=?').get(reports[2].version).n,0);
    }
    // Do not advance the clock. A peer must stop reporting a dead process immediately.
    assert.equal((await reader.tool('work_status')).alerts.length, 1);
    assert.equal(
      (await reader.tool('sync_context', { session: 'after-compression' })).collaboration.alerts[0]
        .kind,
      'conflict',
    );
    console.log(
      JSON.stringify({
        rounds,
        results,
        retries,
        recovered: recovered.size,
        notices,
        dbBytes: statSync(dbFile).size,
      }),
    );
  } finally {
    db.close();
  }
} finally {
  for (const child of children)
    if (child.proc.exitCode === null && !child.proc.killed) child.proc.stdin.end();
  await Promise.allSettled(children.map((c) => c.closed));
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
