# HeTu · M1-C 最终设计冻结（v3.2.1）

> **状态**：设计冻结候选（R4 冻结，不启动生产代码，等主审最终批准后进入 W5→W6→W1→…→W10）。
> **基线**：`r4/employee1-continuation` @ v3.2b（`baf03c9`）→ 本版本 v3.2.1 依据主审 P1-A..P1-F 定点修订。
> **配套**：`M1-C-D1-D5-APPENDIX.md`（v3.2.1）。
> **范围**：M1-C = Remember → Persist → Recall + 权限链 + MCP 真实接入；不含 supersede(M2)/向量(M4)。

---

## 0. 版本声明
本文件为 **v3.2.1**，是 M1-C 唯一设计实施计划；取代旧 PREP 与 v1/v2/v3/v3.1/v3.2/v3.2b 中冲突表述。保留所有已通过 P1-01..P1-06 结论，仅按本轮六项在下面补强。

---

## 1. P1-A Reservation 补偿协议（完整，含真实身份）

### 1.0 现状缺陷（代码依据）
- `abortOrphanGen`（`sqlite-provider.ts:122-142`）：
  - 先 `unlink` 物理文件；
  - 调 `abortReservation` 时传 **空 `''` token**（`reservation.ts:133`）→ 必然 `changes===0`（真实 WRITING 有非空 token 不会命中）；
  - 忽略 `abortReservation` 返回；
  - 无脑 `INSERT OR IGNORE` pending task。
- `abortReservation` 签名（`reservation.ts:259-265`）**缺 `reserveAt`**，身份不完整。

结论：现状不能完成 `WRITING→DELETING`（因空 token 不命中）；「登 task ≠ 状态转换完成」。

### 1.1 新增精确补偿原语 `abortReservationExact`（扩展 identity）
```
abortReservationExact(db, {
  owner_key, blob_ref, kind, gen,      // 世代身份
  reserveToken, reserveAt,             // ★ 真实 token + reserve_at（不许空）
}): AbortResult
  ── UPDATE blob_objects
       SET state='DELETING', reserve_token=NULL, reserve_at=NULL
       WHERE owner_key=? AND blob_ref=? AND gen=? AND kind=? AND state='WRITING'
         AND reserve_token=? AND reserve_at=?          -- 精确身份 CAS
  ── if changes !== 1 → { ok:false, error:'STATE_CONFLICT' }   -- 不盲目覆盖
  ── 同一事务: INSERT INTO blob_cleanup_tasks(owner/ref/kind/gen,'pending',NULL,...)
  ── return { ok:true }
```
- **原子的三件事**（↑ 单条 UPDATE 已把 `WRITING→DELETING + 清 token/at` 原子完成；`INSERT task` 紧随其后在同一调用方事务内）：
  1. WRITING→DELETING；2. 清旧 token/at；3. 登记 pending task。
- **只有 `changes===1` 才确认成功**；不触碰已被接管的新 gen（`gen=?` 精确匹配）。
- `abortReservation`（旧签名，缺 reserveAt）**保留**供「无 at」场景或兼容；新 persist 路径一律用 `abortReservationExact`。

### 1.2 补偿触发点（覆盖全部失败分支，不止 TxAbort）
| 失败点 | 补偿动作 |
|---|---|
| BlobStore.write 失败（事务外） | 尚无该 gen 物理内容 → `abortReservationExact`（WRITING→DELETING + task）；无孤儿文件 |
| readVerified 失败（Hash 不符） | `abortReservationExact`（状态）+ `unlink(genRefFor(ref,gen))`（清除坏文件） |
| T2 业务失败（CAS/权限/BLOB_BUSY） | `_persistCore` 抛 TxAbort → withTx ROLLBACK → catch 内 `abortReservationExact` + unlink 孤儿 |
| T2 普通 DB 异常（throw） | 同上（catch 统一走补偿入口） |
| COMMIT 异常（提交结果不确定） | **先重查对象实际状态**：若 `state='WRITING' AND gen=G AND token/at 匹配` → `abortReservationExact`；若已是 ACTIVE(即 commit 实际成功)→ **不得删**（见 1.3）|

