# HeTu · M1-C 最终设计冻结（v3.2）

> **状态**：设计冻结候选（R4 冻结，**不启动生产业务代码**，等主审一次性最终审查后进入 W5→W6→W1→…→W10）。
> **基线**：`r4/employee1-continuation` @ v3.1（`56e4ecb`）→ 本版本 v3.2 定点修订 P1-01..P1-06 + D5。
> **配套**：`docs/development/M1-C-D1-D5-APPENDIX.md`（v3.2）。
> **范围**：M1-C = Remember → Persist → Recall + 权限执行链 + MCP 真实接入。不含 supersede 链(M2)/向量(M4)。

---

## 0. 版本与范围声明
本文件为 **v3.2**，是 M1-C 唯一设计实施计划；取代早年 `M1-C-DESIGN-PREP.md` 及 v1/v2/v3/v3.1 中与本版冲突的表述（不另建冲突副本）。保留 v3.1 已通过结论，仅定点增补/修正。

---

## 1. P1-01 最终事务：两条执行路径（新 Reservation / ACTIVE 复用）

### 1.0 现状问题（代码依据）
- `withTx(fn)`（`sqlite-provider.ts:103-118`）：回调**正常返回**（含 `{ok:false}`）→ `COMMIT`；只有 `throw` → `ROLLBACK`。
- `putWithRevision()`/`_persistCore` 以「返回 `{ok:false}`」表达 CAS_CONFLICT / PERMISSION_DENIED / BLOB_BUSY。
- 故 finalTx 回调**直接返回非成功值会 COMMIT**，残留 Reservation ACTIVE / 幽灵 Node/Edge/Outbox/BlobRef。

### 1.1 专用事务失败信号
- 内部 `class TxAbort extends Error`。
- `_persistCore` 对**任何非成功结果抛 `TxAbort`**（含 CAS/权限/BLOB_BUSY/边端点权限/授权失效/对象状态变化）。
- `withTx` 现有 `catch` 已 ROLLBACK → 捕获 TxAbort 回滚。**不改 `withTx`**（避免扰动 minimize/purge 既有「返回 {ok:false} 仍提交」语义）。
- 回滚在 withTx 内完成；回滚后由**业务边界**（`StorageTx.persist` 外层 catch）把 TxAbort 映射为稳定 `TxResult`（`{ok:false, error: ...}`），不再抛到 MCP/Agent。

### 1.2 路径 A —— 新 Reservation
```
persist(content, meta, auth):            // 对外公开受信任入口，含权限校验
  a = assertValidAuth(auth); hasCap(memory:write)
  (ownerKey, blobRef, contentHash) = 内部派生（见 §6）
  [T1] r = withTx(() => reserveGeneration(db, {owner_key, blob_ref, kind:'main', content_hash}))
        if !r.ok → return STATE_CONFLICT
        (gen, token, reserveAt) = r
  [事务外] BlobStore.write(genRefFor(blobRef, gen), content)
          BlobStore.readVerified(genRefFor(blobRef, gen), contentHash)   // Hash 校验
  [T2 finalTx] try {
         withTx(() => {
            if (!reverifyAuth(a)) throw new TxAbort('AUTH_REVOKED')      // §1.4 实时重校验
            const c = commitReservation(db, {owner_key, blob_ref, kind:'main', gen, reserveToken:token, reserveAt, contentHash})
            if (!c.ok) throw new TxAbort('COMMIT_RES_FAIL')
            return this._persistCore(node, edges, outbox, a, cas)         // 非成功内部抛 TxAbort
         })
      } catch (e) {
         if (e instanceof TxAbort) {
            // ★ T2 回滚后必须即时补偿 T1 残留：abort/orphan + unlink 孤儿物理文件
            await this.abortOrphanGen(ownerKey, blobRef, gen)            // 复用现有补偿：unlink gen 路径 + pending Cleanup（WRITING 可转 DELETING 时）
            return mapTxAbort(e)                                          // 稳定 TxResult
         }
         throw e
      }
```
- **T2 回滚 ≠ 全回滚**：T1 的 WRITING 行与事务外物理文件残留；catch 内 `abortOrphanGen` 即刻补偿——
  `abortReservation`（若仍 WRITING 且 token 匹配 → DELETING + 旧 gen pending task）+ `unlink(genRefFor(ref,gen))`，
  避免同内容 600s 内因 WRITING 租约占用不可重试、避免孤儿文件久留。
