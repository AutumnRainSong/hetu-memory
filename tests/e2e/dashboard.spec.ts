import { it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
it('demo dashboard binds loopback, protects snapshots and deduplicates task creation', async () => {
  const child = spawn(
    process.execPath,
    ['--experimental-transform-types', 'scripts/hetu.mjs', '--demo'],
    {
      timeout: 20000,
    },
  );
  const done = once(child, 'close');
  try {
    const [line] = await Promise.race([
      once(child.stdout, 'data'),
      done.then(() => {
        throw Error('DEMO_FAILED');
      }),
    ]);
    const url = new URL(line.toString().trim());
    expect(url.hostname).toBe('127.0.0.1');
    const call = (path: string, input: unknown, origin = url.origin, token = url.hash.slice(1)) =>
      fetch(url.origin + path, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, origin },
        body: JSON.stringify(input),
      });
    expect((await call('/snapshot', { query: '' }, url.origin, 'bad')).status).toBe(403);
    expect((await call('/snapshot', { query: '' }, 'http://invalid.example')).status).toBe(403);
    const read = async () =>
      (await (await call('/snapshot', { query: '跨会话' })).json()) as {
        tasks: unknown[];
        memories: { id: string }[];
      };
    const first = await read();
    expect(first.tasks).toHaveLength(6);
    expect(first.memories).toHaveLength(1);
    const body = { request: randomUUID(), goal: first.memories[0].id };
    expect((await call('/create', body)).status).toBe(200);
    expect((await call('/create', body)).status).toBe(200);
    expect((await read()).tasks).toHaveLength(7);
  } finally {
    child.kill();
    await done;
  }
}, 25000);