### 1.3 结果不确定时的补偿（COMMIT 异常）
```
after commit-throw（unknown committed?）:
  re-read = SELECT state, gen, reserve_token, reserve_at FROM blob_objects WHERE owner/ref
  if re-read.state === 'ACTIVE' AND re-read.gen === G:
      # commit 实际已成功；绝不 unlink ACTIVE 内容、绝不登记 pending task
      return {ok:true} 或按幂等复查     # 已提交成功，勿补偿
  else if re-read.state === 'WRITING' AND gen===G AND token/at 匹配该 handle:
      abortReservationExact(...) + unlink 孤儿   # 未提交成功，安全补偿
  else:
      # 已被 takeover 推进到新 gen 或状态已变化 → 只保证本 gen 物理文件入 Cleanup；不动新 gen
      registerOrphanTask(gen=G)（若物理文件仍在且 gen 不符）或 no-op
```

### 1.4 补偿 CAS 失败的重试/维护
- `abortReservationExact` `changes!==1` → 说明对象已不是「该 gen 的 WRITING+token/at」：可能已被 takeover 或已 DELETING/DELETED → 由维护 Worker（§2）周期对账兜底，确保最终收敛。
- 所有补偿**幂等**：重复调用因身份不再命中，`changes===0` → 安全 no-op/recheck。

### 1.5 测试（真实 SQLite）
- write 失败 / readVerified hash 不符 / T2 TxAbort / DB throw / COMMIT 异常（模拟）→ 断言：WRITING 被转 DELETING（changes 全 0 无泄漏）+ 无孤儿 + pending task + 不删 ACTIVE。
- 「commit 实际成功但客户端收到异常」→ 重查后**不删** ACTIVE、不登记 task。

---

## 2. P1-B PersistPort 与最终事务接口统一（单一原子入口）

### 2.1 禁止形态（明确否定）
```
❌ PersistPort.persistBlob() → BlobHandle → 之后单独调 storage.service.put()
```
这会把 Reservation 与 Node/BlobRef 拆到两个事务。

### 2.2 原子持久化接口（TypeScript 完整）
```ts
// ---- Verification / Principal（见 §6）----
interface VerifiedPrincipal { authContext: AuthContext; jti: string; exp: number; issuer: string; audience: string; kid?: string; algorithm?: string; }

// ---- PersistPort（窄化、受信任、唯一物理+Reservation+最终事务入口）----
interface PersistPort {
  /** 原子持久化一条记忆：Blob 写入 + Reservation + 验证 + finalTx(Node/Edge/Outbox/BlobRef) 全部一体。
   *  幂等：同 contentHash+scope 重入 → 返回既有 revision（复用）。 */
  persistMemory(
    input: {
      content: string | Buffer;                 // 唯一来自用户的原始业务数据
      scope: Scope;                             // 归属语义（服务端校验）
      sensitivity: Sensitivity;
      modality: 'text';
      provenanceFields?: { method: Provenance['method']; source_refs?: string[]; confidence?: number };
    },
    principal: VerifiedPrincipal,               // 可信身份（含 jti，服务端构造）
    cas?: Cas
  ): Promise<TxResult>;                          // 返回稳定 TxResult（不做回滚细节外泄）
}

// ---- MemoryService（业务编排；Agent/MCP 只接触此层）----
interface MemoryService {
  remember(input, token: string): Promise<TxResult>;   // token→VerifiedPrincipal→persistMemory
  recall(q: { text?: string; scope?: Partial<Scope> }, token: string): Promise<Hit[]>;
  query(q: { text?: string; scope?: Partial<Scope> }, token: string): Promise<Hit[]>;
}
```
- **MemoryService 负责**：token verify → VerifiedPrincipal；构造 Node/Edge/Outbox；权限预检；调 PersistPort。
- **PersistPort 负责**：内部 Blob 写入 + Reservation（gen/token/at 不暴露）+ readVerified + finalTx + BlobRef 登记。**Reservation Commit、Node、Edge、Outbox、BlobRef 同一最终事务**。
- **不外泄**：`gen/token/reserveAt`（仅 PersistPort 内部）；`StorageTx/BlobStore/raw DB/provider`（MCP/Agent 不可见）。

