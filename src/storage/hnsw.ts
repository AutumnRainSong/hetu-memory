import type { Db } from './blob-lifecycle.ts';
import { sha256 } from './blob-store.ts';
import type { MemoryNode } from './types.ts';

type Point = { id: string; score: number };
const rank = (a: Point, b: Point) => b.score - a.score || a.id.localeCompare(b.id);
export function partition(node: MemoryNode, model: string, size: number) {
  const s = node.scope;
  return sha256(
    JSON.stringify([
      s.owner_id,
      s.layer,
      s.project_id,
      s.agent_id,
      s.visibility,
      s.shared_with,
      node.sensitivity,
      model,
      size,
    ]),
  );
}
export function dot(x: Float32Array, y: Float32Array) {
  let sum = 0;
  for (let i = 0; i < x.length; i++) sum += x[i] * y[i];
  return sum;
}
// Binary insertion preserves the same rank ordering without re-sorting the
// entire frontier after every candidate.
function insertRanked(points: Point[], point: Point) {
  let low = 0,
    high = points.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (rank(points[mid], point) <= 0) low = mid + 1;
    else high = mid;
  }
  points.splice(low, 0, point);
}
// Best-first ef search at one layer. The allow-list is rebuilt from current authorization.
function layer(
  db: Db,
  q: Float32Array,
  seed: string,
  level: number,
  ef: number,
  allowed?: Set<string>,
) {
  const neighbors = db.prepare('SELECT dst FROM ann_edges WHERE src=? AND level=?');
  const vector = db.prepare('SELECT vector FROM embeddings WHERE revision_id=?');
  const visited = new Set<string>(),
    best: Point[] = [],
    queue: Point[] = [];
  function visit(id: string) {
    if (visited.has(id) || (allowed && !allowed.has(id))) return;
    visited.add(id);
    const bytes = vector.get(id)?.vector;
    if (!(bytes instanceof Uint8Array) || bytes.length !== q.byteLength) return;
    const p = { id, score: dot(q, new Float32Array(Uint8Array.from(bytes).buffer)) };
    if (best.length === ef && rank(p, best[ef - 1]) >= 0) return;
    insertRanked(best, p);
    if (best.length > ef) best.pop();
    insertRanked(queue, p);
  }
  visit(seed);
  while (queue.length) {
    const next = queue.shift()!;
    if (best.length === ef && next.score < best[ef - 1].score) break;
    for (const row of neighbors.all(next.id, level)) visit(String(row.dst));
  }
  return best;
}
export function nearest(
  db: Db,
  q: Float32Array,
  seed: string,
  height: number,
  limit: number,
  allowed: Set<string>,
) {
  for (let level = height; level > 0; level--)
    seed = layer(db, q, seed, level, 1, allowed)[0]?.id ?? seed;
  return layer(db, q, seed, 0, Math.max(64, limit * 2), allowed).slice(0, limit);
}
// Runs inside the same write transaction as projection replacement.
export function connect(db: Db, id: string, bucket: string, q: Float32Array) {
  const entry = db
    .prepare('SELECT id,height FROM ann_vertices WHERE bucket=? ORDER BY height DESC,id LIMIT 1')
    .get(bucket);
  const height = Math.min(8, Math.floor(Math.clz32(parseInt(sha256(id).slice(7, 15), 16)) / 3));
  db.prepare('INSERT INTO ann_vertices VALUES(?,?,?)').run(id, bucket, height);
  if (!entry) return;
  let seed = String(entry.id);
  const link = db.prepare('INSERT OR IGNORE INTO ann_edges VALUES(?,?,?)');
  const edges = db.prepare(
    'SELECT dst,vector FROM ann_edges JOIN embeddings ON revision_id=dst WHERE src=? AND level=?',
  );
  const get = db.prepare('SELECT vector FROM embeddings WHERE revision_id=?');
  const remove = db.prepare('DELETE FROM ann_edges WHERE src=? AND level=? AND dst=?');
  for (let level = Number(entry.height); level >= 0; level--) {
    const candidates = layer(db, q, seed, level, level > height ? 1 : 64);
    seed = candidates[0]?.id ?? seed;
    if (level > height) continue;
    const m = level ? 8 : 16;
    for (const p of candidates.slice(0, m)) {
      link.run(id, level, p.id);
      link.run(p.id, level, id);
      const old = edges.all(p.id, level);
      if (old.length <= m) continue;
      const center = new Float32Array(Uint8Array.from(get.get(p.id)!.vector as Uint8Array).buffer);
      const worst = old
        .map((r) => ({
          id: String(r.dst),
          score: dot(center, new Float32Array(Uint8Array.from(r.vector as Uint8Array).buffer)),
        }))
        .sort(rank)
        .at(-1)!;
      remove.run(p.id, level, worst.id);
    }
  }
}
