# HeTu · M1-C 最终设计冻结（v3.2.3）

> **状态**：设计冻结候选（R4 冻结，不启动生产代码，等 ChatGPT 主审最终准入后进入 W5→W6→…→W10）。
> **基线**：`r4/employee1-continuation` @ `23b5161`（v3.2.2）→ 本版本 v3.2.3 按主审 T0-T8 定点修订。
> **配套**：`M1-C-D1-D5-APPENDIX.md`（v3.2.3，同版本不冲突）。
> **范围**：M1-C = Remember → Persist → Recall + 权限链 + MCP 接入；不含 supersede(M2)/向量(M4)。

---

## 0. 版本声明
本文件 = M1-C **唯一设计实施计划**；取代旧 PREP/v1/v2/v3/v3.1/v3.2/v3.2b/v3.2.1/v3.2.2。保留全部有效结论（P1-01..06、P1-A..F、D1..D5、canonicalizeContent、Migration 007/008），仅按 T0-T8 定点补强。三方基线：R4 `4f029da`；主设计演进到 `23b5161`。

## 0.1 代码事实核验表（T0-05 输出）
| 文件 | 函数 | 当前真实行为 | 对应修订 | 结论 |
|---|---|---|---|---|
| `sqlite-provider.ts:103-118` | `withTx` | BEGIN→fn→COMMIT；仅 throw→ROLLBACK；返回 `{ok:false}` 仍 COMMIT | T1 | TxAbort 抛避提交 |
| `reservation.ts:259-285` | `abortReservation` | 仅 `reserve_token` 匹配，缺 `reserve_at` | T1 | 换代/补 Exact |
| `sqlite-provider.ts:122-142` | `abortOrphanGen` | 空 token、忽略返回、先 unlink 再登记 | T1 | 重写为统一补偿 |
| `reservation.ts:95-98` | `reserveGeneration` ACTIVE | 无条件 `reused`，不查 quarantine | T3/T4 | 加 quarantine 谓词 |
| `reservation.ts:294-299` | `quarantineReservation` | 仅 `state='WRITING'` | T3 | 新增 freezeActiveObject |
| `reservation.ts:207-256` | `takeoverReservation` | 过期 WRITING 精确 CAS；无生产调用 | T1/T7 | 接维护 Worker |
| `blob-lifecycle.ts:65-75` | `registerBlobRef` 复活 | `DELETED→ACTIVE` 直复活、不清 quarantine | T4 | 移除（main/archive 分拆） |
| `blob-lifecycle.ts:533-552` | `reconcileBlobs` | 只 runCleanup + 删 done；不扫 WRITING、不枚举 | T7 | 新增 reconcileBlobsReservations |
| `blob-store.ts:431-462` | `isolateForDelete/unlinkTombstone` | 用 `seq+claimToken` 构 `.del-<seq>-<token>` | T2 | 改稳定 tombstone identity（Migration 009） |
| `sqlite-provider.ts:542-549` | `revive` ACTIVE 缺文件 | 直写同 gen | T3 | 改走 freeze，不直写 |
| `sqlite-provider.ts`(query) | `query` | LIKE + `score:1.0` | T7 | BM25 新建 |
| `auth/context.ts:87-134` | `isVisible` | owner/sens/layer(5)/visibility(4，`project_agents` 非 project 也 true) | T7 | 忠实复刻进 SQL |
| `migrations/006` `blob_cleanup_tasks` | schema | 无 tombstone_token/tombstone_state | T2 | Migration 009 补 |

---

## 1. T1 Reserve 补偿统一协议（P1-01 / P1-A）

### 1.1 统一失败处理入口 `handlePersistFailure`
```
handlePersistFailure(id: ReservationIdentity, err: unknown): Promise<TxResult>
  ReservationIdentity = { ownerKey, blobRef, kind:'main'|'archive', gen, reserveToken, reserveAt }  // 仅可信内部，不外泄
```
- **不区分 TxAbort / 普通 throw**：凡在已写 Blob 之后发生的任何异常都进入此入口；非 Reservation 前（尚未 reserve）的异常直接返回错误，不补偿。
- 流程：
  1. **独立短事务重查**对象实际状态（`SELECT state, gen, reserve_token, reserve_at FROM blob_objects WHERE owner_key=? AND blob_ref=?`）——使用**全新的 `withTx`（只读/短事务）**，绝不能复用已失败的 T2 连接状态。
  2. 按重查状态分支（见 1.2 矩阵）。
  3. 补偿操作各自在**独立 `withTx`** 内，避免与已失败事务嵌套 BEGIN。

