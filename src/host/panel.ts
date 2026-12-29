import { readJsonFile } from './read-json.ts';
import { runtimeOptions } from './runtime-options.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { deadLetters,requeueCleanup } from '../storage/blob-lifecycle.ts';
import { savePersonal, restorePersonal } from './personal-backup.ts';
import {
  directory,
  desktopStatus,
  picker,
  switchDesktop,
  projects,
  requests,
  home,
  remember,
} from './workspaces.ts';
import { randomUUID } from 'node:crypto';
import { rmSync, mkdirSync } from 'node:fs';
import { build, access, inspectTurns } from './continuity.ts';
import { modelHealth } from '../coordination/semantic.ts';
import { approvedFolder, authorizeObservation, changes } from './observe.ts';
import { overview,reapExited } from './collaboration.ts';
import { privateHost } from './vault.ts';
import { dataRoot } from './layout.ts';
import { legacyReview } from './legacy-review.ts';
import { relocate } from './relocate.ts';
import { purgeRetiredStore } from './private-memory.ts';
import { join, isAbsolute, dirname, relative, resolve, parse, sep } from 'node:path';
import { fork } from 'node:child_process';
import {
  openSync,
  closeSync,
  fstatSync,
  readSync,
  readFileSync,
  readdirSync,
  realpathSync,
  lstatSync,
  statfsSync,
} from 'node:fs';
import {
  bindings,
  connectionSnapshot,
  enrollMcp,
  resumeMcp,
  retire,
  revokeMcp,
} from './connections.ts';
import { openLocalProject, revokeLink, writeJson, type LocalProjectSettings } from './local-project.ts';
import { budgetAt, projectBudget, policies, modeOf, validCap, validLevel } from './budget.ts';
import { scanSource } from './source-package.ts';
import { publishProject, importCopy } from './exchange.ts';
import { log, reason } from './log.ts';
import type { Db } from '../storage/blob-lifecycle.ts';
// @ts-expect-error shared JavaScript launcher, shipped with the application
import { connect } from '../../scripts/connect.mjs';

