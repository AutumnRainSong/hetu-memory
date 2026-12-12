/** Pure tally over a closed round. Identity, evidence and qualification are verified by the host. */
export type Candidate = {
  id: string;
  author: string;
  fingerprint: string;
  qualified: boolean;
  verified: boolean;
  cost: number;
};
type Rating = { scores: number[]; evidence: string[] };
export type Ballot = {
  agent: string;
  ratings: Record<string, Rating>;
  pairs: { a: string; b: string; winner: string | null; reason: string }[];
};
const weights = [25, 20, 15, 15, 10, 10, 5];
const average = (values: number[]) =>
  values.length ? values.reduce((s, x) => s + x, 0) / values.length : 0;
export function tally(
  candidates: Candidate[],
  reviewers: string[],
  votes: Ballot[],
  highRisk = false,
) {
  const quorum = Math.max(highRisk ? 3 : 2, Math.ceil((new Set(reviewers).size * 2) / 3));
  const valid = candidates.filter((c) => c.qualified);
  if (!valid.length) return null;
  if (
    new Set(valid.map((c) => c.id)).size !== valid.length ||
    new Set(valid.map((c) => c.fingerprint)).size !== valid.length
  )
    throw Error('DEDUPLICATE_CANDIDATES');
  const ballots = votes.filter(
    (b) =>
      reviewers.includes(b.agent) &&
      votes.filter((v) => v.agent === b.agent).length === 1 &&
      valid.every((c) => {
        const r = b.ratings[c.id];
        return (
          r?.scores?.length === weights.length &&
          weights.every(
            (_, i) =>
              Number.isInteger(r.scores[i]) &&
              r.scores[i] >= 0 &&
              r.scores[i] <= 5 &&
              (!r.scores[i] || r.evidence[i]?.trim()),
          )
        );
      }),
  );
  if (ballots.length < quorum) return null;
  const stats = valid.map((c) => {
    const score = (v: Ballot) =>
      weights.reduce((s, w, i) => s + w * v.ratings[c.id].scores[i], 0) / 5;
    const dimension = (i: number) => average(ballots.map((v) => v.ratings[c.id].scores[i]));
    return {
      ...c,
      mean: average(ballots.map(score)),
      peer: average(ballots.filter((v) => v.agent !== c.author).map(score)),
      evidence: dimension(1),
      quality: dimension(0) + dimension(1),
    };
  });
  type Entry = (typeof stats)[number];
  const prelim = (a: Entry, b: Entry) =>
    b.mean - a.mean || b.peer - a.peer || b.evidence - a.evidence;
  stats.sort(prelim);
  if (stats.length > 3 && !prelim(stats[2], stats[3])) return null;
  const finalists = stats.slice(0, 3);
  const wins = finalists.map(() => finalists.map(() => 0));
  for (const b of ballots) {
    for (let i = 0; i < finalists.length; i++)
      for (let j = i + 1; j < finalists.length; j++) {
        const x = finalists[i].id,
          y = finalists[j].id;
        const pairs = b.pairs.filter((p) => (p.a === x && p.b === y) || (p.a === y && p.b === x));
        if (pairs.length !== 1) return null;
        const p = pairs[0];
        if (p.winner === null) continue;
        if (!p.reason.trim() || ![x, y].includes(p.winner)) return null;
        if (p.winner === x) wins[i][j]++;
        else wins[j][i]++;
      }
  }
  const paths = wins.map((row, i) => row.map((n, j) => (n > wins[j][i] ? n : 0)));
  const ids = finalists.map((_, i) => i);
  for (const k of ids)
    for (const i of ids)
      for (const j of ids) paths[i][j] = Math.max(paths[i][j], Math.min(paths[i][k], paths[k][j]));
  const tie = (a: Entry, b: Entry) =>
    b.mean - a.mean ||
    b.peer - a.peer ||
    b.quality - a.quality ||
    Number(b.verified) - Number(a.verified) ||
    a.cost - b.cost;
  while (ids.length) {
    const top = ids
      .filter((i) => ids.every((j) => paths[i][j] >= paths[j][i]))
      .sort((i, j) => tie(finalists[i], finalists[j]));
    if (!top.length || (top.length > 1 && !tie(finalists[top[0]], finalists[top[1]]))) return null;
    const selected = finalists[top[0]];
    if (selected.verified) return selected.id;
    ids.splice(ids.indexOf(top[0]), 1);
  }
  return null;
}

type Mode = 'single' | 'independent' | 'collaborative' | 'hybrid';
export function schedule(opts: {
  manual?: Mode;
  project?: Mode;
  global?: Mode;
  automatic: boolean;
  suggestion?: Mode;
  available: number;
  allowed: Mode[];
}) {
  const mode =
    opts.manual ??
    opts.project ??
    opts.global ??
    (opts.automatic ? opts.suggestion : undefined) ??
    'single';
  if (
    !opts.allowed.includes(mode) ||
    !Number.isSafeInteger(opts.available) ||
    opts.available < (mode === 'single' ? 1 : 2)
  )
    throw Error('DISPATCH_BLOCKED');
  return mode;
}
