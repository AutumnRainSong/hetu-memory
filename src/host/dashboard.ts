import { prioritize, categories, cardDetails } from './memory-priority.ts';
import { validFields } from './memory-fields.ts';
import { repair } from './repair.ts';
import { outstanding } from '../coordination/basis.ts';
import { approvedFolder, observe } from './observe.ts';
import { inferLinks } from './collaboration.ts';
import { startInference } from '../coordination/semantic.ts';
import { controller } from '../coordination/inference-bus.ts';
import { resolveDraft } from './collaboration.ts';
import { panel, recoverCleanup } from './panel.ts';
import { bindings } from './connections.ts';
import { dirname } from 'node:path';
import { safeContext, unavailable } from './guard.ts';
import { localDecision } from '../coordination/semantic.ts';
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { TaskBoard, type TaskGrant } from '../coordination/tasks.ts';
import { BlobStore, ownerKeyFor } from '../storage/blob-store.ts';
import { mainPath, sessionCommand } from '../storage/persist.ts';
import { asRevisionId } from '../storage/types.ts';
import { openHost, env } from './runtime.ts';
import { view } from './view.ts';

import { log, reason, lifecycle } from './log.ts';
import { randomUUID } from 'node:crypto';
lifecycle('dashboard');
const host = openHost('hetu-dashboard');
const { principal, sp, store, project } = host;
const background = process.env.HETU_BACKGROUND === '1' && !!process.send;
const owner = principal().authContext.ownerId;
const sessionGrant=principal();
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
function localEnabled() {
  return (
    principal().authContext.agentId === 'dashboard-operator' &&
    principal().tasks?.includes('local') &&
    grants().includes('create') &&
    grants().includes('read') &&
    !!process.env.HETU_AGENT_BASE
  );
}
const localBoard = new TaskBoard(sp.raw, owner, project, () => ({
  auth: principal().authContext,
  instance: 'dashboard',
  grants: localEnabled() ? ['assign', 'accept', 'cancel'] : [],
}));
const root = (process.env.HETU_CONTROL || dirname(env('DB')));
let writingPanel=false;
const management = panel(root, sp.raw, owner, project, process.env.HETU_AGENT_BASE ?? '');
const canManage = () => process.env.HETU_PANEL === '1' && localEnabled();
function connected() {
  if (!localEnabled() || process.env.HETU_AUTO_SAVE === '0') return [];
  const member = sp.raw.prepare(
    'SELECT 1 FROM agent_state JOIN agent_membership USING(agent_id) WHERE disabled=0 AND owner_id=? AND project_id=? AND agent_id=?',
  );
  return [...new Set(bindings(root, process.env.HETU_AGENT_BASE!).map((v) => v.agent))].filter(
    (agent) => member.get(owner, project, agent),
  );
}
async function preview(
  id: string,
  limit: number,
  recommendations?: Map<string, Awaited<ReturnType<typeof localDecision>>>,
) {
  const revisionId = asRevisionId(id);
  const n = await sp.get({ kind: 'revision', revisionId }, principal().authContext);
  if (
    !n ||
    !validFields(n.provenance,n.ingested_at,n.stub_summary) ||
    n.scope.layer !== 'project' ||
    n.scope.project_id !== project ||
    n.version_state !== 'CURRENT'
  )
    throw Error('STALE');
  if (n.content_state !== 'FULL')
    return {
      text: n.stub_summary ?? '',
      state: n.content_state,
      at: n.ingested_at,
      agent: n.provenance.agent_id,
    };
  if (n.content_ref !== mainPath(owner, project, n.content_hash)) throw Error('STALE');
  const gen = sp.raw
    .prepare(
      "SELECT gen FROM blob_objects WHERE owner_key=? AND blob_ref=? AND content_hash=? AND kind='main' AND state='ACTIVE' AND quarantine_reason IS NULL",
    )
    .get(ownerKeyFor(owner), n.content_ref, n.content_hash)?.gen;
  if (typeof gen !== 'number') throw Error('STALE');
  const bytes = await store
    .readVerified(BlobStore.genRefFor(n.content_ref, gen), n.content_hash)
    .catch((e) => unavailable(e, id));
  if (!bytes)
    return {
      text: '原文丢失或校验失败，请从备份恢复。',
      at: n.ingested_at,
      agent: n.provenance.agent_id,
      state: n.content_state,
      damaged: true,
    };
  const text = bytes.toString('utf8');
  if(!safeContext(text))return {text:'内容需核对，已停止展示与自动召回。',at:n.ingested_at,agent:n.provenance.agent_id,state:n.content_state,damaged:true};
  recommendations?.set(id, await localDecision(text));
  return {
    text: text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, ''),
    truncated: text.length > limit,
    totalChars: text.length,
    state: n.content_state,
    at: n.ingested_at,
    agent: n.provenance.agent_id,
  };
}
async function dashboard(query: string, offset: number, memoryFilter = '', memoryOffset?: number) {
  const auth = principal().authContext;
  const page = board.list(undefined, true, offset);
  const items = page.slice(0, 100);
  const paged = memoryOffset !== undefined;
  const result = await sp.query(
    { scope: { layer: 'project', project_id: project }, text: query, memoryFilter, memoryOffset,
      limit: paged ? 51 : 100 },
    auth,
  );
  const hits = paged ? result.slice(0,50) : result;
  const refs = [
    ...new Set([
      ...items.flatMap((i) => (i.checkpoint ? [i.goal, i.checkpoint] : [i.goal])),
      ...hits.map((h) => h.revision_id),
    ]),
  ];
  const cards = new Map<string, Awaited<ReturnType<typeof preview>>>();
  const recommendations = new Map<string, Awaited<ReturnType<typeof localDecision>>>();
  const goals = new Set(
    items
      .filter((t) => !t.mode && t.state === 'READY' && process.env.HETU_ADVICE !== '0')
      .map((t) => t.goal),
  );
  const checkpoints = new Set(items.map((t) => t.checkpoint));
  // Keep filesystem pressure bounded even when the user has many attachments.
  for (let offset = 0; offset < refs.length; offset += 4) {
    await Promise.all(
      refs.slice(offset, offset + 4).map(async (ref) => {
        cards.set(
          ref,
          await preview(
            ref,
            checkpoints.has(ref) ? 1800 : 320,
            goals.has(ref) ? recommendations : undefined,
          ),
        );
      }),
    );
  }
  const enableLocal = localEnabled();
  const tasks = items.map((t) => ({
    ...t,
    pendingReview: outstanding(sp.raw, t.id, owner, project),
    card: cards.get(t.goal),
    progress: t.checkpoint ? cards.get(t.checkpoint) : undefined,
    local: enableLocal && board.isLocal(t.id),
    recommendation: !t.mode && t.state === 'READY' ? (recommendations.get(t.goal) ?? null) : null,
  }));
  const adopted = sp.raw.prepare(
    'SELECT 1 FROM proposals WHERE intent=? AND owner=? AND project=?',
  );
  const details = canManage() ? cardDetails(sp.raw, hits.map(h=>h.revision_id)) : new Map();
  const memories = hits.map((h) => ({
    id: h.revision_id,
    card: cards.get(h.revision_id),
    priority: details.get(h.revision_id),
    ...(adopted.get(h.revision_id, owner, project) ? { decision: true } : {}),
  }));
  for (const [ref, card] of cards) {
    const n = await sp.get(
      { kind: 'revision', revisionId: asRevisionId(ref) },
      principal().authContext,
    );
    if (!n || n.version_state !== 'CURRENT' || n.content_state !== card.state) throw Error('STALE');
  }
  // Recheck task visibility and revisions after the asynchronous attachment reads.
  if (items.length) {
    const live = new Set(board.list(undefined, true, offset).map((t) => t.id + ':' + t.revision));
    if (items.some((t) => !live.has(t.id + ':' + t.revision))) throw Error('STALE');
  }
  // Both endpoints must pass the same visibility and revision checks.
  const relations: { from: string; to: string; kind: string }[] = [];
  if (canManage() && memories.length) {
    const ids = memories.filter((m) => !m.card?.damaged).map((m) => String(m.id));
    const pairs = sp.raw
      .prepare(
        `WITH visible AS (SELECT node_id,revision_id FROM nodes WHERE owner_id=? AND project_id=? AND layer='project' AND revision_id IN (SELECT value FROM json_each(?)))
     SELECT a.revision_id AS src,b.revision_id AS dst FROM visible a JOIN edges e ON e."from"=a.node_id AND e.type='link' JOIN visible b ON e."to"=b.node_id LIMIT 100`,
      )
      .all(owner, project, JSON.stringify(ids));
    for (const row of pairs)
      relations.push({ from: String(row.src), to: String(row.dst), kind: '相关记录' });
    const visible = new Set(ids);
    for (const t of tasks)
      if (t.checkpoint && visible.has(t.goal) && visible.has(t.checkpoint))
        relations.push({ from: t.goal, to: t.checkpoint, kind: '最新进度' });
  }
  const locked = !!sp.raw.prepare("SELECT 1 FROM sqlite_master WHERE name='transferred'").get();
  const agents = locked ? [] : connected();
  return {
    tasks,
    advice: process.env.HETU_ADVICE !== '0',
    autoSave: process.env.HETU_AUTO_SAVE !== '0',
    offset,
    more: page.length > 100,
    agents,
    mcpAgents: localEnabled()
      ? agents.filter((a) => a.startsWith(process.env.HETU_AGENT_BASE + '-mcp-'))
      : [],
    memories, categories, memoryMore: paged && result.length > 50,
    relations,
    agent: auth.agentId,
    project,
    locked,
    background,
    manage: canManage(),
    write: !locked && auth.capabilities.includes('memory:write'),
    create: !locked && grants().includes('create'),
  };
}
const expectedHeader = Buffer.from('Bearer '+token);
function authorized(value:string|undefined){
  const bytes = Buffer.from(value ?? '');
  return bytes.length===expectedHeader.length && timingSafeEqual(bytes,expectedHeader);
}
let endpoint = '';
// Cap concurrent expensive snapshots while leaving credential checks and writes independent.
let snapshots=0, requests=0;
// HTTP idle cleanup does not cover TCP preconnects without a parsed request.
const preconnects = new Set<import('node:net').Socket>();
let stopping = false;
const server = createServer(async (req, res) => {
  preconnects.delete(req.socket);
  requests++;
  res.once('close', () => { requests--; });
  if (stopping) {
    res.writeHead(503, { Connection: 'close' });
    res.end();
    return;
  }
  const trace = randomUUID(),
    start = Date.now();
  const event =
    'dashboard.' +
    (['/', '/snapshot', '/remember', '/create', '/stop', '/panel', '/task'].includes(req.url ?? '')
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
    "default-src 'none'; object-src 'none'; worker-src 'none'; connect-src 'self'; script-src 'nonce-" +
      nonce +
      "'; style-src 'nonce-" +
      nonce +
      "'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  );
  res.setHeader('X-Frame-Options','DENY');
  res.setHeader('Cross-Origin-Opener-Policy','same-origin');
  res.setHeader('Cross-Origin-Resource-Policy','same-origin');
  res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=()');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  const deny = (code: number) => {
    res.writeHead(code);
    res.end();
  };
  if (req.headers.host !== endpoint) return deny(403);
  if (req.url === '/' && req.method === 'GET') {
    if (process.env.HETU_NATIVE_UI === '1') return deny(404);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(view.replaceAll('__NONCE__', nonce));
    return;
  }
  if (
    !authorized(req.headers.authorization) ||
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
    if(req.url==='/snapshot'){
      if(snapshots>=8)return deny(429);
      snapshots++;
      res.once('close',()=>{snapshots--;});
    }
    const input = JSON.parse(body);
    principal();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (req.url === '/panel' && canManage()) {
      const exclusive=input.action!=='status';
      if(exclusive && writingPanel) {
        res.statusCode=409; res.end(JSON.stringify({error:'BUSY'})); return;
      }
      if(exclusive) writingPanel=true;
      try {
        const result =
          input.action === 'prioritize' ? prioritize(host,input) :
          input.action === 'correctMemory' || input.action === 'purgeMemory'
            ? await repair(host, input)
            : input.action === 'adoptDraft' || input.action === 'discardDrafts'
              ? await resolveDraft(host, input)
              : await management(input, trace);
        if (input.action !== 'status') log('panel.' + input.action, 'ok', { trace });
        // A browser switch is explicit. Wait for a ready replacement and
        // flush its address before closing the old UI. Native windows are IPC-managed.
        if(input.closePrevious===true && process.env.HETU_DESKTOP!=='1' &&
           ['open','workspace','moveMemory','bind','new'].includes(input.action) &&
           result && 'url' in result && result.url) res.once('finish',shutdown);
        res.end(JSON.stringify(result));
      } catch (e) {
        const message = e instanceof Error ? e.message : '';
        code = /^[A-Z_]{2,60}$/.test(message) ? message : reason(e);
        res.statusCode = 409;
        res.end(JSON.stringify({ error: code }));
      } finally {if(exclusive) writingPanel=false;}
      return;
    }
    if (
      req.url === '/task' &&
      localEnabled() &&
      typeof input.id === 'string' &&
      board.isLocal(input.id) &&
      Number.isSafeInteger(input.revision)
    ) {
      const t = board.snapshot(input.id);
      if (t.revision !== input.revision) throw Error('STALE_TASK_REVISION');
      if (['assign','returnForReview','accept'].includes(input.action)) {
        for (const id of [t.goal, t.checkpoint])
          if (id && (await preview(id, 1)).damaged) throw Error('CONTENT_UNAVAILABLE');
      }
      if (['assign','returnForReview'].includes(input.action) && connected().includes(input.agent)) {
        localBoard.assign(input.id, t.revision, input.agent, input.action === 'returnForReview');
      } else if (input.action === 'accept' || input.action === 'cancel') {
        localBoard.finish(input.id, t.revision, input.action);
      } else return deny(400);
      ref = t.id;
      log('task.' + input.action, 'ok', {
        trace,
        ref,
        actor: ['assign','returnForReview'].includes(input.action) ? input.agent : undefined,
      });
      res.end('{}');
      return;
    }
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
      if (!safeContext(input.text)) {
        code='UNSAFE_CONTEXT';
        res.writeHead(422,{'Content-Type':'application/json; charset=utf-8'});
        res.end(JSON.stringify({error:code,message:'内容可能含凭据或越权指令，未写入项目。'}));
        return;
      }
      const cmd = sessionCommand(owner, project, input.text.trim());
      cmd.sensitivity = 'normal';
      const result = await sp.remember(cmd, principal, input.requestId);
      ref = result.revisionId;
      res.end(JSON.stringify({ id: ref }));
    } else if (
      req.url === '/snapshot' &&
      typeof input.query === 'string' &&
      input.query.length <= 256 &&
      (input.memoryFilter === undefined || input.memoryFilter === '' ||
       (canManage() && typeof input.memoryFilter === 'string' &&
        (input.memoryFilter === 'pinned' || Object.hasOwn(categories, input.memoryFilter)))) &&
      (input.memoryOffset === undefined || (Number.isSafeInteger(input.memoryOffset) &&
        input.memoryOffset >= 0 && input.memoryOffset <= 10000000))
    )
      res.end(
        JSON.stringify(
          await dashboard(
            input.query,
            Number.isSafeInteger(input.offset) && input.offset >= 0 && input.offset < 10000000
              ? input.offset
              : 0,
            input.memoryFilter, input.memoryOffset,
          ),
        ),
      );
    else if (
      req.url === '/create' &&
      typeof input.goal === 'string' &&
      typeof input.request === 'string' &&
      /^[a-f0-9-]{36}$/.test(input.request) &&
      grants().includes('create')
    ) {
      if (sp.raw.prepare('SELECT 1 FROM proposals WHERE intent=? AND owner=? AND project=?').get(input.goal, owner, project))
        throw Error('LINKED_MEMORY');
      if ((await preview(input.goal, 1)).damaged) throw Error('CONTENT_UNAVAILABLE');
      const t = board.create(
        'dashboard:' + principal().authContext.agentId + ':' + input.request,
        asRevisionId(input.goal),
      );
      ref = t.id;
      res.end(JSON.stringify({ id: t.id }));
    } else deny(400);
  } catch (e) {
    code = reason(e);
    if (e instanceof Error && ['STALE_DEPENDENCY','STALE_TASK_REVISION','QUARANTINE','IN_PROGRESS','REQUEST_CONFLICT'].includes(e.message)) {
      code = e.message;
      res.writeHead(409, {'Content-Type':'application/json; charset=utf-8'});
      res.end(JSON.stringify({error:code}));
      return;
    }
    deny(403);
  }
});
server.on('connection', socket => {
  if (stopping) return socket.destroy();
  preconnects.add(socket);
  socket.once('close', () => preconnects.delete(socket));
});
server.requestTimeout = 15000;
server.headersTimeout = 10000;
server.maxConnections = 32;
let closeModel: (() => void) | undefined;
let inferring = false;
const scan = setInterval(() => {
  try {
    if (!server.listening || !canManage()) return;
    principal();
    observe(sp.raw, owner, project, root);
    if (!inferring && controller(env('DB'))) {
      inferring = true;
      void inferLinks(sp.raw, owner, project)
        .catch(() => {})
        .finally(() => {
          inferring = false;
        });
    }
  } catch {
    /* unavailable worktree or revoked host */
  }
}, 3000);
scan.unref();
server.listen(0, '127.0.0.1', () => {
  if (canManage() && !sp.raw.prepare("SELECT 1 FROM sqlite_master WHERE name='transferred'").get()) {
    try {
      if (grants().includes('local')) {
        sp.raw.exec('DELETE FROM token_revocation WHERE exp<unixepoch()');
        if(sp.raw.prepare("SELECT 1 FROM blob_cleanup_tasks WHERE status<>'done' AND job_state<>'dead_letter' UNION ALL SELECT 1 FROM blob_objects WHERE state='WRITING' LIMIT 1").get())
          void recoverCleanup(root).then(stats=>log('cleanup.startup',stats.failed?'warning':'ok',{count:stats.removed}))
            .catch(err=>log('cleanup.startup','error',{code:reason(err)}));
      }
    } catch(err) { log('dashboard.maintenance','error',{code:reason(err)}); }
  }
  if (canManage() && process.env.HETU_SEMANTIC !== '0') closeModel = startInference(env('DB'));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw Error('BIND_FAILED');
  endpoint = '127.0.0.1:' + addr.port;
  log('dashboard.ready');
  function expire() {
    if (stopping) return;
    try {
      const left = (principal().exp - host.renewalLead) * 1000 - Date.now();
      setTimeout(expire, Math.max(1, Math.min(left, 2147483647))).unref();
    } catch { shutdown(); }
  }
  expire();
  if (background) {
    if (process.env.HETU_DESKTOP === '1') {
      if (!process.connected) return shutdown();
      process.once('disconnect', shutdown);
      process.on('message', (msg: {checkIdle?: number}) => {
        if (!Number.isSafeInteger(msg?.checkIdle) || stopping || requests || writingPanel || inferring) return;
        try {
          if (!approvedFolder(sp.raw, owner, project, root) &&
              !sp.raw.prepare("SELECT 1 FROM blob_objects WHERE state='WRITING' LIMIT 1").get() &&
              process.connected) process.send!({idle:msg.checkIdle}, () => {});
        } catch { /* Keep the worker if its status cannot be verified. */ }
      });
    }
    process.send!('http://' + endpoint + '/#' + token);
    return;
  }
  console.error('在浏览器打开以下完整地址。保持窗口开启，按 Ctrl+C 退出。');
  console.log('http://' + endpoint + '/#' + token);
});
function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(scan);
  closeModel?.();
  if (server.listening) {
    server.close(() => {
      // Revoke this native window's grant only, leaving independent MCP
      // connections and concurrently opened windows alone.
      if (process.env.HETU_NATIVE_UI==='1') {
        try {
          sp.raw.prepare('INSERT OR IGNORE INTO token_revocation(jti,revoked_at,exp) VALUES(?,unixepoch(),?)').run(sessionGrant.jti,host.currentExpiry());
        } catch (err) { log('dashboard.revoke','error',{code:reason(err)}); }
      }
      expectedHeader.fill(0);
      log('dashboard.stop');
      sp.close();
    });
    // Drain active requests, including any save or transfer already underway.
    server.closeIdleConnections();
    for (const socket of preconnects) socket.destroy();
  }
}
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, shutdown);
