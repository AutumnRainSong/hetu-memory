# HeTu · M1-C 最终设计冻结（v3.1）

> **状态**：设计冻结（R4 冻结，**不启动生产业务代码**，等主审最终批准后进入 W5→W6→W1→…→W10）。
> **基线**：`r4/employee1-continuation` @ `443ca28`（v3）→ 本版本 v3.1 定点修订主审 P1-01..P1-04 + D5 最终约束。
> **文件**：本文件 = 唯一设计实施计划（v3.1）；`M1-C-D1-D5-APPENDIX.md` 同步补 P1 修订。

---

## 0. 范围
M1-C = Remember → Persist → Recall + 权限执行链 + MCP 真实接入。不含 supersede(链)/向量(M4)。
**版本声明**：本文件为 **v3.1**，取代早年 M1-C-DESIGN-PREP 与 v1/v2 中与本版冲突的内容（不另建矛盾副本）。

---

## 1. P1-01 最终事务的失败回滚协议（<code>_persistCore</code> 非成功必须 ROLLBACK）

### 1.0 现状问题
`withTx(fn)` 实现（`sqlite-provider.ts:103`）：**回调正常返回 `{ok:false}` → 仍 `COMMIT`**（只有 `throw` 才 ROLLBACK）。而 `_persistCore`/`putWithRevision` 用「返回 `{ok:false}`」表达 CAS_CONFLICT / PERMISSION_DENIED / BLOB_BUSY 等业务失败。若 finalTx 回调直接返回这些非成功值，会 COMMIT → 残留 Reservation ACTIVE / 幽灵 Acorn。

### 1.1 专用事务失败信号
- 引入内部 `TxAbort` 专用错误（`class TxAbort extends Error`），或约定 finalTx 回调**对任何非成功结果抛 `TxAbort`**。
- `withTx` 里 `catch (e)` 已 `ROLLBACK` → TxAbort 被捕获回滚。**不改 `withTx`** —— `_persistCore` 负责把「非成功」转抛。

### 1.2 finalTx 协议（修订）
```
StorageTx.persist(content, meta, auth):
  a=assertValidAuth; hasCap; T1 reserve; (事务外) write+readVerified
  finalTx = withTx(() => {
      const c = commitReservation(db, {...});        // 若失败
      if (!c.ok) throw new TxAbort('COMMIT_RES_FAIL'); // → 回滚（不提交 ACTIVE）
      const core = this._persistCore(node, edges, outbox, a, cas);
      // _persistCore 内部对 CAS_CONFLICT / PERMISSION_DENIED / BLOB_BUSY / 授权变化 → throw TxAbort
      return { ok:true, revision_id: core.revision_id };
  })
```
- `_persistCore` **不得自行开事务**（由 finalTx 提供活动事务）；它对所有非成功抛 `TxAbort`（含 CAS、权限、BLOB_BUSY、边端点权限）。
- `registerBlobRef` 仍在 `_persistCore`（finalTx 内）→ Reservation Commit、Node、Edge、Outbox、BlobRef 同一事务。

### 1.3 提交前重新验证授权（防 Reserve 后撤销 TOCTOU）
在 finalTx 内、`commitReservation` 前，`_persistCore` **再走一遍 `putWithRevision` 原有的 owner/agent/project/sensitivity/capability/边端点权限校验**（读当前 DB 的 agent 状态/成员关系），避免 reserve 后授权撤销仍提交。

### 1.4 关键：CAS/BLOB_BUSY 不得导致 ACTIVE 提交
- CAS_CONFLICT / BLOB_BUSY → `throw TxAbort` → ROLLBACK；Reservation 仍 WRITING，随后由调用方 `abortReservation`（P1-02）或 D2 接管清理。**不产生 ACTIVE+无引用**。

### 1.5 故障注入矩阵（真实 SQLite）
| 注入 | 预期 DB 终态 | 断言 |
|---|---|---|
| finalTx 内 commitReservation 失败 | 无 ACTIVE，无 node，无 blob_refs | 全回滚 |
| _persistCore CAS_CONFLICT | 无 ACTIVE 新状态 | 无幽灵引用 |
| _persistCore BLOB_BUSY | 无 ACTIVE | Reservation 仍可 abort |
| _persistCore 边 权限拒绝 | 无 ACTIVE | 回滚 |
| reserve 后 agent 被禁用 | 无提交 | TOCTOU 防住 |

