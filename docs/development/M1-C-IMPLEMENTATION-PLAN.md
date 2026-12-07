# HeTu · M1-C 正式设计实施计划（修订版 v2）
> **状态**：设计规划（R4 冻结中，**不启动生产业务代码**，待主审正式批准启动）。
> **基线**：`r4/employee1-continuation`（主审已审核 SHA `4f029da`；当前 HEAD `f4e4083` 仅含设计文档，未改 `src/**`）。
> **依据**：`docs/development/第一版研发计划.md`（M1-C 里程碑）· 主审 P1-01..P1-06 定点修订。
> 本文是 M1-C **唯一设计实施计划**（取代旧 PREP 中与 P1 冲突的表述）。

## 0. 范围
M1-C = Remember → Persist → Recall 业务闭环 + 权限执行链 + MCP 真实接入。
不含 supersede 链（M2）/ 向量检索（M4）——但在设计上保持与 M2–M4 兼容。

---

## 1. P1-01 / D1 原子事务边界与 Provider 调用关系
> **问题**：`putWithRevision()` 自身已包含 `withTx()`，不能在外层再包一层（嵌套事务/锁重入风险）。
> 补充 D1：拆分「对外公开事务入口」与「事务内同步核心方法」，`registerBlobRef` 归属清晰。

### D1 接口/事务拆分（真实对照 `sqlite-provider.putWithRevision` 现状）
现状：`putWithRevision()` = 外层 `withTx` 包裹「CAS/insertNode/insertEdge/insertOutbox + registerBlobRef」。
问题：若 `persist` 在外层再审一次 `withTx` 调它 → 嵌套 `BEGIN IMMEDIATE`（锁重入/嵌套回滚语义冲突）。

**修订——引入内部同步核心方法（无自身事务）**：
```
// ---- 对外公开事务入口（含资历/权限校验 + withTx）----
StorageTx.persist(content, {scope, sensitivity}, cas?, auth):
    a = assertValidAuth(auth); hasCap(memory:write)
    contentHash = sha256(content); ownerKey = ownerKeyFor(a.ownerId)
    blobRef = BlobStore.mainRefFor(a.ownerId, contentHash)
    [a] reserveBlob = withTx(() => reserveGeneration(db,{owner_key:ownerKey, blob_ref:blobRef, kind:'main', content_hash:contentHash}))
        // → (gen, token, reserveAt) 或 reused/STATE_CONFLICT
    [b] 事务外: if !reused: BlobStore.write(genRefFor(blobRef, gen), content); BlobStore.readVerified(...)
         else: ACTIVE 复用校验（见 D3）
    [c] finalTx = withTx(() => {                        // ★ 单一最终事务
            const c = commitReservation(db, {owner_key, blob_ref, kind:'main', gen, reserveToken, reserveAt, contentHash});
            if (!c.ok) throw ...;                        // 同一事务，不留 ACTIVE
            return this._persistCore(node, edges, outbox, a, cas);  // ★ 事务内同步核心
        })
    return finalTx
    catch: abortReservation / 保证物理文件入 Cleanup

// ---- 事务内同步核心（无 withTx，供最终事务内部调用）----
private _persistCore(node, edges, outbox, a, cas):
    // 复用 putWithRevision 的事务体（CAS+insertNode+insertEdge+insertOutbox+registerBlobRef）
    // 但**不包 withTx**；由调用方 finalTx 提供的活动事务内执行
    if cas: <链尾 CAS update>
    else insertNode(node)
    for edge: insertEdge
    for outbox: insertOutbox
    ownerKey = ownerKeyFor(a.ownerId)
    regs = [{ref, kind, hash}...]  // content_ref/main + minimized/archive
    for g in regs: if !registerBlobRef(db,{...}).ok throw BLOB_BUSY
    return {ok:true, revision_id}
```

**`registerBlobRef` / other 事务归属**：全部在 `_persistCore`（= finalTx）内同步执行——Reservation Commit、Node、Edge、Outbox、BlobRef **同一最终事务原子提交**。
**不向 Agent/MCP 暴露 StorageTx**：MCP 只能调 `MemoryService.remember`；`StorageTx.persist`/`_persistCore` 仅服务层内部持有（见 P1-05 PersistPort）。

