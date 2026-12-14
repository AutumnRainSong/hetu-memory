import type { Hit, StorageProvider } from './spi.ts';
import type { AuthContext } from '../auth/context.ts';
import type { RevisionId } from './types.ts';

// Recheck visibility after both channels finish. A stale hit must never contribute content.
export async function hybridRecall(
  provider: StorageProvider,
  auth: AuthContext,
  text: string,
  vector: Float32Array,
  limit = 8,
  options?: { model: string; project: string },
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw Error('INVALID_LIMIT');
  const lists = await Promise.all([
    provider.query(
      { text, scope: options ? { layer: 'project', project_id: options.project } : undefined },
      auth,
    ),
    provider.vectorSearch(vector, 100, auth, options),
  ]);
  const fused = new Map<RevisionId, Hit>();
  // Ignore near-orthogonal noise only for our own random projections.
  // Do not assume that external encoders share this cosine distribution.
  if (options?.model.startsWith('random-index-v1:')) {
    const threshold = 3 / Math.sqrt(vector.length);
    lists[1] = lists[1].filter((hit) => hit.score >= threshold);
  }
  for (const list of lists) {
    const seen = new Set<RevisionId>();
    for (const [i, h] of list.entries()) {
      if (seen.has(h.revision_id)) continue;
      seen.add(h.revision_id);
      const score = (fused.get(h.revision_id)?.score ?? 0) + 1 / (61 + i);
      fused.set(h.revision_id, { ...h, score });
    }
  }
  const result: Hit[] = [];
  for (const hit of [...fused.values()].sort(
    (a, b) => b.score - a.score || a.revision_id.localeCompare(b.revision_id),
  )) {
    const n = await provider.get({ kind: 'revision', revisionId: hit.revision_id }, auth);
    if (
      n &&
      (!options || (n.scope.layer === 'project' && n.scope.project_id === options.project)) &&
      n.version_state === 'CURRENT' &&
      n.content_state === 'FULL'
    )
      result.push({ ...hit, scope: n.scope });
    if (result.length === limit) break;
  }
  return result;
}
