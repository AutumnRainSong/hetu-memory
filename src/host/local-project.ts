import { readJsonFile } from './read-json.ts';
import { runtimeOptions } from './runtime-options.ts';
import { homedir } from 'node:os';
import { lstatSync, readdirSync } from 'node:fs';
import { log } from './log.ts';
import { createWorkspace, dataRoot, regular } from './layout.ts';
import { restrictNewDirectory, secureLibrary } from './windows-permissions.ts';
import { projectBudget, validLevel, validCap } from './budget.ts';
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign,
} from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AuthContext } from '../auth/context.ts';
import { DatabaseSync } from '../storage/sqlite.ts';
import { runMigrations } from '../storage/migrate.ts';

const dashboardIdentity = 'dashboard-operator';
const idPattern = /^[a-z][a-z0-9-]*$/;

export interface LocalProjectSettings {
  workspace: string;
  project: string;
  agent: string;
  canWrite: boolean;
  canCreate: boolean;
  contextMode?: import('./budget.ts').Mode;
  contextLevel?: number;
  prefixReuse?: boolean;
  tokenCap?: number;
  vectorInt8?: boolean;
  advice?: boolean;
  semantic?: boolean;
  autoSave?: boolean;
}

export const defaultProjectSettings: Readonly<LocalProjectSettings> = Object.freeze({
  workspace: 'personal',
  project: 'my-project',
  agent: 'my-agent',
  canWrite: true,
  canCreate: true,
});

export function writeJson(file: string, value: object) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function validateSettings(settings: LocalProjectSettings) {
  if (
    !settings ||
    ![settings.workspace, settings.project, settings.agent].every(
      (id) => typeof id === 'string' && idPattern.test(id),
    ) ||
    settings.agent === dashboardIdentity ||
    (settings.contextLevel !== undefined && !validLevel(settings.contextLevel)) ||
    (settings.tokenCap !== undefined && !validCap(settings.tokenCap)) ||
    (settings.prefixReuse !== undefined && typeof settings.prefixReuse !== 'boolean') ||
    (settings.vectorInt8 !== undefined && typeof settings.vectorInt8 !== 'boolean') ||
    (settings.semantic !== undefined && typeof settings.semantic !== 'boolean') ||
    (settings.advice !== undefined && typeof settings.advice !== 'boolean') ||
    (settings.autoSave !== undefined && typeof settings.autoSave !== 'boolean') ||
    typeof settings.canWrite !== 'boolean' ||
    typeof settings.canCreate !== 'boolean'
  ) {
    throw Error('项目设置无效。标识须以小写字母开头，只能包含小写字母、数字和短横线。');
  }
}

export function hasLocalProject(directory: string) {
  return existsSync(join(directory, 'project.json'));
}

export function linkToken(link:string) {
  return createHash('sha256').update('hetu-link:'+link).digest('hex');
}
export function revokeLink(db:DatabaseSync,id:string) {
  if(!id)return;
  db.prepare('INSERT OR REPLACE INTO token_revocation(jti,revoked_at,exp) VALUES(?,unixepoch(),unixepoch()+86400)').run(linkToken(id));
}
// Only accept the actual layout produced by snapshotBeforeUpgrade. A lookalike
// folder, link, non-empty backup or unknown schema must not authorize recovery.
function emptyTables(db: DatabaseSync) {
  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('schema_migrations','sqlite_sequence')",
  ).all();
  return tables.every(({ name }) =>
    !db.prepare('SELECT 1 FROM "' + String(name).replaceAll('"', '""') + '" LIMIT 1').get());
}
function emptyUpgradeCopy(root: string, name: string) {
  const version = /^\.hetu-before-(19|20|21)-[A-Za-z0-9_-]{6}$/.exec(name)?.[1];
  if (!version) return false;
  try {
    const dir = join(root, name);
    if (!lstatSync(dir).isDirectory()) return false;
    const entries = readdirSync(dir);
    if (entries.length !== 1 || entries[0] !== 'memory.sqlite') return false;
    const file = join(dir, 'memory.sqlite');
    regular(file);
    const copy = new DatabaseSync(file, { readOnly: true });
    try {
      return copy.prepare('SELECT max(version) AS v FROM schema_migrations').get()?.v === Number(version)
        && !copy.prepare('SELECT 1 FROM agent_state LIMIT 1').get()
        && copy.prepare('PRAGMA quick_check').get()?.quick_check === 'ok'
        && emptyTables(copy);
    } finally { copy.close(); }
  } catch { return false; }
}

