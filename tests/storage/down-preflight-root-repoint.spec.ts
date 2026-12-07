/** P0-A-ROOT · Blob Root 扫描路径定点核实。
 *
 *  场景（审查方提出）：用「指向 A 的符号链接 root」构造 BlobStore 后，把 root 重新指向 B。
 *  BlobStore 构造时把 realpath(root)=A 落盘为 realRoot（真实存储根），而 down-preflight
 *  此前用 rootAbs（原始传入路径）做枚举 —— 若 root 被重指到 B，会把 B 当作扫描目标，
 *  而实际存储仍在 A → 可能漏扫 A 中的 `.gN`（fail-open）。
 *
 *  本用例断言**正确**行为：Down 预检必须检查 BlobStore 实际使用的规范化根（A），
 *  而非原始符号链接路径（被重指后指向 B）。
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
  try {
    const probe = join(base, 'probe');
    const probeTgt = join(base, 'probe-tgt');
    mkdirSync(probeTgt);
    symlinkSync(probeTgt, probe, 'junction');
    unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

describe('P0-A-ROOT · Down 预检使用规范化根（realRoot）而非原始 rootAbs', () => {
  it('root 符号链接构造后重指 B，预检仍扫描实际存储 A（发现 .gN 并阻断）', async () => {
    if (!symlinkSupported()) return; // 环境不支持 symlink/junction（Linux CI 覆盖）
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

  it('root 重指后注入枚举也收到规范化根（realRoot=A，而非 rootAbs 原始路径）', async () => {
    if (!symlinkSupported()) return;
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