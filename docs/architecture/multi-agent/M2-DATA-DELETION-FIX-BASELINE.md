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

**统一 Cleanup Job 状态机**（正式状态名：`pending`/`leased`/`retry_wait`/`succeeded`/`dead_letter`；旧 `claimed`/`failed`/`done` 仅作 M1-C 兼容别名，不再作为 M2 权威状态）：

```
pending ─领取(围栏 CAS)─▶ leased ─成功─▶ succeeded
   ▲                        │
   │                        ├ 失败且 attempt_count < max ─▶ retry_wait（保持，待 next_attempt_at 到期后由领取 SQL 直接领取）
   │                        └ 失败且 attempt_count >= max ─▶ dead_letter（可见，人工 re-enqueue 回 pending）
   └──────── leased 租约到期（lease_expires_at <= now）由领取 SQL 直接重新领取（换 claim_token）────────┘
```

- **关键字段**（在 `blob_cleanup_tasks` 补充，**实施时按整合后最新基线分配 Migration 编号，不固定为 010**，见 R5）：`job_id`（稳定幂等键）、`status`、`attempt_count`、`next_attempt_at`、`lease_owner`、`lease_expires_at`、`last_error`（受控错误码，非正文）、`completed_at`、`deletion_version`。
- **字段职责与校验关系（claim_token / lease_owner / lease_expires_at）**：
  - `lease_owner`：当前有效租约持有者标识（worker 身份）。
  - `lease_expires_at`：租约到期时刻；`now >= lease_expires_at` 视为租约失效，可被重新领取。
  - `claim_token`（M1-C 现有）保留为**领取时重新签发的一次性令牌**：每次「重新领取」都更换 `claim_token`（`claim_token = randomUUID()`），用于物理 tombstone 命名与最终写回校验。它与 `lease_owner`/`lease_expires_at` 共同构成三重围栏。
- **领取 SQL（可执行伪 SQL，围栏与状态一致）**：
  ```sql
  UPDATE blob_cleanup_tasks
     SET status='leased', lease_owner=:worker, lease_expires_at=:now+lease,
         claim_token=:new_token, attempt_count=attempt_count+1
   WHERE job_id=:id
     AND (
           status IN ('pending','retry_wait')
        OR (status='leased' AND lease_expires_at <= :now)   -- 租约过期的 leased 可直接重新领取
     )
     AND (next_attempt_at IS NULL OR next_attempt_at <= :now);
  -- changes===1 才获领；==0 表示已被他人有效持有、或未到重试时间
  ```
- **租约过期重领（与 SQL 一致）**：`status='leased' AND lease_expires_at <= :now` 的行直接满足领取谓词，领取即换 `claim_token` + `lease_owner` + 新 `lease_expires_at`；旧 claim_token 失效。**不经过显式 `leased→pending` 转换**（避免图文不一致）。
- **retry_wait 到期（与 SQL 一致）**：`retry_wait` 在 `next_attempt_at <= now` 时**由领取 SQL 直接领取为 leased**，不先显式转 `pending`（`status IN ('pending','retry_wait')` 已覆盖）。未到 `next_attempt_at` 时 `changes=0`。
- **旧 Worker 恢复防覆盖新 Worker**：所有终态写回都带上**完整围栏 CAS**（`WHERE job_id=? AND status='leased' AND lease_owner=? AND claim_token=?`），`changes===1` 才写回；旧 Worker 的 claim_token 已失效 → `changes=0` → 丢弃其迟到写回，不得覆盖新租约结果。
- **同一 Worker 并发互斥**：领取谓词对「仍有效的 `leased`（`lease_expires_at > now`）」不满足（既不在 `pending/retry_wait`，也不满足过期条件），故同一任务同一时刻只能有一个有效租约持有者；同一 worker 内部再串行化（每个 job 同时最多一个执行者）。
- **重试 / 退避 / dead_letter**：`backoff(attempt_count) = min(base * 2^(attempt_count-1), cap)`（base/cap 首版可配，如 base=1s、cap=60s）；写入 `last_error` 受控码 + `next_attempt_at`，状态 `retry_wait`。`attempt_count >= max_attempt`（如 5，可配）→ `dead_letter`。
- **dead_letter 人工处置**：可见列表 + `last_error` + `attempt_count`；人工 `re-enqueue` 将 `status` 置回 `pending`、`attempt_count` 复位或保留（可配）、清 `last_error`；**不删除任务、不静默丢弃错误**。
- **每次状态写回并发保护**：所有 `leased→succeeded/retry_wait/dead_letter` 的 UPDATE 必须带 `WHERE status='leased' AND lease_owner=:owner AND claim_token=:token`（changes===1 才生效）。`retry_wait`（`next_attempt_at` 到期后）与过期的 `leased` 均由**领取 SQL 直接领取为 leased**（不设显式 `retry_wait→pending` 转换）；`dead_letter→pending` 由人工 re-enqueue 带明确状态前置条件（`status='dead_letter'`）执行。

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

