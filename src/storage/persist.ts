import { randomUUID } from 'node:crypto';
import { ForbiddenError, hasCap, isVisible, type AuthContext } from '../auth/context.ts';
import { BlobStore, ownerKeyFor, sha256 } from './blob-store.ts';
import {
  asNodeId,
  asRevisionId,
  asContentHash,
  type MemoryNode,
  type Edge,
  type Scope,
  type Provenance,
  type OutboxEntry,
} from './types.ts';
import type { Db } from './blob-lifecycle.ts';

export interface PersistMemoryCommand {
  content: string | Buffer;
  scope: Scope;
  sensitivity: MemoryNode['sensitivity'];
  modality: 'text';
  provenance: Pick<Provenance, 'method' | 'source_refs' | 'confidence'>;
  relations: Omit<Exclude<Edge, { type: 'supersedes' }>, 'from' | 'created_at'>[];
  outboxIntents: Pick<OutboxEntry, 'kind'>[];
}
// Injected by the trusted host. Resolve the credential against current policy on every call.
export type ResolvePrincipal = () => { authContext: AuthContext; jti: string; exp: number };
export function verify(db: Db, resolve: ResolvePrincipal, node: MemoryNode) {
  const { authContext: a, jti, exp } = resolve();
  if (
    !jti ||
    !Number.isSafeInteger(exp) ||
    exp <= Math.floor(Date.now() / 1000) ||
    !db
      .prepare('SELECT 1 FROM agent_state WHERE agent_id=? AND owner_id=? AND disabled=0')
      .get(a.agentId, a.ownerId) ||
    db.prepare('SELECT 1 FROM token_revocation WHERE jti=?').get(jti) ||
    a.agentId !== node.provenance.agent_id ||
    !hasCap(a, 'memory:write') ||
    !isVisible(a, node.scope, node.sensitivity)
  )
    throw new ForbiddenError('PERMISSION_DENIED: principal');
  const projectIds = a.projectIds.filter((id) =>
    db
      .prepare('SELECT 1 FROM agent_membership WHERE agent_id=? AND project_id=?')
      .get(a.agentId, id),
  );
  const current = { ...a, projectIds };
  if (!isVisible(current, node.scope, node.sensitivity))
    throw new ForbiddenError('PERMISSION_DENIED: project membership');
  return { authContext: current, jti, exp };
}
export function mainPath(owner: string, project: string | null, hash: string) {
  const base = BlobStore.mainRefFor(owner, hash);
  return project === null
    ? base
    : base.replace('/blobs/', '/projects/' + sha256(project).slice(7) + '/blobs/');
}
export function materialize(input: PersistMemoryCommand, agent: string, nodeId?: MemoryNode["node_id"]) {
  const cmd = structuredClone(input);
  const text = new TextDecoder('utf-8', { fatal: true })
    .decode(Buffer.from(cmd.content))
    .normalize('NFC')
    .replace(/\r\n?/g, '\n');
  const { scope, provenance: p } = cmd;
  if (
    !text.trim() ||
    cmd.modality !== 'text' ||
    !Number.isFinite(p.confidence) ||
    p.confidence < 0 ||
    p.confidence > 1 ||
    (scope.layer === 'project' ? !scope.project_id : scope.project_id !== null) ||
    (scope.visibility === 'shared_list' && !scope.shared_with.length)
  )
    throw Error('INVALID_INPUT');
  const hash = asContentHash(sha256(text)),
    now = new Date().toISOString();
  const ref = mainPath(scope.owner_id, scope.project_id, hash);
  const node: MemoryNode = {
    scope,
    sensitivity: cmd.sensitivity,
    modality: 'text',
    node_id: nodeId ?? asNodeId('mem_' + randomUUID()),
    revision_id: asRevisionId('rev_' + randomUUID()),
    revision_sequence: 1,
    content_hash: hash,
    version_state: 'CURRENT',
    content_state: 'FULL',
    content_ref: ref,
    stub_summary: null,
    minimized_blob_ref: null,
    minimized_blob_hash: null,
    confidence: p.confidence,
    provenance: {
      agent_id: agent,
      method: p.method,
      source_refs: p.source_refs,
      confidence: p.confidence,
      origin: 'hot-path',
      producer_version: 'm1c',
      model_id: null,
      generated_at: now,
    },
    valid_from: now,
    valid_until: null,
    ingested_at: now,
    superseded_by: null,
  };
  const edges = cmd.relations.map((e) => {
    if (!['cooccur', 'annotation', 'link'].includes(e.type)) throw Error('INVALID_RELATION');
    return { ...e, from: node.node_id, created_at: now };
  });
  const outbox = cmd.outboxIntents.map(({ kind }, seq) => ({ kind, entity_id: node.node_id, seq }));
  return { node, ref, text, edges, outbox, owner: ownerKeyFor(scope.owner_id) };
}
export function tokens(text: string) {
  return (
    text
      .normalize('NFC')
      .toLowerCase()
      .match(/\p{Script=Han}|(?:(?!\p{Script=Han})[\p{Letter}\p{Number}])+/gu) ?? []
  );
}
export function indexText(db: Db, id: string, text: string) {
  const counts = new Map<string, number>();
  for (const term of tokens(text)) counts.set(term, (counts.get(term) ?? 0) + 1);
  db.prepare('DELETE FROM search_terms WHERE revision_id=?').run(id);
  const insert = db.prepare('INSERT INTO search_terms(term,revision_id,tf) VALUES(?,?,?)');
  for (const [term, tf] of counts) insert.run(term, id, tf);
}
export function sessionCommand(
  owner: string,
  project: string,
  content: string,
): PersistMemoryCommand {
  return {
    content,
    modality: 'text',
    scope: {
      owner_id: owner,
      project_id: project,
      agent_id: null,
      layer: 'project',
      visibility: 'project_agents',
      shared_with: [],
    },
    sensitivity: 'restricted',
    provenance: { method: 'rule', confidence: 1, source_refs: [] },
    relations: [],
    outboxIntents: [{ kind: 'index' }],
  };
}
export function unit(v: Float32Array) {
  const norm = Math.sqrt(v.reduce((sum, x) => sum + x * x, 0));
  if (!Number.isFinite(norm) || !norm) throw Error('INVALID_VECTOR');
  return v.map((x) => x / norm);
}