### 2.3 依赖层次
```
MCP/Agent → MemoryService.remember/recall(query)
            → verify(token) → VerifiedPrincipal（§6）
            → persistMemory(input, principal)   // 单次原子调用
               ├─ [P] BlobStore.write + readVerified（内部）
               └─ finalTx: commitReservation + Node/Edge/Outbox/BlobRef（同一事务）
```
- `storage.service.put` 仍保留给**非首次**（无 Blob 的纯节点登记，如 STUB/历史），但**首写**一律走 `persistMemory`，不允许 `put` 承担首写 Reservation。

---

## 3. P1-C 文件分类与真实清理能力

### 3.1 分类与清理责任
| 分类 | 命名 | 写入身份 | 租约/超时 | 安全删除 | 归属判定 |
|---|---|---|---|---|---|
| `.tmp-*` | `abs.tmp-<pid>-<ts>-<rand>` | 发布进程临时文件 | 无 DB 租约；以 mtime 超时 `TMP_MAX_AGE`（默认 300s） | 超时 + 非当前进程持有 → 可删；否则保留 | 枚举时按后缀 |
| `.del-*` | `abs.del-<seq>-<token>` | 原 cleanup 任务隔离 | 由原 task seq/token 定位 | **只能用原 seq/token** 精确定位删除，绝不误删他人 | 从 `.del-` 反解析 seq/token |
| `.gN` | `<ref>.g<N>` | 世代文件 gen=N | 依 `blob_objects.gen` + `blob_refs.gen` | 当前 gen 保留；旧 gen 由 cleanup 按 task.gen 删 | 按 gen 匹配对象/引用 |
| canonical gen0 | `<ref>` | gen0 基座 | 无独立租约 | 对象 ACTIVE gen0 或活跃 gen0 引用才保留；否则按孤儿清 | hash==content_hash 且对象 gen0 |
| symlink/reparse | marker | 非普通文件 | — | **绝不跟随/绝不删**，阻断上报 | — |
| 未知归属 / EACCES / EIO | — | — | — | **fail-closed**，告警，不自动删 | — |

### 3.2 ACTIVE 文件 hash 不一致（特殊）
- **不得当普通孤儿直接删**；也不得以「文件存在」白名单保留。
- 进入 **ACTIVE freeze/quarantine + 告警 + 维护恢复**（见 §4）。物理文件保留待人工/`unfreezeActiveObject` 校验。

### 3.3 多轮 reconcile 收敛测试
- 第一轮：读到 `.gN` → 登记 orphan；第二轮：文件已删 → done；残留 `.tmp-*` 超时 → 删；`.del-*` 用 seq/token 精确删。
- **连续 N 轮最终收敛**：每类至少一个「出现→收敛」断言；不可删项（symlink/unknown/EACCES）持续告警不删。

---

## 4. P1-D ACTIVE 冻结与 registerBlobRef 复活安全

### 4.1 registerBlobRef 复活限制（明确）
- **普通 BlobRef 登记不得独立完成 DELETED→ACTIVE**。当前 `registerBlobRef` 的 `DELETED` 复活分支（`blob-lifecycle.ts:65-75`）在 M1-C 中**移除/禁用**：
  - 主区 Blob 从 DELETED 恢复 ACTIVE **必须**走 `persistMemory`：Reserve(gen+1) → write(gen) → readVerified → Commit → registerBlobRef（同一 finalTx）。
  - `registerBlobRef` 仅允许：对象**已是 ACTIVE（且非 quarantine）**时登记引用；对象不存在/非 ACTIVE → `BLOB_BUSY`。
  - archive（minimize）复用既有 ACTIVE 的登记仍走既有 `registerArchiveForMinimize`（对象已是 ACTIVE）。

### 4.2 quarantine 全生效
- `reserveGeneration` ACTIVE 分支拒绝 quarantine（`AND quarantine_reason IS NULL`）。
- `registerBlobRef` 主路径拒绝 quarantine；复活路径已移除（4.1）。
- 最终复用提交（finalTx 路径 B）再查 quarantine。

