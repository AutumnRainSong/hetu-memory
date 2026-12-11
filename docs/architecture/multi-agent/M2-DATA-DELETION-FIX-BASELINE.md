# 河图 HeTu：M2 数据删除传播整改基线 v1.0

> 状态：**设计修订与实施拆解**（本轮设计冻结候选，不修改 `src/**`、不实施代码、不合并 PR）。
> 依据：`DATA-DELETION-PROPAGATION-CONTRACT.md` v1.0 + 独立架构红队审查《M2-DATA-DELETION-INDEPENDENT-REVIEW》（4 P0 + 5 P1，C-22..C-27）。
> 目的：把建议稿收敛为可进入编码阶段的正式删除传播设计基线，修正 P0/P1 缺陷缺口，明确跨模块依赖与待用户决策。
> 代码基线：PR #7 文档分支 `972217e`（契约所指 R3 代码基线 `d319fed`）；**最新实现基线 `r4/employee1-continuation`**（M1-C，含 `blob_cleanup_tasks` 新一代清理机制）。

---

## 0. 分支差异记录（必须读，避免重复改已改代码）

独立审查的 4 个 P0 是针对 **R3 代码基线 `d319fed`**（`purge_blob_marks`、`purge()` 事务内物理删除、`BlobStore.remove` 吞异常、无引用计数）提出的。**最新 M1-C 分支 `r4/employee1-continuation` 已大幅演进**，二者不可混为一谈：

| 独立审查 P0 | R3 基线（契约所指现状） | M1-C 分支现状（真实代码证据） | v1.0 整改结论 |
|---|---|---|---|
| **P0-A** purge/reconcile 在提交前物理删除 | `purge()` 在 `withTx` 回调内 `BlobStore.remove` | 已两阶段：`claimForDeletion` 单 SQL 原子 ACTIVE→DELETING（不在事务内删文件）；`runCleanup` 事务外 unlink（`blob-lifecycle.ts` 注释「阶段二 runCleanup：事务外」） | **已闭环**；M2 需把同一两阶段扩展覆盖到 M3/M4/M5/Host 副本，而非重做主区 purge |
| **P0-B** failed 无法重试 | reconcile 只领 `status='pending'` | `runCleanup` 领取谓词 `status IN ('pending','failed')` + `claimed_at` 租约 + `retry_count`/`last_error`（`blob-lifecycle.ts:338`） | **核心已闭环**；残口：无显式 `retry_wait`/`next_attempt_at`/`dead_letter`（无限立即重试、无死信可见）→ 本基线补状态机扩展 |
| **P0-C** BlobStore 误报删除成功 | `remove()` 吞异常 | `remove()` ENOENT 幂等 / 其余抛 `BlobDeleteError`；`BlobIoError`/`BlobMissingError`/`BlobPathError` 分类（`blob-store.ts:384-396`） | **已闭环**；M2 清理 Worker 需保留非 ENOENT 为失败并入重试 |
| **P0-D** 共享 Blob 无引用保护 | 无全局引用计数 | `blob_refs` 行即引用数；`claimForDeletion` 单 SQL `UPDATE...AND NOT EXISTS(blob_refs)` 引用归零才转 DELETING（`blob-lifecycle.ts:166`）；`removeBlobRef(...,gen)` 精确撤销 | **已闭环（main/archive blob 粒度）**；残口 = D-PENDING-01（跨项目物理共享边界） |

**结论**：M2 整改不是重做 M1-C 已完成的主区/归档 Blob 生命周期，而是：(a) 补 P0-B 状态机残口（retry_wait/dead_letter）；(b) 把 M1-C 已有的两阶段 + fencing 语义**推广**到 M3/M4/M5/Host/导出的全部受管副本；(c) 定义跨模块删除事件协议与 M3 Source Event 身份（P1-D）。M1-C 已冻结，不重开。

---

## 1. 已确认产品规则（用户确认，不可弱化）

