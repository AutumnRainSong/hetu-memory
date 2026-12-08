# HeTu · M1-C 最终设计冻结（v3.2.2）

> **状态**：设计冻结候选（R4 冻结，不启动生产代码，等 ChatGPT 主审最终批准后进入 W5→W6→…→W10）。
> **基线**：`r4/employee1-continuation` @ `92a2f7b`（v3.2.1）→ 本版本 v3.2.2 全量收敛 P1-01..06、P1-A..F + D1..D5。
> **配套**：`M1-C-D1-D5-APPENDIX.md`（v3.2.2，与本文件同版本、不冲突）。
> **范围**：M1-C = Remember → Persist → Recall + 权限链 + MCP 真实接入；不含 supersede(M2)/向量(M4)。

---

## 0. 版本与三方基线声明
- 本文件 = M1-C **唯一设计实施计划**，取代旧 PREP 与 v1/v2/v3/v3.1/v3.2/v3.2b/v3.2.1 中的冲突表述。
- 三方对照基线：R4 代码 `4f029da`；设计 v3.2b `baf03c9`；v3.2.1 `92a2f7b`。所有历史已通过结论（P1-01..06、D1..D5、P1-A..F）均已保留并映射到本版章节（见 §12 决策总表 + §14 关闭矩阵）。

---

## 1. P1-01 最终事务两条路径（保留并补强）

### 1.1 事务失败信号
- `withTx(fn)`（`sqlite-provider.ts:103-118`）：正常返回含 `{ok:false}` 会 `COMMIT`，仅 `throw` 触发 `ROLLBACK`。
- 新增 `class TxAbort extends Error`；`_persistCore` 对**任何非成功结果抛 `TxAbort`**（CAS/权限/BLOB_BUSY/边端点/授权失效/对象状态变化）。
- **不改 `withTx`**（不扰动 minimize/purge 既有语义）。
- 回滚后由**业务边界**（外层 catch）`mapTxAbort` → 稳定 `TxResult`，不抛到 MCP/Agent。

### 1.2 路径 A —— 新 Reservation（含 compensation）
```
persistMemory(command, principal, cas?):
  a = verifyClaim(principal)                       // §6
  (ownerKey, blobRef, contentHash) = derive(command.content)
  [T1] r = withTx(() => reserveGeneration(db,{owner_key,blob_ref,kind:'main',content_hash}))
        if !r.ok → STATE_CONFLICT
        (gen, token, reserveAt) = r
  [事务外] BlobStore.write(genRefFor(blobRef, gen), canon); readVerified(...)
  [T2] try {
         withTx(() => {
           if (!reverifyPrincipal(principal, {scope, cap:'memory:write'})) throw new TxAbort('AUTH')
           const c = commitReservation(db,{...,gen,reserveToken:token,reserveAt,contentHash})
           if (!c.ok) throw new TxAbort('COMMIT')
           return this._persistCore(command, principal.authContext, cas)   // Node/Edge/Outbox/BlobRef/search_terms
         })
       } catch (e) {
         if (e instanceof TxAbort) { await this.compensate(ownerKey, blobRef, gen, token, reserveAt); return mapTxAbort(e) }
         throw e
       }
```
- **最终事务**（`_persistCore` 内，同一边界）：`commitReservation` + Node + Edge + Outbox + BlobRef + **search_terms** 原子提交。

### 1.3 路径 B —— ACTIVE 复用（不 commitReservation）
```
reserveGeneration 返回 reused → [T2] withTx(() => {
  if (!reverifyPrincipal(...)) throw TxAbort('AUTH')
  obj = SELECT state,gen,kind,content_hash,quarantine_reason FROM blob_objects WHERE owner/ref
  if (!obj || obj.state!=='ACTIVE' || Number(obj.gen)!==expectedGen || obj.kind!=='main'
      || obj.content_hash!==contentHash || obj.quarantine_reason IS NOT NULL) throw TxAbort('REUSE_VALIDATE')
  if (!readVerified(genRefFor(ref, expectedGen), contentHash)) throw TxAbort('FILE_MISMATCH')
  return this._persistCore(command, principal.authContext, cas)   // 只登记，不写、不 advance gen、不 commitReservation
})
```
- `expectedGen` = T1 读到的 realGen，做 CAS；T1→T2 被冻结/change gen → 不命中 → TxAbort。

### 1.4 时序图（两路径，事务内外标明）
见附录 §时序图。

---

## 2. P1-02 / P1-A Reservation 补偿 + 延迟 Writer 恢复

