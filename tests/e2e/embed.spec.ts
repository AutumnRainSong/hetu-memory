import { it, expect } from 'vitest';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from '../../src/storage/sqlite.ts';
import { runMigrations } from '../../src/storage/migrate.ts';

it('signed embedding process persists projections, stdio fuses vectors and falls back on model failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hetu-embed-'));
  const dbPath = join(dir, 'db'),
    root = join(dir, 'root'),
    key = join(dir, 'key');
  const received: string[] = [];
  let offline = false;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      received.push(JSON.parse(body).input);
      if (offline) {
        res.writeHead(503);
        res.end();
        return;
      }
      res.end(JSON.stringify({ embeddings: [[0.6, 0.8]] }));
    });
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error();
    mkdirSync(root);
    const db = new DatabaseSync(dbPath);
    runMigrations(db);
    db.exec(
      "INSERT INTO agent_state(agent_id,owner_id) VALUES('a','o');INSERT INTO agent_membership VALUES('a','p')",
    );
    db.close();
    const pair = generateKeyPairSync('ed25519');
    writeFileSync(key, pair.publicKey.export({ type: 'spki', format: 'pem' }));
    async function run(
      name: string,
      text: string,
      aud = name === 'worker' ? 'hetu-embed' : 'hetu-stdio',
    ) {
      const data = Buffer.from(
        JSON.stringify({
          aud,
          jti: 'ticket',
          exp: 4102444800,
          authContext: {
            agentId: 'a',
            ownerId: 'o',
            projectIds: ['p'],
            capabilities: ['memory:write'],
            maxSensitivity: 'restricted',
            canReadGlobal: false,
          },
        }),
      ).toString('base64url');
      const worker = name === 'worker';
      const child = spawn(
        process.execPath,
        [
          '--experimental-transform-types',
          ...(worker ? ['src/host/worker.ts', 'embed', '--once'] : ['src/host/stdio.ts']),
        ],
        {
          timeout: 15000,
          env: {
            ...process.env,
            HETU_DB: dbPath,
            HETU_BLOBS: root,
            HETU_OWNER: 'o',
            HETU_PROJECT: 'p',
            HETU_PUBLIC_KEY: key,
            HETU_GRANT:
              data + '.' + sign(null, Buffer.from(data), pair.privateKey).toString('base64url'),
            HETU_EMBED_MODEL: 'fixture',
            HETU_EMBED_REV: 'v1',
            HETU_EMBED_DIM: '2',
            HETU_EMBED_PORT: String((addr as { port: number }).port),
          },
        },
      );
      let out = '';
      child.stdout.on('data', (chunk) => (out += chunk));
      child.stderr.resume();
      const done = once(child, 'close');
      if (!worker)
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize' }) + '\n');
      child.stdin.end(
        worker
          ? ''
          : JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name, arguments: name === 'remember' ? { text } : { query: text } },
            }) + '\n',
      );
      const [code] = await done;
      if (aud === 'hetu-digest') {
        expect(code).toBe(1);
        return '';
      }
      expect(code).toBe(0);
      return out;
    }
    expect(await run('remember', '河图存储')).toContain('"isError":false');
    await run('worker', '', 'hetu-digest');
    expect(received).toEqual([]);
    expect(JSON.parse(await run('worker', '')).processed).toBe(1);
    expect(JSON.parse(await run('worker', '')).processed).toBe(0);
    expect(await run('recall', 'database')).toContain('河图存储');
    expect(received).toEqual(['河图存储', 'database']);
    offline = true;
    expect(await run('recall', '河图')).toContain('河图存储');
    expect(await run('recall', 'database')).not.toContain('河图存储');
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 45000);
