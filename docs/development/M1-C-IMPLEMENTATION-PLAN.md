# HeTu · M1-C 正式设计实施计划（修订版 v2）
> **状态**：设计规划（R4 冻结中，**不启动生产业务代码**，待主审正式批准启动）。
> **基线**：`r4/employee1-continuation`（主审已审核 SHA `4f029da`；当前 HEAD `f4e4083` 仅含设计文档，未改 `src/**`）。
> **依据**：`docs/development/第一版研发计划.md`（M1-C 里程碑）· 主审 P1-01..P1-06 定点修订。
> 本文是 M1-C **唯一设计实施计划**（取代旧 PREP 中与 P1 冲突的表述）。

## 0. 范围
M1-C = Remember → Persist → Recall 业务闭环 + 权限执行链 + MCP 真实接入。
不含 supersede 链（M2）/ 向量检索（M4）——但在设计上保持与 M2–M4 兼容。

---

## 1. P1-01 原子事务边界（核心修订）
> **问题**：旧计划把 CommitReservation 与 putWithRevision 分成两个独立事务 → 可能留下「ACTIVE 但无记忆登记」的中间状态。
> **修订**：最终**单一事务**内同时 Commit + 登记。

```
persist(content, ownerId, auth):
  [T1] assertValidAuth; hasCap(memory:write); owner 归属; contentHash=sha256(content)
       withTx(BEGIN IMMEDIATE):
           genPathRes = reserveGeneration(owner, ref, kind, hash)
           if !ok → return STATE_CONFLICT
           if reused(已 ACTIVE) → 复用路径（见 §5）；记 reused=true
           否则记 (gen, token, reserveAt)
       // 这里 Reservation 已在 WRITING 持有，但尚未 Commit——DB 不落任何 ACTIVE/引用
  [事务外] 写 gen 路径：
       BlobStore.write(genRefFor(ref,gen), content)
       BlobStore.readVerified(genRefFor(ref,gen), hash)   // Write+Verify 事务外
  [T2] withTx(BEGIN IMMEDIATE):           // ★ 最终单一事务
       commitReservation(owner, ref, kind, gen, token, reserveAt, hash)   // ★ 同事务
       putNodeRevision(node{content_ref, content_hash}, edges, outbox, auth, cas)
           // putWithRevision 内部 registerBlobRef（同事务登记引用）
       —— 若 commit 失败/引用失败，整个 T2 ROLLBACK；不残留 ACTIVE、无幽灵引用
  return (ok, revision_id)
```

- **不变量**：同一最终事务内，要么 `ACTIVE + 记忆节点 + 引用` 全部落库，要么全部回滚。DB 绝不在中途出现「ACTIVE 但无登记」。
- **`reserveGeneration` 仍在 T1**（需写权租约，独立提交）；此 WRITING 状态是「已预留未发布」，不构成业务可见记忆。
- **崩溃恢复**：T1 后崩溃 → 留下 WRITING gen + 可能残留物理文件（写后半程）。重启 Scanner/reconcile 将 WRITING 超时 gen 转 DELETING + 入清理队列（与现有 Cleanup 一致）；不产生 ACTIVE。

---

## 2. P1-02 Reservation 失败补偿（精确协议）
> **不得假定 `abortOrphanGen` 能完成 WRITING→DELETING`**。定义精确且基于真实 gen/token/at 的补偿。

**abort（写权持有者主动放弃）**——仅持有完整身份者：
```
abortReservation(db, {owner, ref, kind, gen, reserveToken, reserveAt}):
  UPDATE blob_objects SET state='DELETING', reserve_token=NULL, reserve_at=NULL
    WHERE owner=? AND ref=? AND gen=? AND kind=? AND state='WRITING'
      AND reserve_token=:reserveToken AND reserve_at=:reserveAt     -- 身份精确匹配
  -- changes!==1 → 身份不符/已接管 → 不做任何事（返回 STATE_CONFLICT，绝不误关他人）
  INSERT INTO blob_cleanup_tasks(...gen=旧gen, status='pending', claim=null)
    -- 旧 gen 物理清理任务，identity 完整（owner/ref/gen/kind）
  RETURN ok