### 2.1 唯一精确补偿原语 `abortReservationExact`
```
abortReservationExact(db, {owner_key, blob_ref, kind, gen, reserveToken, reserveAt}):
  UPDATE blob_objects SET state='DELETING', reserve_token=NULL, reserve_at=NULL
    WHERE owner_key=? AND blob_ref=? AND gen=? AND kind=? AND state='WRITING'
      AND reserve_token=? AND reserve_at=?                -- ★ 精确身份 CAS
  if changes !== 1 → { ok:false, error:'STATE_CONFLICT' }   -- 不覆盖
  INSERT INTO blob_cleanup_tasks(owner_key,blob_ref,kind,gen,status,'pending',NULL,...)  -- 同一事务
  return { ok:true }
```
- **原子三件事**：WRITING→DELETING + 清 token/at + pending task（同事务）；**task 插入失败 → 整个操作回滚**（调用方 withTx，或本原语内 `BEGIN IMMEDIATE` + `SAVEPOINT`/异常回滚）。
- 旧 `abortReservation`（缺 reserveAt，`reservation.ts:259-285`）**废弃**（或留兼容壳仅对无 `reserveAt` 的历史数据），新路径一律用 Exact。

### 2.2 五类失败路径补偿
| 失败点 | DB 状态 | 物理文件 | 立即清理? | 登记 task? | 重读? | 防删 ACTIVE/新 gen |
|---|---|---|---|---|---|---|
| BlobStore.write 失败 | 仍 WRITING(gen,token,at) | 无（或半写 `.tmp`） | 可 abort | Exact 转 DELETING+task | 否 | 无 ACTIVE |
| readVerified 失败(Hash 不符) | 仍 WRITING | gen 文件存在（坏） | abort + unlink gen 文件 | Exact 内部已登记 | 否 | 无 ACTIVE |
| T2 业务(CAS/权限/BLOB_BUSY) | T2 已 ROLLBACK，回 WRITING | gen 文件存在 | abort + unlink | Exact + unlink 后同 task | 否 | 无 ACTIVE |
| T2 DB 异常(throw) | 回 WRITING（取决于异常点） | 可能 gen 文件 | 先重读再定 | 视重读结果 | **是** | 是 |
| COMMIT 结果不确定 | **未知** | 未知 | **重读后才定** | 视重读 | **是（独立读路径）** | 是 |

### 2.3 COMMIT 不确定性（关键）
```
after commit throw:
  re = SELECT state,gen,reserve_token,reserve_at FROM blob_objects WHERE owner/ref   // 独立有效读路径（非失败事务内）
  if re.state==='ACTIVE' && re.gen===G       → 已提交成功 → **绝不 unlink / 不登记 task**；幂等复查返回
  else if re.state==='WRITING' && gen===G && token/at 匹配 handle → abortReservationExact + unlink(genPath)
  else (被 takeover/其他 Worker 推进)              → 只针对旧 gen G：registerOrphanTask(gen=G)（若物理在）；不碰新 gen
```
- **发现已 ACTIVE 绝不删该 gen 物理文件**；被接管只处理明确旧 gen。

### 2.4 旧调用点迁移（全面清点）
| 位置 | 现状 | v3.2.2 方案 |
|---|---|---|
| `sqlite-provider.abortOrphanGen`（:122-142） | 空 token、忽略返回、先 unlink 再登记 | **重写**为 `abortReservationExact` + 按 2.3 重读判定；先判定身份再 unlink |
| `revive()` Reservation 失败（:527/:539） | 调 `abortOrphanGen` | 迁移到 Exact 补偿 |
| `revive()` ACTIVE 复用文件缺失补写（:542-549） | 直接 write 同 gen | 改为冻结流程（§4.4），不再直写 |
| `recordOrphanForCleanup`（lifecycle-cas:78） | 无身份 INSERT | 仅用于「无对象行」孤儿；有对象行的补偿一律 Exact |
- 旧调用路径不得成为新协议旁路；Exact 是唯一「WRITING 补偿」入口。

### 2.5 延迟 Writer 恢复（保留 P1-02）
- takeOVer 精确 CAS（`owner/ref/kind/gen/token/at/state=WRITING` 过期）→ 旧 gen DELETING + 新 gen+1 WRITING + 旧 gen pending task。
- 旧 Writer 迟到写 gen0：因 token 失效 commit 拒绝；物理 gen0 由周期对账发现。
- **gen0 合法保留**：对象 `ACTIVE 且 gen=0` **或** 存在活跃 `gen0 引用`；否则即便 hash 相等也清理（防御性冗余标注）。
- 生产调度（§8.2）。

---

## 3. P1-03 / P1-D ACTIVE quarantine 与主区/Archive 生命周期

### 3.1 主区 Blob（main）
- 创建/恢复**必须**走 `persistMemory`：Reserve→Write(gen)→Verify→Commit→BlobRef。
- **移除 registerBlobRef 的 DELETED→ACTIVE 复活**（`blob-lifecycle.ts:65-75`）；主区 DELETED 恢复一律走 Reservation。
- ACTIVE 复用走路径 B（§1.3）；ACTIVE 文件缺失/Hash 不符 → freeze（§3.3），**不直写**。
- 物理文件缺失/Hash 不符/generation 变化/quarantine/删除中 → 各态 fail-closed（§3.3 状态图）。