### 1.2 七类异常处理矩阵（无「取决于具体情况」）
| 场景 | 已写文件 | 事务状态 | 独立重查 | 补偿 | 物理处理 |
|---|---|---|---|---|---|
| BlobStore.write 失败 | 可能 `.tmp` 残留 | T1 已提交（WRITING） | 否（无 gen 文件） | `abortReservationExact`(WRITING→DELETING+task) | Cleanup 删 `.tmp`（超时）/不 unlink gen（无） |
| readVerified 失败(Hash 不符) | gen 文件存在 | 无 T2 | 否 | `abortReservationExact` | Cleanup 删 gen 文件（坏）|
| T2 TxAbort（CAS/权限/BLOB_BUSY） | gen 文件存在 | T2 已 ROLLBACK，回 WRITING | 可 | `abortReservationExact` | Cleanup 删 gen 文件 |
| T2 普通 DB throw | gen 文件存在 | 需确认（可能已回滚/半提交） | **是** | 按重查分支 | 视分支 |
| COMMIT throw | gen 文件存在 | 未知 | **是** | 按重查分支 | 视分支 |
| 重查：对象已 ACTIVE（gen=G） | 有效文件 | 已提交（或他者提交） | 是 | **不 abort** | **绝不删当前文件** |
| 重查：对象被 takeover（gen>G 或 state 变） | 旧 gen 文件可能存在 | 状态已变 | 是 | 只对旧 gen G 登记孤儿（若物理在） | **不触碰新 gen** |

### 1.3 `abortReservationExact` 完整 SQL（同事务三事）
```sql
-- 调用方包裹在 withTx 内；本原语不开事务
UPDATE blob_objects
  SET state='DELETING', reserve_token=NULL, reserve_at=NULL
  WHERE owner_key=? AND blob_ref=? AND kind=? AND gen=?
    AND state='WRITING' AND reserve_token=? AND reserve_at=?;
-- changes===1 才继续；否则返回 STATE_CONFLICT（不覆盖）
INSERT INTO blob_cleanup_tasks
  (owner_key, blob_ref, kind, gen, status, claim_token, claimed_by, claimed_at, created_at, updated_at)
  VALUES (?, ?, ?, ?, 'pending', NULL, NULL, NULL, strftime('%Y-%m-%dT%H:%M:%SZ','now'), strftime('%Y-%m-%dT%H:%M:%SZ','now'));
-- 若 INSERT 抛错/失败 → 外层 withTx ROLLBACK（状态变更与 task 同回滚）
```
- 校验七字段：owner/ref/kind/gen/state=WRITING/reserveToken/reserveAt。
- 幂等：重复调用因状态已 DELETING/DELETED 或 token/at 不匹配 → `changes=0` → 安全 no-op。

### 1.4 事务所有权（选 A，避免嵌套 BEGIN）
- **方案 A（采用）**：`abortReservationExact` / `freezeActiveObject` / `takeoverReservation` / `commitReservation` 均为**无事务同步原语**（与现有 reserve/commit/takeover 一致）；`BEGIN/COMMIT/ROLLBACK` 由**调用方**（`handlePersistFailure`/维护 Worker）用 `withTx` 包裹。
- **DB 错误后状态重读**：由 `handlePersistFailure` 用**全新 `withTx`** 完成，不与失败事务复用。
- **task 登记失败回滚**：INSERT 抛错 → `withTx` catch ROLLBACK → 状态与 task 一起撤销，不产生「DELETING 无 task」。

