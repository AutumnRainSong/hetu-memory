import { it, expect } from 'vitest';
import { advise, proposeSchedule } from '../../src/coordination/advisor.ts';
import { asRevisionId } from '../../src/storage/types.ts';
import { offlineModel } from '../../src/host/offline.ts';
import { dot } from '../../src/storage/hnsw.ts';
it('offline indexing supports bilingual context, corpus fingerprints and unseen terms', async () => {
  const model = offlineModel();
  const cases = [
    ['导出记录', 'transfer'],
    ['删掉并清除', 'purge'],
    ['性能优化', 'latency'],
    ['确认登录权限', 'authentication'],
    ['任务接手', 'handoff'],
    ['历史快照', 'backup'],
  ];
  const refs = await Promise.all(cases.map(([, term]) => model.encode(term)));
  for (const [i, [text]] of cases.entries()) {
    const v = await model.encode(text);
    const scores = refs.map((x) => dot(v, x));
    expect(scores.indexOf(Math.max(...scores))).toBe(i);
  }
  expect(offlineModel(['custom context']).id).not.toBe(model.id);
  expect(await model.encode('unseen')).toEqual(await model.encode('unseen'));
});
it('local mode suggestions, conservative uncertainty and explicit priority', () => {
  for (const [query, mode] of [
    ['大家分别独立提出几种不同的设计方案', 'independent'],
    ['并行分工开发前端和后端', 'collaborative'],
    ['先比较不同方案再分工实施', 'hybrid'],
    ['修正文档的错别字', 'single'],
  ]) {
    expect(advise(query).suggestion.mode).toBe(mode);
  }
  expect(advise('XYZ987').uncertain).toBe(true);
  const resources = ['a', 'b', 'c'].map((agent) => ({
    agent,
    load: 0,
    accepted: 3,
    trials: 4,
    workspace: agent,
    host: 'h',
    available: true,
    verified: ['read'],
    expires: Date.now() + 60000,
    cost: 10,
    tokens: 300,
    evidence: 'probe',
  }));
  const req: Parameters<typeof proposeSchedule>[0] = {
    text: '修改一行',
    revision: 1,
    policy: {
      eligible: ['a', 'b', 'c'],
      allowed: ['independent', 'single'],
      manual: 'independent',
      automatic: true,
      maxTasks: 3,
    },
    resources,
    participants: 3,
    work: [{ slot: 'goal', goal: asRevisionId('rev1'), after: [], requires: ['read'] }],
    budget: 30,
    tokenLimit: 1000,
  };
  const plan = proposeSchedule(req);
  expect(plan.assignments).toHaveLength(3);
  expect(plan.prediction).toBeNull();
  expect(plan.requiresApproval).toBe(true);
  expect(() => proposeSchedule({ ...req, budget: 29 })).toThrow();
  resources[2].workspace = 'a';
  expect(() => proposeSchedule(req)).toThrow();
  resources[2].workspace = 'c';
  resources[2].verified = [];
  expect(() => proposeSchedule(req)).toThrow();
  resources[2].verified = ['read'];
  resources[2].expires = 0;
  expect(() => proposeSchedule(req)).toThrow();
});