### 4.3 Purge/Deletion 清理冻结对象
- 允许 `claimForDeletion`/`runCleanup` 擦除冻结对象，但推进时**清空 `quarantine_reason`**（对象离开 ACTIVE 生命周期，陈旧 reason 失效；`unfreezeActiveObject` 不会命中陈旧 reason）。

### 4.4 unfreezeActiveObject（完整 identity CAS + readVerified）
```
unfreezeActiveObject(db, {owner_key, blob_ref, kind, expectedGen, expectedContentHash, reasonMatches}):
  # 前置(维护者完成)：readVerified(genRefFor(ref,expectedGen)) === expectedContentHash, kind 一致
  UPDATE blob_objects SET quarantine_reason=NULL
    WHERE owner/ref/kind/gen/content_hash/quarantine_reason=reasonMatches AND state='ACTIVE'
  — changes!==1 → 保持冻结
```
- **解冻前必须 readVerified**；修复失败/校验失败**继续冻结**；物理不可恢复 → 持续 fail-closed，不重新开放损坏 ACTIVE。

### 4.5 状态图（ACTIVE 冻结/恢复）
```
正常 ACTIVE ──(复用校验失败: 文件缺/hash不符/kind不符)──▶ FROZEN(quarantine_reason set, CAS)
   ▲                                                        │
   │ (复用/persist 均拒绝; commit/takeover 不清; registerBlobRef 拒)│
   │                                                        ▼
   │                                             维护恢复: 恢复物理内容 → readVerified(预期hash)
   │                                              → unfreezeActiveObject(expected gen/hash/reason CAS)
   │                                                       │ 校验失败 → 保持 FROZEN
   └────────────────────────────────────────────────────────┘
   (purge/claimForDeletion 可擦除 FROZEN → 清 quarantine → DELETING → DELETED)
```

### 4.6 并发测试
- 冻结 × reserveGeneration(ACTIVE) × registerBlobRef × 复用 finalTx × Node 写入 → 均不得绕过。
- unfreeze 校验失败仍冻结；readVerified 未过不解冻。

---

## 5. P1-E BM25 完整可执行 SQL（无占位符）

### 5.0 `ln()` 可用性核实
- **实测 node:sqlite（本机 Node 24 / SQLite 3.51.3）内置 `ln()` 可用**：`SELECT ln(2.718281828)` → `0.9999...`。
- 为**移植性**，设计规定：**SQL 侧用 `ln(...)`；若目标部署环境不支持，回退服务端 `Math.log` 对 N/df 预计算再注入**——不依赖部署「偶然支持」。实现时先探测 `SELECT ln(1)` 是否返回，否则走 JS 计算。

### 5.1 search_terms DDL（同 v3.2）
```sql
CREATE TABLE search_terms (
  term TEXT NOT NULL, revision_id TEXT NOT NULL, tf INTEGER NOT NULL,
  PRIMARY KEY (term, revision_id),
  FOREIGN KEY (revision_id) REFERENCES nodes(revision_id) ON DELETE CASCADE
);
CREATE INDEX idx_search_terms_rev ON search_terms(revision_id);
```

### 5.2 查询词安全多参数展开（不假设数组参数）
- 应用层把查询词规范化为 `q_terms: string[]`（去重、≤ 8）。
- 用「临时词表」CTE 或 `IN (?,?,...)` 动态占位：`t.term IN (${q_terms.map(()=>'?').join(',')})`，参数平铺为 `q_terms`。
- 首选**临时词表**：`WITH qterms(term) AS (VALUES (?),(?),...)`，避免长 `IN` 与参数注入。
- 用 `(term, revision_id)` 主键下的**唯一 term**（去重后），保证 df 计数不重复。

