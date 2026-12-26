import { createHash } from 'node:crypto';
import { it, expect } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  chmodSync,
  statSync,
  existsSync,
  realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
  openLocalProject,
  defaultProjectSettings,
  writeJson,
} from '../../src/host/local-project.ts';
import { relocate } from '../../src/host/relocate.ts';
import { DatabaseSync } from '../../src/storage/sqlite.ts';
import { BlobStore, ownerKeyFor, sha256 } from '../../src/storage/blob-store.ts';
import { commitReservation, takeoverReservation } from '../../src/storage/reservation.ts';

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hetu-legacy-')));
  const root = join(base, 'control'),
    folder = join(base, 'work'),
    dest = join(folder, '.hetu');
  mkdirSync(folder);
  const { dashboardEnv } = openLocalProject(root, defaultProjectSettings);
  writeJson(join(root, 'worktree.json'), { folder });
  return { base, root, folder, dest, dbPath: dashboardEnv.HETU_DB };
}
it('repairs old permissions, refuses occupied and conflicting paths, checks blobs and recovers the committed switch', () => {
  const { base, root, folder, dest, dbPath } = setup();
  const db = new DatabaseSync(dbPath);
  try {
    writeFileSync(join(root, '.permissions-v2'), 'ok');
    const keys = join(root, 'transfer-keys');
    mkdirSync(keys);
    const secret = join(keys, 'test.key');
    writeFileSync(secret, 'test fixture', { mode: 0o644 });
    if (process.platform !== 'win32') chmodSync(dbPath, 0o644);
    openLocalProject(root);
    if (process.platform !== 'win32') {
      expect(statSync(dbPath).mode & 0o777).toBe(0o600);
      expect(statSync(secret).mode & 0o777).toBe(0o600);
    } else
      expect(
        execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            '[IO.File]::GetAccessControl($env:CHECK_DB).AreAccessRulesProtected -and [IO.File]::GetAccessControl($env:CHECK_KEY).AreAccessRulesProtected',
          ],
          { env: { ...process.env, CHECK_DB: dbPath, CHECK_KEY: secret }, encoding: 'utf8' },
        ).trim(),
      ).toBe('True');
    expect(() => relocate(root, () => true)).toThrow('MOVE_BUSY');
    db.exec('BEGIN IMMEDIATE');
    expect(() => relocate(root, () => false)).toThrow('MOVE_BUSY');
    db.exec('ROLLBACK');
    mkdirSync(dest);
    expect(() => relocate(root, () => false)).toThrow('WORKSPACE_CONFLICT');
    rmSync(dest, { recursive: true });
    const hash = sha256('verified'),
      ref = BlobStore.mainRefFor('personal', hash);
    db.prepare(
      "INSERT INTO blob_objects(owner_key,blob_ref,kind,state,content_hash,gen) VALUES(?,?,'main','ACTIVE',?,0)",
    ).run(ownerKeyFor('personal'), ref, hash);
    expect(() => relocate(root, () => false)).toThrow('VERIFY_FAILED');
    expect(existsSync(dest)).toBe(false);
    const src = join(root, 'blobs', ref);
    mkdirSync(join(src, '..'), { recursive: true });
    writeFileSync(src, 'verified');
    relocate(root, () => false);
    expect(readFileSync(join(dest, 'blobs', ref), 'utf8')).toBe('verified');
    expect(() => db.exec('DELETE FROM agent_state')).toThrow('HANDOFF_READ_ONLY');
    const pointer = join(root, 'worktree.json');
    writeFileSync(join(root, 'relocation.pending.json'), readFileSync(pointer));
    writeJson(pointer, { folder });
    expect(openLocalProject(root).agentEnv.HETU_DB).toBe(join(dest, 'memory.sqlite'));
    writeFileSync(join(dest, 'workspace.id'), 'different');
    expect(() => openLocalProject(root)).toThrow('WORKSPACE_CONFLICT');
  } finally {
    db.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  }
}, 60000);