```
- **只有正确 Writer**：WHERE 带真实 gen+token+at，他人 token 不匹配 → changes=0。
- **Cleanup identity 完整**：task 行含 owner/ref/gen/kind，无 claim（由 Worker 领取）。
- **旧 Writer 不影响新 gen**：abort 只动 `gen=该 writer 的 gen` 行；若已被 takeover 推到新 gen，此处的 `gen=?` 不再命中 → 不触碰新代。
- **进程崩溃可恢复**：崩溃留下 WRITING；重启后该 WRITING 超时由 Cleanup/Scanner 按租约接管（状态机允许 WRITING→DELETING）。
- **重试幂等**：二次 abort 时对象已非 WRITING（已被接管/已 DELETING）→ changes=0 → 幂等安全返回。

**失败路径统一**：persist 中任何故障（写失败/Hash 不符/Commit 失败/T2 ROLLBACK）→ 视所有权调用 `abortReservation`（能转 DELETING 时）并确保旧 gen 有 pending task；无法转换（已被接管）时**不得**触碰新代，仅保证旧 gen 物理文件进入清理对账。

---

## 3. P1-03 BM25 Recall
> **现状确认**：`sqlite-provider.query` 用 LIKE + `score:1.0`，**非 BM25**。M1-C 必须实现真正 BM25。

### 3.1 索引方案
- 新增 **`search_terms` 表**（迁移 007 或服务层表）：
  ```
  term        TEXT NOT NULL,
  revision_id TEXT NOT NULL,   -- 指向 nodes.revision_id
  tf          INTEGER NOT NULL, -- 该 term 在本文档中的词频
  PRIMARY KEY(term, revision_id)
  ```
  辅助：`idx_search_doc(revision_id)`（文档维度删除时清)、`idx_search_term(term)`。
- 元数据(scope/sensitivity/owner)不存于此表——检索时 JOIN nodes 做权限前置过滤。
- 文档总数 `totalDocs` 与每 term 的 `docFreq` 由 `SELECT COUNT(DISTINCT revision_id)` / `COUNT(DISTINCT revision_id) WHERE term=?` 实时算（规模小，或物化缓存）。

### 3.2 内容进索引的路径
- 唯一入口：**内容发布成功且 T2 提交后**，对 `n.content_ref` **对应 blob 实际内容**做分词入库。
- 由 **W1/W3 的索引服务**在 `putWithRevision`/`persist` 提交后调用（同一业务事务外、或 Outbox `index` 事件驱动）。**从不在事务内做重文本处理**。
- 分词：小写 + 非字母数字拆分（英文 token；中文按单字/二元组，属于降级方案，需在验收中说明）。
- Revive/Minimize 变更内容时同步增量维护索引（见 3.4）。

### 3.3 事务一致性
- 索引写入与节点写入**不同一外部事务**（避免大事务阻塞），但通过 **Outbox `index` 事件 + 幂等键 `(term,revision_id)`** 保证最终一致。
- 提交节点 → 写 Outbox `index` → 索引 Worker 消费 → upsert `search_terms`（`INSERT OR IGNORE` 幂等，`(term,revision_id)` 唯一）。崩溃重放不重复。

### 3.4 生命周期维护
- **Supersede / 新 revision**：新 revision 重建该记忆的索引；旧 revision 索引标记失效或保留供历史版本检索（按需求）。链尾级联在 M2 完善。
- **Minimize**：T1 摘要后内容变 stub——索引降级为摘要+精简后内容。
- **Revive**：恢复全文后重建索引。
- **Purge/Forget(TOMBSTONE)**：删除该 `revision_id` 的全部 `search_terms` 行（`DELETE WHERE revision_id=?`），防复活（命中 Ledger 检查独立于索引）。

### 3.5 权限前置过滤
- 检索 SQL：`SELECT term tf FROM search_terms t WHERE t.term IN (...) JOIN nodes n ON n.revision_id=t.revision_id WHERE <同 query 的权限+敏感级+owner 过滤>` → 候选集合。
- **结果组装后再 `isVisible` 二次校验**（防御 SQL/规则漂移）。

### 3.6 相关性排序
- BM25 打分：
  ```
  score = Σ_{q∈Q} IDF(q) * (tf·(k1+1)) / (tf + k1·(1 - b + b·dl/avgdl))
  IDF = ln(1 + (N - df + 0.5)/(df + 0.5))
  k1=1.2, b=0.75
  ```
- `stub_summary`/`content_ref` 短文本按摘要计;全文按 blob 实际内容计 tf。
- 返回按 score 降序；无文本查询时降级为元数据过滤 + 固定顺序（等价现有 query，但**不算 BM25**，仅在 text=空时走）。

### 3.7 验收测试（真实 SQLite + blob 内容）
- tokenize 正确性。
- tf/df/avgdl 计算正确。
- 相关排序：插入多文档，查询应把匹配度高的排在前面（有断言分数大小关系）。
- 权限前置：跨 owner/私有人格在大索引下不泄漏。
- 生命周期：minimize/revive/purge 后索引一致、无幽灵可召回。
- **明确断言**：`score` 不再是固定 1.0；LIKE 只在无文本时兜底。

---

## 4. P1-04 Identity/Token 信任模型
> **不得信任 Token 内嵌权限声明**。成员资格/capabilities/maxSensitivity 来自可信授权数据。

### 4.1 Token 签发（受信任服务端）
- 只读身份签名者签发 HMAC/EdDSA JWT：`{iss, sub(agentId), exp, iat, jti}`。
- **Token 内不携带项目成员、capabilities、maxSensitivity**（防篡改信任）。这些**由验证时从授权数据源（DB/project 成员表）实时解析**。
- 密钥管理：环境变量/密钥库，仅服务端持有；签名密钥随版本轮换（记录版本号在 token header）。

### 4.2 Token 验证流程
```
verify(token):
  验证签名 + exp(notBefore/expiry) → 取(sub=agentId, iss)
  从 DB 读取: ownerId（agent→owner 映射）,
            projectIds（agent 的项目成员关系表，可信）
            maxSensitivity（agent 配置的权限上限）
            capabilities（agent 角色→能力位，服务端规则）
  -> 构造 AuthContext
