import './require-runtime.mjs';
import { fork, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, lstatSync, mkdirSync, renameSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';
import { createInterface } from 'node:readline';

// Keep legacy --offer-workspace commands working without loading TS in the bare Node process.
const quiet = '--disable-warning=ExperimentalWarning';
const transform = '--experimental-transform-types';
if ('../src/host/log.ts'.endsWith('.ts') && process.argv[2] === '--offer-workspace' &&
    (!process.execArgv.includes(quiet) || !process.execArgv.includes(transform))) {
  const run = spawnSync(process.execPath, [quiet, transform, process.argv[1], '--offer-workspace'],
    { stdio: 'inherit', windowsHide: true });
  if (run.error) throw run.error;
  process.exit(run.status ?? 1);
}
const { lifecycle, log, reason } = await import('../src/host/log.ts');
lifecycle('launcher');
const { dataRoot } = await import('../src/host/layout.ts');
const { offer, latest, remember } = await import('../src/host/workspaces.ts');
const { connect } = await import('./connect.mjs');
const { defaultProjectSettings, writeJson, hasLocalProject, openLocalProject } =
  await import('../src/host/local-project.ts');

const defaultDirectory = join(homedir(), '.hetu', 'projects', 'my-project');

const usage = [
  'npm run hetu                         打开启动菜单',
  'npm run hetu -- --default            打开默认项目',
  'npm run hetu -- --project <目录>      打开通过启动菜单创建的项目',
  'npm run hetu -- <dashboard.env.json> 打开已经手动配置的项目',
  'npm run hetu -- --demo               打开临时演示',
].join('\n');
const dashboardKeys = [
  'HETU_DB',
  'HETU_BLOBS',
  'HETU_PROJECT',
  'HETU_OWNER',
  'HETU_PUBLIC_KEY',
  'HETU_GRANT',
];

function readDashboardConfig(file) {
  let config;
  try {
    config = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw Error('无法读取工作台配置，请检查路径和 JSON 格式。');
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw Error('Dashboard configuration must be a JSON object.');
  }
  const missing = dashboardKeys.filter(
    (key) => typeof config[key] !== 'string' || !config[key].trim(),
  );
  if (missing.length) {
    throw Error('工作台缺少设置项 ' + missing.join(', '));
  }
  const values = Object.fromEntries(dashboardKeys.map((key) => [key, config[key]]));
  for (const key of ['HETU_ADVICE', 'HETU_AUTO_SAVE', 'HETU_SEMANTIC']) {
    if (config[key] === '0' || config[key] === '1') values[key] = config[key];
  }
  if (config.HETU_CONTROL!==undefined) {
    const root=resolve(file,'..');
    if(config.HETU_CONTROL!==root || !hasLocalProject(root) ||
      join(root,'public.pem')!==config.HETU_PUBLIC_KEY ||
      join(dataRoot(root),'memory.sqlite')!==config.HETU_DB ||
      join(dataRoot(root),'blobs')!==config.HETU_BLOBS) throw Error('INVALID_PROJECT');
    values.HETU_CONTROL=root;
  }
  return values;
}

async function startDashboard(env) {
  Object.assign(process.env, env);
  await import('../src/host/dashboard.ts');
}

async function background(project) {
  const child = fork(new URL('../src/host/dashboard.ts', import.meta.url), [], {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { ...process.env, ...project.dashboardEnv, HETU_LOCAL_RENEW: '1', HETU_PANEL: '1', HETU_BACKGROUND: '1' },
  });
  const url = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill();
      reject(Error('后台启动超时，请查看项目日志。'));
    }, 20000);
    child.once('message', (msg) => {
      clearTimeout(timeout);
      resolve(msg);
    });
    child.once('exit', () => {
      clearTimeout(timeout);
      reject(Error('后台启动失败，请查看项目日志。'));
    });
    child.once('error', (e) => {
      clearTimeout(timeout);
      reject(e);
    });
  });
  child.disconnect();
  child.unref();
  console.log(
    '工作台已在后台运行。请复制完整链接，在页面点“停止后台”退出。此链接最多有效 24 小时。',
  );
  console.log(url);
}

