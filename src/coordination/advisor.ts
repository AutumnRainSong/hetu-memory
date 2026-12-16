import { intentFeatures } from './intent.ts';
import { review } from './reviewer.ts';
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
    '解释这个函数',
    '修正一行错别字',
    '查阅现有记录',
    '接着上次的进度继续',
    '更新文档内容',
    '运行一次检查',
    'fix a typo',
    'explain a function',
    'continue the previous task',
    'debug one error',
    '排查并行处理的故障',
    '修复并行算法错误',
    '查看并行日志',
    '解释并行代码',
    '评估运行效率和性能',
    '分析故障原因',
    '独立完成修改',
  ],
  independent: [
    '独立设计多套方案并选优',
    '分别提出候选方案',
    '独立探索不同思路',
    '对比多个方案',
    '独立评估择优',
    'compare alternatives independently',
    '各自设计独立方案并评分',
    '各自独立提交不同候选',
    '多种实现综合评估',
    '比较三个备选设计',
    '分别给出方案选出最佳',
    '独立推导各自思路',
    'evaluate competing solutions',
    'independent proposals choose best',
    'compare different designs',
    'rank candidate plans',
    '每个人各自完成解法选最好的',
    '各自尝试多个思路然后投票',
    '多个助手独立解答再互评',
    '尝试几种做法选一个',
  ],
  collaborative: [
    '拆分前端与后端开发',
    '分工协作并行处理',
    '多人协作完成不同子任务',
    '模块分工并行开发',
    '拆解任务分配实现',
    'split work across teams',
    '同时分别实现接口和页面',
    '多个助手一起分头完成',
    '并行写测试和文档',
    '拆成子任务同步推进',
    '前端后端分别负责',
    '分开实现两个独立模块',
    'parallel implementation of backend and frontend',
    'divide subtasks among agents',
    'work in parallel',
    '两人分工开发不同功能',
    '拆分成几个小组',
    '同时写代码和测试',
    '将不同模块拆分给不同人',
    'one team builds another tests',
  ],
  hybrid: [
    '先独立选优再拆分实施',
    '先比较方案再协作开发',
    '先探索再分工落地',
    '先选方案然后协作实现',
    '选优之后拆解任务',
    'compare then collaborate',
    '先比较设计然后分工实现',
    '先选最优方案再拆成子任务',
    '先评审确定方案再并行开发',
    '先独立设计再分工协作',
    '先择优随后分头实现',
    '先评估方案再分配',
    'first compare designs then split work',
    'choose best then implement in parallel',
    'select a solution then divide tasks',
    'first evaluate then collaborate',
    '先挑出最佳实现再拆分工作',
    '先选择路线然后分头开发',
  ],
};
const modes = Object.keys(labels) as Mode[];
export const descriptions: Record<Mode, string> = {
  single: '由一个助手继续，避免重复工作。',
  collaborative: '拆成互不覆盖的子任务，分别交给不同助手，最后合并。',
  independent: '让不同助手独立提出候选方案，按同一标准比较后只采纳一份。',
  hybrid: '先独立比较方案，确认胜出方案后再分工实施。',
};
function signals(text: string) {
  const x = features(text);
  if (/(?:先|选优|择优|比较|first|choose).{0,40}(?:再|然后|随后|之后|then)/i.test(text))
    x.push('@phased', '@sequence');
  if (/分工|分配|拆分|协作|分头|拆成|多人|并行开发|split|parallel/i.test(text)) x.push('@division');
  if (/各自|候选|备选|几个方案|几种|投票|alternatives|independently/i.test(text))
    x.push('@options');
  return x;
}
const version = 'softmax-v2/' + sha256(JSON.stringify(labels)).slice(7, 19);

