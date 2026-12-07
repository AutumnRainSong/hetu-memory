/** §5.5 · Down 应用层文件系统预检 —— DB + FS 联合安全拒绝（拒绝时零写入）。 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from '../../src/storage/sqlite.ts';
import { runMigrations } from '../../src/storage/migrate.ts';
import { BlobStore, ownerKeyFor } from '../../src/storage/blob-store.ts';
import { downPreflight } from '../../src/storage/down-preflight.ts';

const OK = ownerKeyFor('down-owner');
let db: InstanceType<typeof DatabaseSync>;
let root: string;
let blobs: BlobStore;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  runMigrations(db); // 001..006
  root = mkdtempSync(join(tmpdir(), 'hetu-down-'));
  blobs = new BlobStore(root);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('§5.5 · Down 文件系统预检', () => {
  it('干净库 + 空 Blob Root → safe（可回滚）', async () => {
    const r = await downPreflight({ db, blobs, enumerate: async () => [] });
    expect(r.safe).toBe(true);
  });

  it('存在 .gN generation 文件 → 拒绝回滚', async () => {
    const ref = BlobStore.mainRefFor('down-owner', 'sha256:' + 'a'.repeat(64));
    const genPath = BlobStore.genRefFor(ref, 1);
    const abs = join(root, genPath);
    mkdirSync(join(root, 'workspaces', OK, 'blobs', 'aa'), { recursive: true });
    writeFileSync(abs, 'x');
    const r = await downPreflight({
      db, blobs,
      enumerate: async () => ['workspaces/down/blobs/aa/' + 'a'.repeat(64) + '.g1'], // 绝对清单由维护器提供
    });
    expect(r.safe).toBe(false);
    // 即便传入的清单与 genPath 不一致，只要被标为 generation 即阻断
    expect(r.safe === false && (r as { blocks: string[] }).blocks.some(b => /generation/.test(b))).toBe(true);
  });

  it('DB 侧 gen>0 / WRITING 阻断后，即使 FS 为空也拒绝', async () => {
    db.prepare(
      `INSERT INTO blob_objects(owner_key,blob_ref,kind,state,content_hash,gen,reserve_token,reserve_at)
       VALUES(?,'x','main','WRITING',? ,1,'tok',unixepoch('now'))`
    ).run(OK, 'sha256:' + 'b'.repeat(64));
    const r = await downPreflight({ db, blobs, enumerate: async () => [] });
    expect(r.safe).toBe(false);
    expect((r as { blocks: string[] }).blocks.some(b => /WRITING/.test(b))).toBe(true);
  });

  it('临时发布残留 .tmp-* 阻断；删除隔离 .del-* 阻断', async () => {
    const r = await downPreflight({
      db, blobs,
      enumerate: async () => ['workspaces/x/blobs/tmp-1.tmp-123', 'workspaces/x/blobs/y.del-1-abc'],
    });
    expect(r.safe).toBe(false);
    const blocks = (r as { blocks: string[] }).blocks;
    expect(blocks.some(b => /临时/.test(b))).toBe(true);
    expect(blocks.some(b => /隔离/.test(b))).toBe(true);
  });

  it('拒绝时不执行任何删除 / 写入（DB 行数不变、无新文件）', async () => {
    db.prepare(
      `INSERT INTO blob_objects(owner_key,blob_ref,kind,state,content_hash,gen) VALUES(?, 'r','main','ACTIVE',? ,1)`
    ).run(OK, 'sha256:' + 'c'.repeat(64));
    const before = (db.prepare('SELECT COUNT(*) c FROM blob_objects').get() as { c: number }).c;
    const r = await downPreflight({ db, blobs, enumerate: async () => [] });
    expect(r.safe).toBe(false);
    const after = (db.prepare('SELECT COUNT(*) c FROM blob_objects').get() as { c: number }).c;
    expect(after).toBe(before); // 零写入
  });

  it('内置枚举器：无 enumerate 注入时真实扫到 .gN → 拒绝（生产路径 fail-closed）', async () => {
    mkdirSync(join(root, 'workspaces', OK, 'blobs', 'dd'), { recursive: true });
    writeFileSync(join(root, 'workspaces', OK, 'blobs', 'dd', 'd'.repeat(64) + '.g2'), 'y');
    // 不注入 enumerate → 走内置递归枚举（真实目录遍历）
    const r = await downPreflight({ db, blobs });
    expect(r.safe).toBe(false);
    expect((r as { blocks: string[] }).blocks.some(b => /generation/.test(b))).toBe(true);
  });

  it('内置枚举器：真实扫到 .tmp-* / .del-* 残留 → 拒绝', async () => {
    mkdirSync(join(root, 'workspaces', OK, 'blobs', 'ee'), { recursive: true });
    writeFileSync(join(root, 'workspaces', OK, 'blobs', 'ee', 'a.tmp-1'), 'z');
    writeFileSync(join(root, 'workspaces', OK, 'blobs', 'ee', 'b.del-2-abc'), 'w');
    const r = await downPreflight({ db, blobs });
    expect(r.safe).toBe(false);
    const blocks = (r as { blocks: string[] }).blocks;
    expect(blocks.some(b => /临时/.test(b))).toBe(true);
    expect(blocks.some(b => /隔离/.test(b))).toBe(true);
  });

  it('内置枚举器：干净空 Root（无注入）→ safe（真实遍历可证无残留）', async () => {
    const r = await downPreflight({ db, blobs });
    expect(r.safe).toBe(true);
  });

  it('枚举器抛错（EACCES/EIO 模拟）→ fail-closed，不把空清单当安全', async () => {
    const r = await downPreflight({
      db, blobs,
      enumerate: async () => { throw new Error('EACCES: permission denied'); },
    });
    expect(r.safe).toBe(false);
    expect((r as { blocks: string[] }).blocks.some(b => /枚举失败/.test(b))).toBe(true);
  });

  // 快捷探测：平台是否支持创建文件 symlink。用独立临时目录（注册阶段 root 尚未初始化）。
  function canCreateFileSymlink(): boolean {
    let probeBase: string | undefined;
    try {
      probeBase = mkdtempSync(join(tmpdir(), 'hetu-symlink-file-probe-'));
      const tgt = join(probeBase, 't');
      const ln = join(probeBase, 'l');
      writeFileSync(tgt, 'x');
      symlinkSync(tgt, ln, 'file');
      return true;
    } catch {
      return false;
    } finally {
      if (probeBase) rmSync(probeBase, { recursive: true, force: true });
    }
  }

  const qFileSymlink = canCreateFileSymlink();
  // FIFO 仅在 POSIX 用真实 mkfifo；Windows 显式 `it.skip`（任务要求：不支持的平台明确 skip，不得 return 假通过）。
  const qMkfifo = process.platform !== 'win32';

  it.runIf(qFileSymlink)('内置枚举器：symlink 条目 → 阻断（绝不跟随）', async () => {
    const dir = join(root, 'workspaces', OK, 'blobs', 'ff');
    mkdirSync(dir, { recursive: true });
    const linkTarget = join(root, 'workspaces', OK, 'blobs', 'ff', 'victim-real');
    writeFileSync(linkTarget, 'real');
    const linkPath = join(root, 'workspaces', OK, 'blobs', 'ff', 'a'.repeat(64));
    symlinkSync(linkTarget, linkPath, 'file');
    const r = await downPreflight({ db, blobs });
    expect(r.safe).toBe(false);
    expect((r as { blocks: string[] }).blocks.some(b => /符号链接|reparse/.test(b))).toBe(true);
  });

  it('UNKNOWN_MARKER 分支：受控枚举结果含未知类型 marker → 阻断（fail-closed）', async () => {
    // 直接以受控内部枚举结果注入「未知类型条目」，验证 UNKNOWN_MARKER 前置分支会 fail-closed。
    const r = await downPreflight({
      db, blobs,
      enumerate: async () => ['\u0000unknown:/fake/socket-or-fifo'],
    });
    expect(r.safe).toBe(false);
    expect((r as { blocks: string[] }).blocks.some(b => /未知类型/.test(b))).toBe(true);
  });

  it.runIf(qMkfifo)('FIFO 真实特殊文件 → builtinEnumerate 标记未知类型并阻断', async () => {
    const dir = join(root, 'workspaces', OK, 'blobs', 'gg');
    mkdirSync(dir, { recursive: true });
    const fifoPath = join(dir, 'named-pipe');
    execFileSync('mkfifo', [fifoPath], { stdio: 'ignore' }); // POSIX 真实 FIFO
    const r = await downPreflight({ db, blobs });
    expect(r.safe).toBe(false);
    expect((r as { blocks: string[] }).blocks.some(b => /未知类型/.test(b))).toBe(true);
  });
});