1. **Minimize 归档不自动删除**：默认永久保留，无 TTL；不因时间/重启/对账删除；不得用 GC/空间优化/孤儿清理绕过；容量上限仅提醒或拒绝新 Minimize，**不删旧归档腾空间**；状态不明归档隔离报告不物理删除；仅授权 Purge 永久清除。
2. **UI 明确说明**：至少展示「已精简，原文已归档，可恢复。归档内容默认不会自动过期或自动删除，只有经过授权的永久删除操作才会清除原文。」禁用「临时归档」「自动清理」等误导描述。
3. **RAW 生命周期独立**：M3 RAW/Digest 保留、压缩、GC 独立定义；不得套用 Minimize 保留规则，也不得以 RAW GC 为由删 Minimize 归档。

> 上述 3 条直接落入合同/验收测试；本条仅为第 1 条（Minimize 不自动删）与第 3 条（RAW 独立）的正式收敛位置。UI 措辞写入合同 §18 与 ACCEPTANCE-TESTS。

---

## 2. P0 整改设计（残口补足 + 推广）

### 2.1 P0-A/P0-B：统一两阶段 + 清理任务状态机（唯一清理机制）
合同 §9 已定义 Phase A（事务内只写意图/墓碑/冻结/清理任务）与 Phase B（事务后 Worker 物理清理）。M1-C 主区 purge/reconcile 已实现两阶段；本基线固化「唯一清理机制」并补状态机残口：

**统一 Cleanup Job 状态机**（在 M1-C `blob_cleanup_tasks` 的 `pending/claimed/failed/done` 之上补 `retry_wait` + `dead_letter`）：

```
                    ┌────────────────────────────────────────────┐
pending ──领取(围栏)──▶ leased ──成功──▶ succeeded                 │
   ▲                     │                                        │
   │                     └ 失败 ──retry_count<max 且未到 retry_wait──▶ retry_wait ──到期──▶ pending
   │                     └ 失败 ──retry_count>=max──▶ dead_letter（可见，可人工 re-enqueue）
   └──租约到期/重试到期────────────────────────────────────────────┘
```

- 关键字段（在 `blob_cleanup_tasks` 或新表补充）：`job_id`（稳定幂等键）、`status`（pending/leased/retry_wait/succeeded/dead_letter）、`attempt_count`、`next_attempt_at`、`lease_owner`、`lease_expires_at`、`last_error`（受控错误码，非正文）、`completed_at`、`deletion_version`。
- 领取围栏：`UPDATE ... SET status='leased', lease_owner=?, lease_expires_at=? WHERE status IN ('pending','retry_wait') AND (next_attempt_at IS NULL OR next_attempt_at<=now) AND (lease_expires_at IS NULL OR lease_expires_at<=now)`，`changes===1` 才获领。
- `retry_wait`：失败后设 `next_attempt_at=now+backoff(attempt_count)`，避免立即无限重试刷盘；到期回 `pending`。
- `dead_letter`：达 `max_attempt` 后进入可见死信，可人工排查 + 手动 re-enqueue；**不得静默丢弃任务/错误**。
- M1-C 现有 `retry_count`/`last_error`/`claimed_at` 向上兼容：`failed`→`retry_wait`（带 next_attempt_at），`claimed`→`leased`，`done`→`succeeded`。

**purge 与 reconcile 共用同一批 Job**：purge 阶段 A 只写 Deletion Event + 冻结 + 生成 Cleanup Job（不删文件）；reconcile/Worker 领取 Job 物理清理。索引/缓存/宿主/导出清理也是 Job 的一种 target type。崩溃后从持久 Job 恢复（§2.4 崩溃窗口）。