---

## 2. P1-02 旧 Writer 延迟写入与 Cleanup 竞态（完整时序）

```
t0 Writer A: reserve gen=0; 挂起（未写盘）
t1 Writer B: takeover → 旧gen0 DELETING + 新gen1 WRITING + gen0 pending task
t2 Worker:   对 gen0 cleanup → unlink(genRefFor(ref,0)) 成功 → task done
t3 Writer A: 恢复，写 gen0 物理文件（迟到）；
            并试图 commit gen0（token 已失效）→ 身份不命中 → 失败
t4 系统如何发现 gen0 迟到文件？
   ── reconnect/Startup 对账：scanner 枚举 Blob Root，发现 genRefFor(ref,0) 物理存在
     但 DB 对象当前 gen=1 且无 gen0 活动任务 → 登记 gen0 orphan task（pending）
   ★ gen0 基座判定：gen0 是内容寻址 canonical base。对账需先判定该 gen0 物理文件的
     hash 是否=当前对象 content_hash：
       - 相等（仍是当前合法内容）→ 白名单跳过（不是孤儿）；
       - 不等（确实旧/迟到/损坏）→ 登记 orphan。
     避免「把合法 base 当孤儿删」或「漏删真孤儿」。
t5 Worker: 领取 gen0 orphan → unlink(genRefFor(ref,0)) → done（幂等，即使已删也 ENOENT）
```

**保证**：
- **旧 Writer 无法提交新代**：commit 需 gen+token+at 精确，gen0 已失效；且对象当前 gen=1 → commit `WHERE gen=0` 不再命中。
- **旧 Writer 无法破坏新代**：旧 Writer 写目标是 `genRefFor(ref,0)`（gen0 物理），与 gen1 canonical 分离；即使写成功也是孤立文件名，由 t4/t5 清理，不触碰 gen1 文件。
- **Cleanup 完成后出现的迟到旧代文件仍可发现**：靠**物理枚举**（scanner）而非仅靠 DB 任务；对账把「存在但 DB 未跟踪且 gen 与对象当前 gen 不符」→ orphan task。
- **后续对账收敛**：reconcile 反复扫到迟到文件直到 unlink。
- **清理重试幂等**：orphan task 领取后 unlink ENOENT=absent → done；重复领取不重复删。

**新增测试 `delayed-old-writer-after-cleanup`**（真实 SQLite+真实 FS）：
- 断言不只是「commit 失败」，而是：A 迟到写 gen0 物理文件存在 → 对账登记 orphan → 清理 → 文件消失；gen1 文件与内容完好。

---

## 3. P1-03 ACTIVE 损坏后的明确修复状态机

`reserveGeneration` 对 ACTIVE 返回 `reused` 时，**不重复调 reserveGeneration 期望自动升级 gen**。明确后续：

| ACTIVE 状态 | 校验 | 分支 |
|---|---|---|
| 正常 ACTIVE + 文件有效 | realGen 定位 + kind/hash/file/readVerified 全过 | 复用（正常 putWithRevision） |
| ACTIVE 文件缺失 | exists 失败 → **fail-closed 转入隔离/告警**（见下） | 不自动重建（默认） |
| ACTIVE 文件 hash 不符 | readVerified 失败 → **fail-closed 隔离** | 不自动覆盖 |
| DB kind 与预期不符 | kind 比对失败 → **fail-closed 拒绝** | STATE_CONFLICT |
| ACTIVE gen>0 | 用 realGen 定位（非 0） | 正常复用（不因 gen>0 特判异常） |

