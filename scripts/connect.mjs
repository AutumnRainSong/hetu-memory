import {
  existsSync,
  rmSync,
  readFileSync,
  realpathSync,
  mkdirSync,
  lstatSync,
  copyFileSync,
  constants,
} from 'node:fs';
import { connectionFile } from '../src/host/guard.ts';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLocalProject, writeJson } from '../src/host/local-project.ts';
import { log } from '../src/host/log.ts';

export function connect(root, folder, client, remove = false, alias = '') {
  if (!['codex', 'claude'].includes(client)) throw Error('请选择 codex 或 claude。');
  const cwd = realpathSync(folder);
  if (!lstatSync(cwd).isDirectory()) throw Error('INVALID_FOLDER');
  const file = join(cwd, client === 'codex' ? '.codex/hooks.json' : '.claude/settings.local.json');
  for (const path of [dirname(file), file]) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
      throw Error('配置路径含符号链接，请手动检查。');
  }
  const quote = (s) => {
    if (/[\r\n"$`%!]/.test(s)) throw Error('请使用不含特殊符号的路径。');
    return '"' + s + '"';
  };
  const program = fileURLToPath(new URL('../src/host/hook.ts', import.meta.url));
  const binding = connectionFile(root, cwd, client);
  const current = existsSync(binding) ? JSON.parse(readFileSync(binding, 'utf8')).alias || '' : '';
  if (remove) alias = current;
  if (alias && !/^[a-z][a-z0-9-]{0,31}$/.test(alias)) throw Error('INVALID_ALIAS');
  const command = [
    process.execPath,
    '--experimental-transform-types',
    program,
    realpathSync(root),
    cwd,
    client,
    ...(alias ? [alias] : []),
  ]
    .map(quote)
    .join(' ');
  const config = existsSync(file)
    ? JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    : {};
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw Error('无法读取配置。');
  config.hooks ??= {};
  if (typeof config.hooks !== 'object' || Array.isArray(config.hooks))
    throw Error('无法读取 hooks。');
  let changed = false;
  for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop']) {
    const entries = config.hooks[event] ?? [];
    const match = entries.find((e) =>
      e.hooks?.some(
        (h) => h.command?.includes('/host/hook.ts"') || h.command?.includes('\\host\\hook.ts"'),
      ),
    );
    if (match) {
      if (match.hooks.length !== 1 || match.hooks[0].command !== command)
        throw Error('已有其他河图连接，请先在原安装目录断开。');
      if (remove) {
        entries.splice(entries.indexOf(match), 1);
        changed = true;
      }
    } else if (!remove) {
      entries.push({ hooks: [{ type: 'command', command, timeout: 15 }] });
      changed = true;
    }
    if (entries.length) config.hooks[event] = entries;
    else delete config.hooks[event];
  }
  if (!remove && existsSync(binding) && current !== alias) throw Error('DISCONNECT_FIRST');
  if (!remove) openLocalProject(root, undefined, client, true, alias);
  else rmSync(binding, { force: true });
  if (changed) {
    mkdirSync(dirname(file), { recursive: true });
    if (existsSync(file)) {
      const backups = join(homedir(), '.hetu', 'backups');
      mkdirSync(backups, { recursive: true, mode: 0o700 });
      copyFileSync(
        file,
        join(backups, client + '-' + Date.now() + '.json'),
        constants.COPYFILE_EXCL,
      );
    }
    writeJson(file, config);
  }
  if (!remove) writeJson(binding, { client, cwd, alias });
  else rmSync(binding + '.activity', { force: true });
  log(
    'hook.' + client + (remove ? '.disconnect' : '.connect'),
    'ok',
    {},
    join(root, 'memory.sqlite'),
  );
  console.log((remove ? '已断开，' : '已连接，') + '请重启助手。配置文件 ' + file);
}