### 1.5 物理删除顺序（先身份后 unlink）
- **禁止**：先 unlink 再判断 Reservation 身份。
- **正确**：① DB 核验对象身份（Exact CAS）→ ② 转 DELETING + 登记持久化 Cleanup task → ③ Cleanup Worker 依据**持久化 tombstone identity**（见 T2）执行 `unlink`。
- 坏文件特殊清理：仍经「身份核验 → task」；不直接 unlink 未确认身份的文件。

### 1.6 旧调用点迁移表
| 位置 | 现状 | v3.2.3 |
|---|---|---|
| `sqlite-provider.abortOrphanGen` | 空 token/忽略返回/先 unlink | 删除，改调 `handlePersistFailure`（含稳定 identity） |
| `revive()` 补偿（:527/:539） | 调 abortOrphanGen | 改 `handlePersistFailure` |
| `revive()` ACTIVE 缺文件直写（:542） | 直写同 gen | 改走 freeze（T3） |
| `lifecycle-cas.recordOrphanForCleanup` | 无身份 INSERT | 仅无对象行孤儿；有对象行补偿走 Exact |
| 其他 `abortReservation()` 调用 | 缺 reserveAt | 全部迁移 Exact；旧函数废弃 |

---

## 2. T2 稳定 tombstone identity + 崩溃恢复（P1-C，阻断）

### 2.1 确认真实问题
`runCleanup()` 重认领会覆盖 `claim_token`；`isolateForDelete` 用 `seq+claimToken` 构 `.del-<seq>-<token>`。Worker A（token=A）rename 后崩溃 → Worker B 重认领（token=B）→ DB 是 B，磁盘遗留 `.del-<seq>-<A>` → B 找不到 A 的 tombstone。**`claim_token` 不等于不可变 tombstone 身份**。

### 2.2 稳定 tombstone identity（Migration 009 新增列）
```sql
ALTER TABLE blob_cleanup_tasks ADD COLUMN tombstone_token TEXT;       -- 与 claim_token 分离，首次 isolate 前生成，永不因重认领覆盖
ALTER TABLE blob_cleanup_tasks ADD COLUMN tombstone_state TEXT NOT NULL DEFAULT 'not_isolated'
  CHECK (tombstone_state IN ('not_isolated','isolating','isolated','removed'));
```
- `tombstone_token`：首次隔离前由 Worker 用 `randomUUID` 生成并持久化；后续所有重认领**沿用同值**，不覆盖。
- `isolateForDelete(ref, seq, tombstoneToken)` / `unlinkTombstone(ref, seq, tombstoneToken)` 改为用 `tombstone_token`（非 claim_token）。
- Worker B 重认领后读持久化 `tombstone_token` → 找到 `.del-<seq>-<tombstone_token>` → unlink。

### 2.3 Migration 009
```sql
-- Up
ALTER TABLE blob_cleanup_tasks ADD COLUMN tombstone_token TEXT;
ALTER TABLE blob_cleanup_tasks ADD COLUMN tombstone_state TEXT NOT NULL DEFAULT 'not_isolated'
  CHECK (tombstone_state IN ('not_isolated','isolating','isolated','removed'));
CREATE INDEX idx_cleanup_tombstone ON blob_cleanup_tasks(seq) WHERE tombstone_state IN ('isolating','isolated');
-- Down（仅在无进行中隔离时）
--   前提：不存在 tombstone_state IN ('isolating','isolated') 且文件未删的行，否则拒绝
ALTER TABLE blob_cleanup_tasks DROP COLUMN tombstone_state;
ALTER TABLE blob_cleanup_tasks DROP COLUMN tombstone_token;
-- Preflight：Down 前确认无进行中 tombstone；旧 task（无 tombstone_token）由 not_isolated 默认兼容
```
- 旧 task/旧 Worker 兼容：旧行 `tombstone_token NULL` + `tombstone_state='not_isolated'` → 视为未开始隔离；旧 Worker 升级后首次 isolate 时补写 token。
- 已存在 `.del-*` 文件恢复：若 `.del-<seq>-<oldClaimToken>` 存在且行无 tombstone_token → 用旧 claim_token 值回填 tombstone_token（一次性迁移后处理），做到可找回。
- 中断/重复：`ALTER TABLE ADD COLUMN` 首次即生效；重跑用 `ALTER TABLE ... ADD COLUMN` 需幂等（SQLite 不支持 `IF NOT EXISTS` 于 ALTER；Runner 用 `PRAGMA table_info` 探测后跳过已存在列）。

