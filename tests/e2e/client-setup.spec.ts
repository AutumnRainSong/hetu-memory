import { it, expect, vi, afterEach, beforeEach } from 'vitest';
import {
  realpathSync,
  mkdirSync,
  mkdtempSync,
  linkSync,
  writeFileSync,
  readFileSync,
  rmSync,
  readdirSync,
  existsSync,
} from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'smol-toml';
import { setupActions, inWorkspace } from '../../src/host/client-setup.ts';
import { directory, latest, remember } from '../../src/host/workspaces.ts';
import { enrollMcp } from '../../src/host/connections.ts';

let home: string, root: string, folder: string, setup: ReturnType<typeof setupActions>;
const agent = 'local-mcp-studio';
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'hetu client ')));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  expect(realpathSync(homedir())).toBe(home);
  folder = join(home, '工作区');
  mkdirSync(folder);
  root = directory(join(home, 'origin'), folder);
  enrollMcp(root, 'studio');
  setup = setupActions(root, 'local');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});
const preview = (client: string) =>
  setup(agent, 'previewClient', client, '') as { ticket: string; preview: string; remove: boolean };
const apply = (client: string, ticket: string) => setup(agent, 'applyClient', client, ticket);

it('accepts a BOM for recent projects and refuses workspace-only clients from outside the project', () => {
  remember(root);
  const file = join(home, '.hetu', 'recent.json');
  writeFileSync(file, '\uFEFF' + readFileSync(file, 'utf8'));
  expect(latest()).toBe(root);
  expect(inWorkspace(home, folder)).toBe(false);
  const sub = join(folder, 'nested');
  mkdirSync(sub);
  expect(inWorkspace(sub, folder)).toBe(true);
  expect(setup(agent, 'clientTargets', '', '')).toHaveProperty('targets.length', 5);
  const path = join(home, '.cursor', 'mcp.json');
  const p = preview('cursor');
  expect(existsSync(path)).toBe(false);
  apply('cursor', p.ticket);
  const { command, args } = JSON.parse(readFileSync(path, 'utf8')).mcpServers[agent];
  expect(args.at(-1)).toBe('--workspace-only');
  expect(p.preview).not.toContain(args.at(-2));
  const frame = JSON.stringify({ jsonrpc: '2.0', method: 'initialize', id: 1 }) + '\n';
  const launch = (cwd: string) =>
    spawnSync(command, args, { cwd, input: frame, encoding: 'utf8', timeout: 15000 });
  expect(launch(home).status).toBe(1);
  const success = launch(sub);
  expect(success.stdout, success.stderr).toContain('"serverInfo"');
  mkdirSync(join(sub, '.hetu'));
  expect(inWorkspace(sub, folder)).toBe(false);
  expect(launch(sub).status).toBe(1);
}, 30000);
it('preserves JSON, TOML and rules on install and removal, with private backups', () => {
  mkdirSync(join(home, '.codex'));
  const paths = [
    [
      'codex',
      join(home, '.codex', 'config.toml'),
      '# user\r\n[mcp_servers.other]\r\ncommand="sample"\r\n',
    ],
    [
      'claude',
      join(home, '.claude.json'),
      '\uFEFF{"extra":1,"mcpServers":{"other":{"command":"sample"}}}',
    ],
    ['agents', join(folder, 'AGENTS.md'), '# 开发流程\n'],
    ['instructions', join(folder, 'CLAUDE.md'), '# 说明\n'],
  ];
  for (const [key, path, original] of paths) {
    writeFileSync(path, original);
    const p = preview(key);
    expect(p.remove).toBe(false);
    expect(readFileSync(path, 'utf8')).toEqual(original);
    apply(key, p.ticket);
    const next = readFileSync(path, 'utf8');
    if (key === 'codex')
      expect(parse(next)).toMatchObject({
        mcp_servers: { other: { command: 'sample' }, [agent]: { command: process.execPath } },
      });
    else if (key === 'claude')
      expect(JSON.parse(next.slice(1))).toMatchObject({
        extra: 1,
        mcpServers: { other: { command: 'sample' }, [agent]: { command: process.execPath } },
      });
    else {
      expect(next).toContain('sync_context');
      expect(next).not.toContain(process.execPath);
    }
    const remove = preview(key);
    expect(remove.remove).toBe(true);
    apply(key, remove.ticket);
    expect(readFileSync(path, 'utf8')).toBe(original);
  }
  expect(readdirSync(join(home, '.hetu', 'client-backups'))).toHaveLength(8);
}, 30000);
it('rejects malformed, overlapping and changed inputs without overwriting', () => {
  const path = join(home, '.claude.json');
  for (const s of ['{"a":1,"a":2}', '{"missing":}', '{"mcpServers":0}']) {
    writeFileSync(path, s);
    expect(() => preview('claude')).toThrow('INVALID_CONFIG');
  }
  writeFileSync(path, JSON.stringify({ mcpServers: { [agent]: { command: 'user' } } }));
  expect(() => preview('claude')).toThrow('CONFIG_CONFLICT');
  writeFileSync(path, '{}');
  const p = preview('claude');
  writeFileSync(path, '{"changed":true}');
  expect(() => apply('claude', p.ticket)).toThrow('SOURCE_CHANGED');
  expect(readFileSync(path, 'utf8')).toBe('{"changed":true}');
  writeFileSync(path, '{}');
  expect(() => apply('claude', p.ticket)).toThrow('SOURCE_CHANGED');
  linkSync(path, join(home, 'other.json'));
  expect(() => preview('claude')).toThrow('UNSAFE_FILE');
  expect(() => preview('../file')).toThrow('INVALID_ACTION');
  writeFileSync(join(folder, 'AGENTS.md'), '<!-- hetu-memory:begin -->\ncustom\n');
  expect(() => preview('agents')).toThrow('CONFIG_CONFLICT');
});

it('previews detected clients and both instructions together, never toggles existing entries or writes from stale previews', () => {
  const existing = join(home, '.claude.json');
  const rules = join(folder, 'AGENTS.md');
  const cursor = join(home, '.cursor', 'mcp.json');
  writeFileSync(existing, '{"other":1}');
  writeFileSync(rules, 'keep\n');
  const p = preview('detected');
  expect(p.preview).toContain('共用');
  expect(p.preview).toContain(existing);
  expect(p.preview).not.toContain(cursor);
  expect(p.preview).not.toContain('other');
  writeFileSync(rules, 'changed\n');
  expect(() => apply('detected', p.ticket)).toThrow('SOURCE_CHANGED');
  expect(readFileSync(existing, 'utf8')).toBe('{"other":1}');
  const next = preview('detected');
  apply('detected', next.ticket);
  expect(() => apply('detected', next.ticket)).toThrow('SOURCE_CHANGED');
  expect(JSON.parse(readFileSync(existing, 'utf8')).mcpServers[agent]).toBeDefined();
  expect(existsSync(cursor)).toBe(false);
  expect(readFileSync(rules, 'utf8')).toContain('changed');
  expect(existsSync(join(folder, 'CLAUDE.md'))).toBe(true);
  const again = preview('detected');
  expect(again).toMatchObject({ count: 0 });
  apply('detected', again.ticket);
  expect(readFileSync(rules, 'utf8').split('<!-- hetu-memory:begin -->')).toHaveLength(2);
  expect(JSON.parse(readFileSync(existing, 'utf8')).mcpServers[agent]).toBeDefined();
});
