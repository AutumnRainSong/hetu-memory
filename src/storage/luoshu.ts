import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { MemoryNode, RevisionId, Edge } from './types.ts';
import { sha256 } from './blob-store.ts';
import { mainPath } from './persist.ts';

// The key and deletion authority belong to the trusted host, never to the imported package.
export type TransferEdge = Exclude<Edge, { type: 'supersedes' }>;
export type TransferAuthority = {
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
export function seal(
  owner: string,
  project: string,
  records: { node: MemoryNode; text: string }[],
  key: Uint8Array,
  edges: TransferEdge[] = [],
): Envelope {
  const doc = {
    format: 'luoshu',
    version: '0.3',
    owner_id: owner,
    exported_at: new Date().toISOString(),
    exporter: { product: 'hetu', version: '0.1.0' },
    purge_ledger: [],
    edges,
    nodes: records.map(({ node }) => ({
      ...node,
      version_state: 'current',
      content_state: 'full',
      content_ref: 'blobs/' + node.content_hash.slice(7),
    })),
  };
  if (!valid(doc)) throw Error('INVALID_LUOSHU');
  const payload = JSON.stringify({ project, doc, contents: records.map((r) => r.text) });
  return { payload, mac: mac(payload, key).toString('hex') };
}
export function unpack(packet: Envelope, key: Uint8Array, owner: string, project: string) {
  const { payload, mac: signature } = packet;
  if (
    !/^[0-9a-f]{64}$/.test(signature) ||
    !timingSafeEqual(mac(payload, key), Buffer.from(signature, 'hex'))
  )
    throw Error('INVALID_SIGNATURE');
  const { doc, contents, project: source } = JSON.parse(payload);
  if (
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
      n.scope.layer !== 'project' ||
      n.scope.owner_id !== owner ||
      n.scope.project_id !== project ||
      n.revision_sequence !== 1 ||
      n.version_state !== 'current' ||
      n.content_state !== 'full' ||
      n.provenance.source_refs.length ||
      n.provenance.origin !== 'hot-path' ||
      n.modality !== 'text' ||
      typeof text !== 'string' ||
      sha256(text) !== n.content_hash ||
      n.content_ref !== 'blobs/' + n.content_hash.slice(7) ||
      seen.has(n.node_id) ||
      seen.has(n.revision_id)
    )
      throw Error('INVALID_RECORD');
    seen.add(n.node_id);
    seen.add(n.revision_id);
    const node: MemoryNode = {
      ...n,
      version_state: 'CURRENT',
      content_state: 'FULL',
      content_ref: mainPath(owner, project, n.content_hash),
    };
    return { node, text };
  });
  const ids = new Set(records.map((r) => r.node.node_id));
  const seenEdges = new Set<string>();
  const edges: TransferEdge[] = doc.edges.map((edge: Edge) => {
    if (
      edge.type === 'supersedes' ||
      edge.from === edge.to ||
      !ids.has(edge.from) ||
      !ids.has(edge.to)
    )
      throw Error('INVALID_EDGE');
    const identity = JSON.stringify([edge.type, edge.from, edge.to]);
    if (seenEdges.has(identity)) throw Error('DUPLICATE_EDGE');
    seenEdges.add(identity);
    return edge;
  });
  return { records, edges };
}
export type ImportResult = {
  revision: RevisionId;
  status: 'imported' | 'duplicate' | 'conflict' | 'blocked';
};