**修复状态机（M1-C：不支持自动重建，fail-closed 转维护修复）**：
```
【阻断点/代码边界】现有 quarantineReservation 只匹配 state='WRITING'（reservation.ts:294-299）；
对「损坏的 ACTIVE」直接调用会 changes=0 → 不能落地。故 M1-C 必须先扩展：
   (a) 新增 ACTIVE 冻结原语 freezeActiveObject(owner,ref,{reason})：UPDATE blob_objects
        SET quarantine_reason=?  WHERE owner=? AND ref=? AND state='ACTIVE'。或
      扩展现有 quarantine 谓词允许 state IN ('WRITING','ACTIVE')。
   (b) reserveGeneration 的 ACTIVE 复用分支必须 FAIL-CLOSED：WHERE ... AND state='ACTIVE'
       必须再 AND quarantine_reason IS NULL（含 quarantine 的 ACTIVE 一律不返回 reused，
       否则并发 Writer 会绕过冻结拿到损坏引用）。

reused + (文件缺失/hash不符/kind不符) → freezeActiveObject(reason=...) + 告警
   → 进入人工/维护修复流程：
      维护者确认后：clearQuarantine/abort → 走新 gen 重建（reserve gen 单调）
- **并发竞争策略**：fail-closed 不自动改写 ACTIVE；freezeActiveObject 冻结（quarantine_reason）让
  reusable 判定与 commit/takeover 均拒，防止其他 Writer 误复用损坏文件。自动重建列为完整初版。
```
- **不重复调 reserveGeneration 期望自动升 gen**：ACTIVE 损坏一经探测即冻结 + 告警 + 人工，不自动改写。

---

## 4. P1-04 BM25 可见集合与索引快照一致性

### 4.1 单 SQLite 读取快照
- BM25 计算在**单个事务**(只读)内完成：候选文档、N、df、avgdl 全部读自**同一快照**。
- `V(auth)` 含所有权限条件 + 查询 scope：`owner + 层可见 + sensitivity + visibility + sc.{layer,project_id,agent_id}`（+ text 查询项——见下）。
- 顺序：先求 `V(auth)` 的 `revision_id` 集合 → 从 `search_terms` 过滤该集合 → 算 N/df/avgdl/dl → 排名。

### 4.2 dl 定义
- `dl(d)` = 该 revision **全部索引 term 的 tf 总和**（`SELECT COALESCE(SUM(tf),0) FROM search_terms WHERE revision_id=?`）。等价且以索引为准。

### 4.3 未完成 Outbox index 的文档
- `search_terms` 未就绪的新 revision：**不进入候选**（其 async 索引未落库）。Recall 的强一致由 **W10 e2e** 覆盖：Remember **完成后**才可 Recall（语义：返回该内存可被 recall 前，先 `await` 索引刷新，或由上述同步路径保证）。**选择**：M1-C 让 `putWithRevision` 之后的 `index` 在**同一对外调用内同步完成**（小库可接受；不依赖异步 Outbox 竞态），从而 Remember 成功 ⇒ Recall 立即可见。

### 4.4 Minimize/Revive/Purge × 索引更新竞态
- 生命周期变更（minimize 摘要 / revive 全文 / purge 删除）都在**其自身事务内同步更新 `search_terms`**（增删对应 revision 行），与节点状态同一事务或紧随其提交 → 查询快照要么看到旧要么看到新，不一致窗口最小化。
- purge：`DELETE search_terms WHERE revision_id=?` 与 node 删除同事务（或其提交后立即），防幽灵可召回。

### 4.5 检索 SQL（修正连接顺序——合法结构）
```sql
WITH visible AS (
  SELECT DISTINCT n.revision_id, n.owner_id, n.stub_summary
  FROM nodes n
  LEFT JOIN sensitivity_overlay so ON so.node_id = n.node_id
  WHERE n.version_state='CURRENT'
    AND n.owner_id = :owner
    AND (so.value IS NULL OR so.value <= :max_sensitivity)   -- NULL-safe：无 overlay 视为 normal
    AND (<layer visibility clauses>)
    AND (<visibility clause>)
    AND (<scope condition, if any>)
),
term_tf AS (
  SELECT t.term, t.revision_id, t.tf
  FROM search_terms t
  JOIN visible v ON v.revision_id = t.revision_id     -- 候选已限可见集
  WHERE t.term IN (:q_terms)
)
SELECT ... FROM term_tf ...   -- 计算 df/N/avgdl 依据 term_tf（同快照）
```
（JOIN 顺序：先 `visible`（权限），再 `search_terms`——避免在不可见文档上算 df。）

### 4.6 增加隔离与并发索引测试
- 跨 owner/agent/project 评分隔离（增删隐藏文档不影响可见排序）。
- 并发索引更新（minimize/revive/purge 同时 recall）→ 快照一致性。

---