### 2.2 P0-C：错误分类（M1-C 已实现，M2 契约固化）
- 路径安全校验后：`ENOENT` = 幂等成功；`EACCES`/`EPERM`/`EBUSY`/`EIO`/`ENOTDIR`/`EISDIR` 等 = **真实失败**（写入 `last_error` 受控码，入 retry_wait）。
- `BlobPathError`（路径安全/ELF 符号链接）≠ 文件不存在；`BlobIoError` 保留 errno。
- 任何非 ENOENT 失败进入 retry_wait → dead_letter，绝不伪报成功。

### 2.3 P0-D：共享 Blob 并发安全（M1-C 已实现主逻辑，本基线补「独立实例身份 + 反例」）
M1-C 已用「内容寻址路径 + `blob_refs` 引用计数 + `claimForDeletion` 单 SQL 原子围栏」闭环主区/归档共享。本基线正式冻结该结论，并澄清 D-PENDING-01（跨项目）：

- **物理身份 vs 逻辑引用**：物理 = `owner_key + blob_ref + gen`（`genRefFor` 路径）；逻辑 = `blob_refs` 的 (owner,ref,node,revision,kind,gen) 行。
- **引用登记与 GC 状态转换事务内协调**：`registerBlobRef`（事务内）/ `claimForDeletion`（事务内 `NOT EXISTS blob_refs` 才 ACTIVE→DELETING）。
- **删除围栏阻止新引用**：`registerBlobRef` 对 `DELETING` 返回 `BLOB_BUSY`；DELETED 不复活（主区走 persistMemory 新 gen）。
- **删除中新写入同内容**：走新 gen（`reserveGeneration` DELETED→gen+1 WRITING），旧 gen 由 cleanup 按 task.gen 删，物理路径不相交。
- **物理删除后崩溃收敛**：两阶段 + 持久 Job；gen 路径隔离保证迟到 Worker 只删自己 gen。
- **多 Node/Revision/Artifact 引用**：`blob_refs` 多行引用；`claimForDeletion` 归零才认领；`removeBlobRef(...,gen)` 精确撤销单引用。
- **跨项目**：D-PENDING-01（§6.1）——首版建议**禁止跨项目物理共享**（owner namespace 已隔离）；同项目去重是否保留另行论证。

**反例验证（必须写进测试）**：两对象引用同 blob，删其一 → 另一个 `claimForDeletion` 仍 HAS_REFS，物理文件保留；仅当二者皆断引用 → DELETING → cleanup 删文件。并发时序见 §9 附图。

### 2.4 崩溃窗口（两阶段）
| 窗口 | 状态 | 恢复 |
|---|---|---|
| Phase A 提交前崩溃 | 无墓碑、无 Deletion Event | 事务回滚，数据一致，无物理删除发生 |
| Phase A 提交后、Worker 前崩溃 | 墓碑 + Job 已持久 | 重启从 Job 继续 |
| Worker 删除成功但写回前崩溃 | 物理已删、Job 未 succeeded | 重试：ENOENT 幂等 → succeeded |
| Worker 删除失败 | Job retry_wait | backoff 后重领 |

---

## 3. P1 前置项设计

### 3.1 P1-A：补齐 Forget 正式入口
- `StorageTx` 新增 `forget(nodeId, auth, cas)` → 目标 `content_state=TOMBSTONE`（主规格已有 TOMBSTONE 状态）。
- 状态转换：`FULL/MINIMIZED/STUB → TOMBSTONE`（单事务）；TOMBSTONE 立即阻断 get/query/recall（`isVisible`/`get` 过滤）+ 摘要/派生/派发/导出。
- 授权 Revive：`revive` 仅对 MINIMIZED；TOMBSTONE 恢复走独立 `unforget`（需 memory:revive + 归属）——与 purge 的不可恢复分离。
- Forget×Purge 并发：权威事务决定顺序；purge 提交后 forget/cunforget 冲突拒绝；forget 提交后 purge 可升级为永久删除。
- 派生任务失效：已入队 Digest/Index/Embedding/Host 派发在最终提交前查 TOMBSTONE → `CANCELLED_BY_DELETION`。

