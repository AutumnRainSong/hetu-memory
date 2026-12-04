/** Blob 存储：主区 + 归档区，真实文件读写 + Hash 校验 + 路径逃逸防护。
 *
 *  R4-B（P0）BlobStore 安全与工作空间隔离：
 *  - B-1 owner namespace：main/archive 都内容寻址，路径带 sha256 owner-key 摘要（owner_id 绝不原样进路径）
 *  - B-2 目标文件本身是 symlink → write/remove 拒绝，绝不跟随写入/误删
 *  - B-3 父目录 symlink 逐级 lstat + realpath 防护
 *  - B-4 构造时 realpath(root) 落盘为 realRootPath；所有 relative() 判定基于真实路径
 *  - B-5 writeAtomic：临时文件 + rename 原子替换；rename 前再次 secureResolve（缩小 TOCTOU）
 *  - B-6 remove() 仅 ENOENT 幂等；其余（EACCES/EIO/EPERM/…）抛 BlobDeleteError；unlinkIfExists 供清理 worker
 */
import {
  mkdir,
  readFile,
  writeFile,
  unlink,
  realpath,
  access,
  lstat,
  rename,
} from 'node:fs/promises';
import { mkdirSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, normalize } from 'node:path';

const BENIGN_RENAME_CODES = new Set(['EPERM', 'EEXIST']);

export class BlobPathError extends Error {
  readonly code = 'PERMISSION_DENIED';
  constructor(msg: string) {
    super(msg);
    this.name = 'BlobPathError';
  }
}

export class BlobMissingError extends Error {
  readonly code = 'ARCHIVE_MISSING';
  constructor(msg: string) {
    super(msg);
    this.name = 'BlobMissingError';
  }
}

export class BlobHashMismatchError extends Error {
  readonly code = 'ARCHIVE_MISSING';
  constructor(msg: string) {
    super(msg);
    this.name = 'BlobHashMismatchError';
  }
}

/** 删除失败：非 ENOENT 的真实错误（权限 / IO / 占用等）。绝不吞掉。 */
export class BlobDeleteError extends Error {
  readonly code = 'BLOB_DELETE_FAILED' as const;
  constructor(
    readonly ref: string,
    readonly cause: unknown
  ) {
    super(`BLOB_DELETE_FAILED: ${ref}`);
    this.name = 'BlobDeleteError';
  }
}

export const sha256 = (buf: Buffer | string): string =>
  'sha256:' + createHash('sha256').update(buf).digest('hex');

/** B-1 owner 命名空间：owner_id 的稳定摘要（sha256 NFC）[0:32]。
 *  owner_id 绝不原样进路径；同 owner 稳定映射，跨 owner 冲突概率可忽略。 */
export const ownerKeyFor = (ownerId: string): string =>
  createHash('sha256').update(ownerId.normalize('NFC')).digest('hex').slice(0, 32);

/**
 * R4-TOCTOU §B-4 规范化根路径（同步，供构造器快速落盘缓存）。
 *
 * 必须用 `realpathSync.native`（Windows 扩展长名，如 `C:\Users\SongQiuYu\...`）而不是
 *  `realpathSync`（8.3 短名 `C:\Users\SONGQI~1\...`）：父目录漫游用 `fs/promises.realpath`
 *  返回的也是长名。若根存成短名、解析用长名，`contains` 前缀判定会因 `SONGQI~1≠SongQiuYu`
 *  误判逃逸 → 误杀全部文件 I/O。本机复现：`relative(realpathSync(root), promises.realpath(ws))`
 *  以 `..` 开头（D:\河图 审查 §4.2）。Linux 上 `realpathSync.native===realpathSync`，行为不变。
 */
function realpathSyncCanonical(path: string): string {
  const real = realpathSync.native(path).normalize().replace(/\\/g, '/');
  const m = /^([A-Za-z]):/.exec(real);
  return (m ? m[1].toLowerCase() + ':' + real.slice(2) : real) as string;
}

/** async 规范化：`fs/promises.realpath`（解析符号链接）+ 统一的词法规范化（盘符小写）。 */
async function canonicalPath(p: string): Promise<string> {
  const real = await realpath(p);
  const n = real.normalize().replace(/\\/g, '/');
  const m = /^([A-Za-z]):/.exec(n);
  return (m ? m[1].toLowerCase() + ':' + n.slice(2) : n) as string;
}

