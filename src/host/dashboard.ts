import { advise } from '../coordination/advisor.ts';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { TaskBoard, type TaskGrant } from '../coordination/tasks.ts';
import { BlobStore, ownerKeyFor } from '../storage/blob-store.ts';
import { mainPath, sessionCommand } from '../storage/persist.ts';
import { asRevisionId } from '../storage/types.ts';
import { openHost } from './runtime.ts';
import { view } from './view.ts';

import { log, reason, lifecycle } from './log.ts';
import { randomUUID } from 'node:crypto';
lifecycle('dashboard');
const { principal, sp, store, project } = openHost('hetu-dashboard');
const background = process.env.HETU_BACKGROUND === '1' && !!process.send;
const owner = principal().authContext.ownerId;
const token = randomBytes(32).toString('hex');
const grants = () =>
  ['read', 'create'].filter(
    (g) => Array.isArray(principal().tasks) && principal().tasks!.includes(g),
  ) as TaskGrant[];
const board = new TaskBoard(sp.raw, owner, project, () => ({
  auth: principal().authContext,
  instance: 'dashboard',
  grants: grants(),
}));
async function preview(id: string) {
  const revisionId = asRevisionId(id);
  const n = await sp.get({ kind: 'revision', revisionId }, principal().authContext);
  if (
    !n ||
    n.scope.layer !== 'project' ||
    n.scope.project_id !== project ||
    n.version_state !== 'CURRENT'
  )
    throw Error('STALE');
  if (n.content_state !== 'FULL')
    return { text: n.stub_summary ?? '', state: n.content_state, agent: n.provenance.agent_id };
  if (n.content_ref !== mainPath(owner, project, n.content_hash)) throw Error('STALE');
  const gen = sp.raw
    .prepare(
      "SELECT gen FROM blob_objects WHERE owner_key=? AND blob_ref=? AND content_hash=? AND kind='main' AND state='ACTIVE' AND quarantine_reason IS NULL",
    )
    .get(ownerKeyFor(owner), n.content_ref, n.content_hash)?.gen;
  if (typeof gen !== 'number') throw Error('STALE');
  const bytes = await store.readVerified(BlobStore.genRefFor(n.content_ref, gen), n.content_hash);
  return {
    text: bytes.toString('utf8').slice(0, 320),
    state: n.content_state,
    agent: n.provenance.agent_id,
  };
}
async function dashboard(query: string) {
  const auth = principal().authContext;
  const items = board.list().reverse().slice(0, 100);
  const hits = await sp.query(
    { scope: { layer: 'project', project_id: project }, text: query },
    auth,
  );
  const refs = [...new Set([...items.map((i) => i.goal), ...hits.map((h) => h.revision_id)])];
  const cards = new Map<string, Awaited<ReturnType<typeof preview>>>();
  for (const ref of refs) cards.set(ref, await preview(ref));
  const tasks = items.map((t) => ({
    ...t,
    card: cards.get(t.goal),
    recommendation:
      !t.mode && t.state === 'READY' && process.env.HETU_ADVICE === '1'
        ? advise(cards.get(t.goal)!.text).suggestion
        : null,
  }));
  const memories = hits.map((h) => ({ id: h.revision_id, card: cards.get(h.revision_id) }));
  for (const [ref, card] of cards) {
    const n = await sp.get(
      { kind: 'revision', revisionId: asRevisionId(ref) },
      principal().authContext,
    );
    if (!n || n.version_state !== 'CURRENT' || n.content_state !== card.state) throw Error('STALE');
  }
  const live = new Set(board.list().map((t) => t.id + ':' + t.revision));
  if (items.some((t) => !live.has(t.id + ':' + t.revision))) throw Error('STALE');
  const locked = !!sp.raw.prepare("SELECT 1 FROM sqlite_master WHERE name='transferred'").get();
  return {
    tasks,
    memories,
    agent: auth.agentId,
    project,
    locked,
    background,
    write: !locked && auth.capabilities.includes('memory:write'),
    create: !locked && grants().includes('create'),
  };
}
let endpoint = '';
const server = createServer(async (req, res) => {
  const trace = randomUUID(),
    start = Date.now();
  const event =
    'dashboard.' +
    (['/', '/snapshot', '/remember', '/create', '/stop'].includes(req.url ?? '')
      ? req.url === '/'
        ? 'page'
        : req.url!.slice(1)
      : 'unknown');
  res.setHeader('X-Hetu-Trace', trace);
  let code: string | undefined, ref: string | undefined;
  res.on('close', () => {
    if (!res.writableFinished) log(event, 'interrupted', { trace, ms: Date.now() - start });
  });
  if (event === 'dashboard.remember' || event === 'dashboard.create')
    log(event, 'start', { trace });
  res.on('finish', () =>
    log(event, res.statusCode >= 400 ? 'error' : 'ok', {
      trace,
      ref,
      ms: Date.now() - start,
      code: code ?? String(res.statusCode),
    }),
  );
  const nonce = randomBytes(18).toString('hex');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; connect-src 'self'; script-src 'nonce-" +
      nonce +
      "'; style-src 'nonce-" +
      nonce +
      "'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  );
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  const deny = (code: number) => {
    res.writeHead(code);
    res.end();
  };
  if (req.headers.host !== endpoint) return deny(403);
  if (req.url === '/' && req.method === 'GET') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(view.replaceAll('__NONCE__', nonce));
    return;
  }
  if (
    req.headers.authorization !== 'Bearer ' + token ||
    req.method !== 'POST' ||
    req.headers.origin !== 'http://' + endpoint
  )
    return deny(403);
  try {
    let body = '';
    req.setEncoding('utf8');
    for await (const part of req) {
      body += part;
      if (body.length > 32768) return deny(413);
    }
    const input = JSON.parse(body);
    principal();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (background && req.url === '/stop') {
      res.end('{}');
      shutdown();
      return;
    }
    if (
      req.url === '/remember' &&
      typeof input.text === 'string' &&
      input.text.trim() &&
      input.text.length <= 4000 &&
      grants().includes('read') &&
      principal().authContext.capabilities.includes('memory:write')
    ) {
      const cmd = sessionCommand(owner, project, input.text.trim());
      cmd.sensitivity = 'normal';
      const result = await sp.persistMemory(cmd, principal);
      ref = result.revisionId;
      res.end(JSON.stringify({ id: ref }));
    } else if (req.url === '/snapshot' && typeof input.query === 'string')
      res.end(JSON.stringify(await dashboard(input.query)));
    else if (
      req.url === '/create' &&
      typeof input.goal === 'string' &&
      typeof input.request === 'string' &&
      /^[a-f0-9-]{36}$/.test(input.request) &&
      grants().includes('read')
    ) {
      const t = board.create(
        'dashboard:' + principal().authContext.agentId + ':' + input.request,
        asRevisionId(input.goal),
      );
      ref = t.id;
      res.end(JSON.stringify({ id: t.id }));
    } else deny(400);
  } catch (e) {
    code = reason(e);
    deny(403);
  }
});
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw Error('BIND_FAILED');
  endpoint = '127.0.0.1:' + addr.port;
  log('dashboard.ready');
  if (background) {
    setTimeout(shutdown, Math.max(1, principal().exp * 1000 - Date.now())).unref();
    process.send!('http://' + endpoint + '/#' + token);
    return;
  }
  console.error('在浏览器打开以下完整地址。保持窗口开启，按 Ctrl+C 退出。');
  console.log('http://' + endpoint + '/#' + token);
});
function shutdown() {
  if (server.listening)
    server.close(() => {
      log('dashboard.stop');
      sp.close();
    });
}
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, shutdown);
