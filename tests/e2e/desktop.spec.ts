import { it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { mkdirSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
it('accepts a worktree request, isolates same-name projects, reuses the active session and restores it on restart', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hetu-desktop-'));
  const first = join(home, 'one', '示例 项目'),
    second = join(home, 'two', '示例 项目');
  for (const f of [first, second]) mkdirSync(f, { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home, HETU_SEMANTIC: '0' };
  const args = ['--experimental-transform-types', resolve('scripts/hetu.mjs')];
  const start = () => {
    const app = spawn(process.execPath, [...args, '--desktop'], { env, timeout: 40000 });
    const closed = once(app, 'close');
    const output = createInterface({ input: app.stdout })[Symbol.asyncIterator]();
    return { app, closed, output };
  };
  let s = start();
  try {
    const url = (await s.output.next()).value;
    const post = async (address: string, action: string, options: object = {}, status = 200) => {
      const u = new URL(address);
      const res = await fetch(u.origin + '/panel', {
        method: 'POST',
        headers: { origin: u.origin, authorization: 'Bearer ' + u.hash.slice(1) },
        body: JSON.stringify({ action, ...options }),
      });
      if (res.status !== status) throw Error(action + ' ' + (await res.text()));
      return res.json() as Promise<any>;
    };
    const { spawnSync } = await import('node:child_process');
    for (const flags of [args, args.slice(1)]) {
      const offer = spawnSync(process.execPath, [...flags, '--offer-workspace'], { cwd: first, env, encoding: 'utf8' });
      expect(offer.status).toBe(0);
      expect(offer.stdout).toContain('已发送工作目录');
      expect(offer.stderr).not.toContain('ExperimentalWarning');
    }
    const initial = await post(url, 'status');
    expect(initial.desktop.offers).toHaveLength(1);
    const request = initial.desktop.offers[0].id;
    expect(initial.links).toHaveLength(0);
    await post(url, 'workspace', { folder: second, id: request }, 409);
    const a = (await post(url, 'workspace', { folder: first, id: request })).url;
    await post(url, 'workspace', { folder: first, id: request }, 409);
    const current = await post(a, 'status');
    expect(current.desktop.current.title).toBe('示例 项目');
    expect(readdirSync(first)).toEqual(['.hetu']);
    const files = readdirSync(join(first,'.hetu'));
    expect(files).toEqual(expect.arrayContaining(['.gitignore','memory.sqlite','blobs','workspace.id']));
    expect(files.some(f=>/pem|key|binding|AgentMemory|project.json|env.json/.test(f))).toBe(false);
    const link = await post(a, 'enroll', { client: 'mcp' });
    expect(Object.keys(link.config.mcpServers)).toHaveLength(1);
    const agent = Object.keys(link.config.mcpServers)[0];
    expect((await post(a, 'resumeMcp', { agent })).config).toEqual(link.config);
    const state = await post(a, 'status');
    expect(state.links).toHaveLength(1);
    expect(JSON.stringify(state)).not.toContain(link.config.mcpServers[agent].args.at(-1));
    const b = (await post(a, 'workspace', { folder: second })).url;
    const other = await post(b, 'status');
    expect(other.project).not.toBe(current.project);
    expect(other.links).toHaveLength(0);
    await post(b, 'resumeMcp', { agent }, 409);
    await post(a, 'disconnect', { agent, name: state.links[0].name });
    await post(a, 'resumeMcp', { agent }, 409);
    expect((await post(b, 'workspace', { folder: first })).url).toBe(a);
    await post(a, 'workspace', { folder: join(home, '.hetu') }, 409);
    const failure = await post(a, 'status', { logs: true });
    expect(
      failure.logs.some((x: any) => x.code === 'OVERLAP' && x.event === 'panel.workspace'),
    ).toBe(true);
    const saved = await post(a, 'savePersonal', { folder: second, confirm: '仅限本人' });
    const { writeFileSync } = await import('node:fs');
    const wrong = join(home, 'wrong.key');
    writeFileSync(wrong, Buffer.alloc(32));
    expect(
      (await post(a, 'restorePersonal', { ...saved, confirm: '仅限本人', keyPath: wrong }, 409))
        .error,
    ).toBe('INVALID_BACKUP');
    const restored = await post(a, 'restorePersonal', { ...saved, confirm: '仅限本人' });
    expect(restored.target).not.toBe(current.root);
    expect(readdirSync(restored.target).every((f) => !f.startsWith('binding-'))).toBe(true);
    const folder = join(home,'legacy');
    mkdirSync(folder);
    await post(url,'bind',{folder});
    await post(url,'moveMemory',{confirm:'no'},409);
    const moved = await post(url,'moveMemory',{confirm:'迁移到工作区'});
    const migrated = await post(moved.url,'status');
    expect(migrated.dataRoot).toBe(join(folder,'.hetu'));
    expect(migrated.root).toBe(initial.root);
    expect(migrated.privateLocation).toBe(initial.privateLocation);
    expect((await post(moved.url,'workspace',{folder:first})).url).toBe(a);
    // A browser may establish a TCP connection without sending HTTP headers.
    const origins = [a,b,moved.url].map(address => new URL(address));
    const idle = origins.map(u => createConnection(Number(u.port), '127.0.0.1'));
    const errors: string[] = [];
    const disconnected = idle.map(socket => new Promise<void>(done => {
      socket.on('error', (error: NodeJS.ErrnoException) => errors.push(error.code ?? 'unknown'));
      socket.once('close', () => done());
    }));
    try {
      await Promise.all(idle.map(socket => once(socket, 'connect')));
      idle[1].write('GET / HTTP/1.1\r\n');
      const startStop = performance.now();
      s.app.stdin.end();
      expect(await s.closed).toEqual([0, null]);
      await Promise.all(disconnected);
      // An unconsumed partial header can produce a reset instead of EOF on close.
      expect(errors.filter(code => code !== 'ECONNRESET')).toEqual([]);
      expect(performance.now()-startStop).toBeLessThan(3000);
      for (const u of origins) await expect(fetch(u.origin, { signal: AbortSignal.timeout(1500) })).rejects.toThrow();
    } finally {
      idle.forEach(socket => socket.destroy());
    }
    s = start();
    expect((await post((await s.output.next()).value, 'status')).project).toBe(current.project);
  } finally {
    s.app.stdin.end();
    await s.closed;
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
}, 60000);