- §1.5 矩阵中「全回滚」修正为「T2 全回滚（node/edge/outbox/blob_refs 无残留）+ T1 补偿清理（无 WRITING 租约占用、无孤儿文件）」。

### 1.3 路径 B —— ACTIVE 复用（不调 commitReservation）
`reserveGeneration` 返回 `reused: true`（对象已 ACTIVE）时：
```
  [T2 finalTx] withTx(() => {
         // ① 重新校验可信授权（§1.3）
         if (!reverifyAuth(a)) throw new TxAbort('AUTH_REVOKED')
         // ② 重新读取对象并 CAS 式核验「仍是原来有效 ACTIVE 世代」：
         obj = SELECT owner_key, blob_ref, kind, state, gen, content_hash, quarantine_reason
               FROM blob_objects WHERE owner_key=? AND blob_ref=?
         if (!obj || obj.state!=='ACTIVE' || obj.kind!=='main'
             || Number(obj.gen)!==expectedGen          // expectedGen = T1 读到的 realGen
             || obj.content_hash!==contentHash
             || obj.quarantine_reason IS NOT NULL) → throw TxAbort('ACTIVE_REUSE_VALIDATE_FAIL')
         // ③ 物理文件一致性（§6.2）：exists + readVerified(genRefFor(ref, realGen))
         if (!物理文件一致) throw TxAbort('ACTIVE_FILE_MISMATCH')
         // ④ 对象仍有效 → _persistCore 登记引用（不写文件、不 advance gen、不 commitReservation）
         return this._persistCore(node, edges, outbox, a, cas)
  })
```
- **不调用 commitReservation**（复用路径无新 token/reserveAt，不符合其 WRITING 谓词）。
- 用 `expectedGen`（T1 读到的 realGen）做 CAS：若 T1→T2 之间对象被冻结/改变/推进 gen，`Number(obj.gen)!==expectedGen` 或 `quarantine_reason IS NOT NULL` → TxAbort。

### 1.4 授权重校验（防 Reserve 后撤销 TOCTOU）
- `reverifyAuth(a)` 在 **T2 开始后、任何状态变更前**执行，**重新读 DB**（不能复用 T1 的 AuthContext 快照）：
  - **agent 禁用状态**：新增 `agent_state` 表（见 §5.1 补充）提供 `agent_id → {disabled, ownerId}` 映射；`disabled=true` → 拒。
  - **jti 撤销**：T2 重校验时查 `token_revocation`（D5）——即使 T1 时 token 有效，若 T1→T2 期间 `jti` 被撤销，也拒。
  - **项目成员关系**：新增 `agent_membership(agent_id, project_id)` 表（§5.1 补充）实时校验 `projectIds`。
  - **capabilities / maxSensitivity**：由服务端可信策略（角色→能力位、敏感上限配置）在 verify 时计算；M1-C 最小用**服务端配置/规则表**承载（不留 token claim），T2 重读该规则。
  - **owner/agent 归属**：沿用 `putWithRevision` 已有 `node.scope.owner_id===a.ownerId` + persona/annotation `agent_id===a.agentId` 校验。
- **§5.1 补充（数据源）**：`agent_state(agent_id PK, owner_id, disabled INT, created_at)`；`agent_membership(agent_id, project_id, PRIMARY KEY(agent_id,project_id))`；`token_revocation(jti PK, revoked_at, exp)`，均在 **D1 前新迁移**落库，供 reverifyAuth 与 token verify 共同读取（多实例共享）。
- **不得复用 T1 快照**：T1 只快速 `assertValidAuth`；T2 必须实时重读上述表。

### 1.5 故障注入矩阵（真实 SQLite）
| 注入 | 预期终态 | 断言 |
|---|---|---|
| finalTx commitReservation 失败 | 无 ACTIVE、无 node/edge/outbox/blob_refs | 全回滚 |
| finalTx _persistCore CAS_CONFLICT | 无部分 Node/Edge/Outbox/BlobRef | 全回滚 |
| finalTx _persistCore BLOB_BUSY | 无提交 | 无幽灵 |
| finalTx 授权被撤销（T1→T2） | 无提交 | TxAbort |
| agent 在 T1→T2 禁用 | 无提交 | TxAbort |
| ACTIVE 复用：T1→T2 被冻结 | 无提交 | TxAbort |
| ACTIVE 复用：对象 gen 改变 | 无提交 | TxAbort |
| ACTIVE reused 不应调 commitReservation | 无 WRITING token 残留 | 断言未调用 commit |

