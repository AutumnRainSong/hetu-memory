// Character ceilings are kept for old projects. The optional token ceiling
// applies separately to the serialized context sent by each channel.
export const policies = {
  minimal: {
    level: 0,
    title: '极致节省',
    search: 1,
    excerpt: 160,
    count: 0,
    chars: 0,
    seconds: 900,
    detail: '不自动带入历史。需要时请 Agent 主动搜索。任务接手、保存和验收照常。',
  },
  compact: {
    level: 25,
    title: '精简',
    search: 2,
    excerpt: 300,
    count: 1,
    chars: 240,
    seconds: 600,
    detail: '适合连续微调。可能漏掉其他决定和长记录的后半段。',
  },
  balanced: {
    level: 50,
    title: '均衡',
    search: 4,
    excerpt: 600,
    count: 3,
    chars: 400,
    seconds: 180,
    detail: '日常开发。保留多条线索，遇到长记录可主动展开。',
  },
  full: {
    level: 75,
    title: '完整',
    search: 8,
    excerpt: 4096,
    count: 3,
    chars: 600,
    seconds: 90,
    detail: '适合集中排查。短期复用已发送的记忆，主动搜索可以读取较长正文。',
  },
  maximum: {
    level: 100,
    title: '极致召回',
    search: 8,
    excerpt: 4096,
    count: 8,
    chars: 1800,
    seconds: 90,
    detail: '适合新接手或压缩后恢复背景。可能带入重复或过时的信息，建议用完调回均衡。',
  },
} as const;
export type Mode = keyof typeof policies;
export function modeOf(key: unknown): Mode {
  return typeof key === 'string' && Object.hasOwn(policies, key) ? (key as Mode) : 'balanced';
}
export function validLevel(x: unknown): x is number {
  return typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= 100;
}
export function validCap(x: unknown): x is number {
  return x === 0 || (typeof x === 'number' && Number.isInteger(x) && x >= 128 && x <= 32768);
}
export function budgetAt(level: number) {
  if (!validLevel(level)) throw Error('INVALID_PARAMETER');
  const keys = Object.keys(policies) as Mode[];
  const i = Math.floor(level / 25),
    a = policies[keys[i]],
    b = policies[keys[Math.min(i + 1, 4)]];
  const mode = keys[Math.round(level / 25)];
  const interpolate = (k: 'count' | 'chars' | 'search' | 'excerpt' | 'seconds') =>
    Math.round(a[k] + ((b[k] - a[k]) * (level - a.level)) / 25);
  if (level === a.level) return { ...a, mode };
  return {
    level,
    mode,
    title: '自定义 ' + level,
    count: Math.max(1, interpolate('count')),
    chars: Math.max(64, interpolate('chars')),
    search: interpolate('search'),
    excerpt: interpolate('excerpt'),
    seconds: interpolate('seconds'),
    detail:
      level < 50
        ? '少带入历史，长记录可用 recall_full 展开。'
        : level < 75
          ? '增加主动搜索的覆盖范围，缩短重复提醒间隔。'
          : '增加自动带入的历史，短期复用已发送的记忆。',
  };
}
export type Budget = ReturnType<typeof budgetAt>;
export function projectBudget(s: { contextLevel?: number; contextMode?: Mode }) {
  return budgetAt(
    validLevel(s.contextLevel) ? s.contextLevel : policies[modeOf(s.contextMode)].level,
  );
}
export function runtimeBudget() {
  const level = process.env.HETU_CONTEXT_LEVEL;
  const raw = process.env.HETU_TOKEN_CAP ?? '0';
  const cap = Number(raw);
  if (!/^\d+$/.test(raw) || !validCap(cap)) throw Error('INVALID_TOKEN_CAP');
  return {
    policy: projectBudget({
      contextLevel: level ? Number(level) : undefined,
      contextMode: modeOf(process.env.HETU_CONTEXT_MODE),
    }),
    reuse: process.env.HETU_PREFIX_REUSE !== '0',
    cap: cap || 4096,
  };
}