// Only the installer-created, empty personal space is recoverable. Never
// recreate a missing identity in a populated, relocated or enrolled project.
function emptyBootstrap(db: DatabaseSync, root: string, settings: LocalProjectSettings) {
  if (root !== join(homedir(),'.hetu','projects','my-project') ||
      Object.keys(settings).length !== Object.keys(defaultProjectSettings).length ||
      !Object.entries(defaultProjectSettings).every(([k,v])=>settings[k as keyof LocalProjectSettings]===v) ||
      db.prepare('SELECT 1 FROM agent_state LIMIT 1').get() ||
      readdirSync(root).some(n=>!/^(?:project\.json|project-signing-key\.pem|public\.pem|\.permissions-v2|memory\.sqlite(?:-wal|-shm|-journal)?|blobs|logs)$/.test(n) && !emptyUpgradeCopy(root, n)) ||
      readdirSync(join(root,'blobs')).length) return false;
  return emptyTables(db);
}

// Only a process started by the local launcher may continue its existing session.
// Re-read identity and policy without enrolling an Agent or rewriting any configuration.
export function localSessionKey(audience: string, auth: AuthContext, tasks: string[], jti: string) {
  const root = process.env.HETU_CONTROL;
  if (!root) throw Error('denied');
  const settingsFile = join(root, 'project.json');
  const privateFile = join(root, 'project-signing-key.pem');
  const publicFile = join(root, 'public.pem');
  const data = dataRoot(root);
  for (const file of [settingsFile, privateFile, publicFile, join(data,'memory.sqlite')]) regular(file);
  const settings = readJsonFile(settingsFile) as LocalProjectSettings;
  validateSettings(settings);
  const alias = process.env.HETU_LINK_ALIAS;
  const dashboard = audience === 'hetu-dashboard';
  const agent = dashboard ? dashboardIdentity : settings.agent + (alias ? '-mcp-' + alias : '');
  if (process.env.HETU_DB !== join(data, 'memory.sqlite') ||
      process.env.HETU_BLOBS !== join(data, 'blobs') || process.env.HETU_PUBLIC_KEY !== publicFile ||
      settings.workspace !== auth.ownerId || settings.project !== process.env.HETU_PROJECT ||
      settings.agent !== process.env.HETU_AGENT_BASE || auth.agentId !== agent ||
      (!dashboard && alias && (!process.env.HETU_LINK_ID || linkToken(process.env.HETU_LINK_ID) !== jti)) ||
      (!settings.canWrite && auth.capabilities.length) ||
      (!settings.canCreate && (tasks.includes('create') || tasks.includes('local') || auth.capabilities.includes('memory:purge'))) ||
      (!dashboard && settings.autoSave === false && tasks.includes('local'))) throw Error('denied');
  const key = createPrivateKey(readFileSync(privateFile));
  if (createPublicKey(key).export({ format:'pem', type:'spki' }) !== readFileSync(publicFile,'utf8'))
    throw Error('denied');
  return key;
}