/** 大小写不敏感前缀包含判定：root 是否严格包含 child（child 在 root 之下，非 root 自身）。 */
function contains(root: string, child: string): boolean {
  // root、child 均已 '/' 归一化、盘符小写。
  const norm = (p: string) => u8(p.normalize().replace(/\\/g, '/'));
  const r = norm(root);
  const c = norm(child);
  if (c.length <= r.length) return false;
  if (!c.startsWith(r)) return false;
  const next = c.charAt(r.length);
  return next === '/'; // 必须是 <root>/<...>
}
/** 统一的"比较用"规范化：盘符小写（Windows 大小写不敏感；Linux 恒等是无害的小写化）。 */
function u8(p: string): string {
  const m = /^([A-Za-z]):/.exec(p);
  return (m ? m[1].toLowerCase() + ':' + p.slice(2) : p) as string;
}

export class BlobStore {
  private readonly realRootPath: string;

  constructor(private readonly root: string) {
    // B-4：root 真实路径。若不存在则先创建，再 realpath 落盘。
    // 所有 relative()/路径判定基于真实路径，避免 root 自身为符号链接导致的逃逸判定失真。
    mkdirSync(root, { recursive: true });
    this.realRootPath = realpathSyncCanonical(root);
  }

  /** B-1 主区引用：workspaces/<owner-key>/blobs/<hash[0:2]>/<hex>（内容寻址，跨 Revision 去重） */
  static mainRefFor(ownerId: string, hash: string): string {
    const hex = String(hash).replace(/^sha256:/, '');
    return `workspaces/${ownerKeyFor(ownerId)}/blobs/${hex.slice(0, 2)}/${hex}`;
  }

  /** B-1 归档引用：workspaces/<owner-key>/archive/<hash[0:2]>/<hex>（统一内容寻址） */
  static archiveRefFor(ownerId: string, hash: string): string {
    const hex = String(hash).replace(/^sha256:/, '');
    return `workspaces/${ownerKeyFor(ownerId)}/archive/${hex.slice(0, 2)}/${hex}`;
  }

  /** genRefFor(logicalRef, gen)：物理路径唯一入口（P0-A §1.1 / 任务书 D）。
   *  gen=0 → 原 canonical 路径（无后缀）；gen>0 → `<logicalRef>.g<gen>`。
   *  gen 单调递增、永不复用；同一 ref 的不同世代物理路径不相交。 */
  static genRefFor(logicalRef: string, gen: number): string {
    const g = Number(gen);
    if (g === 0) return logicalRef;
    if (g < 0 || !Number.isFinite(g)) {
      throw new BlobPathError(`BLOB_GEN_INVALID: 非法世代 ${gen}`);
    }
    return `${logicalRef}.g${g}`;
  }

  /** 实例方法别名：删除/写入某个世代时计算对应物理路径。 */
  genRefFor(logicalRef: string, gen: number): string {
    return BlobStore.genRefFor(logicalRef, gen);
  }

  /** 词法检查：相对引用不得逃逸（不含符号链接解析）。基于 realRootPath 判定。 */
  resolve(ref: string): string {
    if (!ref || isAbsolute(ref)) throw new BlobPathError(`BLOB_PATH_REJECTED: 非法引用 ${ref}`);
    const normalized = normalize(ref).replace(/\\/g, '/');
    if (normalized.startsWith('../') || normalized.includes('/../')) {
      throw new BlobPathError(`BLOB_PATH_REJECTED: 引用包含路径穿越 ${ref}`);
    }
    this.lexicalSafe(ref);
    // realRootPath 是 '/' 归一化的规范根（含盘符小写）；直接按 '/' 拼接，杜绝 join 的盘符语义差异
    const abs = this.realRootPath.replace(/\/$/, '') + '/' + normalized;
    return abs;
  }

  // 词法逃逸前置检查（TOCTOU 第一道闸）：引用归一化后必须以 root 开头，且不能裸穿越。
  //  `..` 片段由上方已拦；此处兜底「非 '/' 归一化根 + 盘符换盘」类逃逸。
  private lexicalSafe(ref: string): void {
    const a = this.canonicalize(this.realRootPath.replace(/\/$/, '') + '/' + ref.replace(/\\/g, '/'));
    const r = this.canonicalize(this.realRootPath);
    if (!(a.length > r.length && a.startsWith(r) && a.charAt(r.length) === '/')) {
      throw new BlobPathError(`BLOB_PATH_REJECTED: 引用逃逸出 Blob 根目录 ${ref}`);
    }
  }

  /** 词法规范化助手：统一反斜杠为 '/' + 盘符小写（供 contains 前缀判定）。 */
  private canonicalize(p: string): string {
    return (p.normalize().replace(/\\/g, '/') as string).replace(
      /^([A-Za-z]):/,
      (_m: string, drive: string) => drive.toLowerCase() + ':'
    );
  }

