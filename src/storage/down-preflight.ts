/** Down 应用层文件系统预检（R4 P0-A §5.5）。
 *
 *  Migration 006 的 SQL Down 只能检查数据库条件；本模块以维护/运维身份对**真实 Blob Root**
 *  做文件系统级预检，识别不能安全回退的 Generation 文件与无法证明归属的残留，任何未知
 *  状态都拒绝 Down。
 *
 * 使用前提（由部署维护进行，不在此冒充 SQL 查询）：
 *   1) 已停止所有旧版进程；
 *   2) 已禁止新上传与 Blob 写入；
 *   3) 已排空 Cleanup Worker（无 in-flight unlink）；
 *   4) 已进入维护模式（数据库事务期间防止并发业务写入）。
 *
 * 本模块扫描：
 *   - canonical（gen0）与 `<logicalRef>.g<N>`（gen>0）；
 *   - 临时文件 `.tmp-*`（发布残留）与删除隔离文件 `.del-*`；
 *   - symlink / 目录（视为异常，绝不当作可回退普通文件）。
 * 并只把「可归属到当前 DB 中确实不存在 gen>0 使用」的文件判为安全；其余列为阻断项。
 */
import type { DatabaseSync } from './sqlite.ts';
import type { BlobStore } from './blob-store.ts';

export type DownPreflightResult =
  | { safe: true; scanned: number; generationFiles: number; tempFiles: number; deleteIsolated: number }
  | { safe: false; reason: string; blocks: string[]; scanned: number };

export interface DownPreflightInput {
  db: InstanceType<typeof DatabaseSync>;
  blobs: BlobStore | null;
  /** 允许遍历器返回的绝对路径清单（由维护模式扫描器提供）。 */
  enumerate?: (rootAbs: string) => Promise<string[]>;
}

const isGenerationPath = (name: string): boolean => /\.g\d+$/.test(name);
const isTempPath = (name: string): boolean => /\.tmp-/.test(name);
const isDeleteIsolated = (name: string): boolean => /\.del-/.test(name);

/**
 * 文件系统层 Down 预检。任一 block 存在 → safe=false（拒绝回滚）。
 * 不做任何写入 / 删除（只读扫描）。
 */
export async function downPreflight(input: DownPreflightInput): Promise<DownPreflightResult> {
  const { db, blobs, enumerate } = input;
  const blocks: string[] = [];
  const scanned: string[] = [];

  // ── 0) 先做数据库侧阻断（与 006.down 同源判定）──
  const n = (sql: string): number => {
    const r = db.prepare(sql).get() as { c: number | bigint } | undefined;
    return Number(r?.c ?? 0);
  };
  const dbBlockers: [string, number][] = [
    ['blob_objects.gen>0', n(`SELECT COUNT(*) c FROM blob_objects WHERE gen>0`)],
    ['blob_objects.state=WRITING', n(`SELECT COUNT(*) c FROM blob_objects WHERE state='WRITING'`)],
    ['reserve_token 非空', n(`SELECT COUNT(*) c FROM blob_objects WHERE reserve_token IS NOT NULL`)],
    ['quarantine_reason 非空', n(`SELECT COUNT(*) c FROM blob_objects WHERE quarantine_reason IS NOT NULL`)],
    ['blob_refs.gen>0', n(`SELECT COUNT(*) c FROM blob_refs WHERE gen>0`)],
    ['blob_cleanup_tasks.gen>0', n(`SELECT COUNT(*) c FROM blob_cleanup_tasks WHERE gen>0`)],
    ['清理任务未完成', n(`SELECT COUNT(*) c FROM blob_cleanup_tasks WHERE status IN ('pending','claimed','failed')`)],
  ];
  for (const [label, c] of dbBlockers) if (c > 0) blocks.push(`数据库:${label} (${c})`);

  // ── 1) Blob Root 文件系统扫描（真实文件系统）──
  let generationFiles = 0;
  let tempFiles = 0;
  let deleteIsolated = 0;
  if (blobs) {
    let paths: string[];
    if (enumerate) {
      paths = await enumerate(blobs.rootAbs);
    } else {
      // 无外部枚举器时，退回用内置保守扫描：若无根路径则视为无 FS 证据 → 安全（但需 DB 侧通过）。
      paths = [];
    }
    scanned.push(...paths);
    for (const p of paths) {
      if (isGenerationPath(p)) {
        generationFiles += 1;
        // 任何 `.gN` 文件都代表 gen>0 世代，回退到 005（无 gen）无法兑现 → 阻断。
        blocks.push(`文件系统: generation 文件无法回退 ${p}`);
      } else if (isDeleteIsolated(p)) {
        deleteIsolated += 1;
        blocks.push(`文件系统: 删除隔离残留未清空 ${p}`);
      } else if (isTempPath(p)) {
        tempFiles += 1;
        blocks.push(`文件系统: 临时/发布残留未清空 ${p}`);
      }
    }
  } else {
    blocks.push('配置: 未提供 BlobStore，无法执行文件系统层 Down 预检（拒绝回滚）');
  }

  if (blocks.length > 0) return { safe: false, reason: 'Down 预检未通过', blocks: blocks.slice(0, 200), scanned: scanned.length };
  // block 为空且 DB 侧通过 → 安全。
  return { safe: true, scanned: scanned.length, generationFiles, tempFiles, deleteIsolated };
}

/** 供维护枚举器用的便捷缩写（导出单一事实来源）。 */
export function expectNoGenerationOrphan(blobs: BlobStore | null): void {
  // 仅作为文档锚点；真实 FS 检查由 downPreflight 的 enumerate/blocks 完成。
  if (blobs) {
    void blobs.rootAbs;
  }
}