### 3.2 Archive Blob（独立安全创建/复用，不破坏同 owner 去重）
- **现状**：`minimize()` 先写 archive 文件 → `registerArchiveForMinimize()` → `registerBlobRef()`（`kind='archive'`），依赖通用 `!existing||DELETED` 复活分支。
- **v3.2.2 拆分**：为主区与 Archive 引入**独立内部登记原语**，禁止用一个无约束的通用复活分支。
  - **Archive 新对象**：`archiveReserve → write → readVerified → finalTx(archive Commit + archiveBlobRef + Minimize CAS)`。
  - **Archive 已 ACTIVE**：核对 `gen/kind/hash/quarantine/物理文件` → 最终事务登记引用（复用）。
  - **Archive DELETED**：不得经通用 `registerBlobRef` 直接复活；需 `archiveReserve` 新 gen 重建。
  - **Minimize CAS 失败**：只撤销「本次新增」archive 引用（`removeBlobRef` 精确 gen/node/rev），归零走 `claimForDeletion`（原子认领）→ 无幽灵引用、可 reconcile。
  - **归档写入失败**：`abortReservationExact`/孤儿登记，留下可追踪任务。
  - **同 owner 同内容 Archive 跨 Revision 去重**保持；**多 Revision 共享 archive 不误删**（引用计数 + 原子认领）。
  - 原 Archive Cleanup/Purge 流程继续沿用（kind='archive' 路径不变）。

### 3.3 ACTIVE quarantine 状态图 + 调用链
```
                      ┌──────────────────────────────────────────────┐
正常 ACTIVE ──复用校验失败(文件缺/hash不符/kind不符)──▶ FROZEN(quarantine_reason, freezeActiveObject CAS)
   │  (kind不符 直接 STATE_CONFLICT；文件问题走 FROZEN)              │
   │ recent/复用 均拒；registerBlobRef 拒；commit/takeover 不清      │
   │                                                               ▼
   │                                      维护恢复: 恢复物理内容 → readVerified(预期hash)
   │                                       → unfreezeActiveObject(expected gen/hash/reason CAS)
   │                                                     │ 校验失败/CAS 失败 → 保持 FROZEN
   └─────────────────────────────────────────────────────┘
   purge/claimForDeletion 可擦除 FROZEN → 清 quarantine_reason → DELETING → DELETED
```
- 调用链八处（`freezeActiveObject`/`unfreezeActiveObject`/`reserveGeneration`(ACTIVE 拒 quarantine)/`registerBlobRef`(拒+主/archive 拆分)/finalTx 复用(再查)/`claimForDeletion`(擦除清 reason)/`runCleanup`(清 reason)/`takeoverReservation`(仅 WRITING 不动 ACTIVE)）。
- `freezeActiveObject`：CAS `${owner/ref/kind/gen/content_hash/state='ACTIVE'/quarantine IS NULL}`。
- `unfreezeActiveObject`：**readVerified 前置** + CAS `${owner/ref/kind/gen/content_hash/quarantine_reason=reasonMatches/state='ACTIVE'}`；失败保冻结。

### 3.4 `revive()` 旧路径兼容（C.4）
- 现状 `revive()` ACTIVE 复用文件缺失时直接 `blobs.write` 补写同 gen（`sqlite-provider.ts:542-549`）。**这绕过 freeze**。
- v3.2.2：revive 复用校验阶段若 `readVerified` 失败或文件缺失 → 走 `freezeActiveObject`（告警）→ 返回 `STATE_CONFLICT`/`ARCHIVE_MISSING`；**不得直写**。只有 freeze 后维护者 `unfreezeActiveObject`（readVerified 通过）才恢复；随后 revive 的 ACTIVE 复用（路径 B）正常登记引用。

---

## 4. P1-04 / P1-E BM25 完整生产与检索

### 4.1 数据结构
```sql
CREATE TABLE search_terms (
  term TEXT NOT NULL, revision_id TEXT NOT NULL, tf INTEGER NOT NULL,
  PRIMARY KEY (term, revision_id),
  FOREIGN KEY (revision_id) REFERENCES nodes(revision_id) ON DELETE CASCADE
) ;
CREATE INDEX idx_search_terms_rev ON search_terms(revision_id);
```
- `tf` = 该 term 在文档出现次数；同 term 合并（`ON CONFLICT(term,revision_id) DO UPDATE SET tf=tf+excluded.tf`）。
- 文档长度 `dl(D)=SUM(tf)`（由 `doc_lengths` CTE 现算，无需额外长度表）。

### 4.2 索引产生/更新（生命周期）
| 场景 | 索引来源 | DB 操作 | 原子性 |
|---|---|---|---|
| Remember FULL | canonical 全文分词 | finalTx 内写入 search_terms | 与 Node/BlobRef 同事务 |
| Supersede | 新 revision 全文 | 新 revision 索引写入；旧 revision 由 `version_state='CURRENT'` 过滤 | 同事务 |
| Minimize | `stub_summary` | 替换该 revision 的 term 为摘要分词 | 与 Minimize CAS 同事务 |
| Revive | 恢复后真实内容 | 重建全文索引 | 与 Revive CAS 同事务 |
| Purge | 无 | `ON DELETE CASCADE` 或显式 `DELETE` | 与 node 删除同事务 |
| 空内容 | — | **不产生索引行**（不可召回，或显式 index-ready=false 门控） | — |