---

## 2. P1-02 延迟 Writer 与 gen0 孤儿闭环

### 2.1 时序（完整收敛）
```
t0 A reserve gen0; 挂起
t1 B takeover(gen0 WRITING 过期) → 旧 gen0 DELETING + 新 gen1 WRITING + gen0 pending task
t2 Worker 对 gen0 cleanup → unlink(genRefFor(ref,0)) → task done
t3 A 恢复写 gen0 物理文件（迟到，写同 hash 内容也有可能）; commit gen0 → token 失效 → 拒绝
t4 维护 Worker 周期对账：物理枚举 Blob Root 发现 genRefFor(ref,0) 存在
t5 判定 gen0 是否合法保留（见 2.2）→ 若不合法 → registerOrphanTask(pending, gen0)
t6 Worker 领取 orphan → unlink → done（幂等；ENOENT=absent 也 done）
```

### 2.2 gen0 合法保留条件（修正——不再以「hash 相等」单独判定）
迟到旧 Writer 写的是内容寻址的**同 hash** 内容，故「物理文件 hash == 当前对象 content_hash」不足以免删。**gen0 合法保留当且仅当**：
- `blob_objects` 该 ref 当前是 `ACTIVE` **且** `gen===0`（即 gen0 就是当前世代）；**或**
- 存在一条**活跃 `blob_refs` 引用其 `gen===0`**（有有效引用）。
否则（对象当前 gen>0，或 gen0 无有效引用）→ gen0 迟到文件**必须进入清理**，即便 hash 相等。
> 注：在 `blob_refs.gen ≡ blob_objects.gen` 不变量下，第二条件（活跃 gen0 引用）与第一条件（ACTIVE 且 gen0）基本等价；保留第二条件作防御性冗余（防未来 ref 与对象 gen 短暂解耦）。

### 2.3 ReconcileFile / 安全枚举扩展
- `ReconcileFile` 增加 `fileHash`（`sha256:...`，安全枚举读取实际文件计算）与 `kind`（`'main'|'archive'`）、`gen`、`pathType`（见下）。
- 安全枚举：**将 `down-preflight.builtinEnumerate` 导出并抽成分级分类器**（现为模块私有 `down-preflight.ts:51`，仅返回带 marker 的路径字符串，`.gN/.tmp/.del/symlink` 分级逻辑内联在 `downPreflight` `down-preflight.ts:127-143`）。分类：
  - canonical gen0（无 `.gN` 后缀）；
  - `.gN`（`\.g\d+$`）世代文件；
  - `.tmp-*` 发布残留；
  - `.del-*` 删除隔离残留；
  - symlink / reparse → 专用 marker 阻断（绝不跟随）；
  - 无法安全读取（EACCES/EIO/ELOOP）→ 阻断上报告警，**不擅自删除**。
- 计算实际文件 hash：`BlobStore.readVerified` 同源安全句柄读 + `sha256`；读取失败即「无法安全读取」。
- **身份/幂等/重试**：`registerOrphanTask` 继续用 `INSERT OR IGNORE` + `changes===0` 回查（`scanner.ts:32-73`），kind/gen/identity 冲突 fail-closed；幂等重试不重复登记。

### 2.4 恢复 Worker 的实际生产调度（谁/何时/如何）
- **受信任维护 Worker**（M1-C 新增，属于 `MaintenanceApi` 面，不暴露给 Agent/MCP）在以下时机执行：
  1. **启动时**：`maintenance.reconcile()` 内先做一次完整对账（含物理枚举 + 过期 WRITING 接管）。
  2. **运行期周期**：定时器（`RECONCILE_INTERVAL_SECONDS`，默认 60s，可配）再次执行；每次先「过期 WRITING 接管」，再「物理枚举→孤儿登记→cleanup」。
  3. 发现过期 WRITING → 调用 `takeoverReservation(db, {...})`（`reservation.ts:207`，连 D2 原语）。
  4. 迟到旧代文件持续扫描直至收敛：清理完成后若 t5 之后又因迟到写盘出现，下一轮枚举仍会发现（物理存在）→ 再次登记 orphan。
- **接入点**：新建 `MaintenanceApi.reconcileBlobsReservations()`（或并入现有 `reconcile()`），内部：
  ```
  ① SELECT expired WRITING → takeoverReservation（幂等 changes===1）
  ② builtinEnumerate → 分类 → registerOrphanTask / 上报无法安全读取
  ③ runCleanup（现有）
  ```