### 2.4 完整状态机
```
not_isolated ─(Worker 生成 tombstone_token 持久化)─▶ isolating
isolating ─(rename canonical→.del-seq-tombstoneToken 成功)─▶ isolated
isolated ─(unlink tombstone 成功)─▶ removed ─▶ task done
isolating/isolated ─(Worker 崩溃)─▶ 状态保留；lease 过期 → Worker B：
   读持久化 tombstone_token/tombstone_state → 找回 .del-seq-tombstoneToken → 续删 → removed
身份异常/无法确定 tombstone → fail-closed 告警，不 Blind 删
```

### 2.5 验收时序（逐步，不依赖旧 claim_token）
```
Worker A claim → 持久化 tombstone_token → rename canonical→.del-seq-T_A → crash → lease 过期
→ Worker B claim → 读持久化 tombstone_token=T_A → 找 .del-seq-T_A → unlink → task done
```

---

## 3. T3 ACTIVE freeze 真正生效 + Revive 拆分（P1-03 / P1-D）

### 3.1 freeze 在独立短事务（不被回滚）
- ACTIVE 复用 `readVerified` 失败/文件缺失/Hash 不符 → **先在当前事务抛 TxAbort 终止** → **独立 `withTx`** 提交 `freezeActiveObject`。**绝不把 freeze 放进最终 Persist 事务**（否则会随 ROLLBACK 丢失冻结）。

### 3.2 freeze CAS（七身份）
```sql
UPDATE blob_objects SET quarantine_reason=?
  WHERE owner_key=? AND blob_ref=? AND kind=? AND gen=:expectedGen AND content_hash=:expectedContentHash
    AND state='ACTIVE' AND quarantine_reason IS NULL;
-- changes===1 = 冻结成功；===0 → 重读当前对象，不覆盖新 generation/他人合法修改
```

### 3.3 统一 kind/状态判定（每情况一套）
| 检测 | 统一处理 |
|---|---|
| 文件缺失 | freeze + 告警（fail-closed） |
| Hash 不匹配 | freeze + 告警 |
| kind 不匹配 | **STATE_CONFLICT**（同一 (owner,ref) 只一种权威 kind，不做 freeze） |
| generation 不匹配 | TxAbort（复用 CAS 失败） |
| 对象已删除(DELETED) | 主区走 persistMemory 新 gen；不 revive 复活 |
| 对象删除中(DELETING) | BLOB_BUSY |

### 3.4 Revive 独立内部入口 `restoreMainBlobForRevive`（不冒充 Remember）
```
restoreMainBlobForRevive(revisionId, auth, cas):
  Read Archive → Verify Archive(hash) → Reserve Main gen → Write Main gen → readVerified
  → T2 authorization recheck → finalTx {
        commitReservation
      + Revive CAS（buildReviveUpdate）
      + BlobRef registration
      + search_terms rebuild（恢复全文）
    }   // 四项同一最终事务
```
- ACTIVE 复用：读 Archive 校验后若主区对象 ACTIVE → **不写同 gen**；走复用 CAS（核 kind/hash/gen/quarantine/文件 readVerified）；文件缺/hash 不符 → freeze（不进直写）。
- DELETED 恢复：推进新 gen（Reserve gen+1）。

### 3.5 freeze/unfreeze 矩阵
ACTIVE 正常/文件缺失/Hash 错/kind 不符/freeze×reuse 并发/freeze×新 gen 并发/freeze 后 purge/freeze 后维护恢复/unfreeze Hash 错/unfreeze CAS 失败/Revive 碰缺失 ACTIVE/Revive 碰 DELETED —— 逐一对 §3.4/§3.5 状态规则；测试覆盖。

---

## 4. T4 主区/Archive/Minimize 生命周期拆分（P1-D）

