import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStorageProvider } from '../src/storage/sqlite-provider.ts';
import { runMigrations } from '../src/storage/migrate.ts';
import { sessionCommand } from '../src/storage/persist.ts';
import { hybridRecall } from '../src/storage/fusion.ts';
import { offlineModel } from '../src/host/offline.ts';
import { advise } from '../src/coordination/advisor.ts';
import { openPrivateMemory } from '../src/host/private-memory.ts';
import { randomBytes } from 'node:crypto';
const pairs = [
  ['确定无误后再做数据迁移', 'transfer'],
  ['每周创建一次快照', 'backup'],
  ['成员离职后应取消访问权限', 'authentication'],
  ['新同事负责接手未完成的工作', 'handoff'],
  ['排查系统查询耗时过长的问题', 'latency'],
  ['团队对本次提案进行了投票', 'decision'],
  ['在聊天结束后自动总结', 'digest'],
  ['将过期材料移入归档', 'archive'],
  ['判断问题是否值得分工', 'parallel'],
  ['核算每月预算', 'cost'],
  ['从历史记录中查找相关信息', 'retrieval'],
  ['个人观点应当保密', 'private'],
];
const prompts = [
  ['请分别独立提出几种思路并选优', 'independent'],
  ['请比较多个候选', 'independent'],
  ['独立评估三套实现', 'independent'],
  ['先选优再分工实现', 'hybrid'],
  ['先探索然后协作实施', 'hybrid'],
  ['先比较方案再分工', 'hybrid'],
  ['分工开发两个模块', 'collaborative'],
  ['多人并行处理不同子任务', 'collaborative'],
  ['请协作拆解并完成工作', 'collaborative'],
  ['修好这个错别字', 'single'],
  ['整理工作记录', 'single'],
  ['回答简单问题', 'single'],
];
const dir = mkdtempSync(join(tmpdir(), 'hetu-local-'));
const options = { dbPath: join(dir, 'db'), blobRoot: join(dir, 'files') };
let sp = new SqliteStorageProvider(options);
const authContext = {
  ownerId: 'o',
  agentId: 'a',
  projectIds: ['p'],
  maxSensitivity: 'restricted',
  canReadGlobal: false,
  capabilities: ['memory:write'],
};
const resolve = () => ({ authContext, jti: 'test', exp: 4102444800 });
let priv;
try {
  runMigrations(sp.raw);
  sp.raw.exec(
    "INSERT INTO agent_state(agent_id,owner_id) VALUES('a','o'); INSERT INTO agent_membership VALUES('a','p')",
  );
  const ids = [];
  for (const [phrase] of pairs)
    ids.push((await sp.persistMemory(sessionCommand('o', 'p', phrase), resolve)).revisionId);
  const model = offlineModel();
  const t = performance.now();
  assert.deepEqual(await sp.embedPending('p', resolve, model), {
    processed: pairs.length,
    failed: 0,
  });
  const index = performance.now() - t;
  sp.close();
  sp = new SqliteStorageProvider(options);
  const q = [],
    reads = [];
  const p95 = (a) =>
    Number([...a].sort((x, y) => x - y)[Math.ceil(a.length * 0.95) - 1].toFixed(3));
  let top1 = 0,
    top3 = 0;
  for (let i = 0; i < pairs.length * 10; i++) {
    const n = i % pairs.length;
    const text = pairs[n][1],
      start = performance.now();
    const result = await hybridRecall(sp, authContext, text, await model.encode(text), 3, {
      project: 'p',
      model: model.id,
    });
    q.push(performance.now() - start);
    if (i < pairs.length) {
      if (result[0]?.revision_id === ids[n]) top1++;
      if (result.some((h) => h.revision_id === ids[n])) top3++;
    }
  }
  priv = openPrivateMemory(dir, randomBytes(32), sp, 'p', resolve);
  await priv.save('context', 0, ids[0], 'private note');
  for (let i = 0; i < 200; i++) {
    const start = performance.now();
    assert.equal((await priv.load('context')).note.text, 'private note');
    reads.push(performance.now() - start);
  }
  const correct = prompts.filter(([text, want]) => advise(text).suggestion.mode === want).length;
  console.log(
    JSON.stringify({
      node: process.version,
      queries: pairs.length,
      top1,
      top3,
      advice: correct,
      prompts: prompts.length,
      batchMs: Number(index.toFixed(2)),
      coldQueryMs: Number(q[0].toFixed(2)),
      queryP95: p95(q),
      noteP95: p95(reads),
    }),
  );
} finally {
  priv?.close();
  sp.close();
  rmSync(dir, { recursive: true, force: true });
}