- **参数/重试/告警**：`RECONCILE_INTERVAL_SECONDS`、每轮最多处理量 `SCAN_LIMIT`；失败重试（下一轮）；可观测：本轮登记数/失败/无法安全读取数写日志与指标（M1-C 先用结构化日志）。

### 2.5 新增测试
- `delayed-old-writer-after-cleanup`：t0-t6 全流程，gen1 完好。
- Cleanup done 后迟到文件**再次出现** → 下一轮收敛。
- 扫描期间文件**尚未发布**（半写 `.tmp-*`）→ 下一轮发现迟到。
- **gen0 合法引用不误删**（对象 ACTIVE gen0 或有活跃 gen0 引用）。
- **gen0 无引用迟到文件（同 hash）仍清理**。
- gen1 文件不受 gen0 清理影响。
- 连续多轮 reconcile 最终收敛（幂等）。

---

## 3. P1-03 ACTIVE quarantine 完整状态闭环

### 3.1 `freezeActiveObject` 完整身份 CAS
- 新增受信任维护原语（**不向业务层开放**）：
  ```
  freezeActiveObject(db, {owner_key, blob_ref, kind, expectedGen, expectedContentHash, reason}):
    UPDATE blob_objects
      SET quarantine_reason=:reason
      WHERE owner_key=:owner AND blob_ref=:ref AND kind=:kind
        AND gen=:expectedGen AND content_hash=:expectedContentHash
        AND state='ACTIVE'
        AND quarantine_reason IS NULL            -- 已是冻结则不重复
    — changes!==1 → STATE_CONFLICT（对象已变化/已被冻结，不盲目覆盖）
  ```
- **CAS 防误冻结**：expectedGen/expectedContentHash 精确匹配，不冻结已变化的新世代。

### 3.2 冻结的完整调用链（防绕过——六条，补齐 registerBlobRef 复活 + claim/cleanup 两条边）
1. **reserveGeneration 的 ACTIVE 分支**：必须改为 `... WHERE state='ACTIVE' AND quarantine_reason IS NULL`；含 quarantine 的 ACTIVE **不返回 reused**（返回 `QUARANTINE`/`BLOB_BUSY`）。—— `reservation.ts:95-98` 现状无条件 `reused`，需修。
2. **ACTIVE 复用 finalTx**（§1.3）再次检查 `quarantine_reason IS NULL`。
3. **registerBlobRef 不得绕过冻结**：
   - 主登记路径（对象 ACTIVE）前核对 `state='ACTIVE' AND quarantine_reason IS NULL`，冻结态拒绝。
   - **建/复活分支（`!existing || state='DELETED'` 的 `ON CONFLICT DO UPDATE SET state='ACTIVE' ...`）必须显式清 `quarantine_reason=NULL`**（当前 `blob-lifecycle.ts:65-75` 不清），杜绝「DELETED + 陈旧 quarantine 复活」跑出「ACTIVE + 陈旧 quarantine」卡死态。
4. **claimForDeletion / runCleanup 的 quarantine 处理契约**：对冻结态对象的 purge 擦除是否允许需明确——M1-C 规定：**允许 purge 擦除冻结对象**，但 `claimForDeletion`（ACTIVE→DELETING）与 `runCleanup`（DELETING→DELETED）在推进时**清空 `quarantine_reason`**（对象离开 ACTIVE 生命周期，陈旧 quarantine 一并失效），避免陈旧 reason 残留、使 `unfreezeActiveObject.reasonMatches` 无法命中。
5. **普通 commit/takeover 不得清除 ACTIVE 冻结**：两者只作用于 WRITING（`quarantine_reason IS NULL` 谓词已有），不触碰 ACTIVE。
6. **ACTIVE 解冻走独立 `unfreezeActiveObject`**（§3.3），不能用 clearQuarantine（仅 WRITING）。

### 3.3 ACTIVE 解冻/人工维护流程（fail-closed）
- 当前 `clearQuarantine` 仅支持 WRITING（`reservation.ts` 现状），**不能直接恢复 ACTIVE**。新增受信任 `unfreezeActiveObject`：
  ```
  unfreezeActiveObject(db, {owner_key, blob_ref, kind, expectedGen, expectedContentHash, reasonMatches}):
    # 前置：维护者已用 readVerified 确认物理文件 hash == expectedContentHash（kind 一致）
    UPDATE blob_objects SET quarantine_reason=NULL
      WHERE owner/ref/kind/gen/content_hash/quarantine_reason=reasonMatches 精确匹配
        AND state='ACTIVE'
    — changes!==1 → 保持冻结（校验失败或身份不符）
  ```
