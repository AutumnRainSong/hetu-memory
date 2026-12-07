/** P0-A-ROOT · Blob Root 扫描路径定点核实。
 *
 *  场景（审查方提出）：用「指向 A 的符号链接 root」构造 BlobStore 后，把 root 重新指向 B。
 *  BlobStore 构造时把 realpath(root)=A 落盘为 realRoot（真实存储根），而 down-preflight
 *  必须用 realRoot（规范化根）扫描，而不是原始 rootAbs —— 否则 root 被重指后会扫到 B、
 *  漏扫 A 中的 `.gN`（fail-open）。
 *
 *  两用例在平台不支持 symlink/junction 时显式 `it.runIf` skip（不 return 假通过）；
 *  Linux CI 会真实执行。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from '../../src/storage/sqlite.ts';
import { runMigrations } from '../../src/storage/migrate.ts';
import { BlobStore, ownerKeyFor } from '../../src/storage/blob-store.ts';
import { downPreflight } from '../../src/storage/down-preflight.ts';

const OK = ownerKeyFor('root-repoint');

let base: string;
let A: string;
let B: string;
let rootLink: string;
let db: InstanceType<typeof DatabaseSync>;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  runMigrations(db); // 001..006，无 DB 侧阻断
  base = mkdtempSync(join(tmpdir(), 'hetu-root-repoint-'));
  A = join(base, 'A');
  B = join(base, 'B');
  rootLink = join(base, 'root');
  mkdirSync(A);
  mkdirSync(B);
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function symlinkSupported(): boolean {
  // 独立临时目录探测（不依赖 beforeEach 尚未初始化的 base），避免测试注册阶段访问未初始化变量。
  let probeBase: string | undefined;
  try {
    probeBase = mkdtempSync(join(tmpdir(), 'hetu-symlink-probe-'));
    const probeTgt = join(probeBase, 'probe-tgt');
    const probe = join(probeBase, 'probe');
    mkdirSync(probeTgt);
    symlinkSync(probeTgt, probe, 'junction');
    unlinkSync(probe);
    return true;
  } catch {
    return false;
  } finally {
    if (probeBase) rmSync(probeBase, { recursive: true, force: true });
  }
}

const qSymlink = symlinkSupported();

describe('P0-A-ROOT · Down 预检使用规范化根（realRoot）而非原始 rootAbs', () => {
  it.runIf(qSymlink)('root 符号链接构造后重指 B，预检仍扫描实际存储 A（发现 .gN 并阻断）', async () => {
    symlinkSync(A, rootLink, 'junction');
    const blobs = new BlobStore(rootLink); // realRoot = canonical A

    // 在「实际存储根 A」写入一个 .gN 世代文件（等价于 blob 写入 A）
    const genFile = join(
      blobs.realRoot,
      'workspaces', OK, 'blobs', 'aa', 'aa'.repeat(32) + '.g1'
    );
    mkdirSync(join(blobs.realRoot, 'workspaces', OK, 'blobs', 'aa'), { recursive: true });
    writeFileSync(genFile, 'gen-content');

    // 将 root 符号链接重指到 B（模拟构造后被替换）
    unlinkSync(rootLink);
    symlinkSync(B, rootLink, 'junction');

    // 无注入枚举 → 走内置枚举；必须扫到「实际存储 A」里的 .gN 并阻断，而非扫 B 判 safe。
    const r = await downPreflight({ db, blobs });
    expect(r.safe).toBe(false);
    expect((r as { blocks: string[] }).blocks.some(b => /generation/.test(b))).toBe(true);
  });

  it.runIf(qSymlink)('root 重指后注入枚举也收到规范化根（realRoot=A，而非 rootAbs 原始路径）', async () => {
    symlinkSync(A, rootLink, 'junction');
    const blobs = new BlobStore(rootLink);
    let receivedRoot = '';
    unlinkSync(rootLink);
    symlinkSync(B, rootLink, 'junction');
    await downPreflight({
      db, blobs,
      enumerate: async (rootArg) => {
        receivedRoot = rootArg;
        return [];
      },
    });
    // 注入枚举器收到的应是规范化根 A（实际存储），而非被重指的原始链接路径
    expect(receivedRoot).toBe(blobs.realRoot);
    expect(receivedRoot).not.toBe(rootLink);
  });
});