- **Remember 成功 ⇒ Recall 立即可见**：索引行写入 finalTx，与发布同快照。
- **索引失败 ⇒ 同事务回滚**（或 index-ready 门控）；不得出现「节点已发布但索引未更新」的无提示状态。

### 4.3 完整可执行 SQLite SQL（六阶段，无占位符，空数组安全）
参数展开由 **SQL builder** 完成：`qterms`/`projectIds` 非空生成 `VALUES (?),(?)...`；空数组生成 `SELECT NULL WHERE 0`（空 CTE，不产非法 `VALUES`）。
```sql
WITH qterms(term) AS (VALUES (?), (?)),          -- builder 展开；空查询词走元数据路径（不走此 CTE）
qprojects(project_id) AS (VALUES (?), (?)),       -- 空 projectIds → SELECT NULL WHERE 0
visible_docs AS (
  SELECT DISTINCT n.revision_id
  FROM nodes n
  LEFT JOIN sensitivity_overlay so ON so.node_id = n.node_id
  WHERE n.version_state='CURRENT'
    AND n.owner_id = :owner
    AND (so.value IS NULL OR CASE so.value WHEN 'normal' THEN 0 WHEN 'sensitive' THEN 1 WHEN 'restricted' THEN 2 END <= :max_level)
    AND ( n.layer='user_identity'
       OR (n.layer='global' AND :canReadGlobal=1)
       OR (n.layer='project' AND n.project_id IS NOT NULL
            AND EXISTS (SELECT 1 FROM qprojects qp WHERE qp.project_id=n.project_id))
       OR (n.layer IN ('agent_persona','private_annotation') AND n.agent_id=:agent_id) )
    AND ( n.visibility IN ('owner','project_agents','all_agents')
       OR (n.visibility='shared_list' AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(n.shared_with) THEN n.shared_with ELSE '[]' END) je WHERE je.value=:agent_id)) )
    -- project_agents 仅 project 层（isVisible 语义）：layer 条件已限定 project 才经 qprojects；非 project 层的 project_agents 不开放
    AND (:scope_layer IS NULL OR n.layer=:scope_layer)
    AND (:scope_project_id IS NULL OR n.project_id=:scope_project_id)
    AND (:scope_agent_id IS NULL OR n.agent_id=:scope_agent_id)
    AND EXISTS (SELECT 1 FROM search_terms st WHERE st.revision_id=n.revision_id)   -- 索引就绪
),
doc_lengths AS (SELECT st.revision_id, SUM(st.tf) AS dl FROM search_terms st JOIN visible_docs v ON v.revision_id=st.revision_id GROUP BY st.revision_id),
corpus_stats AS (SELECT COUNT(*) AS N, COALESCE(AVG(dl),0) AS avgdl FROM doc_lengths),
query_tf AS (SELECT st.revision_id, st.term, st.tf FROM search_terms st JOIN visible_docs v ON v.revision_id=st.revision_id JOIN qterms q ON q.term=st.term),
doc_freq AS (SELECT st.term, COUNT(DISTINCT st.revision_id) AS df FROM search_terms st JOIN visible_docs v ON v.revision_id=st.revision_id JOIN qterms q ON q.term=st.term GROUP BY st.term)
SELECT qt.revision_id, SUM( ln(1.0+(cs.N-dff.df+0.5)/(dff.df+0.5)) * (qt.tf*2.2)/(qt.tf+1.2*(0.25+0.75*dl.dl/cs.avgdl)) ) AS score
FROM query_tf qt JOIN doc_lengths dl ON dl.revision_id=qt.revision_id
JOIN doc_freq dff ON dff.term=qt.term CROSS JOIN corpus_stats cs
GROUP BY qt.revision_id ORDER BY score DESC;
```
- `project_agents`：仅在 `project` 层正则 open（由 layer 条件蕴含）；`all_agents` 对 persona/annotation 不开放；未知 layer/visibility 不在任何 WHERE 分支 → 自然排除（fail-closed）。
- 非命中文档计入 N/avgdl（`doc_lengths` 含全部 visible）。
- `avgdl=0`（无可见文档）→ `corpus_stats` N=0，`query_tf` 必空 → 无行，返回空。
- 空查询词 → 走元数据过滤路径（不参与 BM25，返回 scope 命中排序固定）。

### 4.4 `ln()` 兼容
- 实测 node:sqlite 内置 `ln()` 可用；SQL 侧用 `ln`。
- 若目标环境不支持：服务端 `Math.log` 对 IDF 预计算注入，或整段打分移回 JS（`query_tf`/`doc_freq` 结果集返回，JS 算分），不依赖部署「偶然支持」。多条 SQL 需同一只读事务快照。

### 4.5 isVisible 等价测试
- 固定 fixture 覆盖 user_identity/global/project/agent_persona/private_annotation × owner/project_agents/all_agents/shared_list × 敏感级 0/1/2 × 无 overlay × 跨 owner × 无效 layer/visibility × 空 projectIds × scope。
- 逐行比较 `visible_docs` 返回集合与 `nodes.filter(isVisible(auth, scope, sensitivity))` 一致。

