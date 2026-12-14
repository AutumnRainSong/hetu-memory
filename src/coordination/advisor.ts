import { randomUUID } from 'node:crypto';
import { features } from '../host/offline.ts';
import { sha256 } from '../storage/blob-store.ts';
import { schedule } from './election.ts';
import { validatePlan, type Step, type Policy, type Suggestion } from './planner.ts';
import type { RevisionId } from '../storage/types.ts';

type Mode = Suggestion['mode'];
const labels: Record<Mode, string[]> = {
  single: [
    '修复这个错误',
    '继续处理当前任务',
    '整理交接记录',
    '单独修改一处说明',
    '回答一个问题',
    'review one file',
  ],
  independent: [
    '独立设计多套方案并选优',
    '分别提出候选方案',
    '独立探索不同思路',
    '对比多个方案',
    '独立评估择优',
    'compare alternatives independently',
  ],
  collaborative: [
    '拆分前端与后端开发',
    '分工协作并行处理',
    '多人协作完成不同子任务',
    '模块分工并行开发',
    '拆解任务分配实现',
    'split work across teams',
  ],
  hybrid: [
    '先独立选优再拆分实施',
    '先比较方案再协作开发',
    '先探索再分工落地',
    '先选方案然后协作实现',
    '选优之后拆解任务',
    'compare then collaborate',
  ],
};
const trained = Object.entries(labels).map(([mode, lines]) => {
  const count = new Map<string, number>();
  for (const line of lines)
    for (const token of features(line)) count.set(token, (count.get(token) ?? 0) + 1);
  return { mode: mode as Mode, count, n: lines.length };
});
const version = 'bernoulli-v1/' + sha256(JSON.stringify(labels)).slice(7, 19);
// Positive evidence only. Ambiguous or out-of-vocabulary goals default to sequential work.
export function advise(text: string) {
  const tokens = features(text.slice(0, 2048));
  const scores = trained
    .map(({ mode, count, n }) => {
      const matched = tokens.filter((t) => count.has(t));
      return { mode, score: matched.reduce((s, t) => s + Math.log(1 + count.get(t)! / n), 0) };
    })
    .sort((a, b) => b.score - a.score);
  const confident = scores[0].score >= 0.25 && scores[0].score - scores[1].score >= 0.12;
  const suggestion: Suggestion = {
    mode: confident ? scores[0].mode : 'single',
    model: version,
    reason: confident ? '本地分类器根据任务描述匹配执行方式' : '有效线索不足，默认顺序执行',
  };
  return { suggestion, scores, uncertain: !confident };
}
export type Resource = {
  agent: string;
  host: string;
  workspace: string;
  verified: string[];
  available: boolean;
  expires: number;
  load: number;
  accepted: number;
  trials: number;
  cost: number;
  tokens: number;
  evidence: string;
};
export type Work = {
  slot: string;
  goal: RevisionId;
  after: string[];
  requires: string[];
  requested?: string;
};
type Request = {
  text: string;
  revision: number;
  policy: Policy;
  resources: Resource[];
  work: Work[];
  budget: number;
  tokenLimit: number;
  participants?: number;
  acceptedRound?: string;
};
// Produce a suggestion only. The coordinator must independently re-authorize the selected resources.
export function proposeSchedule(r: Request) {
  const p = r.policy;
  const prediction = p.automatic && !p.manual && !p.project && !p.global ? advise(r.text) : null;
  const now = Date.now();
  const available = r.resources.filter(
    (c) =>
      c.available === true &&
      c.evidence &&
      c.host &&
      c.workspace &&
      p.eligible.includes(c.agent) &&
      c.expires > now &&
      Number.isFinite(c.expires) &&
      Number.isFinite(c.load) &&
      c.load >= 0 &&
      c.load < 1 &&
      Number.isSafeInteger(c.trials) &&
      Number.isSafeInteger(c.accepted) &&
      c.accepted >= 0 &&
      c.trials >= c.accepted &&
      Number.isFinite(c.cost) &&
      c.cost >= 0 &&
      Number.isSafeInteger(c.tokens) &&
      c.tokens > 0,
  );
  const mode = schedule({
    ...p,
    suggestion: prediction?.suggestion.mode,
    available: new Set(available.map((c) => c.agent)).size,
  });
  if (
    !Number.isSafeInteger(r.revision) ||
    r.revision < 1 ||
    !Number.isFinite(r.budget) ||
    r.budget < 0 ||
    !Number.isSafeInteger(r.tokenLimit) ||
    r.tokenLimit < 1 ||
    !r.work.length
  )
    throw Error('INVALID_REQUEST');
  if (mode === 'hybrid' && !r.acceptedRound) throw Error('ELECTION_REQUIRED');
  const lanes = r.participants ?? 2;
  if (
    mode === 'independent' &&
    (r.work.length !== 1 ||
      !Number.isSafeInteger(lanes) ||
      lanes < 2 ||
      lanes > Math.min(p.maxTasks, 256))
  )
    throw Error('INVALID_LANES');
  const work =
    mode === 'independent'
      ? Array.from({ length: lanes }, (_, i) => ({
          ...r.work[0],
          slot: 'lane-' + (i + 1),
          requested: i === 0 ? r.work[0].requested : undefined,
        }))
      : r.work;
  const quality = (x: Resource) => (x.accepted + 2) / (x.trials + 4) - x.load;
  const selected = new Set<string>(),
    spaces = new Set<string>();
  if (work.length > 256 || work.length > p.maxTasks) throw Error('INVALID_SIZE');
  const choices = work
    .map((w, index) => ({
      index,
      candidates: available
        .filter(
          (c) =>
            (!w.requested || w.requested === c.agent) &&
            w.requires.every((k) => c.verified.includes(k)),
        )
        .sort(
          (a, b) => quality(b) - quality(a) || a.cost - b.cost || a.agent.localeCompare(b.agent),
        ),
    }))
    .sort((a, b) => a.candidates.length - b.candidates.length || a.index - b.index);
  const assigned: Resource[] = [];
  let attempts = 0;
  // Resolve scarce skills first, then backtrack when an earlier choice exhausts a budget.
  function allocate(pos: number, cost: number, tokens: number): boolean {
    if (pos === choices.length) return true;
    const { index, candidates } = choices[pos];
    for (const c of candidates) {
      if (++attempts > 100000) throw Error('SCHEDULE_SEARCH_LIMIT');
      if (
        selected.has(c.agent) ||
        spaces.has(c.workspace) ||
        cost + c.cost > r.budget ||
        tokens + c.tokens > r.tokenLimit
      )
        continue;
      selected.add(c.agent);
      spaces.add(c.workspace);
      assigned[index] = c;
      if (allocate(pos + 1, cost + c.cost, tokens + c.tokens)) return true;
      selected.delete(c.agent);
      spaces.delete(c.workspace);
    }
    return false;
  }
  if (!allocate(0, 0, 0)) throw Error('NO_VERIFIED_ASSIGNMENT');
  const cost = assigned.reduce((sum, c) => sum + c.cost, 0);
  const tokens = assigned.reduce((sum, c) => sum + c.tokens, 0);
  const assignments = work.map((w, index) => {
    const agent = assigned[index];
    return {
      step: { slot: w.slot, goal: w.goal, agent: agent.agent, after: w.after } as Step,
      host: agent.host,
      workspace: agent.workspace,
      evidence: agent.evidence,
      expires: agent.expires,
      requires: w.requires,
    };
  });
  const { source } = validatePlan(
    p,
    assignments.map((a) => a.step),
    prediction?.suggestion,
  );
  return {
    id: randomUUID(),
    version: 1,
    basedOn: r.revision,
    created: now,
    mode,
    source,
    assignments,
    prediction,
    cost,
    tokens,
    acceptedRound: r.acceptedRound,
    requiresApproval: true,
  };
}