// Four-class linear model trained only on bundled examples. Sparse features
// make inference independent of project size. No project text enters training.
function fit() {
  const w = new Map<string, Float64Array>();
  const rows = modes.flatMap((mode, y) =>
    labels[mode].map((line) => {
      const x = signals(line).map((f) => {
        let v = w.get(f);
        if (!v) {
          v = new Float64Array(modes.length);
          w.set(f, v);
        }
        return v;
      });
      return { x, y };
    }),
  );
  for (let epoch = 0; epoch < 16; epoch++) {
    for (const { x, y } of rows) {
      const p = probabilities(x);
      for (const weights of x)
        for (let k = 0; k < modes.length; k++)
          weights[k] += (0.55 * ((k === y ? 1 : 0) - p[k])) / Math.sqrt(x.length);
    }
  }
  return w;
}
function probabilities(x: Float64Array[]) {
  const scale = 1 / Math.sqrt(Math.max(1, x.length));
  const values = modes.map((_, i) => x.reduce((s, v) => s + v[i], 0) * scale);
  const peak = Math.max(...values);
  const exp = values.map((v) => Math.exp(v - peak));
  const total = exp.reduce((s, n) => s + n, 0);
  return exp.map((v) => v / total);
}
let weights: ReturnType<typeof fit> | undefined;
export function advise(text: string) {
  const input = text.slice(0, 2048).normalize('NFKC').toLowerCase();
  // Literal prefixes are a user override, never an authorization to launch tools.
  const prefix = /^\s*\[(单独|分工|独立|混合)\]/.exec(input);
  const override = prefix
    ? (
        { 单独: 'single', 分工: 'collaborative', 独立: 'independent', 混合: 'hybrid' } as Record<
          string,
          Mode
        >
      )[prefix[1]]
    : undefined;
  const serial =
    /(?:不(?:要|用|许|能|得|可|再)|不(?=并行|分工|协作|拆分)|禁止|无需|避免|(?<!分)别).{0,8}(?:并行|分工|拆分|协作|多助手|多代理)|只(?:用|需|让|要)?(?:一个|你)|让一个人做|单独(?:完成|执行|处理|做|开发|检查|负责|排查|修改)|由你一人|独自完成|你自己完成|你独立完成|不要(?:交给|让其他|让别人)|独自处理|不要多人|别让其他|按顺序|串行|\b(?:do not|don't|never|no) (?:use |work in |run in )?(?:parallel\w*|split|delegate)|\bwork alone\b/i.test(
      input,
    );
  if (override || serial) {
    const mode = override ?? 'single';
    return {
      suggestion: { mode, model: 'explicit', reason: '按指定方式。' + descriptions[mode] },
      scores: modes
        .map((m) => ({ mode: m, score: Number(m === mode) }))
        .sort((a, b) => b.score - a.score),
      source: 'user',
      uncertain: false,
      reviewed: false,
    };
  }
  const dict = (weights ??= fit());
  const x = signals(input).flatMap((f) => (dict.has(f) ? [dict.get(f)!] : []));
  const p = probabilities(x);
  const scores = modes.map((mode, i) => ({ mode, score: p[i] })).sort((a, b) => b.score - a.score);
  const winner = scores[0];
  const weak = !x.length || winner.score < 0.47 || winner.score - scores[1].score < 0.14;
  const cues = intentFeatures(input);
  const teamwork =
    cues.divide ||
    cues.concurrent ||
    cues.teams ||
    cues.roles ||
    cues.separate ||
    cues.parts ||
    cues.propose ||
    cues.alternatives ||
    cues.compare ||
    cues.assignment ||
    cues.select ||
    cues.vote ||
    cues.competition ||
    cues.afterChoice;
  const needsReview = !!teamwork || (winner.mode !== 'single' && !weak);
  const second = needsReview ? review(cues) : null;
  const ranking = second?.scores ?? scores;
  const best = ranking[0];
  // Avoid using a narrow win to create extra work, especially on model disagreement.
  const uncertain = second
    ? best.score < (best.mode === winner.mode ? 0.55 : 0.65) ||
      best.score - ranking[1].score < 0.2 ||
      (!teamwork && best.mode !== 'single')
    : weak || needsReview;
  const mode = uncertain ? 'single' : best.mode;
  const source = uncertain ? 'fallback' : 'model';
  const model = needsReview ? version + '+' + (second?.id ?? 'unavailable') : version;
  const explanation =
    needsReview && !second ? '复核模型不可用。' : uncertain ? '判断依据不足。' : '';
  const suggestion: Suggestion = { mode, model, reason: explanation + descriptions[mode] };
  return { suggestion, scores: ranking, uncertain, source, reviewed: !!second };
}
export function decision(text: string) {
  const { suggestion, source, uncertain, reviewed } = advise(text);
  return { ...suggestion, source, uncertain, reviewed, dispatched: false };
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
