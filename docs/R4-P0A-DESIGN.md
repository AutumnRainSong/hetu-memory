# 河图 HeTu · P0-A 设计说明 —— Cleanup Worker stale unlink 安全性

> **阶段**：P0-A（本轮唯一目标）
> **分支**：`r4/employee1-continuation`　**基线**：P0-B2 最终 `5378bc9`
> **方案核心**：**物理隔离删除协议（generation-isolated tombstone unlink）** + 前置状态 gate

---

## 一、竞态漏洞全貌

### 1.1 场景
1. Worker A 成功认领一个 Blob cleanup task（`status='claimed'`, `claim_token='tokA'`）。
2. A 在执行物理 unlink **之前**暂停（进程调度 / 崩溃 / GC 停顿）。
3. A 的租约过期（`claimed_at` 超过 5 分钟）。
4. Worker B 通过 `runCleanup` 领取谓词接管同一任务，覆盖 `claim_token`，并完成物理删除 → `blob_objects.state='DELETED'`。
5. 同一 content hash 的 Blob 被重新创建，形成**新 generation**（`write()` 落盘到同一 canonical 路径，`registerBlobRef` 使 `blob_objects` 复活为 `ACTIVE`，新 `node`/`revision` 引用它）。
6. Worker A 恢复运行，继续执行它此前未完成的 unlink。

### 1.2 会发生的后果
- **A 直接 unlink canonical 路径** → 删除的是「新 generation」的文件（同一 canonical 路径 = 同 hash 同路径）→ **数据丢失**：新节点的记忆读不到内容。
- **A 覆盖 `UPDATE blob_cleanup_tasks SET status='done'...`** → 破坏 B 当前持有的任务状态（甚至把失败当作成功）。

### 1.3 为什么「unlink 前再查一次 token」不足
token 检查是**先读后删**，检查通过后、真正 `unlink` 前仍可再次暂停 → 形成新的 TOCTOU 窗口。检查只是把竞态缩小，没有消除「旧 Worker 删除目标是新 generation 文件」这一物理可能性。

---

## 二、修复方案：物理隔离删除协议

**核心思想**：让「删除目标」本身与「新 generation 的 canonical 路径」**物理上不再同路径**。即使旧 Worker 何时恢复、是否失去所有权，它的删除目标都固定指向一个**每次 claim 唯一、正常写入永远不会重建**的 tombstone 文件；绝不可能落在新 generation 的 canonical 上。

### 2.1 两层配合

#### 层一：generation-isolated tombstone（`BlobStore`）
删除目标 = `canonicalRef.del-<seq>-<claimToken>`（`seq` = cleanup task 主键，`claimToken` = 本次 claim 唯一）。

```
isolateForDelete(ref, seq, token):
  1. secureResolve(ref)                    // 符号链接防护
  2. lstat(canonical)：symlink → 拒绝
  3. atomic rename(canonical → ref.del-<seq>-<token>)   // canonical 即刻清空
  4. 返回 'isolated' | 'absent'            // absent = 已隔离或从未写入（幂等）

unlinkTombstone(ref, seq, token):
  unlink(ref.del-<seq>-<token>)            // 只删自己的 tombstone；ENOENT → 'absent'
```

- **canonical 被 rename 的瞬间即被清空** → 新 generation 写入 canonical 时，旧 canonical 已不在，新文件落在全新 inode。
- 旧 Worker A 若恢复，它拥有的删除目标是**它自己 claim 的** `.del-<seq>-<tokA>`（可能已被 B 或自己删掉 → `unlink` 幂等 `absent`）；**它在物理上根本没有指向新 canonical 的路径**。

#### 层二：`blob_objects.state` 前置 gate（`runCleanup`）
防止「从未隔离的 A」在对象已复活为 `ACTIVE` 时误把新 canonical 隔离成 tombstone。

```sql
-- gate：若 blob_objects 已是 ACTIVE（新 generation 已登记复活）→ 本 worker 不得隔离/删除
SELECT 1 FROM blob_objects WHERE owner_key=? AND blob_ref=? AND state='ACTIVE'
```
命中 → 把当前任务置 `done`（不删文件），由 reconcile 清理 done 陈旧行，继续下一个任务。

**这不是「token 检查」的替代，而是补足边界**：真正消除 stale unlink 的是层一（物理隔离）；层二负责「对象已从 DELETING 回到 ACTIVE」的情况下干净收敛任务，避免空转/重复清理。