---

## 5. P1-05 / P1-B MemoryService / PersistPort 原子接口

### 5.1 完整 TypeScript 接口
```ts
type Scope = {...现有 types.ts Scope...};
type Sensitivity = 'normal'|'sensitive'|'restricted';
type Provenance = {...现有...};
type Cas = { expectedRevision: RevisionId };

interface VerifiedPrincipal {           // §6；字段 required（统一，无 optional 漂移）
  authContext: AuthContext;            // ownerId/agentId/projectIds/canReadGlobal/maxSensitivity/capabilities
  jti: string; exp: number; issuer: string; audience: string; kid: string; algorithm: string;
}

interface PersistMemoryCommand {        // MemoryService 构造（业务持久化命令）
  content: string | Buffer;             // 唯一来自用户
  scope: Scope; sensitivity: Sensitivity; modality: 'text';
  provenanceFields: { method: Provenance['method']; source_refs: string[]; confidence?: number };
  // 以下字段由服务端生成，调用方不得传入：
  // ownerId(principal.authContext.ownerId), agentId(principal.authContext.agentId)
  // node_id, revision_id, revision_sequence —— PersistPort 内生成
}

interface NodeDraft {                   // PersistPort 内由 command + principal 派生
  node_id: NodeId; revision_id: RevisionId; revision_sequence: number;
  content_hash: ContentHash; content_ref: string; content_state: 'FULL';
  scope: Scope; sensitivity: Sensitivity; modality: 'text';
  provenance: Provenance;               // 服务端填充 origin/monod etc
}

interface PersistPort {                 // 窄化、受信任、唯一物理+Reservation+finalTx 入口
  persistMemory(cmd: PersistMemoryCommand, principal: VerifiedPrincipal, cas?: Cas): Promise<TxResult>;
}
interface MemoryService {               // Agent/MCP 只接触这层
  remember(input: RememberInput, token: string): Promise<TxResult>;
  recall(q: RecallQuery, token: string): Promise<Hit[]>;
  query(q: RecallQuery, token: string): Promise<Hit[]>;
}
```
- 责任：**MemoryService** = token→VerifiedPrincipal + 参数验证 + scope/权限预检 + 构造 PersistMemoryCommand(NodeDraft/Edge/Outbox 草稿) + 调一次 PersistPort。**PersistPort** = canonicalizeContent + 派生 ownerKey/contentHash/blobRef + Reservation + write + readVerified + finalTx(Node/Edge/Outbox/BlobRef/search_terms) + 补偿。
- **node_id/revision_id 由 PersistPort 生成**（服务端，不来自调用方）；content_hash/content_ref/search_terms 由 PersistPort 派生。
- **禁止**：`persistBlob()→BlobHandle→service.put()` 拆分；gen/token/reserveAt/物理路径不外泄。

### 5.2 阻止 service.put 绕过
- 运行时约束：
  - `StorageProvider.put/putWithRevision`（现 `sqlite-provider.ts:269-369`）保留：仅接受**已物理存在且 ACTIVE** 的 `content_ref`（`registerBlobRef` 对非 ACTIVE/DELETED 拒绝——移除复活后，DELETED 不再由 put 复活）。
  - **含主区 Blob 的首写**（content_ref 尚无 ACTIVE 对象）→ put 路径在 `registerBlobRef` 阶段 `BLOB_BUSY`，强制走 `persistMemory`。
  - Archive 独立写入：`minimize` 内走 `archiveReserve`/`registerArchiveForMinimize`（受信任 StorageTx，MCP 不触达）。
  - **运行时阻断**（非仅 TS）沿用 `createStorage()`：`service` 冻结无维护/原始句柄；`PersistPort` 由服务层从 provider 内部窄化构造；MCP/Agent 只拿 `MemoryService`。加运行时 `in` 断言测试：service 上无 `persistMemory`/`registerBlobRef`/`reserveGeneration`/`writeAtomic`/`raw`；MaintenanceApi 无业务方法。

---

## 6. P1-06 / P1-F VerifiedPrincipal 与 Blob 身份派生 + T2 实时重验

### 6.1 身份派生（内部，外部不传）
- `ownerId` ← `principal.authContext.ownerId`（服务端可信）；`ownerKey = ownerKeyFor(ownerId)`。
- `contentHash = sha256(canon)`；`blobRef = BlobStore.mainRefFor(ownerId, contentHash)`（/archive）。
- `gen/token/reserveAt` 只由 Reservation 原语产生；外部不得传入 blobRef/ownerKey/contentHash/物理路径/handle。

### 6.2 VerifiedPrincipal（统一 required 字段）
```ts
interface VerifiedPrincipal { authContext: AuthContext; jti: string; exp: number; issuer: string; audience: string; kid: string; algorithm: string; }
```
- 构造：`verifyToken(token)` → 校验 alg/kid/iss/aud/exp/iat/nbf/jti → 服务端查 `agent_state`(owner/disabled) + `agent_membership`(project) + 服务端策略(cap/maxSens/canReadGlobal) → 构造。**不信任 token claim 权限**。