### 3.2 P1-B：隐私审计字段约束
- `reason_category` 改为**受控枚举**（如 `user_request`/`policy_compliance`/`corrective`/`project_teardown`…），禁止自由文本。
- 删除审计不存正文/摘要/Embedding/Prompt/私有推理。
- 内容指纹：默认用**稳定非内容资源身份 + Source Event ID**（不可猜测）；确需内容指纹时用**带密钥 HMAC-SHA256(scope || key || canonical)**，密钥服务端管理，跨设备用带 `key_id` 的可验证 HMAC（导出 DH 派生或预共享密钥，非原文明文）。不把裸 SHA-256 当绝对不可逆。
- 落库 `deletion_event_id`/`scope`/`target ids`/`source lineage`/`fingerprint(hmac)`/`reason_category`/`created_at`/`policy_version`/`receipts`，不含正文。

### 3.3 P1-C：写入防复活（所有入口）
- 权威删除标记 `DeletionEvent/MARKER`；所有写入入口（put/import/restore/derive/digest/embedding/proposal/handoff/outbox-replay/index-rebuild）在**同一事务边界**内查墓碑：
  - 以稳定来源身份（Source Event ID + lineage）+ 作用域指纹判定，**不靠文本匹配、不靠可再生 Node ID**。
  - 命中 → 拒绝普通可见写入，返回 `MARKER_CONFLICT`（现 `MARKER_CONFLICT` 错误码存在但 `put()` 未检查，需接入）。
- 旧 Execution 迟到回调：执行权 fencing + 最终提交时查删除版本 → 丢弃/`CANCELLED_BY_DELETION`，不复活。

### 3.4 P1-D：离线派生失效与合并规则
删除事件经 `Deletion Event ID`（稳定、含 scope + 因果 + 内容指纹）传播。规则（采纳推荐）：
1. 先验证并合并删除事件（集合/因果，不按本地 seq/时间戳）。
2. **删除标记优先于普通数据包**。
3. 据 X' 完整来源血缘识别受影响派生。
4. X' 祖先已删 → 阻止进入项目共享记忆。
5. X' 标记失效/隔离，必要时生成本地墓碑。
6. 多来源摘要含已删来源 → 整体失效，从剩余有效源重建；不可重建 → 隔离/删除。
7. 血缘不完整/无法验证 → 隔离，不默认放行。
8. 同 Deletion Event ID 重复 → 幂等去重。
9. 同 ID 不同 payload hash → 冲突隔离。
- 稳定 `Deletion Event ID` = `hash(scope || target-prefix || content-fingerprint || causation)`（HMAC 或确定性，非本地 seq）；事件含 `scope`/`causation_refs`/`payload`/`content_fingerprint`。

### 3.5 P1-E：Minimize/Revive 启动恢复（非破坏性）
- 启动对账**不清理**可能属于有效 Minimize 的归档（默认永久保留）。
- 无法确认归属的归档 → 隔离报告，不物理删。
- 明确证明「从未提交为归档」的 staging（`.tmp`）→ 独立命名空间 + 独立处理规则，但必须证明不含唯一有效副本。
- 第一版：无法确定文件保守保留 + 人工处理。
- Revive 半途崩溃：主区 Reservation 状态 + 归档原文对账；不删归档原文，按 §2 两阶段 + Job 收敛（物理主区 gen 由 Job 清理，归档永留）。

---

## 4. 跨模块依赖矩阵（M2 为删除决策唯一权威）