  /**
   * B-3 安全解析：在任何文件操作前调用。
   * 逐级解析目标路径的每个父目录组件：lstat 存在 + realpath，若其真实目标逃逸出 root 立即拒绝；
   * 用真实路径继续解析，防嵌套符号链接。不依赖"操作后再检查"。
   *
   * R4-TOCTOU §1：构造器缓存根与父目录漫游解析必须用**同一套规范化**（async realpath + 盘符小写）。
   *   绝不再用 `realpathSync`（Windows 短名 ≠ async 长名 → 误判逃逸，见 §B-4 注释）。
   */
  async secureResolve(ref: string): Promise<string> {
    const abs = this.resolve(ref);
    let cursor: string = this.realRootPath;
    const relParts = abs === this.realRootPath
      ? []
      : abs.slice(this.realRootPath.replace(/\/$/, '').length + 1).split('/').filter(Boolean);
    for (const part of relParts.slice(0, -1)) {
      cursor = cursor.replace(/\/$/, '') + '/' + part;
      try {
        await lstat(cursor);
        // 解析符号链接 → 统一 async 规范化（真实目标）
        const real = await canonicalPath(cursor);
        if (!contains(this.realRootPath, real)) {
          throw new BlobPathError(`BLOB_PATH_REJECTED: 目录组件为逃逸符号链接 ${ref} (${cursor})`);
        }
        cursor = real; // 用真实路径继续，防嵌套符号链接
      } catch (e) {
        if (e instanceof BlobPathError) throw e;
        // 目录不存在：继续词法检查（mkdir 会创建）
      }
    }
    return abs;
  }