### 6.3 T2 实时重验（不以 T1 快照）
```
reverifyPrincipal(principal, {scope, requiredCap:'memory:write'}): boolean
  1. principal.exp 是否仍有效（now < exp）
  2. jti 是否撤销（token_revocation WHERE jti=?）
  3. agent 是否启用（agent_state.disabled）
  4. agent → owner 归属仍成立（agent_state.owner_id === scope.owner_id）
  5. 本操作的 project membership 仍有效（agent_membership 含所需 project；full 无 project 时跳过）
  6. 能力位 memory:write 是否仍具备（服务端策略重算）
  7. 最新 maxSensitivity 覆盖本次 sensitivity
  8. 最新 canReadGlobal 与服务端策略一致（global 层需要时）
  9. scope 与授权关系一致（owner/agent 归属，同 putWithRevision 校验）
```
- 其中 4/5/7/8/9 **重新读 DB/服务端策略，不复用 T1 的 AuthContext**；jti/disabled/exp 也要查。

### 6.4 三张身份表 DDL（007 迁移）与可信来源
```sql
CREATE TABLE agent_state (agent_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, disabled INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (strftime(...'now')));
CREATE INDEX idx_agent_state_owner ON agent_state(owner_id);
CREATE TABLE agent_membership (agent_id TEXT NOT NULL, project_id TEXT NOT NULL, PRIMARY KEY (agent_id, project_id), FOREIGN KEY(agent_id) REFERENCES agent_state(agent_id) ON DELETE CASCADE);
CREATE TABLE token_revocation (jti TEXT PRIMARY KEY, revoked_at INTEGER NOT NULL, exp INTEGER NOT NULL);
CREATE INDEX idx_token_revocation_exp ON token_revocation(exp);
```
- **可信来源**：`agent_state`/`agent_membership` 由**受信任身份管理服务/管理员**写入（不是业务数据自生成；M1-C 用服务端初始化种子 + 管理 API）；`token_revocation` 由 `verifyToken` 签发方在登出/撤销时写。
- **过期清理**：仅删 `exp < now AND revoked_at <= exp`（未过期 jti 永不删，防泄漏 token 复活）。
- 多实例共享：三表落在同一 SQLite 存储（M1-C 单库）；多实例部署由共享 DB/密钥源统一。

---

## 7. P1-C 文件分类与清理（含 tombstone 持久化）＋生产调度

### 7.1 分类清理责任
| 分类 | 身份 | 租约/超时 | 删除 | tombstone/身份持久化 |
|---|---|---|---|---|
| `.tmp-*` | `${abs}.tmp-${pid}-${ts}-${rand}` | **不能仅凭 mtime**；需 `pid` 存活判定 + `TMP_MAX_AGE`(300s)；PID 不可确认/路径身份不明 → **保守保留告警** | 超时且写者不持有才删 | 无 DB 身份（进程内） |
| `.del-*` | `${abs}.del-${seq}-${token}` | 由原 task `seq`+`claim_token` 定位 | **只能用原 seq/token** 精确删，绝不误删他人 | **已持久化**：`blob_cleanup_tasks.seq`(PK)+`claim_token`。进程崩溃后可从 DB 恢复 tombstone 身份 |
| `.gN` | `<ref>.g<N>` | `blob_objects.gen` + `blob_refs.gen` | 当前 gen 保留；旧 gen 由 cleanup 按 task.gen 删 | task 表含 gen |
| canonical gen0 | `<ref>` | 对象 ACTIVE gen0 或活跃 gen0 引用 | 否则孤儿清 | — |
| symlink/reparse/unknown/EACCES/EIO | marker | — | **fail-closed 告警不删** | — |

### 7.2 `.tmp-*` 保守删除（新增）
- 不信任仅 mtime；`tmp` 名含 pid，判断 `process.kill(pid,0)`（同机）或「pid 不存在且 age>TMP_MAX_AGE」→ 可删；pid 无法确认 → 告警保留。
- 跨机/容器场景：无 PID 判定 → 一律保留告警，交人工。

### 7.3 `.del-*` tombstone 持久化（新增）
- 现状 `isolateForDelete`/`unlinkTombstone` 用内存 `claim_token`；但 `seq`+`claim_token` **已在 `blob_cleanup_tasks` 持久化**（Migration 006 表含 `seq AUTOINCREMENT` + `claim_token`）。
- v3.2.2 确认：崩溃后 recover Worker 从 `blob_cleanup_tasks` 读 held `seq`+`claim_token` 重建 tombstone 名 `.del-<seq>-<token>`，精确删除；**无内存 token 依赖**。若实现仍只在内存持有 token，则需 009 迁移补持久化（设计已认定依赖 DB claim_token，无需新迁移；实现须从 DB 取 token 而非内存）。

### 7.4 ACTIVE hash 不一致 → freeze（不删/不白名单）
- 见 §3.3；进入 freeze/quarantine + 告警，不自动删。

