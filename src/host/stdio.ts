import { recall } from './recall.ts';
import { lifecycle, log, reason } from './log.ts';
import { randomUUID } from 'node:crypto';
/** Project-bound stdio adapter. The trusted launcher supplies a signed grant and pins its key.
 * Agent arguments cannot select the database, workspace, principal, or project.
 */
import { createInterface } from 'node:readline';

import { asNodeId, asRevisionId } from '../storage/types.ts';
import { sessionCommand } from '../storage/persist.ts';
import { openHost } from './runtime.ts';
lifecycle('mcp');
const host = openHost('hetu-stdio');
const { sp, principal, project } = host;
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
    return recall(host, args.query);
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
        log('mcp.initialize', 'ok', { actor: principal().authContext.agentId });
        ready = true;
        reply({
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'hetu-memory', version: '1.0.0' },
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
        const trace = randomUUID(),
          start = Date.now(),
          event = 'mcp.' + (catalog.find((t) => t[0] === msg.params?.name)?.[0] ?? 'unknown');
        log(event, 'start', { trace });
        try {
          const data = await call(msg.params.name, msg.params.arguments ?? {});
          log(event, data && 'ok' in data && !data.ok ? 'rejected' : 'ok', {
            trace,
            ms: Date.now() - start,
            actor: principal().authContext.agentId,
            count: Array.isArray(data) ? data.length : undefined,
            ref: data && 'revisionId' in data ? String(data.revisionId) : undefined,
          });
          reply({
            content: [{ type: 'text', text: JSON.stringify(data) }],
            isError: (data && 'ok' in data && !data.ok) || false,
          });
        } catch (e) {
          log(event, 'error', { trace, ms: Date.now() - start, code: reason(e) });
          reply({
            isError: true,
            content: [{ type: 'text', text: 'Request rejected or unavailable #' + trace }],
          });
        }
      } else send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
    } catch (e) {
      log('mcp.request', 'error', { code: reason(e) });
      send({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid request' } });
    }
  }
} finally {
  sp.close();
}