  /** B-5 原子写：临时文件 + rename 替换。
   *  - tmp 写成功后、rename 前再次 secureResolve（缩小父目录被替换的 TOCTOU 窗口）
   *  - rename 前检查目标：若已存在且为符号链接 → 拒绝（B-2，绝不覆盖外部文件）
   *  - 失败清理 tmp；返回内容 sha256。 */
  async writeAtomic(ref: string, content: Buffer | string): Promise<string> {
    const abs = await this.secureResolve(ref);
    await mkdir(dirname(abs), { recursive: true });
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    const tmp = `${abs}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    try {
      await writeFile(tmp, buf);
      await this.secureResolve(ref); // rename 前再次校验父目录（缩小 TOCTOU）
      try {
        const st = await lstat(abs);
        if (st.isSymbolicLink()) {
          throw new BlobPathError(`BLOB_PATH_REJECTED: 拒绝覆盖符号链接目标 ${ref}`);
        }
      } catch (e: any) {
        if (e instanceof BlobPathError) throw e;
        if (e?.code !== 'ENOENT') throw e; // 其它 lstat 错误 → 不掩盖
      }
      try {
        await rename(tmp, abs); // 原子替换
      } catch (e: any) {
        if (BENIGN_RENAME_CODES.has(e?.code)) {
          // Windows 对已存在目标 rename 可能 EPERM/EEXIST（并发下尤甚）。
          // 我们刚才已确认目标为普通文件/不存在：并发核对是否已被同内容写入，
          // 若是则吞掉（幂等成功），否则真实上报，避免留下半成品。
          const now = await readFile(abs).catch(() => null);
          if (Buffer.isBuffer(now) && sha256(now) === sha256(buf)) {
            await unlink(tmp).catch(() => {});
            return sha256(buf);
          }
          throw new BlobDeleteError(ref, e);
        }
        throw e;
      }
      return sha256(buf);
    } catch (e) {
      await unlink(tmp).catch(() => {});
      throw e;
    }
  }

  /** B-5 兼容别名：write = writeAtomic（保留现有调用方语义） */
  async write(ref: string, content: Buffer | string): Promise<string> {
    return this.writeAtomic(ref, content);
  }

  /** 读取内容；不存在抛 BlobMissingError；读前做符号链接安全解析 */
  async read(ref: string): Promise<Buffer> {
    const abs = await this.secureResolve(ref);
    try {
      return await readFile(abs);
    } catch {
      throw new BlobMissingError(`ARCHIVE_MISSING: 归档文件不存在 ${ref}`);
    }
  }

  /** 读取并校验 Hash */
  async readVerified(ref: string, expectedHash: string): Promise<Buffer> {
    const buf = await this.read(ref);
    const actual = sha256(buf);
    if (actual !== expectedHash) {
      throw new BlobHashMismatchError(
        `ARCHIVE_MISSING: Hash 不匹配 ${ref}（期望 ${expectedHash}，实际 ${actual}）`
      );
    }
    return buf;
  }

  async exists(ref: string): Promise<boolean> {
    try {
      await access(await this.secureResolve(ref));
      return true;
    } catch {
      return false;
    }
  }

  /** B-6 remove()：仅 ENOENT 幂等；目标为 symlink → 拒绝；其余错误一律抛 BlobDeleteError。 */
  async remove(ref: string): Promise<void> {
    const abs = await this.secureResolve(ref);
    try {
      const st = await lstat(abs);
      if (st.isSymbolicLink()) {
        throw new BlobPathError(`BLOB_PATH_REJECTED: 拒绝删除符号链接 ${ref}`);
      }
      await unlink(abs);
    } catch (e: any) {
      if (e?.code === 'ENOENT') return; // 幂等
      if (e instanceof BlobPathError) throw e;
      throw new BlobDeleteError(ref, e); // EACCES/EIO/EPERM 等必须真实上报
    }
  }

  /** B-6 unlinkIfExists：供 A 组清理 worker。
   *  - 不存在 → 'absent'；删除成功 → 'removed'；symlink → 拒绝 BlobPathError；其余 → BlobDeleteError */
  async unlinkIfExists(ref: string): Promise<'removed' | 'absent'> {
    const abs = await this.secureResolve(ref);
    try {
      const st = await lstat(abs);
      if (st.isSymbolicLink()) {
        throw new BlobPathError(`BLOB_PATH_REJECTED: 拒绝删除符号链接 ${ref}`);
      }
      await unlink(abs);
      return 'removed';
    } catch (e: any) {
      if (e?.code === 'ENOENT') return 'absent'; // 幂等
      if (e instanceof BlobPathError) throw e;
      throw new BlobDeleteError(ref, e);
    }
  }
  /**
   * P0-A · isolateForDelete —— 把 canonical 文件原子地改名为「按 claim 隔离」的删除目标。
   *
   * 竞态根因：Blob 路径是**内容寻址**的（同 hash → 同路径）。旧 Worker 若直接 unlink 该
   * canonical 路径，在「任务接管 + 同 hash 重新创建新 generation」后，会误删新文件。
   *
   * 方案：删除目标用**每次 claim 唯一且不可复写**的 tombstone 路径 `ref.del-<seq>-<token>`，
   * 先原子 rename canonical→tombstone，使 canonical 即刻清空（新 generation 只能在 canonical
   * 重建），再只 unlink tombstone —— 旧 Worker 无论何时恢复、是否失去所有权，它的删除目标
   * 都是自己的 `.del-<seq>-<token>`，**物理上不可能触及新 generation 的 canonical 文件**。
   *
   * @returns 'isolated' 本次完成 rename；'absent' canonical 本就不存在（本次未隔离/从未写入）。
   *   若 canonical 为 symlink → 抛 BlobPathError（绝不以 tombstoe 掩盖）。其余错误抛 BlobDeleteError。
   */
  async isolateForDelete(ref: string, seq: number, token: string): Promise<'isolated' | 'absent'> {
    const canonicalAbs = await this.secureResolve(ref);
    const tombRef = `${ref}.del-${seq}-${token}`;
    const tombAbs = await this.secureResolve(tombRef);
    try {
      const st = await lstat(canonicalAbs);
      if (st.isSymbolicLink()) {
        throw new BlobPathError(`BLOB_PATH_REJECTED: 拒绝隔离符号链接目标 ${ref}`);
      }
      await rename(canonicalAbs, tombAbs);
      return 'isolated';
    } catch (e: any) {
      if (e?.code === 'ENOENT') return 'absent'; // 已隔离或从未写入（幂等）
      if (e instanceof BlobPathError) throw e;
      throw new BlobDeleteError(ref, e);
    }
  }

  /** P0-A · unlinkTombstone —— 删除经 isolateForDelete 隔离出的 `.del-<seq>-<token>` 文件。
   *  该路径仅由本次 claim 产生，正常写入永远不会重建它，因此任何迟到 worker 删除它都安全。
   */
  async unlinkTombstone(ref: string, seq: number, token: string): Promise<'removed' | 'absent'> {
    const tombRef = `${ref}.del-${seq}-${token}`;
    const tombAbs = await this.secureResolve(tombRef);
    try {
      await unlink(tombAbs);
      return 'removed';
    } catch (e: any) {
      if (e?.code === 'ENOENT') return 'absent'; // 幂等
      throw new BlobDeleteError(ref, e);
    }
  }

}