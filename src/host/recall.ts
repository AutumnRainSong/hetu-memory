import { validFields } from './memory-fields.ts';
import type { RevisionId } from '../storage/types.ts';
import { cut, excerpt } from './context-output.ts';
import { safeContext, unavailable } from './guard.ts';
import { localModel } from './embedding.ts';
import { hybridRecall } from '../storage/fusion.ts';
import { BlobStore, ownerKeyFor } from '../storage/blob-store.ts';
import { mainPath } from '../storage/persist.ts';
import type { openHost } from './runtime.ts';
export async function recall(
  host: ReturnType<typeof openHost>,
  query: string,
  limit = 8,
  automatic = false,
) {
  const { sp, principal, project } = host;
  const model = query && !automatic ? localModel() : null;
  const vector = await model?.encode(query).catch(() => null);
  const currentAuth = principal().authContext;
  const hits =
    vector && model
      ? await hybridRecall(sp, currentAuth, query, vector, 8, { model: model.id, project })
      : await sp.query(
          { text: query, limit: 8, scope: { layer: 'project', project_id: project } },
          currentAuth,
        );
  const result = [];
  for (const hit of hits.slice(0, 8)) {
    const note = await readMemory(host, hit.revision_id, automatic, undefined, query);
    if (!note) continue;
    result.push({ ...note, score: hit.score });
    if (result.length >= limit) break;
  }
  const current = principal().authContext;
  for (const hit of result) {
    const n = await sp.get({ kind: 'revision', revisionId: hit.revisionId }, current);
    if (n?.version_state !== 'CURRENT' || n.content_state !== 'FULL') throw Error('stale');
  }
  return result;
}

export function readSource(
  { sp, principal, project }: ReturnType<typeof openHost>,
  revisionId: RevisionId,
) {
  const a = principal().authContext;
  const ref = { kind: 'revision' as const, revisionId: revisionId };
  const n = sp.getVisible(ref, a);
  if (
    !n ||
    !validFields(n.provenance,n.ingested_at,n.stub_summary) ||
    n.version_state !== 'CURRENT' ||
    n.scope.layer !== 'project' ||
    n.scope.project_id !== project ||
    n.content_state !== 'FULL' ||
    !n.content_ref ||
    n.content_ref !== mainPath(a.ownerId, project, n.content_hash)
  )
    return null;
  const gen = sp.raw
    .prepare(
      "SELECT gen FROM blob_objects WHERE owner_key=? AND blob_ref=? AND state='ACTIVE' AND kind='main' AND content_hash=? AND quarantine_reason IS NULL",
    )
    .get(ownerKeyFor(a.ownerId), n.content_ref, n.content_hash)?.gen;
  if (typeof gen !== 'number') return null;
  return { n, gen };
}

export async function readMemoryFull(
  host: ReturnType<typeof openHost>,
  revisionId: RevisionId,
  sources?: Map<RevisionId, string>,
) {
  const source = readSource(host, revisionId);
  if (!source) return null;
  const { n, gen } = source;
  sources?.set(revisionId, JSON.stringify(source));
  const text = await host.store
    .readVerified(BlobStore.genRefFor(n.content_ref!, gen), n.content_hash)
    .catch((e) => unavailable(e, revisionId));
  if (!text) return null;
  const body = text.toString('utf8');
  if (!safeContext(body)) return null;
  const current = readSource(host, revisionId);
  if (!current || JSON.stringify(current) !== JSON.stringify(source)) throw Error('CONTEXT_CHANGED_RETRY');
  return {
    nodeId: n.node_id,
    revisionId: n.revision_id,
    text: body,
    ...(n.scope.visibility === 'shared_list' ? { directed: true } : {}),

    agent: n.provenance.agent_id,
    at: n.ingested_at,
  };
}

export async function readMemory(
  host: ReturnType<typeof openHost>,
  revisionId: RevisionId,
  _automatic: boolean,
  sources?: Map<RevisionId, string>,
  focus = '',
) {
  const note=await readMemoryFull(host,revisionId,sources);
  if(!note)return null;
  const text=focus ? excerpt(note.text,4096,focus) : cut(note.text,4096);
  return {...note,text,...(text!==note.text?{sourceClipped:true,truncated:true,totalChars:note.text.length}:{})};
}