function recentUsage(root: string) {
  const total = {
    samples: 0,
    chars: 0,
    bounded: 0,
    upperBound: 0,
    measured: 0,
    tokens: 0,
    reused: 0,
    clipped: 0,
  };
  try {
    const dir = join(root, 'logs');
    const file = join(dir, 'hetu-' + new Date().toISOString().slice(0, 10) + '.jsonl');
    if (!lstatSync(dir).isDirectory() || !lstatSync(file).isFile()) return total;
    const fd = openSync(file, 'r');
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1) return total;
      const buf = Buffer.alloc(Math.min(131072, st.size));
      const pos = st.size - buf.length;
      const n = readSync(fd, buf, 0, buf.length, pos);
      for (const line of buf
        .toString('utf8', 0, n)
        .split('\n')
        .slice(pos ? 1 : 0)
        .reverse()) {
        try {
          const r = JSON.parse(line);
          if (
            !['context.auto', 'context.mcp', 'context.full'].includes(r.event) ||
            r.status !== 'ok'
          )
            continue;
          if (
            ![r.chars, r.reused, r.clipped, r.tokens ?? 0, r.upperBound ?? 0].every(
              (x) => Number.isSafeInteger(x) && x >= 0 && x < 1000000,
            )
          )
            continue;
          total.chars += r.chars;
          total.reused += r.reused;
          total.clipped += r.clipped;
          if (typeof r.tokens === 'number') {
            total.measured++;
            total.tokens += r.tokens;
          } else if (typeof r.upperBound === 'number') {
            total.bounded++;
            total.upperBound += r.upperBound;
          }
          if (++total.samples === 50) break;
        } catch {
          /* Partial line or unrelated record. */
        }
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    /* No log yet. */
  }
  return total;
}
function logs(root: string) {
  try {
    const dir = join(root, 'logs');
    if (!lstatSync(dir).isDirectory()) return [];
    const files = readdirSync(dir).filter(n => /^hetu-\d{4}-\d\d-\d\d(?:\.[a-f0-9-]{36})?\.jsonl$/.test(n))
      .map(name=>({name,time:lstatSync(join(dir,name),{throwIfNoEntry:false})?.mtimeMs??0}))
      .sort((a,b)=>b.time-a.time).slice(0,3).map(x=>x.name);
    const result: {time: unknown; event: string; status: unknown; code: unknown; ms: unknown; trace: unknown}[] = [];
    for (const file of files) {
      const path = join(dir,file), st=lstatSync(path);
      if (!st.isFile() || st.nlink !== 1) continue;
      const fd=openSync(path,'r');
      try {
        const size=Math.min(st.size,2*1024*1024), pos=st.size-size;
        const buffer=Buffer.alloc(size);
        const count=readSync(fd,buffer,0,size,pos);
        const records=buffer.subarray(0,count).toString('utf8').split('\n');
        if(pos)records.shift();
        for(const row of records.reverse()){
          try {
            const {time,event,status,trace,code,ms}=JSON.parse(row);
            if(typeof event!=='string'||! /^[a-zA-Z0-9._-]+$/.test(event) ||
               (['dashboard.snapshot','dashboard.panel'].includes(event)&&status==='ok'))continue;
            result.push({time,event,status,code,ms,trace});
            if(result.length===100)return result;
          } catch { /* Ignore incomplete or malformed record. */ }
        }
      } finally {closeSync(fd);}
    }
    return result;
  } catch {return [];}
}
async function launch(env: Record<string, string>) {
  const child = fork(new URL('./dashboard.ts', import.meta.url), [], {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: {
      ...process.env,
      ...env,
      HETU_PRIVATE_INSTALLATION: undefined,
      HETU_PRIVATE_KEY_FILE: undefined,
      HETU_BACKGROUND: '1',
      HETU_LOCAL_RENEW: '1', HETU_PANEL: '1',
    },
  });
  return new Promise<{ url: string }>((resolve, reject) => {
    const fail = () => {
      clearTimeout(timer);
      child.kill();
      reject(Error('OPEN_FAILED'));
    };
    const timer = setTimeout(fail, 20000);
    child.once('error', fail);
    child.once('exit', fail);
    child.once('message', (url) => {
      if (typeof url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+\/#[a-f0-9]{64}$/.test(url))
        return fail();
      clearTimeout(timer);
      child.off('exit', fail);
      child.disconnect();
      child.unref();
      resolve({ url });
    });
  });
}
// Project folders are chosen by a local operator, including legacy folders
// outside the catalogue. Reject system roots, indirect paths, and nested
// control/vault directories before the first write or project switch.
function projectTarget(root:string, target:string, existing:boolean) {
  if (!isAbsolute(target) || /[\x00-\x1f]/.test(target) ||
      (process.platform==='win32' && (/^[\\/]{2}/.test(target) || target.slice(2).includes(':'))))
    throw Error('INVALID_PATH');
  const full=resolve(target);
  const checked=existing?full:dirname(full);
  if (full===parse(full).root || target.split(/[\\/]/).includes('..') ||
      !lstatSync(checked).isDirectory() || relative(realpathSync(checked),checked)!=='') throw Error('INVALID_PATH');
  const inside=(p:string,q:string)=>{
    const rel=relative(p,q);
    return !rel || (!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep));
  };
  if((full!==root && (inside(root,full)||inside(full,root))) ||
    (full.split(sep).some(p=>p.toLowerCase()==='.hetu') && relative(projects(),dirname(full))!==''))
    throw Error('OVERLAP');
  if (existing && !lstatSync(join(full,'project.json'),{throwIfNoEntry:false})?.isFile()) throw Error('INVALID_PROJECT');
  return full;
}
// Cleanup runs in an independent, short-lived worker, without a dashboard grant.
export async function recoverCleanup(root:string) {
  const data=dataRoot(root);
  const {stdout}=await promisify(execFile)(process.execPath,[
    ...runtimeOptions, fileURLToPath(new URL('./worker.ts',import.meta.url)), 'cleanup','--once'
  ],{windowsHide:true,timeout:30000,env:{
    PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,HOME:process.env.HOME,USERPROFILE:process.env.USERPROFILE,
    HETU_DB:join(data,'memory.sqlite'),HETU_BLOBS:join(data,'blobs')
  }});
  return JSON.parse(stdout) as {attempted:number;removed:number;failed:number;dead:number};
}
import { setupActions } from './client-setup.ts';
const messages = {
  WORKSPACE_REQUIRED:'请先在项目管理中选择一个独立的项目文件夹。',
  INVALID_CONFIG:'无法安全解析现有配置。请检查文件格式、重复键和编码，或使用手动配置。',
  CONFIG_CONFLICT:'同名配置或协作说明已被修改。已停止操作，请先核对原文件。',
  SOURCE_CHANGED:'预览已过期或文件有变化。请重新预览再确认。',
  UNSAFE_FILE:'文件权限或链接不安全。请检查文件归属、硬链接与符号链接。',
  PIN_LIMIT:'最多同时置顶三条。请先取消一条置顶。',
  VERIFY_FAILED:'保存校验未通过。请检查可用空间和文件权限。',
};
function diagnostic(records:ReturnType<typeof logs>,schema:unknown){
  const totals={ok:0,error:0,rejected:0,interrupted:0,other:0};
  const failures={access:0,storage:0,connection:0,other:0};
  for(const row of records){
    const status=String(row.status);
    totals[Object.hasOwn(totals,status)?status as keyof typeof totals:'other']++;
    if(status==='error'||status==='interrupted'){
      const code=String(row.code).split(' ')[0];
      if(['DENIED','UNSAFE_FILE','EACCES','EPERM'].includes(code))failures.access++;
      else if(['ENOENT','SQLITE_BUSY','ENOSPC','BLOB_BUSY','INVALID_DB'].includes(code))failures.storage++;
      else if(['NOT_CONNECTED','MCP_NOT_INITIALIZED','SESSION_BUSY'].includes(code))failures.connection++;
      else failures.other++;
    }
  }
  return {build,schema:Number(schema),platform:process.platform,totals,failures};
}
export function panel(root: string, db: Db, owner: string, project: string, base: string) {
  const setup=setupActions(root,base);
  let busy = false;
  const legacy=legacyReview(db,root,owner,project);
  let installation:string|undefined,keyPath:string|undefined,needsVault=false;
  let vaultChecked=false;
  function checkVault(){
    if(vaultChecked)return;
    vaultChecked=true;
    try {
      const vault = privateHost(root);
      installation = vault.HETU_PRIVATE_INSTALLATION;
      keyPath = vault.HETU_PRIVATE_KEY_FILE;
    } catch(e) {
      needsVault=e instanceof Error&&e.message==='VAULT_CONFIRM_REQUIRED';
      log('private.open','error',{code:needsVault?'VAULT_CONFIRM_REQUIRED':'UNSAFE_KEY'});
    }
  }
  const settings = join(root, 'project.json');
  const locked = () => !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='transferred'").get();
  return async (input: Record<string, unknown>, trace: string) => {
    const { action } = input;
    const str = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : '');
    const s: LocalProjectSettings = readJsonFile(settings);
    if (s.agent !== base || s.workspace !== owner || s.project !== project)
      throw Error('INVALID_PROJECT');
    if(action==='status'||action==='purge'||action==='confirmVault')checkVault();
    if ((action==='status'||action==='moveMemory')&&!locked())reapExited(db,owner,project);
    const snapshot = connectionSnapshot(root);
    const links = bindings(root, base, snapshot);
    if (action === 'status') {
      const records=input.logs ? logs(root) : [];
      const schema=db.prepare('SELECT max(version) v FROM schema_migrations').get()?.v;
      const storage = dataRoot(root);
      const free = statfsSync(storage);
      const agents = db
        .prepare(
          `SELECT a.agent_id,a.disabled,coalesce(p.pending,0) AS pending
             FROM agent_state a LEFT JOIN (
               SELECT assigned,count(*) AS pending FROM tasks
               WHERE assigned IS NOT NULL AND state NOT IN ('COMPLETED','CANCELLED')
               GROUP BY assigned
             ) p ON p.assigned=a.agent_id WHERE a.owner_id=?`,
        )
        .all(owner)
        .filter((a) => String(a.agent_id).startsWith(base + '-'));
      return {
        dataVersion: db.prepare('PRAGMA data_version').get()?.data_version,
        desktop: desktopStatus(root),
        cleanup: {pending: Number(db.prepare("SELECT count(*) n FROM blob_cleanup_tasks WHERE status<>'done'").get()?.n),
          dead: deadLetters(db).map(row=>({id:row.job_id,attempts:row.attempt_count}))},
        legacyCount:legacy.count(),
        isolatedCount:legacy.isolated(),
        needsVault,
        privateHost: !!(installation && keyPath),
        privateLocation: installation && keyPath ? join(installation, 'AgentMemory') : undefined,
        build,
        schema, messages, diagnostic:input.logs?diagnostic(records,schema):undefined,
        model: modelHealth(),
        watch: approvedFolder(db,owner,project,root),
        changes: changes(db, owner, project).slice(0, 10),
        links: links.map((b) => ({ ...b, access: access(db, owner, project, b.agent) })),
        agents,
        collaboration: overview(db, owner, project),
        root,
        base,
        owner,
        project,
        locked: locked(),
        mcp: snapshot.online.has('default'),
        mode: projectBudget(s).mode,
        budget: projectBudget(s),
        prefixReuse: s.prefixReuse !== false,
        vectorInt8: s.vectorInt8 === true,
        tokenCap: s.tokenCap ?? 0,
        usage: input.usage === true ? recentUsage(root) : undefined,
        policies,
        advice: s.advice !== false,
        semantic: s.semantic !== false,
        autoSave: s.autoSave !== false,
        free: Math.floor((free.bavail * free.bsize) / 1048576),
        dataRoot: storage,
        dbSize: lstatSync(join(storage, 'memory.sqlite')).size,
        logs: records,
        counts: db
          .prepare(
            'SELECT state,count(*) AS n FROM tasks WHERE owner=? AND project=? GROUP BY state',
          )
          .all(owner, project),
      };
    }
    if (busy) throw Error('BUSY');
    if (
      typeof action !== 'string' ||
      ![
        'confirmVault','reviewLegacy','shareLegacy',
        'moveMemory',
        'retryCleanup',
        'savePersonal',
        'restorePersonal',
        'pick',
        'workspace',
        'bind',
        'dismiss',
        'new',
        'open',
        'preferences',
        'access',
        'sources',
        'eraseTurn',
        'watch',
        'enroll',
        'resumeMcp','clientTargets','previewClient','applyClient',
        'disconnect',
        'retire',
        'purge',
        'review',
        'clean',
        'copy',
        'handoff',
        'import',
        'check',
      ].includes(action)
    )
      throw Error('INVALID_ACTION');
    if (
      locked() &&
      !['new', 'open', 'pick', 'workspace', 'dismiss', 'import', 'check'].includes(action)
    )
      throw Error('HANDOFF_READ_ONLY');
    busy = true;
    const event = 'panel.' + action;
    log(event, 'start', { trace });
    try {
      const folder = str('folder'),
        alias = str('alias'),
        client = str('client'),
        dest = str('destination');
      if (action === 'savePersonal' || action === 'restorePersonal') {
        if (!s.canCreate || !s.canWrite || str('confirm') !== '仅限本人') throw Error('DENIED');
        return action === 'savePersonal'
          ? savePersonal(db, root, folder)
          : restorePersonal(str('file'), str('keyPath'));
      }
      if (action === 'pick') return await picker(str('kind'));
      if (action === 'dismiss') {
        const req = requests().find((x) => x.id === str('id'));
        if (req) rmSync(join(home(), 'requests', req.id), { force: true });
        return { message: '已移除请求。' };
      }
      async function switchTo(target: string,reload=false) {
        if (!reload && target === root) {
          remember(root);
          return { message: '当前项目已就绪。' };
        }
        if (process.env.HETU_DESKTOP === '1' && process.send) return switchDesktop(target,reload);
        const next = openLocalProject(target);
        const url = await launch(next.dashboardEnv);
        remember(target);
        return url;
      }
      if(action==='confirmVault'){
        if(!needsVault||!s.canWrite||!s.canCreate||str('confirm')!=='核实私有库')throw Error('DENIED');
        const vault=privateHost(root,str('keyPath'));
        installation=vault.HETU_PRIVATE_INSTALLATION;
        keyPath=vault.HETU_PRIVATE_KEY_FILE;
        needsVault=false;
        return {message:'私有库已核实。请重启相关助手。'};
      }
      if(action==='reviewLegacy'||action==='shareLegacy'){
        if (!s.canWrite || !s.canCreate) throw Error('DENIED');
        return action==='reviewLegacy'? await legacy.review(str('after')):legacy.share(str('revision'),str('nonce'),str('confirm'));
      }
      if (action === 'moveMemory') {
        const sharedOnly=str('confirm')==='仅迁移共享记忆';
        if (!s.canCreate || !s.canWrite || (!sharedOnly && str('confirm')!=='迁移到工作区')) throw Error('DENIED');
        relocate(root,()=>connectionSnapshot(root).online.size>0,sharedOnly);
        return await switchTo(root,true);
      }
      if (action === 'workspace' || action === 'bind') {
        const request = requests().find((r) => r.id === str('id') && r.folder === folder);
        if (str('id') && !request) throw Error('REQUEST_EXPIRED');
        const target = directory(root, folder, action === 'bind');
        const result = await switchTo(target);
        if (request) rmSync(join(home(), 'requests', request.id), { force: true });
        return result;
      }
      if (action === 'watch') {
        authorizeObservation(db, owner, project, root, folder);
        return { message: folder ? '已启用文件变化提醒。' : '已停止观察并清除文件状态。' };
      }
      if (['access', 'sources', 'eraseTurn'].includes(action)) {
        const agent = str('agent'),
          link = links.find((v) => v.agent === agent);
        if (!link) throw Error('NOT_CONNECTED');
        if (links.filter(v=>v.agent===agent).length>1) throw Error('AMBIGUOUS_CONNECTION');
        if (action === 'sources')
          return {
            rows: inspectTurns(
              db,
              owner,
              project,
              agent,
              Number.isSafeInteger(input.before) ? Number(input.before) : Number.MAX_SAFE_INTEGER,
              root,
            ),
          };
        if (action === 'eraseTurn') {
          if (
            typeof input.id !== 'number' ||
            !Number.isSafeInteger(input.id) ||
            str('confirm') !== '删除原文'
          )
            throw Error('INVALID_ACTION');
          if (
            !db
              .prepare(
                'DELETE FROM original_turns WHERE owner=? AND project=? AND agent=? AND id=? AND hash=?',
              )
              .run(owner, project, agent, input.id, str('hash')).changes
          )
            throw Error('STALE_WORK');
          return { message: '原文已移除。已保存的共享进度和外部副本需另行处理。' };
        }
        const mode = str('mode');
        if (
          !['priority', 'compatible', 'exclusive'].includes(mode) ||
          typeof input.capture !== 'boolean' ||
          (input.capture && (!s.canWrite || s.autoSave === false))
        )
          throw Error('INVALID_ACTION');
        if (
          mode === 'exclusive' &&
          (link.client !== 'mcp' ||
            !s.canWrite ||
            s.autoSave === false ||
            !access(db, owner, project, agent).last_resume ||
            !access(db, owner, project, agent).last_write)
        )
          throw Error('ADAPTER_REQUIRED');
        db.prepare(
          'INSERT INTO memory_access(owner,project,agent,mode,capture) VALUES(?,?,?,?,?) ON CONFLICT(owner,project,agent) DO UPDATE SET mode=excluded.mode,capture=excluded.capture',
        ).run(owner, project, agent, mode, Number(input.capture));
        return { message: '已保存接入偏好。独占要求宿主确认关闭原生长期记忆。' };
      }
      if (action === 'retryCleanup') {
        if(!s.canWrite || !s.canCreate) throw Error('DENIED');
        if(input.job!==undefined && (!Number.isSafeInteger(input.job) || !requeueCleanup(db,Number(input.job)))) throw Error('STALE_WORK');
        const stats=await recoverCleanup(root);
        return {message:'本次清理 '+stats.removed+' 项，失败 '+stats.failed+' 项。正在使用或等待重试的附件不会提前删除。'};
      }
      if (action === 'check')
        return {
          message:
            db.prepare('PRAGMA quick_check').get()?.quick_check === 'ok' &&
            !db.prepare('PRAGMA foreign_key_check').get()
              ? '数据库结构与外键检查通过。附件和外部副本未检查。'
              : '数据库异常，请停止写入并检查备份。',
        };
      if (action === 'new' || action === 'open') {
        const target=projectTarget(root,dest,action==='open');
        if (action === 'open') return await switchTo(target);
        const next = openLocalProject(
          target,
          action === 'new'
            ? {
                workspace: owner,
                project: str('project'),
                agent: base,
                canCreate: s.canCreate,
                canWrite: s.canWrite,
              }
            : undefined,
        );
        return await launch(next.dashboardEnv);
      }
      if (action === 'import') {
        mkdirSync(projects(), { recursive: true, mode: 0o700 });
        const target = dest ? projectTarget(root,dest,false) : join(projects(), 'received-' + randomUUID());
        return { ...(await importCopy(str('receipt'), str('keyPath'), target, base)), target };
      }
      if (action === 'preferences') {
        const mode = modeOf(str('mode'));
        const level =
          input.level === undefined && mode === str('mode') ? policies[mode].level : input.level;
        const cap = input.tokenCap === undefined ? (s.tokenCap ?? 0) : input.tokenCap;
        if (
          !validLevel(level) ||
          !validCap(cap) ||
          (input.level !== undefined && input.mode !== undefined) ||
          [input.prefixReuse, input.vectorInt8].some(
            (x) => x !== undefined && typeof x !== 'boolean',
          ) ||
          [input.advice, input.autoSave, input.semantic].some((x) => typeof x !== 'boolean')
        )
          throw Error('INVALID_PARAMETER');
        writeJson(settings, {
          ...s,
          contextMode: budgetAt(level).mode,
          contextLevel: level,
          tokenCap: cap,
          prefixReuse: input.prefixReuse ?? s.prefixReuse ?? true,
          vectorInt8: input.vectorInt8 ?? s.vectorInt8 ?? false,
          advice: input.advice,
          semantic: input.semantic,
          autoSave: input.autoSave,
        });
        for (const [name, k] of [
          ['ADVICE', 'advice'],
          ['AUTO_SAVE', 'autoSave'],
          ['SEMANTIC', 'semantic'],
        ])
          process.env['HETU_' + name] = input[k] ? '1' : '0';
        return { message: '已保存。下次事件即生效。已连接的 MCP 客户端和其他工作台需重启。' };
      }
      if (['resumeMcp','clientTargets','previewClient','applyClient'].includes(action)) {
        const agent = str('agent');
        if (
          !links.some((b) => b.client === 'mcp' && b.agent === agent) ||
          !db
            .prepare('SELECT 1 FROM agent_state WHERE agent_id=? AND owner_id=? AND disabled=0')
            .get(agent, owner)
        )
          throw Error('NOT_CONNECTED');
        if(action!=='resumeMcp') {
          if(!s.canCreate||!s.canWrite)throw Error('DENIED');
          return setup(agent,action,client,str('ticket'));
        }
        return { config: resumeMcp(root, base, agent) };
      }
      if (action === 'enroll') {
        if (client === 'mcp')
          return {
            config: enrollMcp(
              root,
              alias || 'agent-' + randomUUID().slice(0, 8),
              str('label').trim(),
            ),
            message: '把下方配置添加到本机客户端，重启后检查通道状态。请勿分享配置。',
          };
        if (
          !isAbsolute(folder) ||
          !['claude', 'codex'].includes(client) ||
          (alias && !/^[a-z][a-z0-9-]{0,31}$/.test(alias))
        )
          throw Error('INVALID_FOLDER');
        connect(root, folder, client, false, alias);
        return { message: '已配置。重启客户端，发一条消息后核对最近事件。' };
      }
      if (action === 'disconnect') {
        const b = links.find((v) => v.name === str('name') && v.agent === str('agent'));
        if (!b) throw Error('NOT_CONNECTED');
        if (b.client === 'mcp') {
          const id=JSON.parse(readFileSync(join(root,b.name),'utf8')).id;
          if(typeof id!=='string'||!id)throw Error('NOT_CONNECTED');
          revokeLink(db,id);
          revokeMcp(root, b.name, b.agent);
          db.prepare('DELETE FROM work_presence WHERE owner=? AND project=? AND agent=?').run(
            owner,
            project,
            b.agent,
          );
          db.prepare('DELETE FROM work_drafts WHERE owner=? AND project=? AND agent=?').run(
            owner,
            project,
            b.agent,
          );
        } else {
          const path = b.folder || folder;
          if (
            !isAbsolute(path) ||
            connectionFile(root, path, b.client as 'codex' | 'claude') !== join(root, b.name)
          )
            throw Error('INVALID_FOLDER');
          connect(root, path, b.client, true);
        }
        if(b.client==='mcp') db.prepare('DELETE FROM memory_access WHERE owner=? AND project=? AND agent=?').run(
          owner,
          project,
          b.agent,
        );
        return { message: '连接已撤销。请在客户端移除旧配置并重启。历史和身份保留。' };
      }
      if (action === 'purge') {
        if (!installation || !keyPath || !str('agent').startsWith(base + '-'))
          throw Error('MISSING_HOST');
        const st = lstatSync(keyPath);
        if (!st.isFile() || st.nlink !== 1 || st.size !== 32) throw Error('INVALID_KEY');
        const secret = readFileSync(keyPath);
        try {
          return purgeRetiredStore(
            db,
            installation,
            secret,
            owner,
            project,
            str('agent'),
            str('confirm'),
          );
        } finally {
          secret.fill(0);
        }
      }
      if (action === 'retire') {
        if (!str('agent') || str('confirm') !== str('agent')) throw Error('CONFIRM_REQUIRED');
        retire(db, root, owner, project, base, str('agent'));
        return {
          message: '已注销，不能复用该标识。共享记录留存。外部私有库及备份的清理尚未确认。',
        };
      }
      const exclude = Array.isArray(input.exclude)
        ? input.exclude.filter((x): x is string => typeof x === 'string')
        : [];
      if (action === 'review') return scanSource(folder, root, exclude).manifest;
      if (action === 'clean' || action === 'copy' || action === 'handoff')
        return await publishProject(
          root,
          s,
          action,
          folder,
          exclude,
          str('digest'),
          str('confirm'),
          str('output'),
        );
      throw Error('INVALID_ACTION');
    } catch (e) {
      const code =
        e instanceof Error && /^[A-Z0-9_]{2,60}$/.test(e.message) ? e.message : reason(e);
      log(event, 'error', { trace, code });
      throw e;
    } finally {
      busy = false;
    }
  };
}
import { connectionFile } from './guard.ts';