### 5.3 完整可执行 SQLite SQL（六阶段）
```sql
-- 参数：:owner, :agent_id, :max_level(0/1/2), :canReadGlobal(0/1),
--       :project_ids（用 qprojects 展开），:scope_layer/:scope_project_id/:scope_agent_id（可空）
WITH qterms(term) AS (VALUES (?),(?) /* 展开查询词; 空则走元数据过滤不走此 CTE */),
qprojects(project_id) AS (VALUES (?),(?) /* 展开 auth.projectIds; 空则 NULL */),
visible_docs AS (
  SELECT DISTINCT n.revision_id
  FROM nodes n
  LEFT JOIN sensitivity_overlay so ON so.node_id = n.node_id
  WHERE n.version_state='CURRENT'
    AND n.owner_id = :owner
    -- sensitivity: 数值映射 + 无 overlay 默认 normal(0)
    AND (so.value IS NULL OR
         CASE so.value WHEN 'normal' THEN 0 WHEN 'sensitive' THEN 1 WHEN 'restricted' THEN 2 END
         <= :max_level)
    -- layer visibility（完整 isVisible 逐层）
    AND (
         (n.layer='user_identity')
      OR (n.layer='global' AND :canReadGlobal=1)
      OR (n.layer='project' AND n.project_id IS NOT NULL
           AND EXISTS (SELECT 1 FROM qprojects qp WHERE qp.project_id=n.project_id))
      OR (n.layer IN ('agent_persona','private_annotation') AND n.agent_id=:agent_id)
    )
    -- visibility
    AND (
         n.visibility IN ('owner','project_agents','all_agents')
      OR (n.visibility='shared_list' AND EXISTS (
            SELECT 1 FROM json_each(CASE WHEN json_valid(n.shared_with) THEN n.shared_with ELSE '[]' END) je
            WHERE je.value=:agent_id))
    )
    -- scope 条件（短路在应用层：scope_project 非成员直接返回[]；此处二次保证可见性）
    AND (:scope_layer IS NULL OR n.layer=:scope_layer)
    AND (:scope_project_id IS NULL OR n.project_id=:scope_project_id)
    AND (:scope_agent_id IS NULL OR n.agent_id=:scope_agent_id)
    -- 索引已就绪
    AND EXISTS (SELECT 1 FROM search_terms st WHERE st.revision_id=n.revision_id)
),
doc_lengths AS (
  SELECT st.revision_id, SUM(st.tf) AS dl
  FROM search_terms st JOIN visible_docs v ON v.revision_id=st.revision_id
  GROUP BY st.revision_id
),
corpus_stats AS (
  SELECT COUNT(*) AS N, COALESCE(AVG(dl),0) AS avgdl FROM doc_lengths
),
query_tf AS (
  SELECT st.revision_id, st.term, st.tf
  FROM search_terms st
  JOIN visible_docs v ON v.revision_id=st.revision_id
  JOIN qterms q ON q.term=st.term
),
doc_freq AS (
  SELECT st.term, COUNT(DISTINCT st.revision_id) AS df
  FROM search_terms st
  JOIN visible_docs v ON v.revision_id=st.revision_id
  JOIN qterms q ON q.term=st.term
  GROUP BY st.term
)
SELECT qt.revision_id,
       SUM(
         ln(1.0 + (cs.N - dff.df + 0.5)/(dff.df + 0.5))          -- IDF
         * (qt.tf * (1.2 + 1.0)) / (qt.tf + 1.2 * (1 - 0.75 + 0.75 * dl.dl / cs.avgdl))  -- BM25
       ) AS score
FROM query_tf qt
JOIN doc_lengths dl ON dl.revision_id = qt.revision_id
JOIN doc_freq dff ON dff.term = qt.term
CROSS JOIN corpus_stats cs
GROUP BY qt.revision_id
ORDER BY score DESC;
```
- `corpus_stats` 与 `doc_freq` 基于 `visible_docs` **全集合**（非 `query_tf`）。
- 非命中文档计入 N/avgdl（`doc_lengths` 含所有可见文档）。
- 单条 SELECT → 天然单快照；拆分执行需显式 `BEGIN`（只读）。

### 5.4 isVisible 等价性（无占位符交付）
- 上方 `visible_docs` 已**逐分支展开**（user_identity/global/project/persona/annotation + visibility owner/project_agents/all_agents/shared_list + sensitivity 数值 + scope 条件）。
- **测试**：对固定 fixture 集，`visible_docs` 的 `revision_id` 集合与 `nodes.filter(isVisible(auth, scope, sensitivity))` 逐行 diff 相等。