- 人工流程：**保持冻结** → 恢复目标物理内容 → `readVerified(expectedHash)` 校验 → 用 expected gen/hash/reason 做 CAS 解冻；任何校验失败**继续保持冻结**。
- **物理内容无法恢复** → 继续 fail-closed，绝不把损坏 ACTIVE 重新开放（宁可人工重建走新 gen，不开放损坏文件）。

### 3.4 并发测试
- 冻结 × ACTIVE 复用 × registerBlobRef × Node 写入同时发生 → 均不得绕过冻结提交。
- 冻结后 reserveGeneration 不复用、registerBlobRef 拒绝、commit/takeover 不清冻结。

---

## 4. P1-04 BM25 完整可实施设计

### 4.1 `search_terms` DDL（新迁移，D1 之前）
```sql
CREATE TABLE search_terms (
  term        TEXT NOT NULL,                 -- 小写规范化 token
  revision_id TEXT NOT NULL,                 -- 指向 nodes.revision_id
  tf          INTEGER NOT NULL,              -- 该 term 在本文档的 term frequency
  PRIMARY KEY (term, revision_id),           -- (term,revision_id) 唯一
  FOREIGN KEY (revision_id) REFERENCES nodes(revision_id) ON DELETE CASCADE
);
CREATE INDEX idx_search_terms_rev ON search_terms(revision_id);  -- revision 维度删除/维护
```
（`revision_id` 已是 `nodes` 主键/唯一标识；文档级加密/敏感级不落此表，检索时 JOIN nodes 做权限。）

### 4.2 分词与 tf 规则
- 分词：小写化 + 按非字母数字分隔；英文按词；中文 M1-C 用单字/二元组（slog 降级，署名验收）。停止词白名单（M1-C 用简单英文 stopwords；中文无 stopword）。
- `tf = 同 revision 内该 term 出现次数`；同文档同 term 合并（主键去重后 `INSERT ... ON CONFLICT(term,revision_id) DO UPDATE SET tf=tf+excluded.tf`）。
- 内容来源：`content_ref` 指向 blob 的真实全文（首次发布或 revive 后）；MINIMIZED/STUB 用 `stub_summary`。
- 分词可在**事务外预计算**（token 列表），但**索引行写入必须纳入 Persist 最终事务**（See 4.4）。

### 4.3 BM25 公式
```
BM25(D,Q) = Σ_{q∈Q} IDF(q) · ( f(q,D)·(k1+1) ) / ( f(q,D) + k1·(1 - b + b·dl(D)/avgdl) )
IDF(q) = ln( 1 + (N - df(q) + 0.5) / (df(q) + 0.5) )
k1 = 1.2, b = 0.75
```
- `N` / `avgdl` / `df(q)` 均基于**完整可见语料** `V(auth)`（见 4.5），**不是**只含查询词命中文档的 `term_tf`。

### 4.4 原子一致性（节点 ↔ search_terms）
- 分词在事务外预计算（纯函数）。
- 索引行写入进 **Persist 最终事务**（`_persistCore` 内）：与 Node/Edge/Outbox/BlobRef 同事务；或用「index-ready 状态门控」：只有索引行已写入才把 node 标记为可召回。M1-C **选择前者**（同步索引，Remember 成功 ⇒ Recall 立即可见；小库可接受）。
- Minimize/Revive/Purge：在其各自事务内同步增删 `search_terms`（purge 删除该 revision 全部 term；minimize 替换为摘要 term；revive 重建全文 term），保证原子。
- 后台异步批处理仅作后续优化，**不得破坏首版一致性**。

### 4.5 可见集合与统计（完整映射 isVisible）
- `V(auth)` 完整映射 `isVisible()` 规则（**必须给出可证明等价的 SQL，不以占位符交付**）：
  - owner 隔离；agent_persona/private_annotation 归属（agent_id===auth.agentId）；project 成员（project_id∈projectIds）；global 可读（canReadGlobal）；visibility owner/project_agents/all_agents/shared_list；敏感级。
  - **敏感级映射为数值**（不字符串比较）：`normal=0 / sensitive=1 / restricted=2`；**无 overlay 行 → 默认 normal（0）**（`COALESCE`/`so.value IS NULL`）。
  - 查询 scope（sc.layer/project_id/agent_id）叠加，非成员 project 直接短路。
