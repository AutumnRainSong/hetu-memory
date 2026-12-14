import { localModel } from './embedding.ts';
import { hybridRecall } from '../storage/fusion.ts';
import { BlobStore, ownerKeyFor } from '../storage/blob-store.ts';
import { mainPath } from '../storage/persist.ts';
import type { openHost } from './runtime.ts';
export async function recall(
  { sp, store, principal, project }: ReturnType<typeof openHost>,
  query: string,
) {
  const a = principal().authContext;
  const model = query ? localModel() : null;
  const vector = await model?.encode(query).catch(() => null);
  const currentAuth = principal().authContext;
  const hits =
    vector && model
      ? await hybridRecall(sp, currentAuth, query, vector, 8, { model: model.id, project })
      : await sp.query(
          { text: query, scope: { layer: 'project', project_id: project } },
          currentAuth,
        );
  const result = [];
  for (const hit of hits.slice(0, 8)) {
    const ref = { kind: 'revision' as const, revisionId: hit.revision_id };
    const n = await sp.get(ref, a);
    if (
      !n ||
      n.content_state !== 'FULL' ||
      !n.content_ref ||
      n.content_ref !== mainPath(a.ownerId, project, n.content_hash)
    )
      continue;
    const gen = sp.raw
      .prepare(
        "SELECT gen FROM blob_objects WHERE owner_key=? AND blob_ref=? AND state='ACTIVE' AND kind='main' AND content_hash=? AND quarantine_reason IS NULL",
      )
      .get(ownerKeyFor(a.ownerId), n.content_ref, n.content_hash)?.gen;
    if (typeof gen !== 'number') continue;
    const text = await store.readVerified(BlobStore.genRefFor(n.content_ref, gen), n.content_hash);
    result.push({
      nodeId: n.node_id,
      revisionId: n.revision_id,
      text: text.toString('utf8').slice(0, 4096),
      score: hit.score,
      agent: n.provenance.agent_id,
      at: n.ingested_at,
    });
  }
  const current = principal().authContext;
  for (const hit of result) {
    const n = await sp.get({ kind: 'revision', revisionId: hit.revisionId }, current);
    if (n?.version_state !== 'CURRENT' || n.content_state !== 'FULL') throw Error('stale');
  }
  return result;
}
