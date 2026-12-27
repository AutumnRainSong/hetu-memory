import { join } from 'node:path';
import { realpathSync, readdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { readSignal, onlineChannels } from './context-policy.ts';
import { openLocalProject, writeJson } from './local-project.ts';
import { activeConnection, connectionFile } from './guard.ts';
import type { Db } from '../storage/blob-lifecycle.ts';
export const aliasPattern = /^[a-z][a-z0-9-]{0,31}$/;
const labelPattern = /^[\p{L}\p{N} ._-]{1,24}$/u;
export function enrollMcp(root: string, alias: string, label = '') {
  if (label && !labelPattern.test(label)) throw Error('INVALID_LABEL');
  if (!aliasPattern.test(alias)) throw Error('INVALID_ALIAS');
  const file = join(root, 'binding-mcp-' + alias + '.json');
  if (activeConnection(file)) throw Error('ALREADY_CONNECTED');
  const { settings } = openLocalProject(root, undefined, 'mcp', true, alias);
  const id = randomUUID();
  const agent = settings.agent + '-mcp-' + alias;
  const config = clientConfig(root, agent, alias, id);
  writeJson(join(root, agent + '.mcp.json'), config);
  writeJson(file, { id, alias, client: 'mcp', ...(label ? { label } : {}) });
  return config;
}
// Reconstruct only from an existing binding. Never read or execute a client-supplied command.
function clientConfig(root: string, agent: string, alias: string, id: string) {
  return {
    mcpServers: {
      [agent]: {
        command: process.execPath,
        args: [
          '--disable-warning=ExperimentalWarning',
          '--experimental-transform-types',
          fileURLToPath(new URL('./local-stdio.ts', import.meta.url)),
          root,
          alias,
          id,
        ],
      },
    },
  };
}
export function resumeMcp(root: string, base: string, agent: string) {
  const alias = agent.slice((base + '-mcp-').length);
  if (!aliasPattern.test(alias) || base + '-mcp-' + alias !== agent) throw Error('NOT_CONNECTED');
  const link = readSignal(join(root, 'binding-mcp-' + alias + '.json'));
  if (
    link?.client !== 'mcp' ||
    link.alias !== alias ||
    typeof link.id !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(link.id)
  )
    throw Error('NOT_CONNECTED');
  return clientConfig(root, agent, alias, link.id);
}
export function connectionSnapshot(root: string) {
  const names = readdirSync(root);
  const now = Date.now();
  return { names, now, online: onlineChannels(root, names, now) };
}
export function bindings(root: string, base: string, snapshot = connectionSnapshot(root)) {
  const { names, now, online } = snapshot;
  return names.flatMap((name) => {
    const m = /^binding-(codex|claude|mcp)-([a-z0-9-]+)\.json$/.exec(name);
    if (!m) return [];
    const file = join(root, name);
    const v = readSignal(file);
    if (
      !v ||
      v.client !== m[1] ||
      (v.alias && (typeof v.alias !== 'string' || !aliasPattern.test(v.alias)))
    )
      return [];
    const client = m[1],
      alias = String(v.alias || ''),
      agent = base + '-' + client + (alias ? '-' + alias : '');
    if (
      client === 'mcp'
        ? !alias || alias !== m[2] || typeof v.id !== 'string' || !v.id
        : !/^[0-9a-f]{64}$/.test(m[2])
    )
      return [];
    let folder = '';
    if (client !== 'mcp' && typeof v.cwd === 'string') {
      try {
        if (connectionFile(root, v.cwd, client as 'codex' | 'claude') === file)
          folder = realpathSync(v.cwd);
      } catch {}
    }
    const pulse = readSignal(file + '.activity');
    const at = Number.isSafeInteger(pulse?.at) ? pulse.at : 0;
    const recent = at > 0 && now >= at && now - at < 90000;
    const status =
      client === 'mcp'
        ? online.has(v.id)
          ? 'MCP 通道在线'
          : '未检测到活跃通道'
        : recent
          ? '近期有事件'
          : '在线状态未知';
    const label =
      client === 'mcp' && typeof v.label === 'string' && labelPattern.test(v.label) ? v.label : '';
    return [
      {
        name,
        agent,
        client,
        folder,
        status,
        at,
        event: pulse?.event ?? '',
        ...(label ? { label } : {}),
      },
    ];
  });
}
export function retire(
  db: Db,
  root: string,
  owner: string,
  project: string,
  base: string,
  agent: string,
) {
  if (
    !agent.startsWith(base + '-') ||
    !/^(claude|codex|mcp)(-[a-z][a-z0-9-]{0,31})?$/.test(agent.slice(base.length + 1))
  )
    throw Error('INVALID_AGENT');
  db.exec('BEGIN IMMEDIATE');
  try {
    if (bindings(root, base).some((b) => b.agent === agent)) throw Error('DISCONNECT_FIRST');
    if (
      db
        .prepare("SELECT 1 FROM tasks WHERE assigned=? AND state NOT IN ('COMPLETED','CANCELLED')")
        .get(agent)
    )
      throw Error('OPEN_TASKS');
    if (
      db
        .prepare('SELECT 1 FROM agent_membership WHERE agent_id=? AND project_id<>?')
        .get(agent, project)
    )
      throw Error('OTHER_PROJECT');
    if (
      !db
        .prepare(
          'UPDATE agent_state SET disabled=1 WHERE owner_id=? AND agent_id=? AND disabled=0 AND EXISTS(SELECT 1 FROM agent_membership WHERE agent_id=? AND project_id=?)',
        )
        .run(owner, agent, agent, project).changes
    )
      throw Error('INVALID_AGENT');
    db.prepare('DELETE FROM agent_membership WHERE agent_id=? AND project_id=?').run(
      agent,
      project,
    );
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
export function revokeMcp(root: string, name: string, agent: string) {
  if (!/^binding-mcp-[a-z][a-z0-9-]{0,31}\.json$/.test(name)) throw Error('INVALID_ALIAS');
  rmSync(join(root, name));
  rmSync(join(root, agent + '.mcp.json'), { force: true });
}
