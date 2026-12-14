import { expect, it } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from '../../src/storage/sqlite.ts';
import { runMigrations } from '../../src/storage/migrate.ts';
it('stdio MCP: signed grant, restart, revocation, tamper and forged owner', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hetu-stdio-'));
  try {
    const dbPath = join(dir, 'db'),
      root = join(dir, 'files'),
      key = join(dir, 'key.pem');
    mkdirSync(root);
    const db = new DatabaseSync(dbPath);
    runMigrations(db);
    db.exec(
      "INSERT INTO agent_state(agent_id,owner_id) VALUES('a','o');INSERT INTO agent_membership VALUES('a','p')",
    );
    db.close();
    const pair = generateKeyPairSync('ed25519');
    writeFileSync(key, pair.publicKey.export({ type: 'spki', format: 'pem' }));
    const data = Buffer.from(
      JSON.stringify({
        aud: 'hetu-stdio',
        jti: 'j',
        exp: 4102444800,
        authContext: {
          ownerId: 'o',
          agentId: 'a',
          projectIds: ['p'],
          capabilities: ['memory:write'],
          maxSensitivity: 'normal',
          canReadGlobal: false,
        },
      }),
    ).toString('base64url');
    const grant = data + '.' + sign(null, Buffer.from(data), pair.privateKey).toString('base64url');
    const run = (name: string, args: Record<string, string>, value = grant) => {
      const input =
        [
          { method: 'initialize' },
          { method: 'tools/list' },
          { method: 'tools/call', params: { name, arguments: args } },
        ]
          .map((r, id) => JSON.stringify({ ...r, jsonrpc: '2.0', id }))
          .join('\n') + '\n';
      return spawnSync(process.execPath, ['--experimental-transform-types', 'src/host/stdio.ts'], {
        input,
        encoding: 'utf8',
        timeout: 10000,
        env: {
          ...process.env,
          HETU_DB: dbPath,
          HETU_BLOBS: root,
          HETU_PROJECT: 'p',
          HETU_OWNER: 'o',
          HETU_PUBLIC_KEY: key,
          HETU_GRANT: value,
        },
      });
    };
    const initial = run('remember', { text: '跨会话验证 memory' });
    expect(initial.status, initial.stderr).toBe(0);
    const result = (output: string) => JSON.parse(output.trim().split('\n').at(-1)!).result;
    expect(result(initial.stdout).isError).toBe(false);
    expect(result(run('remember', { text: 'forged', owner: 'other' }).stdout).isError).toBe(true);
    expect(result(run('recall', { query: '验证' }).stdout).content[0].text).toContain(
      '跨会话验证 memory',
    );
    expect(run('recall', { query: 'memory' }, 'x' + grant).status).not.toBe(0);
    const reopened = new DatabaseSync(dbPath);
    reopened.exec("INSERT INTO token_revocation VALUES('j',1,4102444800)");
    reopened.close();
    expect(run('recall', { query: 'memory' }).stdout).not.toContain('跨会话验证');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