### 2.2 事务边界与既有裁决保持
- `isolateForDelete` / `unlinkTombstone` 均在 `runCleanup` 的**事务外**执行（阶段二）→ **物理删除发生在数据库事务提交之后** ✅。
- 只有 `blob_refs` 归零（`claimForDeletion` 的 `NOT EXISTS`）才认领 → **没有其他有效引用时才物理删除** ✅。
- 失败路径：`isolateForDelete` 抛错 → 任务 `failed + retry_count+1 + last_error`，对象保持 `DELETING` → **reconcile 可重试** ✅。
- 多 Worker 并发：领取谓词保证至多一个 worker 真正完成删除，其余空跑/跳过；引用计数与 blob 状态由事务内 SQL 保护 ✅。

### 2.3 完整调用链改动
- `src/storage/blob-store.ts`：新增 `isolateForDelete` / `unlinkTombstone`（3 参：ref, seq, token）。
- `src/storage/blob-lifecycle.ts`：`WorkerLike` 扩展 2 方法；`runCleanup` 循环改为「gate → isolate → unlinkTombstone → 推进状态」。

---

## 三、替代方案及其不足

| 方案 | 结论 | 不足 |
|---|---|---|
| **unlink 前复查 claim_token** | 未采用 | 先读后删仍留 TOCTOU；检查后仍可暂停 → 删新 generation |
| **固定 sleep / 依赖 Promise 顺序** | 未采用 | 不消除竞态，只是降低概率；不可证明 |
| **文件级 flock / 排它锁** | 未采用 | 跨进程锁在 Windows 上不统一；锁的获取/释放本身也有竞态，且需阻塞新写入的 registerBlobRef（侵入正常路径） |
| **generation 目录（每次写新目录）** | 等价思路 | 会破坏「同 owner 同 hash 内容寻址去重」的既有承诺（跨 revision 复用同一路径用于优化）；且需迁移现有路径。**tombstone 方案更轻、更贴近现状** |
| **tombstone 隔离 + 状态 gate（本方案）** | ✅ 采用 | 见 §二 —— 删除目标物理隔离到 claim 私有路径，旧 worker 无指向新 canonical 的路径，可证明安全 |

**为什么本方案能证明安全**：旧 Worker A 的删除目标是 `.del-<seq>-<tokA>`，该路径只由 A 当次的 `isolateForDelete` 创建，正常 `write()` 永不重建它。因此无论 A 何时恢复、是否失去所有权，A 对 `.del-<seq>-<tokA>` 的操作**不可能影响 canonical（新 generation）**。数据丢失的充分条件（A 的 unlink 目标 == 新 generation 文件）在协议下恒为假。

---

## 四、未覆盖的边界 / 风险（诚实声明）
1. **`.del-<seq>-<token>` tombstone 残留**：若 worker 在 isolate 后、unlinkTombstone 前崩溃，会留下一个 tombstone 文件。reconcile 的 `runCleanup` 不会主动清理孤立的 tombstone（它只处理 cleanup_tasks 里的任务）。本阶段未实现 tombstone GC —— 但这是**磁盘垃圾**（泄漏），**不是数据丢失**；正常 `write()` 不会访问该路径，不影响正确性。需在 P3/后续阶段补充 tombstone 回收。
2. **tombstone 文件名长度**：`<canonical> + .del-<seq>-<token>` 在极端长 hash 下可能触及路径长度上限。当前 hash 64 hex + ownerKey 32 + 段路径远低于 MAX_PATH，Windows 长路径已由 `realpathSyncCanonical`/长路径前缀处理；但未做压力测试。
3. **同进程内多次 `runCleanup` 并发调用同一 db**：测试用 `Promise.all` 覆盖（多 Worker）；`withTx` 的 `writeChain` 只串行单 provider 的连接写，跨 provider 靠 SQLite WAL + busy_timeout。未在极端高并发下压测。
4. **gate 命中 ACTIVE 时置 done**：这是一种「对象已复活、任务作废」的收敛。它**不删除文件**，符合「有有效引用则保护」；但需后续确认该 done 行不会在 `unique partial index`（pending/claimed/failed）之外残留污染统计（已用 reconcile 清理）。

---

## 五、结论
采用**基于 claim 私有 tombstone 路径的物理隔离删除协议**替代「unlink 前 token 检查」。它是从**物理文件层面**隔离 generation，能跨进程、跨租约过期、跨任务接管、可证明地防止旧 Worker 误删新 generation；并配合 `blob_objects.state=ACTIVE` gate 干净收敛复活场景。物理删除仍发生在事务提交后；失败可 reconcile 恢复；多 Worker 并发与共享引用保护保持既有正确性。