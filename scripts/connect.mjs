import { readJsonFile } from '../src/host/read-json.ts';
import { runtimeOptions } from '../src/host/runtime-options.ts';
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
import { bindings } from '../src/host/connections.ts';
import { localPath } from '../src/host/source-package.ts';
import { connectionFile } from '../src/host/guard.ts';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from '../src/storage/sqlite.ts';
import { dataRoot } from '../src/host/layout.ts';
import { openLocalProject, writeJson, revokeLink } from '../src/host/local-project.ts';
import { log } from '../src/host/log.ts';

export function connect(root, folder, client, remove = false, alias = '') {
  if (!['codex', 'claude'].includes(client)) throw Error('请选择 codex 或 claude。');
  if(!localPath(folder)) throw Error('INVALID_FOLDER');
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
  const currentLink = existsSync(binding) ? readJsonFile(binding) : {};
  const current = currentLink.alias || '';
  const {agent:base,workspace,project}=readJsonFile(join(root,'project.json'));
  if (remove) alias = current;
  else {
    if(!alias) alias = existsSync(binding) ? current : 'link-'+randomUUID().replaceAll('-','').slice(0,20);
    const identity = base+'-'+client+(alias?'-'+alias:'');
    if(bindings(root,base).some(link=>link.agent===identity && join(root,link.name)!==binding))
      throw Error('ALREADY_CONNECTED');
  }
  if (alias && !/^[a-z][a-z0-9-]{0,31}$/.test(alias)) throw Error('INVALID_ALIAS');
  const command = [
    process.execPath,
    ...runtimeOptions,
    program,
    realpathSync(root),
    cwd,
    client,
    ...(alias ? [alias] : []),
  ]
    .map(quote)
    .join(' ');
  const config = existsSync(file)
    ? readJsonFile(file)
    : {};
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw Error('无法读取配置。');
  config.hooks ??= {};
  if (typeof config.hooks !== 'object' || Array.isArray(config.hooks))
    throw Error('无法读取 hooks。');
  // Match only our quoted invocation, including this root, workspace and identity.
  const matches = (value) => {
    if (typeof value !== 'string') return false;
    const fields = value.trim().match(/"[^"\r\n]*"/g);
    if (
      !fields ||
      value
        .trim()
        .replace(/"[^"\r\n]*"/g, '')
        .trim()
    )
      return false;
    const expected = command.match(/"[^"\r\n]*"/g);
    // Legacy hooks omit only the warning switch. Keep all identity fields pinned.
    if (fields[1] === quote('--disable-warning=ExperimentalWarning')) fields.splice(1, 1);
    expected.splice(1, 1);
    for (const invocation of [fields, expected]) {
      if (invocation[1] === quote('--experimental-transform-types')) invocation.splice(1, 1);
      if (invocation[1]) invocation[1] = invocation[1].replace(/hook\.ts"$/, 'hook.mjs"');
    }
    return (
      fields.length === expected.length &&
      fields.every((v, i) =>
        i === 0 && remove
          ? /[\\/]node(?:\.exe)?"$/i.test(v)
          : i === 1 && remove
            ? /[\\/]src[\\/]host[\\/]hook\.(?:ts|mjs)"$/.test(v)
            : v === expected[i],
      )
    );
  };
  let changed = false;
  for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop']) {
    const entries = config.hooks[event] ?? [];
    const candidates = entries.filter((e) =>
      e.hooks?.some((h) => /[\\/]host[\\/]hook\.(?:ts|mjs)"/.test(h.command)),
    );
    const owned = candidates.filter((e) => e.hooks.length === 1 && matches(e.hooks[0].command));
    if (candidates.length !== owned.length) throw Error('已有其他河图连接，请先核对项目和助手。');
    if (remove) {
      for (const entry of owned) {
        entries.splice(entries.indexOf(entry), 1);
        changed = true;
      }
    } else if (!owned.length) {
      entries.push({ hooks: [{ type: 'command', command, timeout: 15 }] });
      changed = true;
    }
    if (entries.length) config.hooks[event] = entries;
    else delete config.hooks[event];
  }
  if (!remove && existsSync(binding) && current !== alias) throw Error('DISCONNECT_FIRST');
  if (!remove) openLocalProject(root, undefined, client, true, alias);
  const original = existsSync(file) ? readFileSync(file) : null;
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
  try {
    if (!remove) writeJson(binding, { client, cwd, alias,id:currentLink.id||randomUUID() });
    else {
      if(existsSync(binding)){
        const identity=base+'-'+client+(alias?'-'+alias:'');
        const db=new DatabaseSync(join(dataRoot(root),'memory.sqlite'));
        try{
          db.exec('PRAGMA busy_timeout=5000');
          if(currentLink.id) revokeLink(db,currentLink.id);
          if(!bindings(root,base).some(link=>link.agent===identity && join(root,link.name)!==binding))
            db.prepare('DELETE FROM memory_access WHERE owner=? AND project=? AND agent=?').run(workspace,project,identity);
        }finally{db.close();}
      }
      rmSync(binding,{force:true});
    }
  } catch (error) {
    if (
      changed &&
      JSON.stringify(JSON.parse(readFileSync(file, 'utf8'))) === JSON.stringify(config)
    ) {
      if (original) writeJson(file, JSON.parse(original.toString('utf8').replace(/^\uFEFF/, '')));
      else rmSync(file, { force: true });
    }
    throw error;
  }
  if (remove) rmSync(binding + '.activity', { force: true });
  log(
    'hook.' + client + (remove ? '.disconnect' : '.connect'),
    'ok',
    {},
    join(root, 'memory.sqlite'),
  );
  console.log((remove ? '已断开，' : '已连接，') + '请重启助手。配置文件 ' + file);
}