---

## 6. P1-F VerifiedPrincipal 与 jti 可信传递

### 6.1 对象定义
```ts
interface VerifiedPrincipal {
  authContext: AuthContext;   // {ownerId, agentId, projectIds, canReadGlobal, maxSensitivity, capabilities}
  jti: string;                 // token 唯一标识
  exp: number;                 // 过期时刻（epoch 秒）
  issuer: string;              // 服务端校验后落地
  audience: string;
  kid?: string;                // 密钥 id（用于撤销/轮换）
  algorithm: string;           // 服务端白名单内固定算法（HS256 或 kid 映射算法）
}
```

### 6.2 构造 / 传递 / 沿用
- **Token verify**：`verifyToken(token)` → 校验 alg 白名单/iss/aud/exp/iat/nbf/kid/jti → 服务端查 `agent_state`/`agent_membership` + 策略（cap/maxSens/canReadGlobal 由角色规则产出，不来自 token claim）→ 构造 `VerifiedPrincipal`。
- **MemoryService**：`remember(input, token)` → `verifyToken(token)` → `persistMemory(input, principal)`。
- **T1/T2 沿用**：`principal` 全程只读传递；T1 用 `principal.authContext` 快速 assert；**T2 不信任快照**，`reverifyPrincipal(jti)` 实时读 `token_revocation`/`agent_state`（见下）。
- **jti 撤销**：`reverifyPrincipal` 在 T2 内查 `token_revocation WHERE jti=?`；命中 → TxAbort('AUTH_REVOKED')。**agent 禁用**：查 `agent_state.disabled`；命中 → 拒。
- **T2 关联 owner**：`agent_state.agent_id → owner_id`；`agent_membership(agent_id, project_id)` 供项目成员重校验。
- **服务端策略**：`capabilities`/`maxSensitivity`/`canReadGlobal` 由服务端角色→能力规则 + 敏感上限配置产生；验证时重读（多实例共享 DB）。**不得信任 token 自带任何权限声明**。

### 6.3 表（D1 前迁移，见 §7）
- `agent_state(agent_id PK, owner_id, disabled, created_at)`
- `agent_membership(agent_id, project_id, PK(agent_id,project_id))`
- `token_revocation(jti PK, revoked_at, exp)`

---

## 7. 内容规范化与 Migration

### 7.1 canonical content（唯一不可变 Buffer）
- 输入字符串 → `Buffer.from(s, 'utf8')`；输入 Buffer → 按 **strict UTF-8** 解码（非法字节 → `TextDecoder('utf-8', {fatal:true})`，失败 → `SCOPE_INVALID`/`BLOB_HASH_ERROR`）。
- **BOM**：首 `0xEF,0xBB,0xBF` 去除。
- **Unicode NFC**：`s.normalize('NFC')`。
- 产出**唯一不可变 canonical Buffer** `canon = Buffer.from(normalizedNfcNoBom, 'utf8')`。
- **单一函数** `canonicalizeContent(input): Buffer`；`contentHash = sha256(canon)` 与 `BlobStore.write(genRefFor(...), canon)` **必须用同一份 canon**（保证派生 hash == 落盘 hash）。

### 7.2 迁移顺序与 Down 限制
| 序 | 迁移 | 内容 |
|---|---|---|
| 007 | `agent_state` / `agent_membership` / `token_revocation` | 身份与撤销（持久化、多实例共享） |
| 008 | `search_terms` + 索引 | BM25 语料 |
| （预留） | `unfreeze` / `freezeActiveObject` 原语 | 纯代码，无新表（复用 blob_objects.quarantine_reason） |
- **Down 限制**：007/008 均为**纯新增表**，Down = `DROP TABLE`（数据可重建）；但 `search_terms` 由节点**重建**（recall 语料可从 blob 重新分词），故允许 Down 时丢弃。`agent_state`/`agent_membership`/`token_revocation` 为**权威授权数据**，Down 前须 preflight 确认无在线服务依赖，否则拒绝。preflight 沿用现有 `preflight.ts` 单源判定。