### D1 事务时序
```
AuthContext ──> [a] withTx(reserve) ──> gen/token
   │                                    Gen 已锁定 WRITING（DB 暂无可访问记忆）
   └─ (事务外) write(gen path) + readVerified   // 写盘+校验，不碰 DB 状态
   └─ [c] withTx {
            commitReservation + _persistCore(CAS,node,edge,outbox,registerBlobRef)
         }   // ★ 原子 — 要么全部落库(ACTIVE+记忆+引用)，要么回滚
```
- 不变量：最终事务**要么 `ACTIVE + node + blob_refs` 全部提交，要么全回滚**；绝无「ACTIVE 但无登记」中间态。
- 崩溃：`[a]` 后崩溃 → WRITING 租约占位 + 可能半写文件；重启由 D2 接管清理。

---

## 2. P1-02 / D2 WRITING 超时接管与崩溃恢复
> **问题**：不能假设现有 Scanner 已自动接管过期 WRITING。对照真实代码：`takeoverReservation`(/reservation.ts) 存在但**无生产调用方**（仅测试调用）；`reconcileBlobs`(/blob-lifecycle.ts) 只跑 `runCleanup`，**不扫描 WRITING、不调用 takeover**。

### D2 现有能力 vs 新增能力对照
| 能力 | 现有代码 | M1-C 需新增 |
|---|---|---|
| takeoverReservation（旧 WRITING 过期 → DELETING + gen+1 新 WRITING + 旧代 pending task） | ✅ `reservation.ts:207` | — |
| 发现过期 WRITING | ❌ 无生产枚举 | **新增**：reconcile 阶段扫描 `state='WRITING' AND reserve_at < now-lease` |
| 调用 takeoverReservation | ❌ 无生产调用点 | **新增**：上述扫描命中后调 |
| 旧代进入 Cleanup | ✅ takeover 内已建 pending task | — |
| 新 Writer 获新 gen/token | ✅ takeover 返回 (newGen, token, at) | — |
| 接管后旧 Writer 迟到拒绝 | ✅ 旧 Writer 的 oldGen/token 已失效（gen+1，物理 gen 分离） | 验证测试 |
| 崩溃恢复幂等 | ⚠️ reconcile 幂等（已 done 任务清理）；但 WRITING 接管需保证重试不重复推进 | 断言 `changes===1`（takeover 已实现）；重试时若已非过期/已接管则不再推进 |

### D2 状态机（WRITING→接管）
```
过期检测（谁）：生产侧维护/启动对账流程调用 reconcileBlobsReservations()
   │  SELECT owner,ref,kind,gen,oldToken,oldReserveAt FROM blob_objects
   │    WHERE state='WRITING' AND reserve_at < unixepoch('now') - RESERVE_LEASE_SECONDS
   │       AND quarantine_reason IS NULL
   ▼
接管（谁）：对每条命中调 takeoverReservation(db,{owner,ref,kind,expectedGen:gen, oldToken, oldReserveAt})
   │  校验：WHERE gen/kind/token/at 精确 + 已过期（changes===1 才继续）
   ├─ 旧 gen → DELETING + pending cleanup task（物理旧 gen 由 Cleanup 删除）
   └─ 新 gen+1 → WRITING（新 token/at）；新 Writer = 持新 token 者
   ▼
旧 Writer 迟到：
   - 其证明持有的 (oldGen, oldToken) 已因 gen+1 失效；
   - abort/commit 只认 gen+token/at 精确匹配 → 不命中 → 失效；
   - 物理写入目标 genRefFor(ref, oldGen) 与对象当前 gen 分离 → 旧 Writer 即使写盘也是旧 gen，由 Cleanup 回收。
崩溃恢复幂等：
   - 重启后同一 WRITING 再次触发扫描 → takeover 里 `WHERE ... gen=? AND reserve_token=? AND reserve_at=?` 已不命中（已被接管推进到新 gen）→ changes=0 → 幂等，绝不重复推进。
```
- **新增能力**：生产 `reconcileBlobsReservations()`（或并入启动 reconcile）负责「发现 + 调用 takeover」，并幂等。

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

### 3.7b D4：BM25 可见语料统计隔�离
> **问题**：N、df、avgdl 若基于全库，隐藏文档会间接影响他人评分（信息侧信道）。要求基于可见集合。

**方案**（授权隔离计算）：
- 先算当前 AuthContext 的**可见文档集合** `V(auth)` = 权限 SQL 过滤后的 CURRENT 文档（owner + 层可见 + sensitivity + visibility）。这是**每查询动态确定**的。
- BM25 三统计均基于 `V(auth)`：
  - `N = |V|`
  - `df(q) = |{d ∈ V : q ∈ d}|`
  - `avgdl = Σ_{d∈V} dl(d) / N`
