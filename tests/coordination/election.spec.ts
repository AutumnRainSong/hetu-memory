import { it, expect } from 'vitest';
import { tally, schedule, type Ballot } from '../../src/coordination/election.ts';
const ids = ['a', 'b', 'c'];
const candidates = ids.map((id) => ({
  id,
  author: id,
  fingerprint: id,
  cost: 1,
  qualified: true,
  verified: true,
}));
function vote(agent: string, ranking: string): Ballot {
  return {
    agent,
    ratings: Object.fromEntries(
      ids.map((id) => [id, { scores: Array(7).fill(4), evidence: Array(7).fill('test') }]),
    ),
    pairs: ['ab', 'ac', 'bc'].map(([a, b]) => ({
      a,
      b,
      winner: ranking.indexOf(a) < ranking.indexOf(b) ? a : b,
      reason: 'test',
    })),
  };
}
it('孔多塞胜者、验证失败回退、平局、逻辑 Agent 去重', () => {
  const votes = [vote('a', 'abc'), vote('b', 'bac'), vote('c', 'bca')];
  expect(tally(candidates, ids, votes)).toBe('b');
  expect(
    tally(
      candidates.map((c) => ({ ...c, verified: c.id !== 'b' })),
      ids,
      votes,
    ),
  ).toBe('a');
  expect(tally(candidates, ids, [vote('a', 'abc'), vote('b', 'bca'), vote('c', 'cab')])).toBeNull();
  expect(tally(candidates, ids, [votes[0], votes[0], votes[1]])).toBeNull();
  expect(tally(candidates, ids, votes.slice(0, 2), true)).toBeNull();
});
it('用户指令优先且不静默降级', () => {
  const opts = {
    automatic: true,
    available: 2,
    allowed: ['single', 'independent'] as ('single' | 'independent')[],
    manual: 'independent' as const,
    suggestion: 'single' as const,
  };
  expect(schedule(opts)).toBe('independent');
  expect(() => schedule({ ...opts, available: 1 })).toThrow('DISPATCH_BLOCKED');
});
