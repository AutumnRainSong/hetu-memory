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
    // The content-addressed layout can cross MAX_PATH even for a short project name.
    const deep = join(root, 'blobs', '深层路径', 'a'.repeat(96), 'b'.repeat(96), 'c'.repeat(64));
    mkdirSync(join(deep, '..'), { recursive: true });
    writeFileSync(deep, 'attachment');
    expect(deep.length).toBeGreaterThan(260);
    const keys = join(root, 'transfer-keys');
    mkdirSync(keys);
    const secret = join(keys, 'test.key');
    writeFileSync(secret, 'test fixture', { mode: 0o644 });
    if (process.platform !== 'win32') chmodSync(dbPath, 0o644);
    else {
      db.exec('PRAGMA journal_mode=WAL;UPDATE agent_state SET disabled=disabled');
      for (const file of [root, dbPath + '-wal', dbPath + '-shm']) {
        expect(existsSync(file)).toBe(true);
        execFileSync('icacls.exe', [
          file,
          '/grant',
          file === root ? '*S-1-5-32-545:(OI)(CI)RX' : '*S-1-5-32-545:RX',
          '/Q',
        ]);
      }
    }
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
            '$paths=@($env:CHECK_DB,$env:CHECK_KEY,($env:CHECK_DB+"-wal"),($env:CHECK_DB+"-shm"),[IO.Path]::GetDirectoryName($env:CHECK_DB)); foreach($p in $paths){ $acl=if([IO.Directory]::Exists($p)){[IO.Directory]::GetAccessControl($p)}else{[IO.File]::GetAccessControl($p)}; if(!$acl.AreAccessRulesProtected){throw "inherited ACL"}; foreach($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){if($rule.IdentityReference.Value -eq "S-1-5-32-545"){throw "unexpected ACL"}} }; $true',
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

import { vi } from 'vitest';
import { openHost } from '../../src/host/runtime.ts';
import { legacyReview } from '../../src/host/legacy-review.ts';
import { sessionCommand } from '../../src/storage/persist.ts';
import { readdirSync } from 'node:fs';

it.each(['hetu-dashboard','hetu-stdio'] as const)('renews only a live local %s session without changing privileges', (audience) => {
  const { base, root } = setup();
  try {
    const project = openLocalProject(root);
    const env = audience === 'hetu-dashboard' ? project.dashboardEnv : project.agentEnv;
    for (const [name,value] of Object.entries(env)) vi.stubEnv(name,value);
    vi.stubEnv('HETU_LOCAL_MCP','1');
    vi.stubEnv('HETU_LOCAL_RENEW',undefined);
    const external = openHost(audience);
    vi.stubEnv('HETU_LOCAL_RENEW','1');
    const local = openHost(audience);
    const now = vi.spyOn(Date,'now');
    try {
      const grant = local.principal();
      now.mockReturnValue((grant.exp+1)*1000);
      expect(() => external.principal()).toThrow('denied');
      expect(() => openHost(audience)).toThrow('invalid binding');
      const current = local.principal();
      expect(current.exp).toBeGreaterThan(grant.exp);
      expect(current).toEqual({...grant,exp:current.exp});
      now.mockReturnValue(current.exp*1000);
      writeJson(join(root,'project.json'),{...defaultProjectSettings,canWrite:false});
      expect(() => local.principal()).toThrow('denied');
      writeJson(join(root,'project.json'),defaultProjectSettings);
      local.sp.raw.prepare('INSERT INTO token_revocation VALUES(?,1,?)').run(current.jti,current.exp+3600);
      expect(() => local.principal()).toThrow('denied');
      expect(local.currentExpiry()).toBe(current.exp);
    } finally { now.mockRestore(); local.sp.close(); external.sp.close(); }
  } finally {
    vi.unstubAllEnvs();
    rmSync(base,{recursive:true,force:true,maxRetries:5});
  }
});