- HashMap 实现：先取可见 revision_id 集合，再 `search_terms` 中只对该集合计数。
- **评分隔离保证**：一个 Agent 看不到的文档不计入其 N/df/avgdl → 隐藏文档不扭曲可见结果；另一 Agent 的统计不共享/不泄漏。
- 保持候选 SQL 权限过滤 + 结果二次 `isVisible`。
- **代价**：每个查询需算可见集合（量小时 O(可见文档数)）；M1-C 规模可接受。给出等价性说明：若未来允许共享缓存，需加密/不可见性论证，M1-C 不做。

**评分隔离测试（跨隔离）**：
- 跨 owner：A 与 B 看不到彼此文档 → 各自 N/df/avgdl 独立，查询同一 term 分数不受对方文档数影响。
- 跨 agent 私有 persona：同 owner 不同 agent 看不到对方 persona。
- 跨 project：非成员 project 文档不计入可见统计。
- 断言：增加隐藏文档前后，ert 可见候选顺序不变（隔离正确）。

---

## 4. P1-04 / D5 Token 撤销与密钥生命周期
> 补充 D5：Token 有效期、主动撤销、密钥轮换、Agent 禁用即时拒绝、旧 Token 失效、多实例撤销一致性。

### D5 Token 取消与密钥生命周期
**有效期（M1-C 最小）**：
- Token = JWT `{iss, sub(agentId), exp, iat, jti}`；`exp` 必校验。
- 默认有效期 `EXPIRE_SECONDS`（如 24h），超短；超过即拒。

**主动撤销（必须，防已泄漏 Tok在有效期内无法撤销）**：
- 服务端维护 `token_revocation`（`jti` 或 `agentId+issued_before`）。验证时先查撤销表。
- **Agent 禁用即时拒绝**：`agent_disabled(agentId)=1` 或 agent→owner 映射缺失 → `verify` 直接拒（即使 token 未过期）。
- **最小实现**：至少支持 `jti` 撤销（登出/泄露撤销）。撤销表持久化（DB），重启有效。
- **完整初版**：支持按 `agentId` 撤销全部（agent 禁用）与按 `jti` 单点撤销；撤销 ID 加时间戳防回滚。

**密钥轮换**：
- 对称 HMAC：`kid` 存 token header，服务端持 `{kid:secret}` 密钥环；轮换即新增 kid+secret 并逐渐停用旧 kid（旧 kid 在宽限期内仍验证，超宽限拒绝）。
- 多实例一致性：多实例共享同一 DB 撤销表 + 同一密钥环来源（配置/密钥服务）。撤销/禁用写入 DB，所有实例 `verify` 时读取 → 一致。
- **旧 Token 失效**：撤销表命中（jti/agent）→ 一律拒，**不依赖仅 exp**。

| AUTH | M1-C 最小 | 完整初版 |
|---|---|---|
| exp 校验 | ✅ | ✅ |
| jti 撤销（登出/泄露） | ✅ | ✅（+时间戳） |
| agent 禁用即时拒绝 | ✅（读 agent_disabled） | ✅ |
| 密钥轮换（kid 环） | 单密钥（预留 kid） | 多 kid 轮换 + 宽限 |
| 多实例一致性 | 共享 DB 撤销表 | 共享 DB + 密钥源 |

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

## 6. P1-06 / D3 ACTIVE 复用的真实世代定位
> **修正**：不能假设 `genRefFor(ref,0)`。ACTIVE 对象可能 gen>0。必须从 DB 取实际 gen 定位。