### 7.5 生产调度（谁/何时/如何）
- `MaintenanceApi.reconcileBlobsReservations()`（或 `reconcile()` 增强）：启动一次 + 周期 `RECONCILE_INTERVAL_SECONDS`(60s)：① 过期 WRITING → `takeoverReservation`；② 物理枚举（`.gN`/`.tmp`/`.del`/canonical 分级）→ 孤儿登记/告警；③ `runCleanup`。
- 失败重试（下一轮）+ 结构化日志/指标告警（M1-C 日志）。

### 7.6 多轮 recover 测试
临时残留/Worker 崩溃 `.del` 遗留/迟旧代/新代写后旧代重现/同 hash 旧 gen0/ACTIVE hash 不符/Archive 共享/Cleanup done 后重现/多轮收敛/不确定项持续告警不误删。

---

## 8. 内容规范化与迁移（P1-F + F.2）

### 8.1 canonicalizeContent（Buffer 不可变表述修正）
- 现状 `sha256`/`writeAtomic` 直接 hash 原始 buf（`blob-store.ts:105-106/266`），无规范化。
- v3.2.2：
  1. 输入 string → `Buffer.from(s,'utf8')`；输入 Buffer → **先 create 独立副本**（`Buffer.from(buf)`）。
  2. strict UTF-8 解码校验：`new TextDecoder('utf-8',{fatal:true}).decode(buf)`，非法字节 → fail-closed（`SCOPE_INVALID`）。
  3. 去 UTF-8 BOM（首 3 字节 `EF BB BF`）。
  4. NFC：`str.normalize('NFC')`。
  5. 产出 `canon = Buffer.from(normalized,'utf8')`（**内部独占，不向外暴露**）。
  6. `contentHash = sha256(canon)` 与 `BlobStore.write(..., canon)` **用同一 canon**；不能并发调用方修改同一内存。
- 测试：string/Buffer/非法 UTF-8/BOM/NFC/同规范化同 hash。

### 8.2 Migration
| 迁移 | Up | Down | Preflight | 旧数据/可信来源/中断 |
|---|---|---|---|---|
| 007 身份/撤销 | 建 agent_state/agent_membership/token_revocation + 索引 | **拒绝 DROP**（权威数据，preflight 检查在线依赖/数据丢失，非「新增即可 drop」） | 无在线服务依赖才允许 | 权威数据由可信身份服务提供；迁移中断→事务回滚，重跑幂等 |
| 008 search_terms | 建表 + 索引 | DROP（索引可重建） | 无 | 语料从 blob 内容重分词重建；失败→该 revision 不可召回（index-ready 门控） |
| 009（若需） | 无（`.del` 身份已由 006 claim_token 持久化；如实现仍需新列才引入） | — | — | — |

---

## 9. 工作包细化（顺序不变 W5→W6→W1→W3→W2→W4→W8→W9→W10）
| 工作包 | 必须交付 | 前置 | 验收 | 失败处理 |
|---|---|---|---|---|
| W5 Token/身份 | verifyToken + VerifiedPrincipal + 三表(007) + 撤销 | — | alg 白名单/iss/aud/exp/iat/nbf/kid/jti/禁用 全测 | 非法/过期/撤销/禁用拒绝 |
| W6 权限/Scope | scope/项目成员/权限重验(reverifyPrincipal) + 运行时阻断 | W5 | 跨 owner/agent/project 越权拒绝 + service 无内部方法 `in` 断言 | 越权 throw |
| W1 persistMemory 核心 | PersistPort.persistMemory + Reservation + write/verify + finalTx(Node/Edge/Outbox/BlobRef/search_terms) | W5,W6 | 单事务原子、两路径、补偿 | TxAbort 回滚 + compensate |
| W3 异常/补偿/维护恢复 | abortReservationExact + 五类失败 + reconcileBlobsReservations + 文件分类清理 | W1 | 五类失败 + 多轮收敛 + tombstone 恢复 | 补偿幂等 + 兜底 |
| W2 Remember | MemoryService.remember（ADD-only 闸门） | W1,W6 | 闸门/去重/冲突 | 失败无残留 |
| W4 BM25 | search_terms + 6-CTE + tokenize + 生命周期 + isVisible 等价 | W1 | N/df/avgdl/排序/隔离/原子索引 | 索引失败同事务回滚 |
| W8 MCP/Adapter | MCP Server 只暴露 remember/recall/query + 真实 adapter | W2,W4 | 只持 MemoryService，无法触达 BlobStore/StorageTx | — |
| W9 错误码/审计 | 统一错误 + 审计日志（操作者/时间/jti） | 全局 | 可追踪 | — |
| W10 e2e | 两 Agent 跨会话闭环 + 对抗测试 | 全部 | Remember→Persist→Recall→重启→Recall；私有隔离/项目授权/跨 owner 拒绝/MCP 连通 | — |

---

