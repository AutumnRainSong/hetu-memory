/** Project-bound stdio adapter. The trusted launcher supplies a signed grant and pins its key.
 * Agent arguments cannot select the database, workspace, principal, or project.
 */
import { createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { assertValidAuth, type AuthContext } from '../auth/context.ts';
import { SqliteStorageProvider } from '../storage/sqlite-provider.ts';
import { runMigrations } from '../storage/migrate.ts';
import { BlobStore, ownerKeyFor } from '../storage/blob-store.ts';
import { asNodeId, asRevisionId } from '../storage/types.ts';
import { mainPath, sessionCommand } from '../storage/persist.ts';

function env(name: string) {
  const value = process.env['HETU_' + name];
  if (!value) throw Error('missing HETU_' + name);
  return value;
}
const key = createPublicKey(readFileSync(env('PUBLIC_KEY')));
const [payload, signature, extra] = env('GRANT').split('.');
if (
  extra !== undefined ||
  !signature ||
  key.asymmetricKeyType !== 'ed25519' ||
  !verify(null, Buffer.from(payload), key, Buffer.from(signature, 'base64url'))
)
  throw Error('invalid grant');
const grant = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
  aud: string;
  exp: number;
  jti: string;
  authContext: AuthContext;
};
const auth = assertValidAuth(grant.authContext);
const project = env('PROJECT');
if (
  grant.aud !== 'hetu-stdio' ||
  auth.ownerId !== env('OWNER') ||
  !auth.projectIds.includes(project) ||
  !grant.jti ||
  !Number.isSafeInteger(grant.exp)
)
  throw Error('invalid binding');
const root = env('BLOBS'),
  store = new BlobStore(root),
  sp = new SqliteStorageProvider({ dbPath: env('DB'), blobRoot: root });
runMigrations(sp.raw);
function principal() {
  if (
    grant.exp <= Date.now() / 1000 ||
    !sp.raw
      .prepare(
        `SELECT 1 FROM agent_state JOIN agent_membership USING(agent_id)
 WHERE agent_id=? AND owner_id=? AND project_id=? AND disabled=0 AND NOT EXISTS(SELECT 1 FROM token_revocation WHERE jti=?)`,
      )
      .get(auth.agentId, auth.ownerId, project, grant.jti)
  )
    throw Error('denied');
  return { ...grant, authContext: { ...auth, projectIds: [project] } };
}
const catalog = [
  ['remember', 'Store one project memory', ['text']],
  ['recall', 'Search current project memories', ['query']],
  ['introspect', 'Show effective identity and permissions', []],
  ['minimize', 'Archive the current version', ['nodeId', 'revisionId']],
  ['revive', 'Restore archived text', ['nodeId', 'revisionId']],
  ['forget', 'Hide the current memory', ['nodeId', 'revisionId']],
  ['unforget', 'Restore a forgotten memory', ['nodeId', 'revisionId']],
  ['purge', 'Permanently remove this logical memory', ['nodeId', 'revisionId']],
] as const;
async function call(name: string, args: Record<string, string>) {
  const a = principal().authContext;
  const tool = catalog.find((t) => t[0] === name);
  if (
    !tool ||
    Object.keys(args).length !== tool[2].length ||
    tool[2].some(
      (k) => typeof args[k] !== 'string' || !args[k].trim() || Buffer.byteLength(args[k]) > 65536,
    )
  )
    throw Error('invalid');
  if (name === 'introspect') return a;
  if (name === 'remember') {
    const c = sessionCommand(a.ownerId, project, args.text);
    c.sensitivity = 'normal';
    return sp.persistMemory(c, principal);
  }
  if (name === 'recall') {
    const hits = await sp.query(
      { text: args.query, scope: { layer: 'project', project_id: project } },
      a,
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
      const text = await store.readVerified(
        BlobStore.genRefFor(n.content_ref, gen),
        n.content_hash,
      );
      result.push({
        nodeId: n.node_id,
        revisionId: n.revision_id,
        text: text.toString('utf8').slice(0, 4096),
        score: hit.score,
      });
    }
    const current = principal().authContext;
    for (const hit of result) {
      const n = await sp.get({ kind: 'revision', revisionId: hit.revisionId }, current);
      if (n?.version_state !== 'CURRENT' || n.content_state !== 'FULL') throw Error('stale');
    }
    return result;
  }
  const id = asNodeId(args.nodeId),
    cas = { expectedRevision: asRevisionId(args.revisionId) };
  const row = sp.raw
    .prepare(
      "SELECT 1 FROM nodes WHERE owner_id=? AND project_id=? AND layer='project' AND node_id=? AND revision_id=? AND version_state='CURRENT'",
    )
    .get(a.ownerId, project, id, cas.expectedRevision);
  if (!row) throw Error('denied');
  if (name === 'revive') return sp.revive(cas.expectedRevision, a, cas);
  if (name === 'purge') {
    const r = await sp.purge(id, a, 'user-request', cas);
    if (!r.ok) return r;
    return {
      logicalDeleted: r.logicalDeleted,
      localCleanup: r.cleanup.status,
      external: 'UNCONFIRMED',
    };
  }
  if (name === 'minimize' || name === 'forget' || name === 'unforget') return sp[name](id, a, cas);
  throw Error('invalid');
}
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + '\n');
let ready = false;
try {
  for await (const line of lines) {
    let id: string | number | null = null;
    try {
      const msg = JSON.parse(line);
      if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') throw Error('invalid');
      if (msg.id === undefined) continue;
      id = msg.id;
      const reply = (result: unknown) => send({ jsonrpc: '2.0', id, result });
      if (msg.method === 'initialize') {
        principal();
        ready = true;
        reply({
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'hetu-memory', version: '0.1.0' },
        });
      } else if (msg.method === 'ping') reply({});
      else if (!ready) throw Error('initialize first');
      else if (msg.method === 'tools/list') {
        principal();
        reply({
          tools: catalog.map(([name, description, required]) => ({
            name,
            description,
            inputSchema: {
              type: 'object',
              properties: Object.fromEntries(required.map((k) => [k, { type: 'string' }])),
              required,
              additionalProperties: false,
            },
          })),
        });
      } else if (msg.method === 'tools/call') {
        try {
          const data = await call(msg.params.name, msg.params.arguments ?? {});
          reply({
            content: [{ type: 'text', text: JSON.stringify(data) }],
            isError: (data && 'ok' in data && !data.ok) || false,
          });
        } catch {
          reply({
            isError: true,
            content: [{ type: 'text', text: 'Request rejected or unavailable' }],
          });
        }
      } else send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
    } catch {
      send({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid request' } });
    }
  }
} finally {
  sp.close();
}