| 模块 | 提供给 M2 | 从 M2 接收 | 约束 |
|---|---|---|---|
| **M1-C** | 可信身份/资源授权、Blob 预留/写入/引用登记围栏、二阶段清理原语 | 删除授权调用 | 不绕过；`claimForDeletion`/`registerBlobRef` 沿用 |
| **M3** | 稳定 Source Event ID、Owner/Project/Session 映射、RAW/Digest 来源血缘 | 删除事件 + 范围；删除后 Digest 失效 + 从剩余源重建；Outbox 重放尊重墓碑 | M3 身份协议未建立前不得宣称 SOURCE_AND_DESCENDANTS 完整可用 |
| **M4** | FTS/向量/HNSW/图索引/缓存条目身份 | 删除事件：立即从查询面移除 + 异步物理删；重建排除已删 | 删除与异步索引更新间围栏 |
| **M5** | Task Event/Checkpoint/Handoff/Deliverable/Proposal/Candidate/Review 资源身份 + 派生血缘 | 删除事件 → 失效通知 + 迟到 Execution 回调不复活 + 项目派生参与传播 | 不建第二套 Purge Ledger；任务动作授权≠内容删除授权 |
| **Host/第三方** | Host Session/Artifact 删除能力与真实回执 | 删除请求 + 等待回执 | 无删除能力/无可验证确认 → 报告 EXTERNAL_UNCONFIRMED，不得称全局删除 |
| **Portable/备份** | 删除事件/墓碑携带 | 导入前先合并墓碑再导入内容 | 离线旧包无法远程召回，如实告知；导入未同步包警告状态过期 |

**无模块重复拥有最终删除权；无循环依赖**：M2 唯一编排，M3/M4/M5/Host 只接收事件并回报；M1-C 提供授权与存储原语。

---

## 5. 实施顺序（依赖排序）
1. **M1-C 清理状态机补足**（P0-B 残口：retry_wait/dead_letter/next_attempt_at，Migration 010 对 `blob_cleanup_tasks` 补列；不改已冻结核心）。
2. **忘记入口 Forget SPI**（P1-A）+ TOMBSTONE + `MARKER_CONFLICT` 接入 put/import（P1-C）。
3. **M3 Source Event 身份协议**（P1-D 上游依赖，先于任何 SOURCE_AND_DESCENDANTS）。
4. **Deletion Event 模型 + 跨设备传播**（P1-B/P1-D 合并/幂等/冲突隔离）。
5. **M4 索引/缓存删除事件接入** + **M5 派生失效通知**。
6. **Host Adapter 删除能力 + 回执**。
7. **Minimize/Revive 启动恢复**（P1-E）+ Minimize 不自动删写入验收。
8. **DEL 测试分级执行**（§7）+ 独立 QA。

---

## 6. 待用户决策（D-PENDING，非已确认，不写入 DECISIONS.md）

### 6.1 D-PENDING-01：Blob 共享边界
- 推荐：首版**禁止跨项目物理 Blob 共享**（owner/project 隔离）；同项目内容去重保留需结合引用生命周期与并发回收论证。
- 方案 A（禁全部去重）：安全最简，代价磁盘/写入放大（同内容多副本）。
- 方案 B（同项目去重 + 跨项目隔离）：按 `owner+project` 命名空间 + M1-C 引用围栏，代价命名空间/身份复杂度。
- 并发安全证明：M1-C `claimForDeletion NOT EXISTS blob_refs` 单 SQL 原子 + gen 路径隔离已满足；跨项目隔离用 owner/project 前缀物理分区。
- 底线：**不得仅凭 Hash 判断可删**；Owner 隔离不能替代同 Owner 多引用保护（已由 blob_refs + 原子认领保证）。

### 6.2 D-PENDING-02：离线设备与第三方删除边界
- 只报告已验证删除状态；不承诺离线/第三方副本已删。明确区分：已同步设备 / 未同步设备 / 旧备份 / 外部 Host / 第三方模型服务 / 不支持删除或无法确认的副本。

### 6.3 D-PENDING-03：SOURCE_AND_DESCENDANTS 授权等级
- Agent 发起删除申请，须项目权限用户明确批准。比较：普通对象删除 / 来源及全部派生 / 项目范围删除的权限、审批界面、影响范围预览、二次确认差异。