```
- **过期/撤销**：`exp` 校验 + 可选 `jti` 撤销列表（登出/改用）。M1-C 至少实现 `exp`；撤销列表列为 M3/后续。
- **AuthContext 不可篡改**：仅在服务端 `verify()` 内构造，`Object.freeze`；外部只读引用。MCP/Adapter 无法绕过（见 P1-05）。

---

## 5. P1-05 Persist 内部接口边界
> **重新划分**：Agent/MCP 只拿业务 Service；受信任 Service 才拿窄化 PersistPort。

```
MCP Adapter / Agent
      │  (只持有 MemoryService: remember/recall/query)
      ▼
MemoryService (remember/recall 编排；权限执行)      ← 业务层
      │  只调用 storage facade.service (get/query) + persistPort
      ▼
PersistPort (窄化窄接口：persist(content, meta, auth))  ← 唯一物理写入入口
      │
      ▼
SqliteStorageProvider (内部持 BlobStore，私有)
```

- **PersistPort**：只暴露 `persistBlob(content, ownerId, auth) -> BlobHandle`（或 `persist` 事务方法），**绝不暴露 `reserveGeneration`/`commitReservation`/`writeAtomic`/`genRefFor`** 到业务层之外的任何对象。
- **StorageTx**：仅受信任 Service 内部持有；MCP/Agent 永远拿不到。
- **BlobStore**：`private` 于 Provider，不通过任何 façade 泄漏（`factory` 已保证 `service` 无维护方法）。
- **运行时隔离**沿用：`createStorage()` 产出冻结 `service`/`maintenance`，且 service 上 no 维护方法。

---

## 6. P1-06 内容及 Blob 身份派生
- `ownerId`：来自 `auth.ownerId`（服务端可信 AuthContext）。
- `ownerKey`：`ownerKeyFor(ownerId)` **服务内部计算**，外部不得传入。
- `contentHash`：`sha256(content)` 服务内部计算。
- `blobRef`：`BlobStore.mainRefFor(ownerId, contentHash)` **确定性生成**。
- **不接受外部指定物理路径或 Reservation 身份**：persist 入参只有 `content`，其余全部内部派生。
- **ACTIVE 复用校验**：若 `reserveGeneration` 返回 `reused`（已 ACTIVE），须校验 `kind/hash/物理文件` 一致：
  - 读 `blob_objects` 行核对 `kind`、`content_hash` 与本次一致；
  - `BlobStore.exists(genRefFor(ref,0))`（canonical）确有其物理文件；
  - 不满足 → 走新 gen 重写（而非静默复用错误文件）。

---

## 7. 工作包依赖与验收矩阵
> 补充 W1/W3 边界、真 BM25、Token、E2E 定义。

| # | 工作包 | 输入 | 输出 | 依赖 | 验收（真实 SQLite+BlobStore） |
|---|---|---|---|---|---|
| W1 | 持久化核心事务（persist） | content, auth | StorageTx.persist（§1 单事务） | W5,W6 | gen 单调、单事务原子（断言不残留无登记 ACTIVE）、abort 身份精确、崩溃重放可恢复 |
| W3 | 持久化接口与异常恢复验证 | storage facade, BlobStore | PersistPort + reconcile 恢复测试 | W1 | 接口不外泄 BlobStore/StorageTx（`in` 断言）；abort/崩溃/重试幂等全过；**不重复实现 W1 事务** |
| W4 | 真 BM25 Recall | search_terms + 权限 | recall 服务 + BM25 打分 | W1 | 打分非固定 1.0、排序正确、权限前置过滤（见 §3.7） |
| W5 | Token 签发/验证 | 信任密钥 | identity/token + verify | — | 签名/过期/越权拒、权限声明不来自 token |
| W6 | 可信权限执行 | AuthContext | Service 统一权限 layer | W5 | 跨 owner/agent/project 越权拒绝（见 §4/§旧 isVisible 复用） |
| W2 | Remember ADD-only | content, scope, auth | remember.service | W1,W6 | 闸门/去重/冲突；不产生无登记 blob |
| W8 | MCP/Adapter | MemoryService | mcp server/adapter | W2,W4 | MCP 只调 Service，无法触达 BlobStore/StorageTx |
| W9 | 错误码/审计 | registry | 审计记录 | 全局 | 统一错误、审计可追踪 |
| W10 | E2E | 全部 | e2e 测试 | 全部 | 两 Agent 跨会话 Remember→Persist→Recall→重启→Recall 成功；私有隔离/项目授权/跨 owner 拒绝；MCP 真实连通 |

**顺序**：W5 → W6 → W1 → W3 → W2 → W4 → W8 → W9 → W10。

---

## 8. 关键异常与恢复
| 失败位置 | 处理 | 恢复 |
|---|---|---|
| Reserve 失败 | 不写文件 | — |
| Write 失败 | abortReservation(精确身份)+pending task | Cleanup |
| Hash 不符 | 不 Commit；abort；隔离 | reconcile |
| T2 Commit 失败 | T2 ROLLBACK；abort；无幽灵引用 | 重试/对账 |
| 进程中断（T1 后/写入后） | Scanner 发现 WRITING/残留 | 按租约接管 |
| Takeover 后旧 Writer 迟到 | 旧 gen 只动旧代 | gen 隔离 |

---

## 9. 与 M2–M4 兼容性
- **M2**：`putWithRevision`/CAS 已支持 supersede；Minimize/Revive 已接 Reservation → 索引生命周期（§3.4）在 M2 完善。
- **M3**：Outbox `index` 事件 + 背压错误码（`WRITE_PAUSED`/`RAW_QUOTA`）已在 registry；M1-C 索引 worker 复用它。
- **M4**：`graphTraverse`/`vectorSearch` 仍 stub；洛书/scope/visibility 模型在 types 已对齐。BM25(§3) 与 M4 RRF 可叠加（BM25 已产出分数）。

## 10. 交付物（本轮）
- 本文档（M1-C 设计 v2，修复 P1-01..P1-06）。
- §1 事务时序（单事务）。
- §4 Token 信任模型。
- §3 BM25 索引及生命周期。
- §7 工作包依赖/验收矩阵。
- **不含生产业务代码**：`src/tools` 仍空，未改 storage/auth/spi；仅 docs 变更。