- **等价性证明**：6-CTE 无 JS 兜底，故可见 SQL 谓词必须与 `isVisible(auth, scope, sensitivity)`（`auth/context.ts:87-134`）逐分支等价；测试中把「6-CTE 可见 revision_id 集合」与「`isVisible` 过滤后的集合」逐行 diff 一致（含 owner/project_agents/shared_list/canReadGlobal/persona/annotation）。
- 相关统计全部基于 `V(auth)`：`N=|V|`、`df(q)`、`avgdl`、每文档 `dl`（=该 revision 全部 term tf 总和）。

### 4.6 计算 SQL（拆 6 CTE，合法结构）
```sql
-- ① visible_docs：当前可见且索引已就绪的全部文档
WITH visible_docs AS (
  SELECT DISTINCT n.revision_id
  FROM nodes n
  LEFT JOIN sensitivity_overlay so ON so.node_id = n.node_id
  WHERE n.version_state='CURRENT'
    AND n.owner_id = :owner
    AND (so.value IS NULL OR
         CASE so.value WHEN 'normal' THEN 0 WHEN 'sensitive' THEN 1 ELSE 2 END <= :max_level)
    AND ( layer-visibility 条件 )          -- map isVisible 全规则
    AND ( visibility 条件 )
    AND ( scope 条件 )
    AND EXISTS (SELECT 1 FROM search_terms st WHERE st.revision_id=n.revision_id)  -- 索引就绪
),
-- ② doc_lengths：每篇文档全部 term tf 总和
doc_lengths AS (
  SELECT st.revision_id, SUM(st.tf) AS dl
  FROM search_terms st JOIN visible_docs v ON v.revision_id=st.revision_id
  GROUP BY st.revision_id
),
-- ③ corpus_stats：N、avgdl（基于完整可见语料）
corpus_stats AS (
  SELECT COUNT(*) AS N, COALESCE(AVG(dl),0) AS avgdl FROM doc_lengths
),
-- ④ query_tf：本次查询词的 tf
query_tf AS (
  SELECT st.revision_id, st.term, st.tf
  FROM search_terms st JOIN visible_docs v ON v.revision_id=st.revision_id
  WHERE st.term IN (:q_terms)
),
-- ⑤ doc_freq：在完整可见语料中计算每个查询词的 df
doc_freq AS (
  SELECT st.term, COUNT(DISTINCT st.revision_id) AS df
  FROM search_terms st JOIN visible_docs v ON v.revision_id=st.revision_id
  WHERE st.term IN (:q_terms)
  GROUP BY st.term
)
-- ⑥ 打分/排序（BM25；N/avgdl 来自 corpus_stats，非 term_tf）
SELECT qt.revision_id,
       SUM( ln(1+(cs.N - dff.df + 0.5)/(dff.df + 0.5)) *
            (qt.tf*(1.2+1)) / (qt.tf + 1.2*(1 - 0.75 + 0.75*dl.dl/cs.avgdl)) ) AS score
FROM query_tf qt
JOIN doc_lengths dl ON dl.revision_id=qt.revision_id
JOIN doc_freq dff ON dff.term=qt.term
CROSS JOIN corpus_stats cs
GROUP BY qt.revision_id
ORDER BY score DESC;
```
（`doc_freq` 基于 `visible_docs` 全集合，非 `query_tf`；`corpus_stats`/`doc_lengths` 同快照。）

### 4.7 一致性/竞态
- 全部分析在**单条 SELECT（6-CTE 是单语句）**内完成 → SQLite 单语句天然快照一致；**若实现拆分多语句必须显式 `BEGIN`（只读）**保证同一快照。
- Remember 成功后 Recall 立即可见（同步索引，4.4）。
- Minimize/Revive/Purge 与索引变更原子（4.4）。

### 4.8 真实 SQLite 测试
- N/df/avgdl 正确性；**非命中文档仍计入 N/avgdl**。
- 敏感级边界（0/1/2）；无 overlay 行可见。
- 跨 owner/agent/project 评分隔离。
- 并发 Remember/Recall；Minimize/Revive/Purge × Recall 并发快照。
- **索引更新失败时不出现「已成功发布但不可 Recall」**（finalTx 原子：要么都成功要么都回滚）。

---

## 5. P1-05 可信 MemoryService / PersistPort 边界（恢复）