### D3 复用协议
```
reserveGeneration 返回 reused（对象已 ACTIVE）时：
  1. 从 blob_objects 取该 ref 实际 gen（不假定 0）：SELECT gen, kind, content_hash ...
       realGen = row.gen; refKind = row.kind; dbHash = row.content_hash
  2. 物理定位：abs = BlobStore.genRefFor(ref, realGen)   // 用真实 gen，非 0
  3. 校验：
       kind === 'main'（本次 kind）
       content_hash === sha256(content)（本次真实内容）
       BlobStore.exists(abs) 且 readVerified(abs, sha256(content))   // 文件存在+真实内容 hash
  4. 不一致分支：
       - 文件缺失 → 决定：隔离/重建（新 gen 重写，gen+1），**绝不静默用错误文件**
       - kind/hash 不一致 → 数据异常，fail-closed（拒绝复用，走 takeover/新 gen 或报 STATE_CONFLICT）
  5. 复用成功 → 走 putWithRevision 引用登记（同一正常事务），**不写文件、不推进 gen**
```
- **gen 已 >0 时**：复用定位用 `realGen`（读自 DB），不是 0。
- **绝不覆盖现有 ACTIVE**：复用路径不调 BlobStore.write；若需重建，走新 gen（reserve 已 gen 单调）+ 旧 gen 归清理，不覆盖 canonical。

---

## 7. 工作包依赖与验收矩阵
> 补充 W1/W3 边界、真 BM25、Token、E2E 定义。

| # | 工作包 | 输入 | 输出 | 依赖 | 验收（真实 SQLite+BlobStore） |
|---|---|---|---|---|---|
| W1 | 持久化核心事务（persist） | content, auth | StorageTx.persist（§1/D1 单事务） | W5,W6 | gen 单调、单事务原子（断言不残留无登记 ACTIVE）、abort 身份精确、崩溃重放可恢复 |
| W3 | 持久化接口与异常恢复验证 | storage facade, BlobStore | PersistPort + reconcile 恢复测试 | W1 | 接口不外泄 BlobStore/StorageTx（`in` 断言）；abort/崩溃/重试幂等全过；**不重复实现 W1 事务**；**含 WRITING 接管（D2）恢复** |
| W4 | 真 BM25 Recall | search_terms + 权限 | recall 服务 + BM25 打分 | W1 | 打分非固定 1.0、排序正确、权限前置过滤、**可见语料统计隔离（D4）**（见 §3.7b） |
| W5 | Token 签发/验证 | 信任密钥 | identity/token + verify | — | 签名/过期/越权拒、权限声明不来自 token；**撤销/agent 禁用即时拒（D5）** |
| W6 | 可信权限执行 | AuthContext | Service 统一权限 layer | W5 | 跨 owner/agent/project 越权拒绝（见 §4/§旧 isVisible 复用） |
| W2 | Remember ADD-only | content, scope, auth | remember.service | W1,W6 | 闸门/去重/冲突；不产生无登记 blob |
| W8 | MCP/Adapter | MemoryService | mcp server/adapter | W2,W4 | MCP 只调 Service，无法触达 BlobStore/StorageTx |
| W9 | 错误码/审计 | registry | 审计记录 | 全局 | 统一错误、审计可追踪 |
| W10 | E2E | 全部 | e2e 测试 | 全部 | 两 Agent 跨会话 Remember→Persist→Recall→重启→Recall 成功；私有隔离/项目授权/跨 owner 拒绝；**MCP 真实连通 + 真实两 Agent 写入召回（D 全套）** |

**顺序**：W5 → W6 → W1 → W3 → W2 → W4 → W8 → W9 → W10。

### W1/D1 关键事务时序图（文字版，详见 §1）
```
AuthContext
  ├─[a] withTx: reserveGeneration ──> gen,token (DB: WRITING 占位)
  ├─(事务外) BlobStore.write(genRefFor(ref,gen)) + readVerified   // 写盘+校验
  └─[c] withTx: commitReservation + _persistCore                     // ★ 单一最终事务
         ├─ CAS / insertNode / insertEdge / insertOutbox
         └─ registerBlobRef
         └─(任一步失败 → 全 ROLLBACK; abortReservation 保证旧 gen 进 Cleanup)
```

### 附加故障场景→测试矩阵
| 场景 | 测试 |
|---|---|
| T1 后崩溃（WRITING + 半写文件） | D2 reconcile 发现并接管；旧 gen 清理；重启后无残留 ACTIVE |
| 写盘成功但 Commit 失败 | finalTx ROLLBACK; abort; 旧 gen 入 Cleanup; 无幽灵引用 |
| 接管后旧 Writer 迟到 commit/abort | 身份不命中，失败关闭，不碰新 gen |
| ACTIVE 复用但文件缺失/gen>0 | D3：隔离或新 gen 重建，复用校验失败关闭 |
| 跨 owner/agent/project 评分隔离 | D4 隔离测试 |
| 已泄漏 token 有效期内被撤销 | D5 jti 撤销即时拒绝 |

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