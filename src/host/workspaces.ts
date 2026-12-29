import { readJsonFile } from './read-json.ts';
import { runtimeOptions } from './runtime-options.ts';
import {localPath} from './source-package.ts';
import {
  existsSync,
  readdirSync,
  realpathSync,
  lstatSync,
  mkdirSync,
  rmSync,
} from 'node:fs';
import { join, basename, resolve, dirname, isAbsolute, relative, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { dataRoot, location, workspaceData } from './layout.ts';
import { openLocalProject, defaultProjectSettings, writeJson } from './local-project.ts';

export const home = () => join(homedir(), '.hetu');
export const projects = () => join(home(), 'projects');
const normalized = (s: string) => (process.platform === 'win32' ? s.toLowerCase() : s);
const within = (parent: string, child: string) => {
  const r = relative(parent, child);
  return !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep);
};
function pathOf(folder: string) {
  if (!localPath(folder) || !lstatSync(folder).isDirectory()) throw Error('INVALID_FOLDER');
  const f = realpathSync(folder);
  if (f.split(sep).some(p=>p.toLowerCase()==='.hetu') || dirname(f) === f || within(f, home()) || within(home(), f)) throw Error('OVERLAP');
  return f;
}
export function describe(root: string) {
  const {folder,localId} = location(root);
  return {
    root, folder,
    memory: localId ? join(folder,'.hetu') : root,
    embedded: !!localId,
    title:
      basename(folder || root) === 'my-project' && !folder ? '个人空间' : basename(folder || root),
  };
}
export function catalog() {
  const entries: ReturnType<typeof describe>[] = [];
  if (!existsSync(projects())) return entries as ReturnType<typeof describe>[];
  for (const entry of readdirSync(projects(), { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const root = join(projects(), entry.name);
    try {
      if (
        lstatSync(join(root, 'project.json')).isFile() &&
        (existsSync(join(root,'worktree.json')) || lstatSync(join(root, 'memory.sqlite')).isFile())
      )
        entries.push(describe(root));
    } catch {
      continue;
    }
  }
  return entries;
}
export function offer(folder: string) {
  const dir = join(home(), 'requests');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = pathOf(folder);
  const pending=requests();
  if (pending.some(p=>normalized(p.folder)===normalized(path))) return;
  if (pending.length>=50) throw Error('请先在河图确认或忽略已有的工作目录。');
  writeJson(join(dir, randomUUID() + '.json'), { folder: path, at: Date.now() });
}
export function requests() {
  const dir = join(home(), 'requests');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((id) => /^[a-f0-9-]{36}\.json$/.test(id))
    .flatMap((id) => {
      try {
        const file = join(dir, id);
        const st = lstatSync(file);
        if (!st.isFile() || st.size > 8192) return [];
        const { folder, at } = readJsonFile(file);
        if (!Number.isSafeInteger(at) || at > Date.now()+5000 || Date.now() - at > 600000) {
          rmSync(file);
          return [];
        }
        return typeof folder === 'string' && Number.isFinite(at) ? [{ folder, id }] : [];
      } catch {
        return [];
      }
    }).slice(0,50);
}
export function directory(root: string, folder: string, bind = false) {
  const f = pathOf(folder);
  if (within(f, root) || within(root, f)) throw Error('OVERLAP');
  // Custom and restored libraries may be outside the default catalog.
  if (normalized(describe(root).folder) === normalized(f)) return root;
  const known = catalog().find((p) => normalized(p.folder) === normalized(f));
  if (known) {
    if (bind && known.root !== root) throw Error('ALREADY_BOUND');
    return known.root;
  }
  if (bind) {
    const previous = describe(root).folder;
    if (previous && existsSync(previous)) throw Error('ALREADY_BOUND');
    const {localId} = location(root);
    if (localId) workspaceData(f,localId);
    writeJson(join(root, 'worktree.json'), { folder: f, localId });
    return root;
  }
  // A moved folder is accepted only with its original locally registered identifier.
  if (lstatSync(join(f,'.hetu'),{throwIfNoEntry:false})) {
    for (const entry of catalog()) {
      if (!entry.embedded || existsSync(entry.folder)) continue;
      const {localId} = location(entry.root);
      if (!localId) continue;
      try { workspaceData(f,localId); } catch { continue; }
      writeJson(join(entry.root,'worktree.json'),{folder:f,localId});
      return entry.root;
    }
    throw Error('WORKSPACE_CONFLICT');
  }
  const target = join(projects(), 'p-' + randomUUID());
  openLocalProject(target, {
    ...defaultProjectSettings,
    workspace: 'w-' + randomUUID(),
    project: basename(target),
    agent: 'local',
    advice: false,
  },undefined,false,'',false,f);
  return target;
}
export function desktopStatus(root: string) {
  return {
    current: describe(root),
    projects: catalog(),
    offers: requests(),
    native: process.platform === 'win32' && existsSync(nativeApp()),
    command:
      process.platform === 'win32' && existsSync(nativeApp())
        ? '$hetuRequest = Start-Process -FilePath ' +
          quote(nativeApp()) +
          " -WorkingDirectory (Get-Location).Path -ArgumentList '--offer' -PassThru -Wait; if ($hetuRequest.ExitCode -eq 0) { '目录已发送。请到河图确认路径，再添加 Agent。' } else { throw '未发送目录。请在河图中手动打开工作文件夹。' }"
        : quote(process.execPath) +
          ' ' + runtimeOptions.join(' ') + ' ' +
          quote(fileURLToPath(new URL('../../scripts/hetu.mjs', import.meta.url))) +
          ' --offer-workspace',
  };
}
function quote(path: string) {
  return "'" + path.replaceAll("'", process.platform === 'win32' ? "''" : "'\\''") + "'";
}
const nativeApp = () => fileURLToPath(new URL('../../HeTu.exe', import.meta.url));
export async function picker(kind: string) {
  if (!['folder', 'receipt', 'key', 'backup'].includes(kind)) throw Error('INVALID_PARAMETER');
  if (process.platform !== 'win32' || !existsSync(nativeApp())) throw Error('NO_PICKER');
  const { stdout } = await promisify(execFile)(nativeApp(), ['--pick', kind], {
    windowsHide: true,
    timeout: 180000,
    maxBuffer: 16384,
  });
  return { path: stdout.trim() };
}
export function remember(root: string) {
  if (dirname(root) === projects()) writeJson(join(home(), 'recent.json'), { root });
}
export function latest() {
  try {
    const last = readJsonFile(join(home(), 'recent.json')).root;
    const found = catalog().find((p) => p.root === last);
    if (found) { dataRoot(found.root); return found.root; }
  } catch {
    return undefined;
  }
}
export function switchDesktop(root: string, reload = false) {
  return new Promise<{ url: string }>((ok, fail) => {
    const id = randomUUID();
    const timer = setTimeout(() => finish(), 30000);
    function finish(url?: string) {
      clearTimeout(timer);
      process.off('message', receive);
      if (url && /^http:\/\/127\.0\.0\.1:\d+\/#[0-9a-f]{64}$/.test(url)) ok({ url });
      else fail(Error('OPEN_FAILED'));
    }
    function receive(m: any) {
      if (m?.id === id) finish(m.url);
    }
    process.on('message', receive);
    process.send!({ id, root: resolve(root), reload });
  });
}