function openDefault() {
  if (!hasLocalProject(defaultDirectory)) {
    // Publish the project directory only after both initial identities commit.
    const staging=join(homedir(),'.hetu','.initializing-'+randomUUID());
    mkdirSync(join(homedir(),'.hetu','projects'),{recursive:true,mode:0o700});
    openLocalProject(staging,defaultProjectSettings);
    try { renameSync(staging,defaultDirectory); }
    catch(error) { if (!hasLocalProject(defaultDirectory)) throw error; }
  }
  return openLocalProject(defaultDirectory);
}

async function chooseProject() {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  terminal.on('SIGINT', () => {
    process.exitCode = 130;
    terminal.close();
  });
  const lines = terminal[Symbol.asyncIterator]();
  async function ask(label, fallback) {
    process.stdout.write(label + (fallback ? ' [' + fallback + ']' : '') + ' > ');
    const answer = await lines.next();
    if (answer.done) return null;
    return answer.value.trim() || fallback;
  }
  async function askDirectory(label,fallback,create=false,project=false) {
    for(;;){
      const input=await ask(label,fallback);
      if(input==null)return null;
      const value=input.replace(/^"(.+)"$/,'$1');
      try {
        if(!value || /^[\\/]{2}/.test(value) || /[\x00-\x1f<>|"?*]/.test(value)) throw Error();
        const full=resolve(value), drive=parse(full).root;
        if(full===drive || (process.platform==='win32' &&
          full.slice(drive.length).split(/[\\/]/).some(part=>/:|[ .]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)))) throw Error();
        let existing=full;
        if(create) while(existing!==drive&&!lstatSync(existing,{throwIfNoEntry:false}))existing=dirname(existing);
        if(!lstatSync(existing).isDirectory())throw Error();
        accessSync(existing,constants.R_OK|constants.W_OK);
        if(project && full!==defaultDirectory && !hasLocalProject(full)) {
          console.log('这里找不到河图项目。请选择包含 project.json 的目录，或直接回车使用默认项目。');continue;
        }
        return full;
      }catch{console.log(create?'路径无效或不可写。请检查盘符、文件夹名称和写入权限，再输入一次。':'找不到可读写的工作文件夹。请先创建目录，再输入完整路径。')}
    }
  }
  async function askPermission(label, enabled = true) {
    for (;;) {
      const answer = await ask(label + '（y/n）', enabled ? 'y' : 'n');
      if (answer === null) return null;
      if (answer.toLowerCase() === 'y') return true;
      if (answer.toLowerCase() === 'n') return false;
    }
  }
  try {
    console.log('1. 使用默认项目（保存记录）');
    console.log('2. 自定义新项目或打开已有项目');
    console.log('3. 打开临时演示');
    console.log('4. 连接或断开 Claude Code / Codex 自动接续');
    console.log('5. 在后台打开工作台（可关闭终端）');
    console.log('6. 设置本地决策建议和自动保存');
    const choice = await ask('请选择', '1');
    if (choice === null) return null;
    if (choice === '1') return openDefault();
    if (choice === '3') return 'demo';
    if (choice === '6') {
      const folder = await ask('河图数据目录，默认项目直接回车', defaultDirectory);
      if (!folder) return null;
      const { root, settings } =
        resolve(folder) === defaultDirectory ? openDefault() : openLocalProject(folder);
      const advice = await askPermission(
        '让本地小模型为任务建议协作方式（不会自行派发）',
        settings.advice !== false,
      );
      if (advice === null) return null;
      const autoSave = await askPermission(
        '保存助手回复摘录和任务进度。选 n 关闭自动保存和接手，仍会把已有记忆发给已连接的助手',
        settings.autoSave !== false,
      );
      if (autoSave === null) return null;
      const semantic = advice
        ? await askPermission(
            '使用本机 BGE 复核（首次稍慢，选 n 只用轻量模型）',
            settings.semantic !== false,
          )
        : settings.semantic;
      if (semantic === null) return null;
      writeJson(join(root, 'project.json'), { ...settings, advice, autoSave, semantic });
      log('project.settings', 'ok', {}, join(root, 'memory.sqlite'));
      console.log('已保存。请重启工作台并重新连接 MCP 工具。助手的下一次事件会使用新设置。');
      return null;
    }
    if (choice === '5') {
      const root = await ask('河图数据目录，默认项目直接回车', defaultDirectory);
      if (root)
        await background(
          resolve(root) === defaultDirectory ? openDefault() : openLocalProject(root),
        );
      return null;
    }
    if (choice === '4') {
      const root = await askDirectory('河图数据目录，默认项目直接回车', defaultDirectory,true,true);
      if (!root) return null;
      const folder = await askDirectory('助手工作的文件夹，例如 D:\\work\\shop（请输入已有目录）');
      if (!folder) return null;
      const client = await ask('选择助手，填 codex 或 claude', 'codex');
      if (!client) return null;
      console.log(
        '连接会修改该文件夹的助手设置。河图会保存每轮助手回复的前 1800 个字符到项目共享记忆，并把相关记录发给此项目接入的助手。请勿用于含敏感资料的对话。',
      );
      const action = await ask('输入 1 连接，2 断开，直接回车取消', '取消');
      if (action === '1' || action === '2') {
        if (action === '1' && resolve(root) === defaultDirectory && !hasLocalProject(root))
          openDefault();
        connect(resolve(root), folder, client, action === '2');
      }
      return null;
    }
    if (choice !== '2') throw Error('请输入 1 到 6。');
    const directory = await askDirectory(
      '项目目录，保存数据库和附件，例如 D:\\hetu-data\\notes',
      defaultDirectory,true,
    );
    if (directory === null) return null;
    const root = resolve(directory);
    if (hasLocalProject(root)) return openLocalProject(root);

    const {workspace,agent}=defaultProjectSettings;
    const project='p-'+randomUUID();
    const canCreate = await askPermission('是否允许从看板创建待办');
    if (canCreate === null) return null;
    const canWrite = await askPermission('是否允许工作台和助手写入记忆，选 n 仍可查找');
    if (canWrite === null) return null;
    return openLocalProject(root, { workspace, project, agent, canCreate, canWrite });
  } finally {
    terminal.close();
  }
}

async function desktop() {
  const children = new Map();
  // LRU of ready dashboards. Ask the worker itself about outstanding writes and observation.
  // Every activation invalidates outstanding eviction requests, including a fast switch back.
  const recent = new Set();
  let active, epoch = 0;
  function trim() {
    if (stopping || recent.size <= 4) return;
    for (const root of Array.from(recent).slice(0,-4)) {
      const item = children.get(root);
      if (root !== active && item?.child.connected)
        item.child.send({ checkIdle:epoch }, () => {});
    }
  }
  setInterval(trim, 15000).unref();
  async function select(root) {
    const generation = ++epoch;
    const url = await activate(root);
    if (generation === epoch) {
      active = root;
      recent.delete(root);
      recent.add(root);
      trim();
    }
    return url;
  }
  // Keep retiring workers until they actually exit, including the old half of a reload.
  const workers = new Set();
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    for (const child of workers) if (child.connected) child.disconnect();
  };
  process.stdin.resume();
  process.stdin.once('end', stop);
  process.stdin.on('data', stop);
  function activate(root) {
    if (stopping) throw Error('DESKTOP_CLOSING');
    if (children.has(root)) return children.get(root).ready;
    const env = (root===defaultDirectory ? openDefault() : openLocalProject(root)).dashboardEnv;
    const child = fork(new URL('../src/host/dashboard.ts', import.meta.url), [], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: {
        ...process.env,
        ...env,
        HETU_LOCAL_RENEW: '1', HETU_PANEL: '1',
        HETU_DESKTOP: '1',
        HETU_BACKGROUND: '1',
        HETU_PRIVATE_KEY_FILE: undefined,
        HETU_PRIVATE_INSTALLATION: undefined,
      },
    });
    workers.add(child);
    const ready = new Promise((resolve, reject) => {
      let closed = false;
      function cleanup() {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        if (children.get(root)?.child === child) {
          children.delete(root);
          recent.delete(root);
        }
        reject(Error('OPEN_FAILED'));
        if (child.exitCode === null && !child.killed) child.kill();
      }
      const timer = setTimeout(cleanup, 25000);
      child.once('error', cleanup);
      child.once('close', () => {
        workers.delete(child);
        cleanup();
        if (!workers.size) process.exit(0);
      });
      child.on('message', async (m) => {
        if (typeof m === 'string') {
          clearTimeout(timer);
          resolve(m);
          return;
        }
        if (m?.idle === epoch && !stopping && active !== root && children.get(root)?.child === child &&
            Array.from(recent).slice(0,-4).includes(root)) {
          children.delete(root);
          recent.delete(root);
          if (child.connected) child.disconnect();
          return;
        }
        if (m?.id && m.root) {
          let url;
          try {
            const reload = m.reload === true && m.root === root && children.get(root)?.child === child;
            if (reload) children.delete(root);
            try {
              url = await select(m.root);
            } catch (err) {
              if (reload && !children.has(root) && child.connected)
                children.set(root, { child, ready });
              throw err;
            }
            if (reload) setTimeout(() => { if (child.connected) child.disconnect(); }, 1500).unref();
            remember(m.root);
            console.log(url);
          } catch {
            log('desktop.switch', 'error');
          }
          if (child.connected) child.send({ id: m.id, url }, (err) => { if (err) cleanup(); });
        }
      });
    });
    children.set(root, { child, ready });
    return ready;
  }
  const initial = latest() || defaultDirectory;
  console.log(await select(initial));
}
async function main(args) {
  if (args[0] === '--offer-workspace') {
    offer(process.cwd());
    console.log('已发送工作目录。请回到河图确认路径，再添加 Agent。');
    return;
  }
  if (args[0] === '--desktop') {
    await desktop();
    return;
  }
  if (args[0] === '--recent') {
    const last = latest();
    args = last ? ['--project', last] : ['--default'];
  }
  if (args.length === 1 && ['-h', '--help'].includes(args[0])) {
    console.log(usage);
    return;
  }
  if (args.length === 1 && args[0] === '--demo') {
    await import('./demo.mjs');
    return;
  }
  if (args.length === 1 && args[0] && !args[0].startsWith('-')) {
    await startDashboard(readDashboardConfig(args[0]));
    return;
  }
  let project;
  if (!args.length) {
    project = await chooseProject();
  } else if (args.length === 1 && args[0] === '--default') {
    project = openDefault();
  } else if (args.length === 2 && args[0] === '--project' && args[1]) {
    project = openLocalProject(args[1]);
  } else {
    throw Error(usage);
  }
  if (project === 'demo') {
    await import('./demo.mjs');
  } else if (project) {
    console.log('运行日志 ' + join(project.root, 'logs'));
    console.log('项目目录 ' + project.root);
    console.log('助手连接配置 ' + project.agentConfig);
    await startDashboard({ ...project.dashboardEnv, HETU_LOCAL_RENEW: '1', HETU_PANEL: '1' });
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  log('launcher.open', 'error', { code: reason(error) });
  const hint={OVERLAP:'请选择独立的业务工作文件夹，不能使用河图数据目录、上级目录或磁盘根目录。',ENOENT:'找不到文件或文件夹，请检查路径和盘符。',EINVAL:'路径或参数格式不正确。',EACCES:'当前用户无权访问该目录。',EPERM:'请检查文件占用和读写权限。',INVALID_FOLDER:'请选择已存在的本机文件夹。',ALREADY_CONNECTED:'已有同名连接，请从 Agent 管理核对或重新连接。'};
  console.error(hint[error.code]||hint[error.message]||error.message);
  if (process.argv.includes('--desktop')) {
    const code = /身份已停用|不属于此项目/.test(error.message) ? 'IDENTITY' :
      /项目文件缺失|公钥|签名密钥/.test(error.message) ? 'RESTORE' : 'OPEN';
    process.stdout.write('HETU_ERROR_'+code+'\n',()=>process.exit(1));
    process.exitCode=1;
  }
  process.exitCode = 1;
}