## 5. D5 最终 JWT 验证约束
- **算法白名单**：服务端 `allowedAlgs = ['HS256', 'HS384', 'HS512', 'ES256', 'ES384', 'RS256']`；验证时 `alg` 必须命中白名单，**禁止由 token 指定任意算法**（防 `alg:none`）。（完整初版补充密钥类型与算法绑定，防 alg confusion。）
- **issuer + audience 校验**：`iss` 必须 = 服务端预期；`aud` 必须含服务端 audience。
- **exp / iat / nbf**：`exp` 必校验；`iat` 不得超前（时钟偏差容忍如 60s）；有 `nbf` 时 `now < nbf → 拒`。
- **kid**：仅从可信密钥环查 `kid`；未知 kid → 拒。
- **Agent 禁用 + jti 撤销**：每次可信验证时实时读 DB（`agent_disabled` / `token_revocation`），**不得长期缓存**旧授权。
- **挂载点**：token 校验在 **recall/persist 每次调用入口**（服务端 `verify()`）执行；`token_revocation` / `agent_disabled` 表需在 **D1 前新迁移**落库（持久化，供多实例共享）。
- **密钥多版本轮换**（kid 环 + 宽限）列为**完整初版发布要求**（本轮仅预留单密钥 + kid 字段），不启动实现。

---

## 6. 现有能力 vs 新增能力边界（P1-04/P1-02/P1-03）
| 能力 | 现有 | 新增 |
|---|---|---|
| takeoverReservation / abortReservation | ✅ 原语 | reconcile 扫描调用（D2） |
| finalTx 失败回滚 | ⚠️ 返回 {ok:false} 仍 COMMIT | `_persistCore` 抛 TxAbort |
| ACTIVE 复用定位 | ⚠️ 假定 gen0 | 读 realGen + fail-closed 隔离（P1-03） |
| scanner 迟到文件枚举 | ⚠️ 只 DB 对账 | 物理枚举 → delayed-old-writer 收敛（P1-02） |
| BM25 | ❌ LIKE+1.0 | search_terms + 单快照统计隔离（P1-04） |
| token 验证 | ❌ 无 | HS/ES/RS 白名单 + iss/aud/nbf/kid + 撤销 |

## 7. M1-C 最小 vs 完整初版
| 项 | M1-C 最小 | 完整初版 |
|---|---|---|
| ACTIVE 损坏修复 | fail-closed 隔离/告警/人工 | 自动原子重建（后续） |
| BM25 中文分词 | 单字/二元组降级 | 专有分词（M4 前） |
| token 撤销 | exp + jti + agent 禁用 | 多实例一致 + 密钥多版本轮换 |
| 密钥轮换 | 单密钥预留 kid | kid 环 + 宽限 |

## 8. 故障注入矩阵汇总
见 §1.5 + §2(p1-02) + §3 + §4.6 —— 全部为真实 SQLite + BlobStore + 真实文件系统。

## 9. 工作包依赖（不变）
W5 → W6 → W1 → W3 → W2 → W4 → W8 → W9 → W10。

## 10. 不修改事项的代码依据
- `withTx` 回调正常返回 {ok:false} 会 COMMIT（`sqlite-provider.ts:108`）—— 故 §1 用 TxAbort 抛，**不改 withTx**（避免影响 minimize/purge 既有语义）。
- `takeoverReservation` 无生产调用（`reservation.ts:207`，仅测试）—— 故 D2 需新增 reconcile 入口。
- `query` 现状 LIKE + score 1.0（`sqlite-provider.ts:231/249`）—— 故 BM25 需新建，不降级。
- `quarantineReservation` 只匹配 `state='WRITING'`（`reservation.ts:294-299`）—— 故 P1-03 需**新增 ACTIVE 冻结原语**而非直接复用它。
- `reserveGeneration` ACTIVE 分支不查 quarantine（`reservation.ts:98-102`）—— 故 P1-03 需把 ACTIVE 复用对 quarantine fail-closed。
- `scanner` 只做 DB 对账、物理枚举未接登记链路（`scanner.ts` header）—— 故 P1-02 物理发现为新增工作。
- `builtinEnumerate`（`down-preflight.ts:58`）可复用做物理枚举。

（v3.1 不含生产代码；仅文档修订。边审出的 P1-03 两处与 P1-04 NULL 陷阱、P1-02 gen0 基座判定已并入正文。）