### 3.2b R3：三个概念严格区分（Deletion Event ID / Payload Hash / Scoped Fingerprint）
三个标识不得混用：

| 概念 | 定义 | 用途 | 生成/跨设备 |
|---|---|---|---|
| **Deletion Event ID** | 删除事件自身的稳定唯一标识（事件身份，非内容身份） | 幂等去重、跨设备因果合并、事件层冲突检测 | **创建时生成一次的不透明唯一 ID（如 UUID/安全随机），之后传播/导出/导入保持不变，不依赖事件内容计算**；只表达「这是同一删除事件」 |
| **Payload Hash** | 事件载荷（字段/内容引用/范围描述）的完整性摘要 | 校验「同 Event ID 是否同内容」；同 ID 不同 payload 判冲突 | 对事件**载荷**做内容 hash（可用裸 SHA-256，因载荷不含被删正文）；同 ID + 不同 payload hash → 冲突隔离 |
| **Scoped Fingerprint** | 范围化的目标内容指纹（防复活/目标匹配） | 旧内容/派生数据命中检测，阻止复活 | 带密钥 HMAC（`HMAC(key_id, scope || normalized_target_identity)` 或 `HMAC(key_id, scope || canonical)`），not 裸 SHA-256 |

- **冲突规则**：`event_id` 相同 + `payload_hash` 相同 → 幂等；相同 + 不同 → 冲突隔离（`DEL-12`）；不同 `event_id` → 独立删除事件，按因果合并。
- **HMAC 计算边界与密钥轮换**：`Scoped Fingerprint` 计算边界 = `key_id ⊗ scope ⊗ canonical_content`；轮换 = 密钥环 `{key_id → key}`，旧 `key_id` 保留用于验证历史指纹，新事件用新 `key_id`。
- **离线设备缺当前密钥**：离线设备验证指纹时若无该 `key_id` 密钥 → 无法本地校验 = 将该事件标记 `UNVERIFIED` 并**隔离/阻断放行**（保守），待联网取得密钥环后重验；不得默认放行旧内容。
- **Forget / Unforget / Purge 因果**：Forget 与 Unforget 成对撤销（各有独立事件 ID + payload hash）；Purge 是终态，`purge` 事件与 `forget` 事件若重叠范围，Purge 优先（`purge` 提交后 `unforget` 无从恢复）。多事件按因果排序，删除优先于普通数据恢复。
- 实施约束可保留（密钥存储位置/轮换周期/DH 派生细节待安全审查），但**标识体系本身无歧义**。