export function openLocalProject(
  directory: string,
  initial?: LocalProjectSettings,
  client?: 'claude' | 'codex' | 'mcp',
  enroll = false,
  alias = '',
  received = false,
  folder?: string,
  linkId?: string,
  event?: 'hook'|'bridge',
) {
  const root = resolve(directory);
  const settingsFile = join(root, 'project.json');
  let settings: LocalProjectSettings;
  if (hasLocalProject(root)) {
    if (initial) throw Error('该目录已有河图项目，请选择打开已有项目。');
    regular(settingsFile);
    settings = readJsonFile(settingsFile) as LocalProjectSettings;
    // Only an event invocation may recover from a malformed cap. Never persist
    // the fallback or turn a malformed grant/identity into an allowed one.
    if (event) {
      const envCap=process.env.HETU_TOKEN_CAP;
      if ((envCap!==undefined && (!/^\d+$/.test(envCap) || !validCap(Number(envCap)))) ||
          (settings.tokenCap!==undefined && !validCap(settings.tokenCap))) {
        settings={...settings,tokenCap:4096};
        log(event+'.budget','error',{code:'INVALID_TOKEN_CAP'},join(root,'memory.sqlite'));
      }
    }
  } else {
    if (!initial) throw Error('这个目录没有通过河图启动菜单创建的项目。');
    settings = initial;
    validateSettings(settings);
    mkdirSync(dirname(root), { recursive: true });
    if (received) {
      if (!existsSync(join(root, 'memory.sqlite')) || !existsSync(join(root, 'source.zip')))
        throw Error('INVALID_RECEIVE');
    } else {
      if (existsSync(root)) throw Error('请选择尚未存在的项目目录。');
      mkdirSync(root, { mode: 0o700 });
      restrictNewDirectory(root);
    }
    writeJson(settingsFile, settings);
  }
  validateSettings(settings);

  const embedded = initial && folder ? createWorkspace(folder) : undefined;
  const data = embedded?.dir ?? dataRoot(root);
  const dbPath = join(data, 'memory.sqlite');
  if (!initial) {
    if (![dbPath, join(data,'blobs'), join(root,'project-signing-key.pem'),join(root,'public.pem')].every(f=>existsSync(f)))
      throw Error('项目文件缺失，请恢复完整的项目目录。');
    for (const f of [dbPath, settingsFile, join(root,'project-signing-key.pem'),join(root,'public.pem')]) regular(f);
  }
  if (alias && !/^[a-z][a-z0-9-]{0,31}$/.test(alias)) throw Error('INVALID_ALIAS');
  const assistant = client
    ? settings.agent + '-' + client + (alias ? '-' + alias : '')
    : settings.agent;
  const privateFile = join(root, 'project-signing-key.pem');
  const publicFile = join(root, 'public.pem');
  if (!existsSync(privateFile)) {
    if (existsSync(publicFile)) throw Error('缺少原来的签名密钥，请从备份恢复。');
    const { privateKey } = generateKeyPairSync('ed25519');
    writeFileSync(privateFile, privateKey.export({ format: 'pem', type: 'pkcs8' }), {
      flag: 'wx',
      mode: 0o600,
    });
  }
  secureLibrary(root,!!initial,data);
  const privateKey = createPrivateKey(readFileSync(privateFile));
  const publicPem = createPublicKey(privateKey).export({ format: 'pem', type: 'spki' });
  if (!existsSync(publicFile)) writeFileSync(publicFile, publicPem, { flag: 'wx' });
  if (readFileSync(publicFile, 'utf8') !== publicPem) throw Error('项目公钥与签名密钥不匹配。');

  const blobRoot = join(data, 'blobs');
  mkdirSync(blobRoot, { recursive: true, mode: 0o700 });
  const registering = !!initial || !!(enroll && client);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    // Establish WAL before independent clients can race the first journal mode change.
    if (initial && !received) db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    runMigrations(db);
    const possibleRecovery=!registering && !client && root===data && root===join(homedir(),'.hetu','projects','my-project') &&
      !db.prepare('SELECT 1 FROM agent_state LIMIT 1').get();
    db.exec(registering || possibleRecovery ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const recovering=possibleRecovery && emptyBootstrap(db,root,settings);
      for (const agent of [dashboardIdentity, settings.agent, ...(client ? [assistant] : [])]) {
        const register = initial || recovering || (enroll && client && agent === assistant);
        if (register)
          db.prepare(
            'INSERT INTO agent_state (agent_id, owner_id) VALUES (?, ?) ON CONFLICT DO NOTHING',
          ).run(agent, settings.workspace);
        const row = db
          .prepare('SELECT owner_id, disabled FROM agent_state WHERE agent_id = ?')
          .get(agent);
        if (row?.owner_id !== settings.workspace || row.disabled) {
          throw Error('项目身份已停用，或归属其他工作空间。');
        }
        if (register)
          db.prepare(
            'INSERT INTO agent_membership (agent_id, project_id) VALUES (?, ?) ON CONFLICT DO NOTHING',
          ).run(agent, settings.project);
        if (
          !db
            .prepare('SELECT 1 FROM agent_membership WHERE agent_id=? AND project_id=?')
            .get(agent, settings.project)
        )
          throw Error('该助手已不属于此项目。');
      }
      db.exec('COMMIT');
      if (recovering) log('project.recover','ok',{},dbPath);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }

  if (embedded) writeJson(join(root,'worktree.json'),{folder:embedded.folder,localId:embedded.localId});
  const common = {
    HETU_CONTROL: root,
    HETU_DB: dbPath,
    HETU_BLOBS: blobRoot,
    HETU_OWNER: settings.workspace,
    HETU_PROJECT: settings.project,
    HETU_PUBLIC_KEY: publicFile,
    HETU_CONTEXT_MODE: projectBudget(settings).mode,
    HETU_CONTEXT_LEVEL: String(projectBudget(settings).level),
    HETU_TOKEN_CAP: String(settings.tokenCap ?? 0),
    HETU_PREFIX_REUSE: settings.prefixReuse === false ? '0' : '1',
    HETU_VECTOR_INT8: settings.vectorInt8 === true ? '1' : '0',
    HETU_AGENT_BASE: settings.agent,
    HETU_ADVICE: settings.advice === false || process.env.HETU_ADVICE === '0' ? '0' : '1',
    HETU_SEMANTIC: settings.semantic === false || process.env.HETU_SEMANTIC === '0' ? '0' : '1',
    HETU_AUTO_SAVE: settings.autoSave === false ? '0' : '1',
  };
  function grant(
    aud: 'hetu-dashboard' | 'hetu-stdio',
    agentId: string,
    capabilities: AuthContext['capabilities'],
    tasks?: string[],
  ) {
    const authContext: AuthContext = {
      ownerId: settings.workspace,
      agentId,
      projectIds: [settings.project],
      capabilities,
      maxSensitivity: 'normal',
      canReadGlobal: false,
    };
    const payload = Buffer.from(
      JSON.stringify({
        aud,
        localSession: true,
        exp: Math.floor(Date.now() / 1000) + 86400,
        jti: aud==='hetu-stdio' && client && linkId ? linkToken(linkId) : randomUUID(),
        authContext,
        tasks,
      }),
    ).toString('base64url');
    return payload + '.' + sign(null, Buffer.from(payload), privateKey).toString('base64url');
  }

  const dashboardEnv = {
    ...common,
    HETU_GRANT: grant(
      'hetu-dashboard',
      dashboardIdentity,
      settings.canWrite
        ? settings.canCreate
          ? ['memory:write', 'memory:purge']
          : ['memory:write']
        : [],
      settings.canCreate ? ['read', 'create', ...(settings.canWrite ? ['local'] : [])] : ['read'],
    ),
  };
  const agentConfig = join(root, settings.agent + '.mcp.json');
  const agentEnv = {
    ...common,
    HETU_GRANT: grant(
      'hetu-stdio',
      assistant,
      settings.canWrite ? ['memory:write'] : [],
      client && settings.autoSave !== false && settings.canWrite && settings.canCreate
        ? ['local']
        : [],
    ),
  };
  if (!client && !enroll) {
    writeJson(agentConfig, {
      mcpServers: {
        hetu: {
          command: process.execPath,
          args: [
            ...runtimeOptions,
            fileURLToPath(new URL('./local-stdio.ts', import.meta.url)),
            root,
          ],
        },
      },
    });
    // The native launcher uses its in-memory grant. Persist only connection
    // settings, with no reusable native control credential.
    writeJson(join(root, 'dashboard.env.json'), process.env.HETU_NATIVE_UI==='1'?common:dashboardEnv);
  }
  return { dashboardEnv, agentConfig, agentEnv, root, settings };
}