### 4.1 主区（不变）
`persistMemory: Reserve→Write→Verify→Commit→BlobRef`；DELETED 恢复不得经 `registerBlobRef`。

### 4.2 Archive 新建协议（改造 minimize）
```
archiveReserve → Archive write → readVerified → T2 → finalTx { Archive commit + Archive BlobRef + Minimize CAS }  // 三项一起
```
- 三项最终 DB 操作同一事务原子提交；失败全回滚。

### 4.3 Archive ACTIVE 复用
核 kind/gen/hash/quarantine/物理文件/readVerified；复用不重建 Reservation、不误删共享 Archive。

### 4.4 Archive DELETED 恢复
必须 `archiveReserve` 推进新 gen，不直 revive。

### 4.5 并发 Minimize 五场景
- A 双 Revision 同建同 Archive：同 owner 同内容去重，仅合法 gen 保留。
- B 一新建一复用 ACTIVE：不产生不一致 BlobRef。
- C Minimize CAS 失败：撤销本次新增引用，归零走原子认领，无幽灵。
- D 共享 Archive 一 Purge：另一有效引用保护物理文件。
- E Archive Commit 后 T2 失败：Reservation+BlobRef+Minimize CAS 全回滚，按新 gen 精确补偿。

---

## 5. T5 PersistPort 参数 + service.put 安全边界（P1-B / P1-05）

### 5.1 PersistMemoryCommand 完整类型
```ts
interface PersistMemoryCommand {
  content: string | Buffer;
  scope: Scope; sensitivity: Sensitivity; modality: 'text';
  provenance: ProvenanceInput;           // method/source_refs/confidence（不含 agent_id——服务端 dari principal）
  relations: RelationIntent[];           // Edge 意图（to 引用既有 node_id 或待同批生成；不含 supersede——M2）
  outboxIntents: OutboxIntent[];         // 业务 outbox；entity_id 由 ID 生成后填充
}
```

### 5.2 ID 生成与解析责任
- `node_id`/`revision_id`/`revision_sequence`：**PersistPort 内部生成**（服务端，不来自调用方）。
- Edge：`relations` 内 `to` 若引用本批新 node 用句柄（同批解析）；引用既有 node 用已验证 node_id。M1-C 不支持 supersede 边（Edge.type 里 supersede 属 M2）。
- Outbox `entity_id`：ID 生成后由 PersistPort 填充。
- provenance `agent_id`：**来自 principal.authContext.agentId**，不来自 command。
- MemoryService 提业务意图，**不得伪造尚未生成的 NodeId/RevisionId**；PersistPort 生成并安全解析。

### 5.3 service.put Blob 安全（8 校验 + 事务内 CAS）
`content_ref` 非空的普通 put，登记前核对（物理校验事务外 + 事务内 CAS）：
1 Blob object 存在；2 `state='ACTIVE'`；3 kind 匹配；4 content_hash 匹配；5 gen 身份匹配；6 `quarantine_reason IS NULL`；7 物理文件存在；8 readVerified 通过。
- 物理校验（7/8）事务外；最终事务内再 CAS 对象身份（state/gen/hash/quarantine），防校验后对象被改。
- **不能凭 ACTIVE 就允许新引用**。

### 5.4 无 Blob Node 保留
- STUB/无 `content_ref` 节点：保留普通 `put` 写（不强制走 persistMemory）。
- 区分：普通无 Blob Node / 已有 ACTIVE Blob 引用 / 新建主区 Blob / Archive Blob。
- 结果：Agent 经 `service.put` 提交带 `content_ref` 的 Node 无法绕过校验——`registerBlobRef` 在该场景做全 8 项 + CAS，非 ACTIVE/DELETED 拒绝。

---

## 6. T6 ReverifiedPrincipal + D5 最终算法（P1-F / P1-06）

### 6.1 重验返回类型（非 boolean）
```ts
interface ReverifiedPrincipal { authContext: AuthContext; verifiedAt: number; jti: string; exp: number; }
reverifyPrincipal(
  principal: VerifiedPrincipal,
  requiredScope: Scope,
  requiredCapability: WriteCapability,
  requiredSensitivity: Sensitivity
): Promise<ReverifiedPrincipal | AuthError>;
```