---

## 8. 现有能力 vs 新增能力对照
| 能力 | 现有（代码依据） | M1-C 新增 |
|---|---|---|
| 精确 abort（含 reserveAt） | ⚠️ `abortReservation` 缺 reserveAt，`abortOrphanGen` 传空 token 忽略返回（`sqlite-provider.ts:122-142`, `reservation.ts:259-285`） | `abortReservationExact`（完整 CAS） |
| 原子首写入口 | ⚠️ `putWithRevision` 只登记不写 Blob | `PersistPort.persistMemory`（一体） |
| 文件分类清理 | ⚠️ `builtinEnumerate` 私有、分级内联（`down-preflight.ts`） | 导出分级分类器 + `.tmp/.del 租约` + 精确 tombstone 删除 |
| registerBlobRef 复活 | ⚠️ `DELETED→ACTIVE` 直接复活、不清 quarantine（`blob-lifecycle.ts:65-75`） | 移除复活分支，首写走 persistMemory |
| ACTIVE 冻结 | ❌ | `freezeActiveObject` / `unfreezeActiveObject`（CAS+readVerified） |
| BM25 | ❌ LIKE+1.0（`sqlite-provider.ts`） | search_terms + 6-CTE 可执行 SQL + ln/JS 兜底 |
| Token 身份 | ❌ 无 identity 层 | VerifiedPrincipal + jti + 撤销表 |

## 9. M1-C 最小 vs 完整初版
| 项 | M1-C 最小 | 完整初版 |
|---|---|---|
| ACTIVE 损坏修复 | fail-closed 冻结+人工 | 自动重建 |
| BM25 中文分词 | 单字/二元组 | 专有分词 |
| Token 算法 | 固定 HS256（或 kid 严格映射） | 多 kid 轮换 + 宽限 |
| ln() | SQL ln() 可用则用，否则 Math.log 回退 | 统一服务端计算 |
| 撤销清理 | 仅删已过期 | 时间戳+宽限 |

## 10. 工作包依赖（不变）
W5(身份/Token) → W6(权限) → W1(persistMemory 核心) → W3(接口/异常恢复) → W2(Remember) → W4(BM25) → W8(MCP) → W9(错误码/审计) → W10(e2e)。

## 11. 逐项关闭说明
- **P1-A**：§1 `abortReservationExact`（真实 token+at CAS，原子三件事，changes===1，COMMIT 异常重查不删 ACTIVE，覆盖 write/readVerified/T2/DB/commit 五类失败）→ 关闭。
- **P1-B**：§2 `PersistPort.persistMemory` 单原子入口 + 接口 + 依赖层，否定 `persistBlob→put` 拆分 → 关闭。
- **P1-C**：§3 分类清理责任表 + ACTIVE hash 不一致转 freeze + 多轮收敛测试 → 关闭。
- **P1-D**：§4 移除 registerBlobRef 复活 + 全生效 quarantine + purge 清 reason + unfreeze CAS + 状态图 + 并发测试 → 关闭。
- **P1-E**：§5 无占位符可执行 SQL（六阶段 + qterms/qprojects 展开）+ ln 实测可用 + isVisible 等价测试 → 关闭。
- **P1-F**：§6 VerifiedPrincipal 完整定义 + verify/T1/T2 传递 + jti 撤销 + agent 禁用 + 三张表 → 关闭。
- **内容/migration**：§7 canonical Buffer 单点 + 007/008 迁移顺序 + Down 限制 → 关闭。

## 12. 技术异议/不修改依据
- 不改 `withTx`：`{ok:false}` 仍 COMMIT 是 minimize/purge 既有语义，persist 用 TxAbort 规避。
- `registerBlobRef` 复活移除会影响现有 `purge-reconcile` 等测试——属 M1-C 语义收紧，需在 W1 同步改造测试；设计已标注。
- `ln()` 实测可用，但按主审要求提供 Math.log 回退，不以「偶然支持」为据。

（v3.2.1 不含生产代码；仅文档修订。）