it('rejects live takeover then fences a killed writer immediately without waiting for lease expiry', async () => {
  const { base, dbPath } = setup();
  const db = new DatabaseSync(dbPath);
  const identity = {
    owner_key: ownerKeyFor('personal'),
    blob_ref: BlobStore.mainRefFor('personal', sha256('data')),
    kind: 'main' as const,
    content_hash: sha256('data'),
  };
  const proc = spawn(
    process.execPath,
    [
      '--experimental-transform-types',
      '--input-type=module',
      '-e',
      [
        "import {DatabaseSync} from './src/storage/sqlite.ts';",
        "import {reserveGeneration} from './src/storage/reservation.ts';",
        "const db=new DatabaseSync(process.argv[1]);db.exec('BEGIN IMMEDIATE');",
        "const r=reserveGeneration(db,JSON.parse(process.argv[2]));db.exec('COMMIT');",
        'console.log(JSON.stringify(r));setInterval(()=>{},1000);',
      ].join('\n'),
      dbPath,
      JSON.stringify(identity),
    ],
    { timeout: 20000 },
  );
  const ended = once(proc, 'exit');
  try {
    const [chunk] = await once(proc.stdout, 'data');
    const old = JSON.parse(chunk.toString());
    const args = {
      ...identity,
      expectedGen: 0,
      oldToken: old.reserveToken,
      oldReserveAt: old.reserveAt,
    };
    db.exec('BEGIN IMMEDIATE');
    expect(takeoverReservation(db, args).ok).toBe(false);
    db.exec('ROLLBACK');
    proc.kill('SIGKILL');
    await ended;
    db.exec('BEGIN IMMEDIATE');
    expect(takeoverReservation(db, args)).toMatchObject({ ok: true, newGen: 1 });
    expect(
      commitReservation(db, {
        ...identity,
        gen: 0,
        reserveToken: old.reserveToken,
        reserveAt: old.reserveAt,
        contentHash: identity.content_hash,
      }).ok,
    ).toBe(false);
    db.exec('COMMIT');
  } finally {
    if (proc.exitCode === null && !proc.killed) proc.kill();
    await ended;
    db.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  }
}, 30000);

it('refuses a replaced private host key and verifies an old store only against an independent backup', () => {
  const { base, root } = setup();
  const env = { ...process.env, HOME: base, USERPROFILE: base };
  const script =
    "import {privateHost} from './src/host/vault.ts';console.log(privateHost(process.argv[1],process.argv[2]).HETU_PRIVATE_KEY_FILE)";
  const open = (copy?: string) =>
    execFileSync(
      process.execPath,
      [
        '--experimental-transform-types',
        '--input-type=module',
        '-e',
        script,
        root,
        ...(copy ? [copy] : []),
      ],
      { env, encoding: 'utf8', stdio: 'pipe' },
    ).trim();
  try {
    const key = open(),
      original = readFileSync(key);
    writeFileSync(key, Buffer.alloc(32));
    expect(() => open()).toThrow();
    writeFileSync(key, original);
    expect(open()).toBe(key);
    const id = createHash('sha256')
      .update(realpathSync(root))
      .update(readFileSync(join(root, 'public.pem')))
      .digest('hex');
    const install = join(base, '.hetu', 'private', id);
    mkdirSync(join(install, 'AgentMemory'), { recursive: true });
    writeFileSync(join(install, 'host.key'), original);
    writeFileSync(join(install, 'AgentMemory', 'prior.sqlite'), 'test');
    rmSync(join(root, 'vault-id'));
    expect(() => open()).toThrow();
    expect(() => open(join(install, 'host.key'))).toThrow();
    const backup = join(base, 'prior.key');
    writeFileSync(backup, original);
    expect(open(backup)).toBe(join(install, 'host.key'));
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  }
}, 60000);