### 6.4 D-PENDING-04：Minimize 归档保留策略
- 已确认第一版默认永久保留、不自动删；不再提自动 TTL。容量优化仅提醒 + 限制新 Minimize + 用户主动 Purge。

---

## 7. DEL 测试重新分级（DEL-01..40）

| 等级 | 依赖 | DEL |
|---|---|---|
| 当前 M2 可执行（M1-C 已支撑） | M1-C | DEL-01/03/04/05/08/09/10/31/32/33/34/35/36/37/38/39/40 |
| 依赖 M1-C 完整（Forget/MARKER_CONFLICT） | M1-C | DEL-02/26/27/28/29/30 |
| 依赖 M3（Source Event 身份/Digest） | M3 | DEL-06/26/27/28 |
| 依赖 M4（索引/向量） | M4 | DEL-21/30 |
| 依赖 M5（Task/Handoff/Proposal） | M5 | DEL-02/18/19/22/23 |
| 依赖 Host Adapter（真实回执） | Host | DEL-23/24/25 |
| 需要真实环境/故障注入 | 环境 | DEL-32/33/34/37 |

**新增测试（本基线增补）**：purge 提交前崩溃数据/Blob 一致；提交后 Worker 前崩溃可恢复；Worker 删成功写回前崩溃幂等；reconcile 同两阶段；EACCES/EPERM/EBUSY/EIO 不误判；ENOENT 幂等；retry_wait/dead_letter 恢复；多 Worker 竞争领取；同 Blob 多引用保护；删除×新写/删除×Revive 并发；Forget 后派生立即受限；删除后 Source Event 无法经 put/import/outbox/索引复活；离线派生联网失效；缺失血缘隔离；Minimize 归档重启可恢复；归档满拒新 Minimize 不删旧；未授权 Purge 拒绝；本地/其他设备/Host 状态分列。

---

## 8. 设计冻结验收条件（10 条）
1. 四 P0 方案完整，purge 与 reconcile 用同一清理机制。2. 五 P1 有明确可执行设计。3. Blob 引用增加与物理回收无未解决竞态。4. 删除事件稳定身份 + 幂等 + 冲突隔离。5. 离线派生失效规则确定。6. Minimize 永久保留同步到合同/UI/验收。7. M3 Source Event 身份与 M2 范围有协议。8. 未来模块测试标注依赖，不冒充当前能力。9. 无模块重复拥有最终删除权、无循环依赖。10. 独立审查方可据文档与测试场景复核。

---

## 9. 关键时序图（共享 Blob 并发反例）
```
两对象 A、B 同引用 blob X（owner o, ref r, gen g0）
t0 事务内 registerBlobRef(A→r) / registerBlobRef(B→r)（blob_refs 2 行）
t1 purge A：planPurge 删 A 的 ref 行 + claimForDeletion(UPDATE ... NOT EXISTS ref) → 仍有 B 的 ref → HAS_REFS → retained
t2 物理未删；B 仍可读
t3 purge B：删 B 的 ref + claimForDeletion → refs=0 → DELETING + 生成 cleanup Job（gen g0）
t4 Worker 领取 → unlink(genRefFor(r,g0)) → task done；对象 DELETED
t5 期间若 A/B 迟到写入同内容：registerBlobRef 见 DELETING → BLOB_BUSY；或 DELETED 走 persistMemory 新 gen g1（不碰 g0）
```
（M1-C 已实现；写入独立 QA 反例。）

---

## 10. 与其他文档关系
- 本基线是删除传播的**权威整改基线**；`DATA-DELETION-PROPAGATION-CONTRACT.md`（v1.1）语义不变量不变，代码事实章节升级到 M1-C 分支现状。
- D-PENDING-01..04 仅在本文 §6 呈现为「待用户决策」，不入 DECISIONS.md。
- 验收清单/发布范围/研发计划引用本文档作为删除传播的正式设计基线。

**出口**：本基线完成即满足「可进入编码阶段」的前置设计条件；编码实施另行签发，不在本轮执行。