### 3.2c R4：Forget / Unforget 状态恢复
- **Forget**：`forget(nodeId, auth, cas)`，`CAS(expectedRevision)`；`content_state=TOMBSTONE`，单事务，**同时保存 forget 前状态**（`pre_forget_state`（FULL/MINIMIZED/STUB）+ `content_ref`/`minimized_*` 引用，足够证明原状态）到 forget 事件/审计，供未来 Unforget。TOMBSTONE 立即阻断 get/query/recall + 摘要/派生/派发/导出。
- **Unforget**：独立授权操作（需 `memory:revive` + owner/agent 归属），**非 Forget 的自动逆操作**。
- **并发保护**：Unforget 用 CAS（`WHERE content_state='TOMBSTONE' AND forget_version=:expected`）或等价围栏；若 Forget 后对象已被 Purge/进一步变更，`changes===1` 不满足 → 拒绝，防止覆盖新状态。
- **可恢复前提**：只有能证明原状态（保存了 `pre_forget_state` 与内容引用）时才允许 Unforget；**已 Purge 的数据不可 Unforget 恢复**（Purge 是终态，仅留最小墓碑）。
- **派生/索引恢复**：Unforget **不得直接恢复已失效/过期的索引、缓存和派生数据**；须重新验证 Source Event ID 来源标记与派生血缘，必要时重新构建（索引从 blob 内容重建，Digest/Embedding 从有效来源重算）；命中删除墓碑的来源不可作为恢复来源。

### 3.3 P1-C：写入防复活（所有入口）
- 权威删除标记 `DeletionEvent/MARKER`；所有写入入口（put/import/restore/derive/digest/embedding/proposal/handoff/outbox-replay/index-rebuild）在**同一事务边界**内查墓碑：
  - 以稳定来源身份（Source Event ID + lineage）+ 作用域指纹判定，**不靠文本匹配、不靠可再生 Node ID**。
  - 命中 → 拒绝普通可见写入，返回 `MARKER_CONFLICT`（现 `MARKER_CONFLICT` 错误码存在但 `put()` 未检查，需接入）。
- 旧 Execution 迟到回调：执行权 fencing + 最终提交时查删除版本 → 丢弃/`CANCELLED_BY_DELETION`，不复活。

### 3.4 P1-D：离线派生失效与合并规则
删除事件经 `Deletion Event ID`（创建时生成的不透明唯一 ID，见 §3.2b）传播，载荷内含 `scope`/`causation_refs`/`payload`/`scoped_fingerprint`。规则（采纳推荐）：
1. 先验证并合并删除事件（集合/因果，不按本地 seq/时间戳）。
2. **删除标记优先于普通数据包**。
3. 据 X' 完整来源血缘识别受影响派生。
4. X' 祖先已删 → 阻止进入项目共享记忆。
5. X' 标记失效/隔离，必要时生成本地墓碑。
6. 多来源摘要含已删来源 → 整体失效，从剩余有效源重建；不可重建 → 隔离/删除。
7. 血缘不完整/无法验证 → 隔离，不默认放行。
8. 同 Deletion Event ID 重复 → 幂等去重。
9. 同 ID 不同 payload hash → 冲突隔离。
- **身份 vs 内容 vs 指纹**（与 §3.2b 严格一致）：`Deletion Event ID` = 事件身份（不透明唯一 ID，不含量计算）；`payload_hash` = 规范化载荷摘要（同 ID 查冲突）；`scoped_fingerprint` = `HMAC(key_id, scope || normalized_target)`（防复活/匹配）。事件字段含这三者，但 Event ID 本身不来自内容。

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
1. **M1-C 清理状态机补足**（P0-B 残口：retry_wait/dead_letter/next_attempt_at，对 `blob_cleanup_tasks` 补列；**Migration 编号按整合后最新基线分配下一个可用编号（当前已发布至 006），不固定为 010**；不改已冻结核心）。
2. **忘记入口 Forget SPI**（P1-A）+ TOMBSTONE + Unforget + `MARKER_CONFLICT` 接入 put/import（P1-C/R4）。
3. **M3 Source Event 身份协议**（P1-D 上游依赖，先于任何 SOURCE_AND_DESCENDANTS）。
4. **Deletion Event 模型 + 跨设备传播**（P1-B/P1-D 合并/幂等/冲突隔离，含三概念区分 R3）。
5. **M4 索引/缓存删除事件接入** + **M5 派生失效通知**。
6. **Host Adapter 删除能力 + 回执**。
7. **Minimize/Revive 启动恢复**（P1-E）+ Minimize 不自动删写入验收。
8. **DEL 测试分级执行**（§7）+ 独立 QA。