```
Agent / MCP Adapter
   │   只持有 MemoryService：remember(content, scope, auth) / recall(q, auth) / query(q, auth)
   ▼
MemoryService（业务编排 + 权限执行 + Body 构造 Node）
   │   只依赖 storage facade.service (get/query) + 窄化 PersistPort.persistBlob
   ▼
PersistPort（窄接口）：
   persistBlob(content: Buffer, meta: {kind:'main'|'archive'}, auth): Promise<BlobHandle>
   —— 唯一物理写入 + Reservation 入口；不暴露 StorageTx / BlobStore / raw DB / provider
   ▼
SqliteStorageProvider（内部私有持有 BlobStore + 事务原语）
```
- **接口定义**：
  - `MemoryService`：`remember(blob, scope, provenanceFields, auth)`、`recall(query, auth)`、`query(query, auth)`；**只读 + 受信任写入编排**。
  - `PersistPort`：`persistBlob(content, meta, auth)` → `{ref, hash, gen}`；**不含** `putWithRevision`/`minimize`/`revive`/`purge`/`registerBlobRef`/`reserveGeneration`/`blobRef`。
  - `StorageTx`：仅 MemoryService 内部持有（接口不导出给 MCP）。
- **createStorage 隔离延续**（`factory.ts`）：`service` 冻结、无维护方法；`maintenance` 无业务方法；`PersistPort` 由服务层组装时从 provider 内部窄化构造，**不下放**到 MCP/Agent。
- **禁止访问**：Agent/MCP 不得持 BlobStore、raw DB、底层 provider、StorageTx、reserve/commit/takeover 原语。

---

## 6. P1-06 Blob 身份内部派生规则（恢复）

- `ownerId` ← 经验证 `AuthContext.ownerId`（服务端可信）。
- `ownerKey` ← `ownerKeyFor(ownerId)` **服务内部**。
- `contentHash` ← `sha256(规范化后真实内容)`（content 规范化：UTF-8、去 BOM、NFC/按需）；**服务内部**。
  - **单一规范化函数**贯穿「派生 contentHash」与「write 时 hash」：`normalizeContent(content)` 与落盘 hash 必须用同一函数，否则派生 hash 与 write 落盘 hash 分叉（现状 `sha256` 不规范化，`blob-store.ts:105-106` 直接 hash buf）。
- `blobRef` ← `BlobStore.mainRefFor(ownerId, contentHash)` / `archiveRefFor(...)` **确定性内部生成**。
- `gen`/`token`/`reserveAt` ← 只能由 Reservation 原语产生；**外部不得传入**。
- **外部禁止传入**：任意 blobRef、ownerKey、contentHash、物理路径、Reservation handle。
- **ACTIVE reused 校验**（§1.3 + §6.2）：核验真实世代(realGen)/kind/contentHash/quarantine/物理文件。

### 6.1 remember/persist 完整参数接口
```
MemoryService.remember(input, auth):
  input = {
    content: string|Buffer,          // 用户业务内容（唯一来自用户的原始数据）
    scope: { layer, project_id?, agent_id?, visibility, shared_with },  // 归属语义（用户声明 + 服务端校验）
    sensitivity: 'normal'|'sensitive'|'restricted',
    modality: 'text',
    provenanceFields: { method, source_refs?, confidence },  // 部分用户提供
  }
  （结构来自 AuthContext.ownerId/agentId，不来自用户；revision_id/node_id/seq 服务端生成）

PersistPort.persistBlob(content, { kind: 'main' }, auth):
  入参 = content + kind + auth（仅此三者）
  内部派生 = ownerKey/contentHash/blobRef/gen/token/reserveAt（全部服务端）
  返回 = { ref, hash, gen }（只读结果，不泄露 token/reserveAt）
```

---

## 7. D5 Token 算法策略收紧（M1-C 最小二选一）
**只能采用其一**：
- **A.** 固定单一算法（如 HS256），服务端**固定配置**并**拒绝任何其他 alg**；若允许多个 HS256 key，`kid`（若存在）**只映射到 HS256 key**。token header 声明的 alg 若 ≠ 固定值 → 拒。
- **B.** 立即实现 `kid → 固定算法 → 对应密钥类型` 的严格映射；**验证时 token header 的 `alg` 必须等于 kid 映射表中该 kid 声明的算法**（杜绝 header 谎报 alg、kid 指向不同算法族的混淆）；密钥类型与算法族绑定。

**不得**允许多算法共用未绑定类型的密钥逻辑、再推迟防混淆到完整初版。

