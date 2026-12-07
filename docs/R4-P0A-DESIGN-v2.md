/**
 * P0-A 修订设计（v2）—— generation-specific 物理路径 + 执行权约束
 *
 * 上一轮（v1）缺陷（复审指出，成立）：
 *   v1 用 `blob_objects.state='ACTIVE'` gate + 随后 `rename(canonical→tombstone)`，两者是
 *   **独立操作**。旧 Worker A 通过 gate 后暂停 → B 接管删除旧文件 → 新 generation 用同 hash
 *   重建 canonical（对象复活 ACTIVE）→ A 恢复，仍会把**新 canonical** rename 到自己的 tombstone
 *   并 unlink，造成新文件丢失。gate 无法消除「检查与 rename 之间」的窗口。
 *
 * v2 目标：让 cleanup task 从创建起就绑定一个**不可复用的 generation-specific 物理路径**，
 *   使「删除目标」与「任何未来 generation 的 canonical 路径」在**命名层面就永不重叠**。
 *   这样不需要 gate，也不存在「检查后暂停」的窗口 —— A 的删除目标在任务创建时就固定了，
 *   且该路径永不会被任何新 generation 复用。
 *
 * === 方案：内容寻址 canonical + 世代编号 gen（写入即新世代）===
 *
 * 1) schema：`blob_objects` 增加 `gen INTEGER NOT NULL DEFAULT 0`（世代号）。
 *    `blob_refs` 增加 `gen`（引用所属世代），UNIQUE 扩展为 (owner_key, blob_ref, revision_id, kind, gen)。
 *
 * 2) 物理路径（写入时追加 gen）：
 *      canonical(gen=0):  workspaces/<ok>/blobs/<2hex>/<hex>          （兼容既有，不变）
 *      canonical(gen>0):  workspaces/<ok>/blobs/<2hex>/<hex>.g<gen>    （新世代专用，永不复用）
 *    删除目标（按任务绑定的 gen）：
 *      tomb(gen) 就是**该 gen 的 canonical 路径本身** —— 不需要额外 `.del-*`。
 *      因为 gen 一旦被 cleanup 认领就**不再被任何新写入复用**：
 *        · 新写入只能产生 gen' > gen（`nextGen()` 单调递增，见 4）；
 *        · 因此删除 gen 的 canonical 在物理上永远不会是"新 generation 的文件"。
 *
 *    这一点的关键：**不需要 rename，也就不存在 gate→rename 的窗口**。删除目标从任务创建起
 *    就是 `gen` 路径，而 `gen` 路径在 schema 上被保证不会重新成为 ACTIVE 的 canonical。
 *
 * 3) cleanup task 绑定 gen：`blob_cleanup_tasks` 增加 `gen`。`claimForDeletion` 把
 *    (owner, ref, gen) 置 DELETING 并入队，任务行记录该 gen。Worker 删除时**只删自己任务的 gen 路径**。
 *
 * 4) 世代不复用（核心不变量）：
 *    `registerBlobRef` 对 (owner,ref) 做 UPSERT 时：
 *      · 若对象 ACTIVE（当前 gen 存在且有效）→ 复用当前 gen（不新建文件，命中既有 canonical）；
 *      · 若对象 DELETED → **gen = gen + 1**（新世代，写入新路径 .g<gen>），绝不复用已删 gen 的路径；
 *      · 若对象 DELETING → BLOB_BUSY（拒绝）。
 *    Provider.put 写文件时按「登记返回的 gen」决定写入路径。
 *
 * 5) 执行权约束（陈旧 Worker 不得覆盖他人任务状态）：
 *    所有状态推进 UPDATE 必须带 `AND claim_token = :myToken` 且以 `changes===1` 为唯一成功判据；
 *    changes===0 → 该任务已被接管，本 worker 静默放弃（不删文件、不改状态）。
 *    现有实现已对 done/failed 带了 claim_token；本轮补齐 isolate 前不需 gate（因 gen 路径已隔离）。
 *
 * === 为什么能证明安全（跨进程 / 租约过期 / 重建） ===
 * 设 Worker A 认领任务 T，绑定 gen=gA。tomb 路径 P_A = canonicalPath(gen=gA)。
 *  - 任何新 generation 的写入只会产生 gen ≥ gA+1（因为 gA 已被置 DELETING，registerBlobRef 拒绝
 *    复用；若已被置 DELETED，则只能 gen+1）。因此 P_A 永不再被写为 canonical。
 *  - A 无论何时恢复、是否失去 claim，它 unlink 的都只能是 P_A（或已不存在 → 幂等 absent）。
 *  - 因此「A 删除新 generation 文件」在协议下**不可能发生**（P_A ≠ P_new 恒成立）。
 *  - A 的状态推进带 claim_token → changes===0 即放弃，绝不覆盖 B 的状态。
 *
 * === 替代方案及不足 ===
 *  | 方案 | 不足 |
 *  |---|---|
 *  | v1 tombstone + ACTIVE gate | gate 与 rename 之间仍有 TOCTOU 窗口（本轮复审已证伪） |
 *  | unlink 前 token 检查 | 先读后删，检查后仍可暂停 |
 *  | 文件级 flock / 排它锁 | Windows 跨进程锁语义不一；锁获取/释放自身有竞态；需侵入正常写入 |
 *  | 每次写全新随机路径（无 gen 概念） | 直接破坏「同 owner 同 hash 去重」契约；需全量迁移与引用重写 |
 *  | **gen 世代路径（本方案）** | 需 schema 迁移 006 + 迁移期 gen=0 兼容；旧 blob_objects 需回填 gen=0 |
 *
 * === 迁移兼容（006）===
 *  - `ALTER TABLE blob_objects ADD COLUMN gen INTEGER NOT NULL DEFAULT 0`
 *  - `ALTER TABLE blob_refs ADD COLUMN gen INTEGER NOT NULL DEFAULT 0`
 *  - `ALTER TABLE blob_cleanup_tasks ADD COLUMN gen INTEGER NOT NULL DEFAULT 0`
 *  - 既有数据 gen=0，路径不变（canonical gen=0 无后缀）→ 向后兼容
 *  - 保留 v1 的 `.del-*` tombstone 能力（`isolateForDelete/unlinkTombstone`），但**不再用于清理主路径**；
 *    仅供 P3 tombstone GC 使用或保持 API 兼容（可在后续阶段移除）
 *
 * === 本轮交付范围 ===
 *  - 设计：本文件
 *  - 代码：migration 006、blob-store gen 路径、blob-lifecycle claim/cleanup 绑定 gen、
 *          provider 写入按 gen、registerBlobRef 世代语义
 *  - 测试：**真实异步 Worker A**（真实启动 runCleanup 并用 gate 卡在 unlink 前）+
 *          B 独立连接接管 + 新 generation 经 registerBlobRef 登记 ACTIVE + 释放 A
 *  - 边界：不进入 P3/P4/P5，不合并 main，不启动 M1-C
 */

export const designVersion = 2;