## 10. 综合自检矩阵（七类，涉及章节/预期/测试方式/失败结果）
> 见附录 §综合自检矩阵（7.1 事务补偿 / 7.2 Reservation 世代 / 7.3 生命周期 / 7.4 权限 / 7.5 搜索索引 / 7.6 内容迁移 / 7.7 并发 Worker）。

---

## 11. 设计决策总表（每项：现状→决策→调用链→并发→失败→测试→工作包→证据）
| 项 | 现状问题 | 最终决策 | 并发/失败 | 工作包/测试 |
|---|---|---|---|---|
| P1-01 最终事务 | `{ok:false}` 仍 COMMIT | TxAbort + 两路径 | finalTx 串行 writeChain | W1；8 注入 |
| P1-02/A 补偿 | 空 token 忽略返回 | abortReservationExact 精确 CAS | take非拥有者 no-op | W3；5 失败 + COMMIT 未知 |
| P1-03/D quarantine | 仅 WRITING；复活绕过 | freezeActiveObject + 主/archive 拆分 + revive 不直写 | 八处调用链 | W1/W3；并发 |
| P1-04/E BM25 | LIKE+1.0 | search_terms + 6-CTE 全语料 | 单条 SELECT 快照 | W4；等价+隔离 |
| P1-05/B 边界 | 拆分可绕过 | PersistPort.persistMemory 单入口 + 运行时阻断 | service 无内部方法 | W6/W8；`in` 断言 |
| P1-06/F 身份 | 外部可传 | 全部内部派生 + VerifiedPrincipal | jti 撤销实时 | W5；越权 |
| D5 Token | alg 混淆 | HS256 固定 或 kid→alg 严格映射 | header alg == kid alg | W5；alg 混淆测试 |

## 12. 现状差距表
| 现有 R4 代码位置 | 实际行为 | v3.2.2 新设计 | 实施修改点 | 回归测试 |
|---|---|---|---|---|
| `sqlite-provider.abortOrphanGen:122` | 空 token+忽略返回+先 unlink | abortReservationExact + 先判身份 | 重写该私有方法 | 5 失败 case |
| `reservation.abortReservation:259`（缺 reserveAt） | 仅 token | 新增 Exact（token+at） | 增原语 | token/at/gen 错误均拒 |
| `reservation.reserveGeneration:95` | ACTIVE 无条件 reused | 加 `AND quarantine_reason IS NULL` | 改谓词 | 冻结不复用 |
| `reservation.quarantineReservation:294` | 仅 WRITING | 新增 freezeActiveObject(ACTIVE) | 新原语 | 冻结 ACTIVE |
| `blob-lifecycle.registerBlobRef:65` | DELETED→ACTIVE 复活 | 移除复活（主区走 persistMemory；archive 走 archiveReserve） | 改分支 | 主区 DELETED 不复活 |
| `sqlite-provider.revive:542` | ACTIVE 缺文件直写同 gen | 走 freeze，不直写 | 改分支 | 缺文件→freeze |
| `sqlite-provider.query` | LIKE+1.0 | search_terms BM25 | 新增 W4 | 等价+隔离 |
| `lifecycle-cas.recordOrphanForCleanup` | 无身份 INSERT | 有对象行补偿走 Exact | 改/复用 | — |

## 13. P1 关闭矩阵（逐项证据）
P1-01..06、P1-A..F 均见 §1-§8 对应章节；每项含「调用链 + 并发控制 + 失败处理 + 测试 + 工作包」四要素。**无未解决 P1**。

## 14. 技术异议与替代方案（Employee 1 主动提出，供主审裁决；不改默认设计）
1. **主审要求**：cancel `.tmp` 仅凭 mtime 可删。
   **异议**：跨进程/容器 PID 不可确认；mtime 不可靠。
   **替代**：`.tmp` 删除必须 PID 存活判定 + TMP_MAX_AGE；无 PID 判定能力则告警保留。
   **是否影响安全**：加强（更保守）。
   **已按主主默认方案完成**：是（文档采用保守方案）。

2. **主审要求**：`registerBlobRef` 移除 DELETED 复活可能破坏 archive 的 minimize 去重。
   **异议/替代**：主区移除复活，但 archive 引入独立 `archiveReserve` 协议以保持 minimize 复用。
   **是否影响安全**：否（分拆后更严格）。
   **已按默认 + 替代纳入**：是（§3.2）。

3. **主审要求**：BM25 用 SQL `ln`。
   **异议**：非所有 SQLite 构建含 `ln`。
   **替代**：实测可用则 SQL；不可用则 Math.log/JS 打分回退。
   **已实测**：node:sqlite 3.51.3 返回 `ln()` 可用；回退已保留。

## 15. 最终交付报告（本文件提交上报）
- 分支 `r4/employee1-continuation`；修改前 HEAD `92a2f7b`；修改后 HEAD（提交后填）；两文件变更；`src/**` 零变更；R4/PR#6 不变；条款完整性对照（§11/§13）；综合自检（§10/附录）；未解决问题=无 P1；技术异议清单（§14）；自评：达到设计冻结标准。

（v3.2.2 不含生产代码；仅文档修订。）