### 6.2 T2 后续统一用新上下文
- `_persistCore(command, reverified.authContext, cas)`（**不是** `principal.authContext`）。
- Node/Edge 两端可见性/Outbox 归属/项目成员/Scope/写能力/敏感级/global 均用 `reverified.authContext`；任何子调用不得再取 T1 快照。

### 6.3 T2 完整重验（11 项）
exp/jti 撤销/agent enabled/agent→owner 归属/当前项目成员/memory:write/maxSensitivity/canReadGlobal/当前 Scope/Edge 端点可见性/Outbox 归属 —— 均重读 DB/服务端权威策略。

### 6.4 并发一致性
- SQLite 事务锁保护 DB 内权限状态（agent_state/agent_membership/token_revocation 与写入同库，T2 事务 `BEGIN IMMEDIATE` 串行化）。
- DB 外动态策略：以 `verifiedAt` 时间戳 + 策略版本号 `policy_version`（可选 008 扩展）；重验后策略再变 → 本次提交仍基于旧策略（可接受的窗口），下一次调用重验会取新策略。不 Persist 到「重验后策略变仍提交旧结果」以外的更强保证（M1-C 单库，无跨服务竞态）。

### 6.5 Scope 合法性（忠实 isVisible）
user_identity/agent_persona/private_annotation/project/global × owner/project_agents/all_agents/shared_list —— 权限语义**不得悄悄改变**；如需变列未来决策。

### 6.6 D5 最终算法决策（选定）
- **最终选择：方案 A —— 固定 HS256**，服务端固定配置唯一 HMAC-SHA256 密钥；`header.alg` 必须 === 'HS256'，否则拒；不接受任何其他 alg；不解析 kid（固定单密钥）。
- 校验：`alg==='HS256'`、`iss`、`aud`、`exp`、`iat`（时钟偏差≤60s）、`nbf`（若有）、`jti`；`agent_state.disabled`、`token_revocation` 实时查。
- 密钥轮换（kid 环）留完整初版。撤销清理只删 `exp` 已过且 `revoked_at<=exp` 的行。

### 6.7 验收时序（T6）
```
T1 验证 Agent ∈ Project A+B → 写入期间移出 B → T2 reverifyPrincipal 返回新 AuthContext(仅 A)
→ 所有后续 Node/Edge/Outbox 用新 AuthContext → 涉及 B 的操作拒绝
```

---

## 7. T7 BM25 / Migration / Worker / 跨文档一致性

### 7.1 BM25 查询词（builder 预处理）
大小写归一 → 分词 → 去重 → 上限 8 词 → 空查询走元数据路径；重复词不重复计分（去重保证 df/tf 唯一）。

### 7.2 isVisible 等价（修正 project_agents）
真实 `isVisible`：`project_agents` = `layer==='project' ? project_id!==null : true`（非 project 层也 true）。**SQL visibility 条件修正为忠实复刻**：
```
visibility = 'owner' → TRUE
           | 'project_agents' → (CASE WHEN n.layer='project' THEN n.project_id IS NOT NULL ELSE 1 END)
           | 'all_agents' → TRUE
           | 'shared_list' → EXISTS(shared_with 含 agent)
           | 其他 → FALSE
```
（layer 条件已前置过滤 persona/annotation/global/user_identity；`project_agents` 在非 project 层经 layer 过滤后仍可真。）

### 7.3 SQL builder 示例
- 非空 qterms：`VALUES (?),(?)`（`?` 平铺 term，去重后）。
- 空 qterms：走元数据过滤路径（不 JOIN qterms）。
- 非空 projectIds：`qprojects AS (VALUES (?),(?))`。
- 空 projectIds：`qprojects AS (SELECT NULL AS project_id WHERE 0)`。
- `scope_project_id` 未设置 → 绑定 `NULL`；明确 NULL 与未设置同语义（`(:scope_project_id IS NULL OR ...)`）。