### 5.1 Migration 基线核对（R5，本轮不实施代码）
- **已发布历史迁移**（`r4/employee1-continuation` 实际文件与 `migrate.ts` 注册）：`001_init`、`002_scope_revision`、`003_persona_private_edges`、`004_purge_blob_marks`、`005_blob_objects`、`006_generation_reservation`——**最高已发布版本为 006**。
- **仅设计规划、尚未实现的迁移**：M1-C 设计（`r4/employee1-continuation` 的 `M1-C-IMPLEMENTATION-PLAN.md`）规划了身份/撤销表、`search_terms`、tombstone 列等，但**尚未在任何已发布迁移中落地**；本 M2 基线的 Cleanup 状态机补列（retry_wait/dead_letter/next_attempt_at 等）同样尚未实现。
- **统一编号约定**：设计阶段不再写死具体编号；实施时按「整合后的最新基线」分配下一个可用号（当前为 007 起），由单一集成责任人在迁移落地时编号，避免 M1-C、M2、M3 各文档各自抢用 007/008/009 造成冲突。
- **历史迁移兼容**：已发布 001-006 **不得重编号/重写**；新迁移仅可 `ADD COLUMN`/`CREATE TABLE`，Down 须 preflight 检查在线依赖与数据丢失风险；升级兼容、历史数据映射与失败处理沿用现有 `runMigrations` 的 `BEGIN IMMEDIATE`+回滚语义。

---

## 6. 待用户决策（D-PENDING，非已确认，不写入 DECISIONS.md）

> 仅三项未决。**Minimize 归档永久保留已由用户确认（DECISIONS.md D-07），不再属于待决项。**

### 6.1 D-PENDING-01：Blob 共享边界
- 推荐：首版**禁止跨项目物理 Blob 共享**（owner/project 隔离）；同项目内容去重保留需结合引用生命周期与并发回收论证。
- **当前实现事实（R6 修正）**：现有 Blob 身份以 **Owner 命名空间**为基础（`ownerKeyFor(ownerId)` → `workspaces/<owner-key>/...`），**尚未实现 Project 级物理隔离**；相同 Owner 下不同 Project 仍共享同一物理命名空间，其引用保护由 `blob_refs`（(owner,ref,node,revision,kind,gen) 行）+ `claimForDeletion NOT EXISTS ref` 承担。**不得在文档中未经验证声称已实现 Project 级隔离。**
- 方案 A（禁全部去重）：安全最简，磁盘/写入放大。
- 方案 B（同项目去重 + 跨项目隔离）：按 owner+project 命名空间 + 引用围栏，代价命名空间/身份复杂度。
- 底线：不得仅凭 Hash 判断可删；Owner 隔离不能替代同 Owner 多引用保护（已由 blob_refs + 原子认领保证）。

### 6.2 D-PENDING-02：离线设备与第三方删除边界
- 只报告已验证删除状态；不承诺离线/第三方副本已删。明确区分：已同步设备 / 未同步设备 / 旧备份 / 外部 Host / 第三方模型服务 / 不支持删除或无法确认的副本。

### 6.3 D-PENDING-03：SOURCE_AND_DESCENDANTS 授权等级
- Agent 发起删除申请，须项目权限用户明确批准。比较：普通对象删除 / 来源及全部派生 / 项目范围删除的权限、审批界面、影响范围预览、二次确认差异。

---

## 7. DEL 测试重新分级（DEL-01..44）

> 每个测试标 **主依赖模块**（当前可执行前提）+ **附加依赖**。**Forget SPI 尚未实现 → DEL-02/03（Forget/Unforget/Revive 相关）不得标为「当前可执行」。** 状态名对齐 `pending/leased/retry_wait/succeeded/dead_letter`（不再用 `failed`/`done`）。**每个 DEL 编号唯一对应一个场景。**