it('publishes only checked shared records of a mixed legacy library after separate consent', async () => {
  const { base, root, dbPath, dest } = setup();
  try {
    for (const [name, value] of Object.entries(openLocalProject(root).agentEnv))
      vi.stubEnv(name, value);
    const host = openHost('hetu-stdio');
    const db = host.sp.raw;
    try {
      const save = async (text: string) => {
        const cmd = sessionCommand('personal', 'my-project', text);
        cmd.sensitivity = 'normal';
        return (await host.sp.persistMemory(cmd, host.principal)).revisionId;
      };
      await save('工作区共享记录');
      const rev = await save('待确认的旧记录');
      const hidden = await save('只留在旧库的隔离记录');
      db.prepare("UPDATE nodes SET visibility='owner' WHERE revision_id IN (?,?)").run(rev, hidden);
      db.prepare("UPDATE nodes SET agent_id='my-agent' WHERE revision_id=?").run(hidden);
      const review = legacyReview(db, root, 'personal', 'my-project');
      expect(review.count()).toBe(1);
      expect(review.isolated()).toBe(1);
      expect((await review.review('')).revision).toBe(rev);
    } finally {
      host.sp.close();
    }
    expect(() => relocate(root, () => false)).toThrow('PRIVATE_REVIEW');
    expect(existsSync(dest)).toBe(false);
    relocate(root, () => false, true);
    const original = new DatabaseSync(dbPath, { readOnly: true });
    const moved = new DatabaseSync(join(dest, 'memory.sqlite'), { readOnly: true });
    try {
      expect(original.prepare('SELECT count(*) AS n FROM nodes').get()?.n).toBe(3);
      expect(moved.prepare('SELECT visibility FROM nodes').all()).toEqual([
        { visibility: 'project_agents' },
      ]);
      const attachments = readdirSync(join(dest, 'blobs'), {
        recursive: true,
        withFileTypes: true,
      }).filter((f) => f.isFile());
      expect(attachments).toHaveLength(1);
      expect(readFileSync(join(attachments[0].parentPath, attachments[0].name), 'utf8')).toBe(
        '工作区共享记录',
      );
    } finally {
      original.close();
      moved.close();
    }
  } finally {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  }
}, 30000);

it('recovers interrupted first launch only for the default empty space and respects retirement', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hetu-recovery-')));
  try {
    const check = execFileSync(
      process.execPath,
      [
        '--experimental-transform-types',
        '--input-type=module',
        '-e',
        [
          "import {homedir} from 'node:os'; import {join} from 'node:path';",
          "import {rmSync,mkdirSync,readdirSync,existsSync} from 'node:fs'; import assert from 'node:assert/strict';",
          "import {openLocalProject,defaultProjectSettings} from './src/host/local-project.ts';",
          "import {DatabaseSync} from './src/storage/sqlite.ts';",
          'assert.equal(homedir(),process.argv[1]);',
          "const root=join(homedir(),'.hetu','projects','my-project');",
          'const app=openLocalProject(root,defaultProjectSettings);',
          "rmSync(app.agentConfig);rmSync(join(root,'dashboard.env.json'));",
          'const db=new DatabaseSync(app.agentEnv.HETU_DB);',
          "import {migration} from './src/storage/migrations/022_memory_priority.ts';",
          "db.exec('DELETE FROM agent_membership;DELETE FROM agent_state');",
          "migration.down(db);db.exec('DELETE FROM schema_migrations WHERE version=22');",
          "const fake=join(root,'.hetu-before-21-AbC123');mkdirSync(fake);",
          "assert.throws(()=>openLocalProject(root),/身份已停用/);",
          "assert.equal(db.prepare('SELECT max(version) n FROM schema_migrations').get().n,22);",
          "rmSync(fake,{recursive:true});",
          "const backup=readdirSync(root).find(n=>n.startsWith('.hetu-before-21-'));",
          "assert.ok(backup&&existsSync(join(root,backup,'memory.sqlite')));",
          'openLocalProject(root);',
          "assert.equal(db.prepare('SELECT count(*) n FROM agent_membership').get().n,2);",
          "db.exec('UPDATE agent_state SET disabled=1');",
          "assert.throws(()=>openLocalProject(root),/身份已停用/);db.close();console.log('ok');",
        ].join('\n'),
        base,
      ],
      { env: { ...process.env, HOME: base, USERPROFILE: base }, encoding: 'utf8', timeout: 30000 },
    );
    expect(check.trim()).toBe('ok');
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  }
}, 35000);