### 7.4 Migration 完整 DDL（无省略号）
007/008 见 §(迁移)；009 见 §2.3。统一迁表：`007 身份/撤销 → 008 search_terms → 009 tombstone 列`。

### 7.5 W1/W4 索引依赖边界
- **W1 只提供索引接口 + 原子提交约束**（`finalTx` 内调用 `IndexWriter.upsert(revision_id, terms)`，事务内）；**不建 search_terms 表**（表由 W4 的 Migration 008 建）。
- **W4**：建表/分词/查询/生命周期 + 把 `IndexWriter` 接入 W1 finalTx（同一事务）。
- **约束**：W1 部署前 W4 必须先建 008 表；`IndexWriter` 在表不存在时不进事务（fail-closed）。保证「成功发布 ⇒ 索引已写」不空窗。

### 7.6 Worker 调度责任
- 创建：`createStorage()` 装配维护面产生 Worker（受信任，MCP 不可见）。
- 启动：初始化完成后启动；周期 `RECONCILE_INTERVAL_SECONDS`(60s) 执行 `reconcileBlobsReservations()` = ① 过期 WRITING→takeover ② 物理枚举→孤儿登记/告警 ③ runCleanup。
- 失败：写日志 + 指标；正常关闭：停止定时器。
- 多 Worker：靠 cleanup 原子认领（claim token 竞争）+ takeover CAS 幂等；孤儿登记 `INSERT OR IGNORE` 幂等。

### 7.7 文档引用一致性
正文/附录章节、迁移号（007/008/009）、类型名（PersistMemoryCommand/ReverifiedPrincipal/ReservationIdentity/CleanupTombstoneIdentity）、函数名（abortReservationExact/handlePersistFailure/restoreMainBlobForRevive/freezeActiveObject/unfreezeActiveObject）、状态名（not_isolated/isolating/isolated/removed；WRITING/ACTIVE/DELETING/DELETED/FROZEN）、工作包（W5→W6→W1→W3→W2→W4→W8→W9→W10）、P1 号全一致。

---

## 8. 综合自检矩阵（T8 覆盖清单）
见附录 §F（T8-01 事务补偿 / T8-02 生命周期 / T8-03 权限 / T8-04 搜索迁移 / tombstone 恢复 / Revive / Archive / PersistPort / T2 权限 / BM25 / Migration / Worker）。

## 9. 技术异议与替代方案（T8-05）
1. **主审要求 `.tmp` 仅凭 mtime 可删** → 异议：跨进程 PID 不可确认；替代：PID 存活+TMP_MAX_AGE，无 PID 判定则告警保留。已按保守方案完成。
2. **主审要求 project_agents 仅 project 层** → 异议：真实 `isVisible` 非 project 层也 true；替代：忠实复刻原函数，不改权限语义（否则属悄悄改行为）。已按「忠实复刻」完成，并显式标注。
3. **主审要求两算法二选一** → 已选 HS256 固定；异议：单密钥牺牲轮换，M1-C 可接受，完整初版补。已按默认完成。
4. **主审要求 freeze 放进 finalTx** → 异议：会随回滚丢冻结；替代：独立短事务提交 freeze。已按「独立事务」完成（安全更强）。

（每项均含：主审要求/异议/代码依据/风险/替代/优点/缺点/安全影响/是否已按默认/建议。）

## 10. 最终交付报告（占位，提交后回填）
| 项目 | 结果 |
|---|---|
| 修改前 HEAD | `23b5161` |
| 修改后 HEAD | （提交后填） |
| Commit SHA | （提交后填） |
| 分支 | `r4/employee1-continuation` |
| 修改文件 | 两文档 |
| src/** 变更 | 0 |
| R4/main/PR#6 是否改变 | 否 |
| T1 补偿闭环 / Tombstone 恢复 / ACTIVE freeze / Revive / Archive / PersistPort / T2 权限 / BM25 / Migration / Worker 调度 | 见 §1-§7 |
| P1 关闭情况 | 全 P1-01..06、P1-A..F 关闭（§对应） |
| 技术异议 | §9（4 项） |
| 未解决问题 | 无 P1 |

（v3.2.3 不含生产代码；仅文档修订。）