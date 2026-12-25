import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { MemoryNode, RevisionId, Edge } from './types.ts';
import { sha256 } from './blob-store.ts';
import { mainPath } from './persist.ts';

// The key and deletion authority belong to the trusted host, never to the imported package.
export type TransferEdge = Exclude<Edge, { type: 'supersedes' }>;
export type TransferAuthority = {
  includeHistory?: boolean;
  allowEdge?: (mode: 'export' | 'restore' | 'merge', edge: Readonly<TransferEdge>) => boolean;
  key: Uint8Array;
  allow: (mode: 'export' | 'restore' | 'merge', node: Readonly<MemoryNode>) => boolean;
};
export type Envelope = { payload: string; mac: string };
const require = createRequire(import.meta.url);
const ajv = new (require('ajv'))({ strict: false });
require('ajv-formats')(ajv);
const valid = ajv.compile(
  JSON.parse(
    readFileSync(new URL('../../schemas/luoshu-v0.3.schema.json', import.meta.url), 'utf8'),
  ),
);
function mac(payload: string, key: Uint8Array) {
  if (key.length < 32) throw Error('WEAK_KEY');
  return createHmac('sha256', key).update('hetu/luoshu/0.3\0').update(payload).digest();
}
const maxPayload = 32 * 1024 * 1024;
const maxNodes = 10000, maxEdges = 50000;
export function seal(
  owner: string,
  project: string,
  records: { node: MemoryNode; text: string }[],
  key: Uint8Array,
  edges: TransferEdge[] = [],
): Envelope {
  if(records.length>maxNodes || edges.length>maxEdges || records.some(r=>r.node.scope.visibility==='owner'))throw Error('INVALID_LUOSHU');
  const doc = {
    format: 'luoshu',
    version: '0.3',
    owner_id: owner,
    exported_at: new Date().toISOString(),
    exporter: { product: 'hetu', version: '0.1.0' },
    purge_ledger: [],
    edges: [
      ...edges,
      ...records.flatMap(({ node }) =>
        node.superseded_by
          ? [
              {
                type: 'supersedes',
                from: node.superseded_by,
                to: node.revision_id,
                weight: 1,
                created_at: node.ingested_at,
              },
            ]
          : [],
      ),
    ],
    nodes: records.map(({ node }) => ({
      ...node,
      version_state: node.version_state.toLowerCase(),
      content_state: node.content_state.toLowerCase(),
      minimized_blob_ref:
        node.content_state === 'MINIMIZED' ? 'archive/' + node.content_hash.slice(7) : null,
      content_ref: 'blobs/' + node.content_hash.slice(7),
    })),
  };
  if (doc.edges.length>maxEdges || !valid(doc)) throw Error('INVALID_LUOSHU');
  const payload = JSON.stringify({ project, doc, contents: records.map((r) => r.text) });
  if(Buffer.byteLength(payload)>maxPayload)throw Error('LUOSHU_LIMIT');
  return { payload, mac: mac(payload, key).toString('hex') };
}
export function unpack(packet: Envelope, key: Uint8Array, owner: string, project: string) {
  const { payload, mac: signature } = packet;
  if(typeof payload!=='string'||Buffer.byteLength(payload)>maxPayload||typeof signature!=='string')throw Error('LUOSHU_LIMIT');
  if (
    !/^[0-9a-f]{64}$/.test(signature) ||
    !timingSafeEqual(mac(payload, key), Buffer.from(signature, 'hex'))
  )
    throw Error('INVALID_SIGNATURE');
  const { doc, contents, project: source } = JSON.parse(payload);
  if (
    !Array.isArray(doc?.nodes) || doc.nodes.length>maxNodes || !Array.isArray(doc.edges) || doc.edges.length>maxEdges ||
    !valid(doc) ||
    source !== project ||
    doc.owner_id !== owner ||
    doc.purge_ledger.length ||
    !Array.isArray(contents) ||
    contents.length !== doc.nodes.length
  )
    throw Error('INVALID_LUOSHU');
  const seen = new Set<string>();
  const records = (
    doc.nodes as (Omit<MemoryNode, 'version_state' | 'content_state'> & {
      version_state: string;
      content_state: string;
    })[]
  ).map((n, i) => {
    const text = contents[i];
    if (
      n.scope.layer !== 'project' || n.scope.visibility==='owner' ||
      n.scope.owner_id !== owner ||
      n.scope.project_id !== project ||
      !['current', 'superseded'].includes(n.version_state) ||
      !['full', 'minimized'].includes(n.content_state) ||
      (n.content_state === 'minimized'
        ? n.minimized_blob_ref !== 'archive/' + n.content_hash.slice(7) ||
          n.minimized_blob_hash !== n.content_hash ||
          !n.stub_summary
        : n.minimized_blob_hash != null || n.minimized_blob_ref != null) ||
      n.provenance.origin !== 'hot-path' ||
      n.modality !== 'text' ||
      typeof text !== 'string' ||
      sha256(text) !== n.content_hash ||
      n.content_ref !== 'blobs/' + n.content_hash.slice(7) ||
      seen.has(n.revision_id)
    )
      throw Error('INVALID_RECORD');

    seen.add(n.revision_id);
    const node: MemoryNode = {
      ...n,
      version_state: n.version_state === 'current' ? 'CURRENT' : 'SUPERSEDED',
      content_state: n.content_state === 'full' ? 'FULL' : 'MINIMIZED',
      minimized_blob_ref:
        n.content_state === 'minimized'
          ? mainPath(owner, project, n.content_hash).replace('/blobs/', '/archive/')
          : null,
      content_ref: mainPath(owner, project, n.content_hash),
    };
    return { node, text };
  });
  const ids = new Set(records.map((r) => r.node.node_id));
  const seenEdges = new Set<string>();
  const revisions = new Map(records.map(({ node }) => [String(node.revision_id), node]));
  const sequence = new Set<string>();
  const chain = new Set<string>();
  const current = new Set<string>();
  for (const { node: n } of records) {
    const pair = JSON.stringify([n.node_id, n.revision_sequence]);
    if (sequence.has(pair) || !Number.isSafeInteger(n.revision_sequence))
      throw Error('INVALID_VERSION_CHAIN');
    sequence.add(pair);
    if (n.version_state === 'CURRENT') {
      if (n.superseded_by || current.has(n.node_id)) throw Error('INVALID_VERSION_CHAIN');
      current.add(n.node_id);
    } else {
      const next = n.superseded_by && revisions.get(n.superseded_by);
      if (!next || next.node_id !== n.node_id || next.revision_sequence !== n.revision_sequence + 1)
        throw Error('INVALID_VERSION_CHAIN');
      chain.add(JSON.stringify([next.revision_id, n.revision_id]));
    }
    for (const ref of n.provenance.source_refs) {
      const src = revisions.get(ref);
      if (
        !src ||
        src.node_id === n.node_id ||
        src.sensitivity !== n.sensitivity ||
        JSON.stringify(src.scope) !== JSON.stringify(n.scope)
      )
        throw Error('UNKNOWN_LINEAGE');
    }
  }
  for (const id of ids)
    if (!sequence.has(JSON.stringify([id, 1]))) throw Error('INVALID_VERSION_CHAIN');
  // Kahn's algorithm rejects circular provenance without a recursive call stack.
  const children = new Map<string, string[]>(),
    degree = new Map<string, number>();
  for (const [id, n] of revisions) {
    const sources = new Set(n.provenance.source_refs);
    degree.set(id, sources.size);
    for (const ref of sources) {
      if (!children.has(ref)) children.set(ref, []);
      children.get(ref)!.push(id);
    }
  }
  const ready = [...degree.keys()].filter((id) => !degree.get(id));
  for (const id of ready)
    for (const child of children.get(id) ?? []) {
      degree.set(child, degree.get(child)! - 1);
      if (!degree.get(child)) ready.push(child);
    }
  if (ready.length !== records.length) throw Error('UNKNOWN_LINEAGE');
  const edges: TransferEdge[] = [];
  for (const edge of doc.edges as Edge[]) {
    if (edge.type === 'supersedes') {
      if (!chain.delete(JSON.stringify([edge.from, edge.to]))) throw Error('INVALID_VERSION_CHAIN');
      continue;
    }
    if (edge.from === edge.to || !ids.has(edge.from) || !ids.has(edge.to))
      throw Error('INVALID_EDGE');
    const identity = JSON.stringify([edge.type, edge.from, edge.to]);
    if (seenEdges.has(identity)) throw Error('DUPLICATE_EDGE');
    seenEdges.add(identity);
    edges.push(edge);
  }
  if (chain.size) throw Error('INVALID_VERSION_CHAIN');
  return { records, edges };
}
export type ImportResult = {
  revision: RevisionId;
  status: 'imported' | 'duplicate' | 'conflict' | 'blocked';
};
