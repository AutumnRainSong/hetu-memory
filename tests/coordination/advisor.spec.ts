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
it('reserves the only specialist and backtracks when the first assignment exhausts the budget', () => {
  const resources = ['specialist', 'general', 'backup'].map((agent, i) => ({
    agent,
    host: 'h',
    workspace: agent,
    available: true,
    verified: i === 0 ? ['review', 'read'] : ['read'],
    expires: Date.now() + 60000,
    load: i / 10,
    trials: 2,
    accepted: 2,
    cost: i === 1 ? 10 : 1,
    tokens: 10,
    evidence: 'ok',
  }));
  const suggestion = proposeSchedule({
    resources,
    text: 'split',
    revision: 1,
    policy: {
      manual: 'collaborative',
      allowed: ['collaborative'],
      eligible: resources.map((a) => a.agent),
      automatic: false,
      maxTasks: 2,
    },
    budget: 2,
    tokenLimit: 20,
    work: [
      { slot: 'a', goal: asRevisionId('a'), after: [], requires: ['read'] },
      { slot: 'b', goal: asRevisionId('b'), after: [], requires: ['review'] },
    ],
  });
  expect(suggestion.assignments.map((a) => a.step.agent)).toEqual(['backup', 'specialist']);
  expect(suggestion.cost).toBe(2);
});

it('reviews ambiguous wording offline and respects direct instructions', () => {
  for (const [text, mode] of [
    ['为什么分工协作按钮是灰色的', 'single'],
    ['先查看日志再给我结论', 'single'],
    ['把这个函数拆成三段', 'single'],
    ['你负责登录，另一个助手负责订单', 'collaborative'],
    ['先统一接口契约，再分别实现前后端', 'collaborative'],
    ['让几个助手针对同一任务各做一份并打分', 'independent'],
    ['先选出数据库方案，再分工完成迁移', 'hybrid'],
    ['Compare options then split implementation', 'hybrid'],
  ]) {
    const result = advise(text);
    expect(result.reviewed, text).toBe(true);
    expect(result.suggestion.model).toContain('mlp12/');
    expect(result.suggestion.mode, text).toBe(mode);
    expect(result.scores.reduce((sum, row) => sum + row.score, 0)).toBeCloseTo(1);
  }
  for (const text of ['[单独] 并行写代码', 'Do not work in parallel', '请单独完成并行任务']) {
    expect(advise(text)).toMatchObject({
      source: 'user',
      reviewed: false,
      suggestion: { mode: 'single' },
    });
  }
});