| 等级（主依赖） | DEL |
|---|---|
| **当前 M2 可执行**（M1-C 已支撑两阶段/fencing/错误分类） | DEL-01, DEL-04, DEL-05, DEL-08, DEL-09, DEL-10, DEL-31, DEL-32, DEL-33, DEL-34, DEL-35, DEL-36, DEL-37, DEL-38, DEL-39, DEL-40 |
| **依赖 M1-C 增量**（Forget/Unforget/MARKER_CONFLICT） | DEL-02, DEL-03, DEL-26, DEL-27, DEL-28, DEL-29, DEL-30 |
| **依赖 M3**（Source Event ID / Digest / 血缘） | DEL-06, DEL-26, DEL-27, DEL-28（血缘不完整隔离用 **DEL-07**） |
| **依赖 M4**（FTS/HNSW/Graph 投影） | DEL-21, DEL-30 |
| **依赖 M5**（Task/Checkpoint/Handoff/Proposal） | DEL-02（调度器/Agent 上下文）, DEL-18, DEL-19, DEL-22, DEL-23 |
| **依赖 Host Adapter**（真实回执） | DEL-23, DEL-24, DEL-25 |
| **需要真实环境/故障注入** | DEL-32, DEL-33, DEL-34, DEL-37 |

> 说明：血缘不完整隔离对应合同 §18 的 **DEL-07（某副本无 Derivation Manifest → 标记 UNKNOWN_LINEAGE 阻断并核查）**，不再占用 DEL-42。DEL-42 唯一表示「Minimize 容量不足拒绝新操作」。

**新增 Minimize 保留验收 + dead_letter（唯一编号）**：
| ID | 场景 | 依赖 | 必须通过结果 |
|---|---|---|---|
| DEL-41 | Minimize 归档在重启、时间推移、普通 GC/对账后仍保留 | M1-C | 归档原文未被删除；仍可授权 Revive |
| DEL-42 | 归档容量不足时请求新的 Minimize | M1-C | 拒绝新 Minimize；**不删除已有归档** |
| DEL-43 | 无法确认归属的归档文件 | M1-C | 进入隔离并报告，**不自动删除** |
| DEL-44 | Cleanup Job 达最大重试次数进入 dead_letter，人工 re-enqueue 后恢复 | M1-C 状态机补足 | dead_letter 可见；re-enqueue 后回 pending → leased → succeeded |

**其他增补测试**（本基线新增，非 DEL 序号，归入 §8 验收矩阵）：
- purge/reconcile 提交前崩溃（数据+Blob 一致）；提交后 Worker 前崩溃可恢复；Worker 删成功写回前崩溃幂等；
- EACCES/EPERM/EBUSY/EIO 不误判成功；ENOENT 幂等；
- `retry_wait` 到期回 pending；`dead_letter` 可见 + 人工 reenqueue；多 Worker 竞争领取（fencing）；
- 同 Blob 多引用保护（反例）；删除×新写/删除×Revive 并发；
- Forget 后派生立即受限；删除后 Source Event 无法经 put/import/outbox/索引复活；
- 离线派生联网失效；缺失血缘隔离；
- 未授权 Purge 拒绝；本地/其他设备/Host 状态分列。

---

## 8. 设计冻结验收条件（10 条）
1. 四 P0 方案完整，purge 与 reconcile 用同一清理机制。2. 五 P1 有明确可执行设计。3. Blob 引用增加与物理回收无未解决竞态。4. 删除事件稳定身份 + 幂等 + 冲突隔离。5. 离线派生失效规则确定。6. Minimize 永久保留同步到合同/UI/验收。7. M3 Source Event 身份与 M2 范围有协议。8. 未来模块测试标注依赖，不冒充当前能力。9. 无模块重复拥有最终删除权、无循环依赖。10. 独立审查方可据文档与测试场景复核。

**首版 M2 删除传播测试门槛 = DEL-01 至 DEL-44 全部通过**（含 DEL-41/42/43 Minimize 归档永久保留三场景、DEL-44 dead_letter 恢复；三者不得只列测试表而遗漏于门槛）。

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
- D-PENDING-01/02/03 仅在本文 §6 呈现为「待用户决策」，不入 DECISIONS.md。**Minimize 归档保留已由用户确认为 DECISIONS.md D-07，不再属于待决项。**
- 验收清单/发布范围/研发计划引用本文档作为删除传播的正式设计基线。

**出口**：本基线完成即满足「可进入编码阶段」的前置设计条件；编码实施另行签发，不在本轮执行。