保留 v3.1 其余要求：iss/aud 校验、exp/iat/nbf（时钟偏差 ≤60s）、kid 可信环、jti 撤销、Agent 禁用即时拒绝、Recall/Persist 每次 `verify()` 生效、多实例共享撤销数据。
**撤销记录清理**：撤销表不因 TTL 清理导致仍在有效期的 token 重新有效——`cleanup` 只删除「`exp` 已过 + 撤销记录写入时间早于 `exp`」的行；对未过期 jti 永不删。

---

## 8. 现有能力 vs 新增能力对照
| 能力 | 现有（代码依据） | M1-C 新增 |
|---|---|---|
| finalTx 失败回滚 | ⚠️ `withTx` 返回 {ok:false} 仍 COMMIT（`sqlite-provider.ts:108`） | `_persistCore` 抛 TxAbort + 外层映射 TxResult |
| ACTIVE 复用 | ⚠️ `reserveGeneration` 无条件 reused、不查 quarantine（`reservation.ts:95-98`） | 复用在 finalTx 重校验 + quarantine fail-closed |
| quarantine | ⚠️ 仅 `state='WRITING'`（`reservation.ts:294-299`） | `freezeActiveObject`(ACTIVE CAS) + `unfreezeActiveObject` |
| WRITING 接管 | ⚠️ `takeoverReservation` 无生产调用（`reservation.ts:207`） | 维护 Worker 周期 `reconcileBlobsReservations()` |
| 迟到文件枚举 | ⚠️ `scanner` 仅 DB 对账、`ReconcileFile` 无 fileHash（`scanner.ts`） | 安全物理枚举 + fileHash + gen0 判定 |
| BM25 | ❌ LIKE + score 1.0（`sqlite-provider.ts`） | `search_terms` + 6-CTE + 单快照统计隔离 |
| Token | ❌ 无 identity 层 | HS256 固定(或 kid 严格映射) + 撤销表 |

## 9. M1-C 最小 vs 完整初版
| 项 | M1-C 最小 | 完整初版 |
|---|---|---|
| ACTIVE 损坏修复 | fail-closed 冻结 + 人工（不自动重建） | 自动重建（后续） |
| BM25 中文分词 | 单字/二元组降级 | 专有分词 |
| Token 算法 | 固定 HS256（或 kid 严格映射） | 多 kid 轮换 + 宽限 |
| 索引一致性 | 同步（finalTx 内） | 后台批处理（可选优化，不破坏一致性） |
| 撤销清理 | 仅删已过期记录 | 时间戳 + 宽限 |

## 10. 工作包依赖（不变）
W5 → W6 → W1 → W3 → W2 → W4 → W8 → W9 → W10。

## 11. 逐项关闭说明
- **P1-01**：§1 两路径 + TxAbort + revifyAuth + 8 注入测试 → 关闭。
- **P1-02**：§2 收敛时序 + gen0 合法保留（非仅 hash）+ ReconcileFile.fileHash + 调度 + 7 测试 → 关闭。
- **P1-03**：§3 freezeActiveObject CAS + 调用链五条 + unfreezeActiveObject + 并发测试 → 关闭。
- **P1-04**：§4 DDL/分词/公式/6-CTE/生命周期/一致性/8 测试 → 关闭。
- **P1-05**：§5 边界恢复 → 关闭。
- **P1-06**：§6 派生规则 + 接口 → 关闭。
- **D5**：§7 算法收紧 + 撤销清理 → 关闭。

## 12. 不修改事项与技术异议代码依据
- **不改 `withTx`**：其「返回 {ok:false} 仍 COMMIT」是 minimize/purge 既有语义；persist 通过 TxAbort 规避，不影响它们（`sqlite-provider.ts:103-118`）。
- **`reserveGeneration` ACTIVE 分支需改**（加 quarantine 谓词）——这是 P1-03 的代码需求，属「新增修改」而非「误写已具备能力」；现状确无条件 reused（`reservation.ts:95-98`）。
- **`clearQuarantine` 仅 WRITING**：故 ACTIVE 解冻需新 `unfreezeActiveObject`，不误用（`reservation.ts`）。
- **物理枚举未接线**：`scanner.ts` header 明示「文件系统枚举由维护面完成」——P1-02 物理发现为新增工作，非已成能力。
- **无新增 P0 数据安全缺口**；P2（中文分词/撤销表 TTL）/P3（密钥宽限配置化）继续进 backlog，不升级。

（v3.2 不含生产代码；仅文档修订。）