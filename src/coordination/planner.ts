import { schedule } from './election.ts';
import type { RevisionId } from '../storage/types.ts';

export type Step = { slot: string; agent: string; goal: RevisionId; after: string[] };
export type Policy = Omit<Parameters<typeof schedule>[0], 'available' | 'suggestion'> & {
  eligible: string[];
  maxTasks: number;
};
export type Suggestion = { mode: Policy['allowed'][number]; model: string; reason: string };
export async function recommend(
  policy: Policy,
  provider: (signal: AbortSignal) => Promise<Suggestion>,
  timeout = 2000,
) {
  if (policy.manual || policy.project || policy.global || !policy.automatic) return null;
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      provider(stop.signal),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          resolve(null);
          stop.abort();
        }, timeout);
      }),
    ]);
    if (!value?.model.trim() || !value.reason.trim() || !policy.allowed.includes(value.mode))
      return null;
    return value;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
export function validatePlan(policy: Policy, steps: Step[], suggestion?: Suggestion) {
  const mode = schedule({
    ...policy,
    suggestion: suggestion?.mode,
    available: new Set(policy.eligible).size,
  });
  const source = policy.manual
    ? 'manual'
    : policy.project
      ? 'project'
      : policy.global
        ? 'global'
        : policy.automatic && suggestion
          ? 'model'
          : 'default';
  if (
    !Number.isSafeInteger(policy.maxTasks) ||
    !steps.length ||
    steps.length > policy.maxTasks ||
    steps.length > 256
  )
    throw Error('INVALID_SIZE');
  const agents = new Set(steps.map((s) => s.agent)),
    goals = new Set(steps.map((s) => s.goal));
  const graph = new Map(steps.map((s) => [s.slot, s.after]));
  if (
    graph.size !== steps.length ||
    steps.some(
      (s) =>
        !s.slot.trim() ||
        !policy.eligible.includes(s.agent) ||
        new Set(s.after).size !== s.after.length,
    )
  )
    throw Error('INVALID_STEP');
  if (mode === 'single' && steps.length !== 1) throw Error('SINGLE_ONLY');
  if (mode !== 'single' && agents.size < 2) throw Error('NEED_AGENTS');
  if (
    mode === 'independent' &&
    (goals.size !== 1 || agents.size !== steps.length || steps.some((s) => s.after.length))
  )
    throw Error('INVALID_INDEPENDENT');
  if (mode === 'collaborative' && goals.size !== steps.length) throw Error('DUPLICATE_GOAL');
  if (mode === 'hybrid') throw Error('ELECTION_REQUIRED');
  const done = new Set<string>(),
    active = new Set<string>();
  function visit(slot: string) {
    if (done.has(slot)) return;
    const deps = graph.get(slot);
    if (!deps || active.has(slot)) throw Error('INVALID_DEPENDENCY');
    active.add(slot);
    for (const dep of deps) visit(dep);
    active.delete(slot);
    done.add(slot);
  }
  for (const s of steps) visit(s.slot);
  return { mode, source };
}
