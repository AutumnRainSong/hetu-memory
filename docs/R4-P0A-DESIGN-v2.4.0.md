# 河图 HeTu · R4 P0-A 最终架构设计 v2.4.0（rev4 · 复审补充意见集中闭环 · 待架构复核）

> **审查基线**：分支 `r4/employee1-continuation`；**当前审查提交 = `4d61c56fa5d06ec6ba87197e39a1248d2aaf96d9`，父提交 = `09d8486dd9e52e955bf3f899eaf676611af4f4f3`**；本地与远端一致。
> **本轮动作**：针对架构复审补充意见（Reservation/Schema、Migration 006、Cleanup、Reference、文件系统边界、证据交付）的一次性集中闭环。**只设计、不施工**；未改 `src/**`、未创建 Migration 006、未动 P0-B2/R3、未合 main、未开 M1-C。
> **取代**：本文 rev4 取代 rev1/rev2/rev3；被 `DESC` 的旧决策一律失效。v2.2.5~v2.3.0 冲突条款作废。
> **证据标注**：`VERIFIED`(源码+行号或 SQL-REPRO 原始输出)｜`PARTIALLY VERIFIED`｜`INFERENCE`｜`UNVERIFIED`。仓库外 SQLite 独立探针**不计为 HeTu 源码测试**。

---

## 0. 唯一正式设计基线

本设计按「数据模型 → 状态约束 → 业务 SQL → Migration 006 → 矩阵/证据」顺序唯一确定。正文 SQL 与 Migration 006 DDL 必须与 §1.1/§2.1 一致；冲突旧 SQL 一律 `SUPERSEDED / DO NOT IMPLEMENT` 并从正文删除。

## 0.1 复审意见逐条答复（rev2 已全部闭环）

| 复审要求 | rev2 落点 |
|---|---|
| A1 修正 commit 谓词与 VALID/EXPIRED/QUARANTINE 边界 | §2.1/§2.2 统一窗口 `reserve_at <= now+GRACE AND reserve_at > now-LEASE`；**[SQL-REPRO: 9min→valid/commit1, exact600→expired/commit0, 未来+120→quarantine/commit0, 未来+3→valid]** |
| A2 同一组时间参数 | §2.1 单一 `GRACE=5/LEASE=600`，矩阵与 SQL 同源 |
| A3 commit 全字段校验 | §2.2 commit 谓词含 owner/ref/gen/kind/token/content_hash/state='WRITING'/`quarantine_reason IS NULL`/reserve_at 窗口 |
| A4 takeover 禁接管 quarantine | §2.3 **takeover 谓词加 `AND quarantine_reason IS NULL`** [SQL-REPRO 隔离行 blocked] |
| A5 reserve/commit/takeover 事务锁 | §1.3 明确 `BEGIN IMMEDIATE` 双进程判据（busy 等待 vs locked） |
| A6 真实 SQLite 验证纳入证据 | §12 证据索引含本轮 SQL-REPRO 原始输出 |
| B1 接管同事务捕获旧 gen + 持久化旧代 task | §1.3 接管 SQL ①旧→DELETING ②gen+1 ③**同事务插旧代 task(gen=old,kind)** |
| B2 区分当前代 Purge 与旧代接管 task | §4.2 两条 task 通道（current-chain / superseded） |
| B3 对象行只表当前世代 | §4.1/§4.2 对象终态仅在 `gen=task.gen AND DELETING` 才置 DELETED；否则 task 走 superseded |
| B4 旧代 task 完成=文件删/ENOENT | §4.2 task 终态 `unlinked` 需 `path(task.gen)` 确认删/ENOENT；否则 superseded |
| B5 `gen!==task.gen` 不得直接 done | **[SQL-REPRO]** §4.2 superseded 分支 `changes=1` 是独立任务终态，非直接 done |
| B6 对象/task 不同世代分支 | §4.1/§4.2 两条独立 UPDATE |
| B7 接管后旧 writer 迟到/旧文件重现/已完成再出现 | §4.3 Scanner 矩阵含 WRITING 期孤儿 + 迟到重现 |
| B8 Scanner 覆盖新代 WRITING 期旧 gen 迟到 | §4.3 新行 `state='WRITING'` 场景 |
| C1 registerBlobRef 显式写 gen | §3.1 用 `INSERT..SELECT..DO NOTHING` 且保留 object 状态门 |
| C2 区分「INSERT SELECT 无行」vs「唯一键冲突」 | **[SQL-REPRO]** §3.1 二次查既行+对象状态，`BLOB_BUSY` 与 `preexisting` 分开 |
| C3 唯一键冲突读既有引用验证身份 | §3.1 preexisting 需 `existing.gen===object.gen` 且 node/revision/kind 一致 |
| C4 仅完整一致返回 preexisting | §3.1 |
| C5 登记核对对象状态/kind/hash | §3.1 |
| C6 身份不一致隔离 | §3.1 `POS_GEN_MISMATCH` |
| C7 复核全链路 | §3.3 Minimize/Revive 按 gen |
| D1 005 claimed_at TEXT 历史 | §6.1 用 `CAST(strftime('%s',claimed_at) AS INTEGER)` 回填 |
| D2 006 处理既有 ISO | §6.1 统一 epoch 回填 |
| D3 不混 epoch/TEXT | §6.1 统一 epoch；claim lease 用整数算术 |
| D4 统一时间协议+回填 | §6.1/§2.1 |
| D5 保留 seq/AUTOINCREMENT | §6.1 **[SQL-REPRO]** |
| D6 gen 非负/整数类型入 schema | §6.1 `CHECK(typeof(gen)='integer' AND gen>=0)` |
| D7 Down 三层面 gen 一致 | §6.1 Down 拒条件含 object/ref/task 三个 gen |
| E1 Scanner 不用 boolean exists | §5.2/§4.3 分层检查（stat/ENOENT/EACCES/EIO/symlink） |
| E2 终态/任务世代分支 | §4 |
| E3 task 终态四元 | §4.1 `seq+gen+claim_token+status` |
| E4 对象更新关联任务核对 | §4.1 同事务 `EXISTS(claimed task seq/gen/token)` |
| E5 superseded 需文件确认 | §4.2 superseded 分支仍要求 unlink/ENOENT 确认否则不 done |
| E6 Scanner 启动恢复+持续 Reconcile | §4.3 |

---

## 1. 全局身份与状态模型

### 1.1 四个身份维度（同 rev1）
`owner` / `logicalRef`(内容寻址,不含 gen) / `gen`(单调,永不复用) / `kind`。物理路径唯一入口 `genRefFor(ref, gen)`：gen0 无后缀、gen>0 加 `.gN`。

### 1.2 世代单调性
- 单一推进入口：reserveGeneration 内更新；**不存在独立 bump gen 语句**。
- 同 (owner,ref) 单行 `blob_objects`，state 序列 无行→WRITING→ACTIVE→DELETING→DELETED。DELETING 期新写返回 `BLOB_BUSY`（主键不变代价）。
- 前进条件：无行→gen0 WRITING；DELETED→gen+1；ACTIVE 同 hash→ReuseHandle；WRITING 他人未过期→IN_PROGRESS；WRITING 他人已过期→接管换 gen。
- **接管换 gen 是 S2「不可复用」的根基**：旧 gen 与新 gen 物理路径不相交 ⇒ 旧 writer 迟到只能落旧 gen。
- gen 永不回退/永不重置：`blob_objects` 行永删，`DELETED` 保留 gen 值。

### 1.3 世代状态机（rev2 修正接管与旧代 task 死锁）

```
无行──reserve──▶WRITING(gen=0)──commit──▶ACTIVE(0)──purge──▶DELETING(0)──worker(删除 path0)──▶DELETED(0)
                    │                     │ │同hash→ReuseHandle                    （当前代 unlink→DELETED）
          WRITING(gen)他人过期──接管──▶ ①旧WRITING→DELETING ②gen+1 ③新WRITING(newtoken) ④★同事务插旧代task(gen=old)
          WRITING他人未过期──▶IN_PROGRESS（不推进）
```

**接管 SQL（P0-01 修正：同一 `BEGIN IMMEDIATE` 内完成，每一步校验 changes===1，任一失败整事务 ROLLBACK）**，注意步骤④旧代 task「对象无关」：
```sql
-- ① 旧 WRITING→DELETING，并【同步清除旧 token 和旧 reserve_at】（P0-01 修复：
--    否则 DELETING 态带 token/at 违反正式 CHECK）；
--    校验 owner/ref/【预期旧 gen】/oldTok/旧 reserve_at 过期/非 quarantine
UPDATE blob_objects
   SET state='DELETING', reserve_token=NULL, reserve_at=NULL, deleted_at=unixepoch('now')
 WHERE owner_key=:ok AND blob_ref=:ref
   AND gen=:oldGen AND kind=:kind
   AND state='WRITING' AND reserve_token=:oldTok
   AND reserve_at = :oldReserveAt               -- 精确身份（P0-01）
   AND quarantine_reason IS NULL
   AND unixepoch('now') - reserve_at >= :lease; -- EXPIRED
--   ★必须 changes===1；否则整事务 ROLLBACK（并发下仅一个接管者能命中）
-- ② 推进：仅当【同对象：gen=:oldGen 且已 DELETING】时 gen+1 → 新 WRITING(新 token,新 at)
UPDATE blob_objects
   SET gen=gen+1, state='WRITING', reserve_token=:newTok, reserve_at=unixepoch('now')
 WHERE owner_key=:ok AND blob_ref=:ref AND gen=:oldGen AND kind=:kind AND state='DELETING';
--   ★必须 changes===1；否则 ROLLBACK
-- ③ 旧代 Cleanup Task 只以 **pending** 入库（不虚构 claimed / 无 token），由真正 Worker 领取
INSERT INTO blob_cleanup_tasks(owner_key, blob_ref, kind, gen, status, claim_token, claimed_at, created_at, updated_at, terminal_reason)
VALUES(:ok, :ref, :kind, :oldGen, 'pending', NULL, NULL, strftime('%Y-%m-%dT%H:%M:%SZ','now'), ..., NULL);
```
**双进程判据**：`BEGIN IMMEDIATE` 使第二个接管者要么等待（设 busy_timeout）要么失败关闭；步骤①以 `owner/ref/gen=:oldGen/kind/WRITING/oldTok/oldReserveAt/过期` 为 CAS，只有一个能把旧 WRITING 翻 DELETING（其余 changes=0 → 整事务回滚放弃）。因此**两个接管者不可能都成功** [verify-ddl V3/V4]。

**commit 谓词（rev2 修正 sign 翻转）**：
```sql
UPDATE blob_objects
   SET state='ACTIVE', reserve_token=NULL, reserve_at=NULL, quarantine_reason=NULL, deleted_at=NULL
 WHERE owner_key=:ok AND blob_ref=:ref AND gen=:gen AND kind=:kind
   AND state='WRITING' AND reserve_token=:tok AND content_hash=:hash
   AND quarantine_reason IS NULL
   AND reserve_at = :handle_reserve_at                 -- ★精确身份：与 WritingHandle 记录的 reserve_at 逐位一致
   AND reserve_at <= unixepoch('now') + :grace         -- 非未来超余量
   AND reserve_at >  unixepoch('now') - :lease;        -- 未过期（reserve_at<=now+GRACE 且 >now-LEASE）
```
**[SQL-REPRO]** `now=1700000000, grace=5, lease=600`：
| reserve_at 偏移 | elapsed | 判定 | commit changes |
|---|---|---|---|
| -540 (9min) | 540 | VALID | **1** |
| -599 | 599 | VALID | 1 |
| -600 (exact) | 600 | EXPIRED | **0** |
| -660 (11min) | 660 | EXPIRED | 0 |
| 0 (now) | 0 | VALID | 1 |
| +3 (抖动) | -3 | VALID (GRACE 内) | 1 |
| +120 (未来) | -120 | QUARANTINE | **0** |
| +1200 | -1200 | QUARANTINE | 0 |
| NULL | — | QUARANTINE | 0 |

> **复用 reserve+12 的 err**：rev1 commit ${code} 用 `reserve_at < now+LEASE`（错），rev2 改 `<=`/`>` 对齐 §2.1。此乃 A 组 sign-flip 缺陷的闭环。

**abort / sweep**：无文件→DELETED(gen)；有/损坏→DELETING(gen)+task。
> **DELETING 期间遇 CHECK 拒绝**（若历史遗留 token/at）：因正式 CHECK 要求 DELETING ⟹ 全 NULL，任何把 WRITING 直接置 DELETING 而未清 token/at 的写入会被拒。恢复路径 = 同事务先 `SET reserve_token=NULL, reserve_at=NULL`（若为本人 WRITING）再置 DELETING；若连 token 都不匹配（他人/残留）则整事务回滚并上报，绝不静默清他人 reservation。

---

## 2. Reservation / Token / 时间（P0-B）

### 2.1 时间契约
- 存储 `reserve_at INTEGER`（Unix 秒），写入唯一入口 `unixepoch('now')`；CHECK：
> 唯一正式 CHECK（含 state 一致性 + reserve_token + INTEGER 强制）：
```sql
CHECK (
  ( state='WRITING'
    AND reserve_token IS NOT NULL AND length(trim(reserve_token))>0
    AND reserve_at IS NOT NULL AND typeof(reserve_at)='integer' )
  OR
  ( state IN ('ACTIVE','DELETING','DELETED')
    AND reserve_token IS NULL AND reserve_at IS NULL )
)
```
> 与 §6.1 DDL 完全一致；任何正文其它 CHECK 一律失效。
**SQLite TEXT/INTEGER affinity 实测**：把 epoch 值写入 `claimed_at TEXT` 列会得到 `typeof='text'`（即使 `CAST AS INTEGER` 也是 text）；而**重建/新增 INTEGER-affinity 列**得到 `typeof='integer'`。因此 006 必须重建列或新增 INTEGER 列，不能靠 CAST 更新原 TEXT 列（见 §6.1，此 CHECK 强制真实类型）。[SQL-REPRO `%TEMP%` timeaffinity]
- 常量 `RESERVE_LEASE_SECONDS=600`、`CLEANUP_LEASE_SECONDS=300`、`GRACE=5`，单源绑定。
- 判定（全路径唯一）：
```
elapsed := unixepoch('now') - reserve_at
VALID      : reserve_at IS NOT NULL AND elapsed>= -GRACE AND elapsed< :lease
EXPIRED    : reserve_at IS NOT NULL AND elapsed>= :lease
QUARANTINE : reserve_at IS NULL OR reserve_at<=0 OR elapsed< -GRACE
```
- 未来/回拨：`elapsed<-GRACE` → QUARANTINE（不 ACTIVE、不自动删）；`-GRACE<=elapsed<0`→VALID（容抖）。边界 `elapsed==:lease`→EXPIRED。

### 2.2 commit（写权唯一性）
- sync系含**全部字段精确校验**：owner/ref/gen/kind/token/content_hash/state='WRITING'/`reserve_at` 窗口/`quarantine_reason IS NULL`。任一不符 changes=0。
- `WrittenProof`：私有 `WeakMap<Proof,Record>` + `WeakMap<Handle,Proof>`；签发前 `readVerified(path(gen),contentHash)`；`fileHash===contentHash===expected`。
- **SQL hash ≠ 文件字节**：内容真实性仅由签发前 readVerified 保证，二者缺一不可。

### 2.3 Quarantine
- 写入 `quarantine_reason='future'|'unparseable'|'clock-skew'|'<reason>'`，不改 state。
- **commit 谓词含 `AND quarantine_reason IS NULL`**[SQL-REPRO 隔离行 commit=0]。
- **takeover 谓词含 `AND quarantine_reason IS NULL`**[SQL-REPRO 隔离行接管=BLOCKED]。
- 旧 token/Proof 隔离即失效；恢复只能显式 quarantine→清（新 gen+新 token），**不由通用接管洗白**。
- Sweeper 排除 quarantine 行。

---

## 3. Generation-aware Blob Reference（P0-C + P0-B2）

### 3.1 registerBlobRef（P0-03 修正：外层事务所有权，不自行 BEGIN/COMMIT）
> **事务所有权**：外层调用方（`sqlite-provider.withTx`）已 `BEGIN IMMEDIATE`；`registerBlobRef()` **不得再 `BEGIN`/`COMMIT`/`ROLLBACK`**，只复用外层事务。若其自身带 BEGIN/COMMIT 会抛 `cannot start a transaction within a transaction`。状态读取、kind/hash 校验、引用插入、preexisting 核验全部在同一外层事务内完成 [verify-ddl V5]。
> 真实调用链：`withTx(() => { const reg = registerBlobRef(db,{...}); if(!reg.ok) return BLOB_BUSY; ... })` → `registerBlobRef` 内部只做 SELECT/INSERT（无事务语句）→ 异常向上抛由 `withTx` 统一回滚。
```sql
-- 无 BEGIN/COMMIT（外层已持有事务）
-- ① 显式状态门 + 【kind/hash 校验】（不只看 state）
SELECT state, gen, kind, content_hash FROM blob_objects
 WHERE owner_key=:ok AND blob_ref=:ref AND kind=:wanted_kind AND content_hash=:wanted_hash;
--   state='DELETING' 或无行 → BLOB_BUSY；state='DELETED' → BLOB_BUSY；kind/hash 不符 → fail-closed 隔离
--   state='ACTIVE' 匹配 → 继续 ②
-- ② 登记（写 gen）
INSERT INTO blob_refs(owner_key,blob_ref,node_id,revision_id,kind,gen)
SELECT :ok,:ref,:nid,:rid,:kind, o.gen FROM blob_objects o
 WHERE o.owner_key=:ok AND o.blob_ref=:ref AND o.state='ACTIVE'
ON CONFLICT(owner_key,blob_ref,revision_id,kind) DO NOTHING;
-- ③ 判定（changes 判定只是入口，preexisting 须二次核验全身份）
--   changes===1 → inserted
--   changes===0 → SELECT gen,node_id,revision_id,kind FROM blob_refs WHERE (owner,ref,rev,kind);
--     ✓ 行存在 且 existing.gen===object.gen 且 node_id/revision_id/kind 逐项一致 → preexisting
--     ✗ 行缺失（对象非 ACTIVE 但已过状态门？不会，状态门挡）或任一身份不一致 → fail-closed 隔离
--   注：状态门已保证对象 ACTIVE 才进入 INSERT，故 changes=0 只能是「唯一键已存在」；仍须核验身份，不静默成功。
```
**[SQL-REPRO 反例]**：对象 ACTIVE 首登 → inserted=1；同 tuple 重登 → changes=0、既有 gen=3==obj→preexisting；对象 DELETING → `.prepare` 也无行、changes=0，但显式状态门判定 `BLOB_BUSY` —— **rev2 用独立状态门区分，避免 `changes=0` 二义**。

### 3.2 planPurge 捕获完整元组
`planPurge` 第一步 `SELECT (ref,gen,kind) FROM blob_refs WHERE owner_key=? AND node_id=? AND revision_id IN (…)`（**删引用前捕获**）；`scheduled/retained` 携带 gen。task 绑该 gen。

### 3.3 Minimize / Revive
- Minimize：commit archive gen → `registerBlobRef(owner, archiveRef, revisionId, 'archive', gen)` → CAS（EXISTS `r.revision_id=nodes.revision_id AND r.node_id=nodes.node_id AND r.kind='archive' AND r.gen=:genA AND o.state='ACTIVE'`）。失败 `TransactionAbort`；仅 WritingHandle abort，ReuseHandle 不删共享。
- Revive：按 archive ref 的 `blob_refs.gen` 读 path(genA)；再对 main 建新写权（复用则 ReuseHandle）。
- **P0-B2 不弱化**：inserted/preexisting、共享引用保护（claim 的 `NOT EXISTS refs WHERE blob_ref=:ref`）、CAS 失败补偿（只删 inserted 引用）全保留；[codex 逐条确认 registerBlobRef 写 gen 不破坏 inserted/preexisting]。`removeBlobRef` **按实际新增引用的 gen 精确删除**（`WHERE owner,ref,node,rev,kind,gen`）复审三.4。

---

## 4. Cleanup Worker · 无 Tombstone · Scanner（P0-D）

### 4.1 所有权与 fencing（P0-04 修正：原子认领 + 完整身份返回）
- **统一认领协议：`pending → Worker claim → unlink → terminal`**：所有来源（①Purge 认领 ②接管旧 gen ③Scanner 孤儿 ④失败重试）都先以 **`pending`** 落库（无 claim_token/claimed_at），再由 `runCleanup` 统一领取置 `claimed`。**`pending` 可被立即领取**（不受移除 `claimed_by` 自领后 300s 影响）[VERIFIED]；超期 `claimed`（integer epoch 判定）由他人接管。
- **原子认领 SQL（P0-04）**——选取 + 置 claimed + 新 claim_token + claimed_by + INTEGER claimed_at 在同一条 UPDATE，并 **RETURNING 完整任务身份**（Worker 据此计算物理路径，禁止用逻辑 ref 删当前路径）：
```sql
UPDATE blob_cleanup_tasks
   SET status='claimed', claim_token=:ct, claimed_by=:worker, claimed_at=unixepoch('now')
 WHERE seq IN (
   SELECT seq FROM blob_cleanup_tasks
    WHERE status IN ('pending','failed')
       OR (status='claimed' AND claimed_at IS NOT NULL
           AND unixepoch('now') - claimed_at >= :cleanup_lease)   -- 超期安全接管
   ORDER BY seq LIMIT :lim )
 RETURNING seq, owner_key, blob_ref, gen, kind;
```
> 若 SQLite 版本不支持单条 `UPDATE ... RETURNING`（→验证门禁确认），用等价的 `BEGIN IMMEDIATE` 内「`UPDATE ... WHERE seq IN (SELECT ...)` 取 changes===1」+「`SELECT seq,owner_key,blob_ref,gen,kind`」两条语句，同事务原子。
- **终态 fencing**（`seq+owner_key+blob_ref+gen+claim_token+status` 全四元；区分当前代/旧代）：
```sql
-- 当前世代 task 成功（对象仍 DELETING + gen=task.gen 才置 DELETED；旧代不得改对象）
UPDATE blob_objects SET state='DELETED', deleted_at=unixepoch('now')
 WHERE owner_key=:ok AND blob_ref=:ref AND gen=:taskgen AND state='DELETING'
   AND EXISTS(SELECT 1 FROM blob_cleanup_tasks t
              WHERE t.seq=:seq AND t.owner_key=:ok AND t.blob_ref=:ref
                AND t.gen=:taskgen AND t.claim_token=:ct AND t.status='claimed');
UPDATE blob_cleanup_tasks SET status='done', terminal_reason='unlinked', updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now')
 WHERE seq=:seq AND owner_key=:ok AND blob_ref=:ref AND gen=:taskgen AND claim_token=:ct AND status='claimed';
-- 两者同一 BEGIN IMMEDIATE，均须 changes===1 否则 ROLLBACK
```
- **旧代 / superseded**：见 §4.2（同样 `seq+owner+ref+gen+claim_token+status` fencing，但不触碰对象行）。
- **unlink 未确认成功或 ENOENT 不得置 done**：物理删除失败（权限/EIO）→ task 置 `failed`+`retry_count+1`，留可重试；只有 unlink 返回 removed/ENOENT 才允许置 done/unlinked 或 superseded。

### 4.2 无 Tombstone 崩溃恢复 + superseded 终态（B4/B5）
- 删除目标 = `path(task.gen)` 不可复用（gen 只前进）⇒ 无 tombstone。
- 五个崩溃点可判定（rev1 保留）：
  - (a) claimed 未删 → 重跑 unlink(path(gen)) 幂等
  - (b) unlink 完成 DB 未更 → 重跑 unlink ENOENT 幂等 → 推进
  - (c) 对象 DELETED/task 未 done → 仅收尾 task [SQL-REPRO changes=1]
  - (d) **对象 gen≠task.gen** → **superseded 分支**（见下），不直接 done
  - (e) 目录旧 gen 文件但对象 DELETED/无行 → Scanner
- **superseded 终态（rev2 新增，修复 rev1 无实现的 done）**：
```sql
-- 前提：worker 已对 path(task.gen) 做 unlink 且返回 'removed' 或 ENOENT（幂等成功）——
--        未确认物理删除/ENOENT 不得进入终态（unlink 失败保留为 failed，间隔重试）
UPDATE blob_cleanup_tasks AS t
   SET status='done', terminal_reason='superseded'
 WHERE t.seq=:seq AND t.claim_token=:ct AND t.status='claimed' AND t.gen=:taskgen
   AND EXISTS(SELECT 1 FROM blob_objects o
              WHERE o.owner_key=t.owner_key AND o.blob_ref=t.blob_ref AND o.gen<>t.gen);
```
**[VERIFIED / SQL-REPRO]** 对象 `gen=1 WRITING`、task `gen=0`：changes=1、对象行不动。**旧写法 `tasks.` 引用未声明别名 → 实测 `no such column`，已修为子查询用同表 `t` 自关联**。
- **rev1 该分支在 rev1 里不存在**（反例 C/D）；rev2 补上，杜绝旧 task 永久 claimed 死锁。

### 4.3 Scanner（B8 新行）
| 场景 | 判定 | 动作 |
|---|---|---|
| 当前代 ACTIVE 文件在 | state='ACTIVE' && file(gen) 在 | 正常 |
| 当前代 ACTIVE 文件缺 | state='ACTIVE' && !file(gen) | 读失败→隔离+重新 DELETING+task |
| 对象 DELETED，旧 gen 文件迟到 | file(gen<obj.gen) && state='DELETED' | 重建 DELETING+task(gen) 清 |
| **对象 WRITING(gen=g+1)，旧 gen 文件迟到** | **state='WRITING' && file(gen<obj.gen)** | **登记孤儿 task（token 不碍清旧 gen）** |
| 对象 gen=ACTIVE(g+1)，旧 gen 文件在 | state='ACTIVE'(g+1) && file(g) && refs(g)=0 | 建 task 清 |
| 文件存在但对象行不存在 | splitFile 解析 | 孤儿→DELETING+task |
| 文件 gen > DB 当前 gen | gen>obj.gen | 隔离上报 |
| 临时文件残留 | `.u-*`/legacy | 按 age/归属清 |
| 文件名不规范 | splitFile 抛 | 隔离 |
| Scanner 建孤儿 task | 用 `INSERT OR IGNORE INTO blob_cleanup_tasks(owner,ref,gen,kind,status='pending')`（**带 KIND**）；changes=0 时**必须回查既有任务核对 owner/ref/gen/kind/status，不得静默视为幂等**（见下方 kind 冲突规则） |
| EACCES/EIO/symlink | 分层检查 | 隔离，不删 |
**Scanner 必须正确地 kind 冲突 fail-closed（P0-05）**：partial unique `(owner,ref,gen)` *** 不带 kind**，故同一 owner/ref/gen 的对象必须只有一种权威 kind——一旦出现 Task 的 kind 与对象/既有任务 kind 不一致，即数据完整性异常。
```sql
-- ① 尝试登记孤儿（alive = pending/claimed/failed）
INSERT OR IGNORE INTO blob_cleanup_tasks(owner_key,blob_ref,kind,gen,status)
 VALUES(:ok,:ref,:kind,:gen,'pending');
-- → changes===1: 新孤儿，登记成功，退出
-- → changes===0: 回查既有活动任务：
SELECT t.kind, t.owner_key, t.blob_ref, t.gen, t.status FROM blob_cleanup_tasks t
 WHERE t.owner_key=:ok AND t.blob_ref=:ref AND t.gen=:gen
   AND t.status IN ('pending','claimed','failed');
-- 若该行 kind===:kind → 幂等重复（合法，跳过）
-- 若该行 kind<>:kind 或身份字段不一致 → fail-closed：记录冲突日志 + 纳入隔离/人工对账；【不得】静默覆盖或忽略
```
**未知文件绝不自动删；无法证明归属进隔离/人工对账。**
**启动恢复 + 持续 Reconcile 契约**：Scanner 启动时全盘对账一次，之后按周期增量对账；确保旧 writer 迟到发布的旧代文件最终能被重新发现并清（§4.3 各孤儿行）。

---

## 5. BlobStore 文件系统安全契约（P0-E）

### 5.0 Blob Root 信任模型（P0-06 正式契约）
采用**「可信服务独占写入 + 强制 no-follow 校验」**双层模型：
- **部署信任边界**：Blob Root 由 HeTu **专用服务身份**拥有。目录所有者 = 运行服务 identity；**Linux 权限**（`0700` 目录 + 文件 `0600`，禁组/其它写入）或 **Windows ACL**（仅服务账户 Full Control，拒其它）必须阻止非授权主体写入/替换/重命名/删除目录内容。Agent、普通业务调用方、不可信插件**只能经由 HeTu 授权接口**访问 Blob。
- **同身份进程属信任边界**：ACL **不能**防御同一 OS 身份下其它恶意进程（它们有同等 DAC）。若部署把受管 Root 暴露给同身份不可信代码，则 `publishNoReplace`/`readVerified` 的 no-follow 校验不足以防 TOCTOU——**该环境不合格，应在启动期拒绝/降级受限模式，不得视为满足生产安全前提。**
- **强制实现层**：虽然信任 Root 独占，**读取仍不可只 lstat 后 readFile**（防 Root 内被同身份进程替换）。正式要求：`read()/readVerified()` 必须能复用**同一安全打开的文件句柄**完成类型检查、读取与 hash 校验（避免「检查与读取分离」的 TOCTOU）。Linux/Windows 的**真实安全句柄实现测试留到实施门禁**，但**设计选择（unix openat2+O_NOFOLLOW / fd 上 fstat+nofollow 等价）在本轮定稿**。
- 未满足独占写入前提的环境：拒绝启用 no-replace 发布，或在受限只读模式下降级（不写主区/归档）。

- **错误分层**（rev1 保留，SOURCE 行号）：secureResolve 只 ENOENT 继续（`blob-store.ts:188-191`），EACCES/ELOOP/EIO/EPERM→`BlobPathError`；read() 分层（`:246-253`，ENOENT→Missing / EACCES/EIO→IO / symlink→Path）；exists() 禁当缺失证据（`:267-274`）。
- **叶子 symlink**（rev2 再强调）：read()/readVerified() 必须做叶子 lstat（不跟随），symlink→BlobPathError；生产读一律 readVerified hash 校验。**完整 no-follow 安全句柄见 §5.0（不可只 lstat 后 readFile 当完整 TOCTOU 保护）。**
- **hash 规范**：`mainRefFor/archiveRefFor` 强制 `String(hash).toLowerCase().replace(/^sha256:/,'')`（修 Windows 大小写别名，`blob-store.ts:121-131`）。
- **no-replace 发布**：`publishNoReplace(tmp,final)` 同卷 `fs.link`；已存在→hash 相同 alreadySame/不同 conflict/symlink patherror；EXDEV/不支持→失败关闭不退回 rename。

---

## 6. Migration 006 · Host · 运行环境（P0-F）

### 6.1 006（P0-02 修正：唯一完整正式结构）

**Migration 006 完成后的正式 `blob_objects` DDL**（P0-01/P0-02 唯一事实来源；主键不变 `(owner_key,blob_ref)`；含 SQLite 版本兼容注释）：
```sql
-- node:sqlite (>= SQLite 3.38) 支持 unixepoch(); 006 目标为 3.51+ (验证门禁)
CREATE TABLE blob_objects (
  owner_key         TEXT NOT NULL,
  blob_ref          TEXT NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('main','archive')),
  state             TEXT NOT NULL CHECK (state IN ('WRITING','ACTIVE','DELETING','DELETED')),
  content_hash      TEXT NOT NULL,
  size_bytes        INTEGER,
  gen               INTEGER NOT NULL DEFAULT 0 CHECK (typeof(gen)='integer' AND gen>=0),
  reserve_token     TEXT,                      -- P0-02: 必须正式存在；受第 11 行 CHECK 约束
  reserve_at        INTEGER,                   -- 非 NULL 必须是 INTEGER（第 11 行 CHECK）
  quarantine_reason TEXT,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  deleted_at        TEXT,
  PRIMARY KEY       (owner_key, blob_ref),
  CHECK ( (state='WRITING'
            AND reserve_token IS NOT NULL AND length(trim(reserve_token))>0
            AND reserve_at IS NOT NULL AND typeof(reserve_at)='integer' )
       OR (state IN ('ACTIVE','DELETING','DELETED')
            AND reserve_token IS NULL AND reserve_at IS NULL ) )
);
```
> **已删除**与上述状态约束重复/冲突的旧列级 CHECK（`reserve_at CHECK(typeof='integer')` 并入组合 CHECK；不再单列）。所有 Reservation 流程（首写/commit/接管/abort/sweep/人工恢复）均须满足该 DDL。

**正式 `blob_refs`（006 后）**：ADD COLUMN `gen INTEGER NOT NULL DEFAULT 0 CHECK(typeof(gen)='integer' AND gen>=0)`；唯一键仍 `(owner_key,blob_ref,node_id,revision_id,kind)`；加 `idx_blob_refs_gen(owner_key,blob_ref,gen)`。

**正式 `blob_cleanup_tasks`（006 后，重建）**：`seq INTEGER PRIMARY KEY AUTOINCREMENT`；`owner_key/blob_ref/kind/status(claimed/pending/failed/done)`；`gen INTEGER NOT NULL DEFAULT 0 CHECK(typeof(gen)='integer' AND gen>=0)`；`claim_token/claimed_by/claimed_at INTEGER (typeof=integer)/last_error/terminal_reason/retry_count`；`created_at/updated_at`；partial unique `idx_cleanup_active_v6(owner_key,blob_ref,gen) WHERE status IN ('pending','claimed','failed')`（替换旧 `idx_cleanup_active`）。
- **blob_refs ADD COLUMN gen**（唯一键不变）；**blob_cleanup_tasks ADD COLUMN gen** + `terminal_reason`（seq/AUTOINCREMENT 保留 [SQL-REPRO]）。
- **时间协议统一为 epoch（复审二.1~4）**：⚠**不得仅 CAST 更新原 TEXT-affinity 列**——`typeof()` 实测 CAST 后仍是 `text`（见 §2.1），整数会被存成 `"1796255626"` 或 `"… .0"`，与 `unixepoch` 比较失效。故 006 采取：
  - **唯一方案A（弃 B）：重建 `blob_cleanup_tasks`**，`claimed_at INTEGER` 声明（INTEGER affinity）+ 逐行 `CAST(strftime('%s',...) AS INTEGER)` 回填 → `typeof()='integer'` [VERIFIED / SQL-REPRO]。
  - **保留 `sqlite_sequence` 历史高水位（P0-02）**：重建仅涉及本次迁移的原表（`blob_objects` / `blob_refs` / `blob_cleanup_tasks`）及其**明确临时名**；**禁止使用会删除其它业务表 sequence 记录的全局清理条件**。流程：①迁移事务内读各原表的 `sqlite_sequence.seq`（历史高水位）+ 表内 `MAX(seq)` → `高水位 = MAX(历史, MAX(表内))`；②`RENAME` 旧表→`x_dep`、建 `x_v6`、copy、`DROP x_dep`、`ALTER x_v6 RENAME TO x`；③**仅针对本次迁移的临时名 `x_dep/x_v6`**：`DELETE FROM sqlite_sequence WHERE name IN ('x_dep','x_v6')`（不扩大范围）；④确保 `sqlite_sequence` 中 `name='x'` 行存在且等于高水位——先 `INSERT INTO sqlite_sequence(name,seq) VALUES('x',:hw)`（若缺失）否则 `UPDATE sqlite_sequence SET seq=:hw WHERE name='x'`；整个 006 同一迁移事务。[VERIFIED / SQL-REPRO：RENAME 后该表 sequence 行缺失、仅 UPDATE no-op、INSERT 写回后新插 seq>历史；**其它 AUTOINCREMENT 表 sequence 不受影响**（V06）]
  - **迁移前检查历史 claimed_at（P0-02）**：仅对 `status='claimed'` 且 `claimed_at IS NULL` 或 `strftime('%s',claimed_at) IS NULL`（无法解析）的任务：置 `status='failed', last_error='unparseable-claim-timestamp', claim_token=NULL, claim_by=NULL, retry_count=retry_count+1`（清除无效认领身份并回池）。**正常 pending 的 `claimed_at=NULL` 保留 pending**（合法）；**done 不得被送回任务池**。能解析的才回填 `CAST(strftime('%s',claimed_at) AS INTEGER)`，全部回填后用 `typeof(claimed_at)='integer'` 校验。[VERIFIED / V07]
- **索引（复审二.5/6）**：**明确 `DROP INDEX idx_cleanup_active`（旧 `(owner_key,blob_ref)`）**；新建部分唯一索引
  ```sql
  CREATE UNIQUE INDEX idx_cleanup_active_v6
    ON blob_cleanup_tasks(owner_key, blob_ref, gen) WHERE status IN ('pending','claimed','failed');
  ```
  [SQL-REPRO: `(owner,ref,gen)` 下 gen=0/gen=1 两代 pending 并存 OK，`seq` 连续保留]
- **Runner**：`migrate.ts` 连接加 `PRAGMA busy_timeout=5000`；`BEGIN` 改 `BEGIN IMMEDIATE`；取得写锁后**重读 `schema_migrations`** 防双进程重复。[SQL-REPRO: 无 busy 时 B 的 BEGIN IMMEDIATE→locked]
- **Down 迁移（P0-07：真实表/字段名，安全拒绝）**：只要下列任一存在即 `MIGRATION_ABORTED`（阻止回退到 005，不强行恢复）：`blob_objects.gen>0 OR blob_objects.state='WRITING' OR blob_objects.reserve_token IS NOT NULL OR blob_objects.quarantine_reason IS NOT NULL`（对象层）；`blob_refs.gen>0`（引用层）；`blob_cleanup_tasks.gen>0 OR 未完任务(status!='done')`（任务层）；`文件系统存在未登记 .gN`。**Down 只用真实存在的表/字段名**；gen 只会前进、永不回退/复用（§1.2/§8 铁律）。
- **Generation 高水位（P0-07）**：**普通 Cleanup 只删除指定 generation 的物理文件，绝不 `DELETE` `blob_objects` 逻辑对象行**；对象行持续保存 `gen` 高水位直至下次前进（`DELETED` 保留 gen 值）。Scanner/Takeover/人工恢复/Purge/Down 一律不得使 gen 回退、复用或丢失；唯一推进入口仍是 `reserveGeneration`（内含 gen+1）。

### 6.2 Host（同 rev1）
service/maintenance/trustedWriter/uploadApi 边界；`dangerousRawForTests`（factory.ts:40）必须从生产装配移除；`package.json exports` 非同进程沙箱。

### 6.3 持久性（诚实边界，同 rev1）
进程崩溃（WAL+FULL DB 原子；Blob 文件可能半写）／OS 崩溃（DB 基本完整，Blob 不确定时点）／断电（不承诺「已 ACK 不丢」）。启动 PRAGMA 断言四值。

---

## 7. 六张完整矩阵（rev2 修正版）

### 7.1 Generation 状态矩阵（列：前置/允许/禁止/事务/SQL 原子条件/文件/成功/失败补偿/崩溃恢复/测试）
同 §1.3，含接管④旧代 task 与 superseded 分支。

### 7.2 Reservation / Token 生命周期矩阵（rev2 时间修正）
| 场景 | reserve_at | elapsed | 判定 | commit |
|---|---|---|---|---|
| 9min | now-540 | 540 | VALID | **1** [REPRO] |
| 恰10min | now-600 | 600 | EXPIRED | 0 [REPRO] |
| 11min | now-660 | 660 | EXPIRED | 0 |
| 未来+3s | now+3 | -3 | VALID | 1 |
| 未来+120s | now+120 | -120 | QUARANTINE | **0** [REPRO] |
| NULL | — | — | QUARANTINE | 0 |
| 旧 token 迟到 | — | — | 非本人 WRITING | 0 |
| 接管 | — | — | 换 gen | WRITING(新gen) |

### 7.3 Blob Reference 矩阵
registerBlobRef（显式状态门+写 gen+preexisting gen 校验 / POS_GEN_MISMATCH 隔离）；registerArchiveForMinimize / removeBlobRef / claimForDeletion / planPurge 全带 gen；P0-B2 语义保留。

### 7.4 Cleanup Worker 矩阵
fencing `seq+gen+claim_token+status`；当前代 task→DELETED；旧代 task→superseded（对象无关）[REPRO changes=1]；override 分支清除。

### 7.5 文件系统 + Scanner 矩阵
分层错误；WRITING 期孤儿；启动/持续对账。

### 7.6 Migration + Host
006 重建/回填 epoch/seq 保留/Runner IMMEDIATE+重读/Down 三面 gen；Host 边界。

---

## 8. 对抗审查结果（rev2 归纳）

| 反例 | rev1 结论 | rev2 闭环 |
|---|---|---|
| A commit 时间 sign-flip（9min commit=0、+120 commit=1） | 缺陷 | §2.2 窗口修正 [REPRO all green] |
| B takeover 不排除 quarantine | 缺陷 | §2.3 加 IS NULL [REPRO BLOCKED] |
| C 接管同事务旧代 task 死锁 | 缺陷 | §4.2 superseded 分支 [REPRO changes=1] |
| D rev1 无 superseded SQL | 缺陷 | §4.2 |
| E 新代 WRITING 期旧 gen 文件不被清 | 缺陷 | §4.3 WRITING 孤儿行 |
| F registerBlobRef changes=0 二义 | 缺陷 | §3.1 显式状态门 |
| G `gen!==task.gen` 直接 done | 缺陷 | §4.2 需 unlink/ENOENT 确认 + superseded |

---

## 9. 未解决 / 接受风险（同 rev1，诚实）
- 断电持久性（只承诺进程崩溃档）；`node:sqlite` 实验性；>GRACE 大回拨隔离一批（方向安全）；128MiB 吞吐断言（双平台才测）；backup/Blob 时点一致性（立契约不实现）。
- **已与 P0 安全缺口分离**（Non-P0）：`package.json` 无 exports ⇒ 隔离靠 Host DI + 移除 dangerousRawForTests；同进程不可信插件可 import —— 不在承诺。

---

## 10. 实施任务分组与门禁
T1 Schema（006 重建/回填 epoch/Runner IMMEDIATE）/ T2 BlobStore（错误分层/叶子防护/hash/no-replace）/ T3 生命周期（reserve/commit/abort/sweep/ReuseHandle）/ T4 Reference（registerBlobRef 状态门+写 gen/planPurge 捕获/minimize/revive）/ T5 Cleanup/Scanner（fencing/superseded/WRITING 孤儿）/ T6 Host（移除 dangerousRawForTests/DI）/ T7 QA（六矩阵回归 + 双平台故障注入 + 反例自动化）。
双平台门禁：Ubuntu+Windows 真实 emit build；T-56/R/C/F/G/L 全组；19 反例自动化；断电/OS 崩溃列为后续专项（本轮不承诺）。

## 11. 批准条件与结论
rev2 已闭环架构复审 A–E 全部 + 两轮对抗审查 7 个反例。P0 不变量逐一闭合（世代单调、旧 writer 无法覆盖新代、旧 worker 无法误删、旧引用不指向新代、cleanup 不提前完成、quarantine 旧凭据失效、migration 可靠串行化、fs 错误不误判 Missing、P0-B2 不削弱）。**结论：`READY FOR ARCHITECTURE REVIEW`**（rev3；不代表已批准源码开发）。

## 12. 证据索引
- SQL-REPRO（`%TEMP%`、node:sqlite 3.51.3、Node 24 / Windows）：commit 时间边界 0/540/599/600/660/-3/-120/NULL 全表；takeover 隔离行 BLOCKED；superseded changes=1；register changes 二义（预状态门区分）；claimed_at ISO→epoch 回填；两连接 BEGIN IMMEDIATE locked；seq 保留。
- SOURCE：blob-store.ts:63-64,121-131,188-191,246-253,267-274；blob-lifecycle.ts:46-76,104-140,180-227,260-355,396,415-429；blob-refs/cleanup_tasks migrations/005:13-52；migrate.ts:116,186；preflight.ts:139-148；factory.ts:26,40；sqlite-provider.ts:326-335,391-435,411-431。
- Linux/断电/OS 档全部 UNVERIFIED（仅文档/契约）。

---

## 13. 验证与交付（复审五）

- **置信度**：不再用未经校准的概率。改用 `VERIFIED / PARTIALLY VERIFIED / INFERENCE / UNVERIFIED`。
- 每个 P0 结论附 `SOURCE`（源码路径+行号）或 `SQL-REPRO`（可复现命令 + 环境 `node:sqlite 3.51.3 / Node 24 / Windows` + 原始输出）；仓库外独立探针**不计为 HeTu 源码测试**。
- Linux、断电、OS 崩溃未实测 → 一律 `UNVERIFIED`（已接受风险，非已闭环）。
- 本轮冻结 `src/**`、Migration 006 实际创建、所有生产实现；仅 docs。

## 14. rev3 关键修正对照（一次性、不细分版本）

| 复审条 | rev2 | rev3 |
|---|---|---|
| 一.1 reserve_at 类型 | 写 `typeof='integer'` 但未处理 affinity | **CHECK `(state<>'WRITING' OR reserve_at NOT NULL) AND (reserve_at IS NULL OR typeof='integer')`**；+ [SQL-REPRO] TEXT 列存 epoch 得 text |
| 一.3 commit 身份 | 窗口校验 | **+ `AND reserve_at = :handle_reserve_at` 精确身份**（保留 Lease+GRACE 窗口） |
| 一.4 takeover | 单步 changes | 每步 `changes===1`、全事务；隔离排除 |
| 一.5 人工恢复 | 只清标记 | 明确协议：撤旧写权→处理旧 gen 文件/Task→新 gen+新 token；**不得只清标记** |
| 一.6 身份契约统一 | 部分 | 首写/正常/复用/接管/过期回收/人工恢复同一契约 |
| 二.1-4 claimed_at | CAST 更新 | **重建 INTEGER 列或新增 INTEGER 列**（CAST 无效 [REPRO]）；无法解析/NULL → failed+retry 回池 |
| 二.5-6 索引 | 未细 | **DROP 旧 `idx_cleanup_active`**、新 partial `(owner,ref,gen)` [REPRO 多代并存] |
| 二.8 Scanner 幂等 | 未细 | `INSERT OR IGNORE` + partial index → 重复 changes=0 [REPRO] |
| 二.9 接管旧 gen Task | 虚构 claimed | **pending 入库（无 token）**，由真正 worker 领取 [REPRO] |
| 二.10 旧代 done | 前提描述 | **unlink 返回 removed/ENOENT 才进 done/superseded**；失败留 failed 重试 |
| 三.1 register 校验 kind/hash | 只 state | 状态门 + `kind`/`content_hash` 显式核对，fail-closed |
| 三.2 preexisting 身份 | 只 gen | 校验 gen+node_id+revision_id+kind，任一不符隔离 |
| 三.3 同一事务 | 分离 | 状态读+登记+冲突核验**同一 BEGIN IMMEDIATE** |
| 三.4 removeBlobRef | 无 gen | **按实际新增 gen 精确删除** |
| 三.5 claimForDeletion | 无 expected_gen | **expected_gen 纳入对象 CAS** |
| 三.6 planPurge | 捕获元组 | (ref,gen,kind) 原样传 Cleanup Task |

## 15. rev3 证据索引追加（SQL-REPRO，`%TEMP%/timeaffinity.mjs`, 3.51.3）
- CAST 更新 TEXT-affinity `claimed_at` → `typeof='text'`；直接赋整数到 TEXT 列 → `typeof='text'`（甚至 `"… .0"`）。
- 重建 INTEGER-affinity 列 → `typeof='integer'`；新增 INTEGER 列回填 → `typeof='integer'`。
- `reserve_at` CHECK：ACTIVE+NULL OK、WRITING+NULL 拒绝、INTEGER 存储 OK；TEXT 进 INTEGER 列被 affinity 强行转 INT（故 CHECK 兜底）。
- partial `(owner,ref,gen)` 两代 pending 并存 OK、seq 连续；重复 `INSERT OR IGNORE` orphan changes=0。
---

## 16. rev4 关键修正对照（一次性，不细分版本）

| 复审补充 | rev3 → rev4 |
|---|---|
| 一.1 reserve_at CHECK + state 一致性 | 正式 DDL 同时约束 WRITING⟹token+at、非 WRITING⟹NULL、INTEGER [SQL-REPRO]: WRITING(tok,at)通过 / WRITING无at拒 / ACTIVE带token拒 / COMMIT→ACTIVE+NULL通过 |
| 一.6 takeover 撤销旧 reservation | 第①步改 `SET reserve_token=NULL, reserve_at=NULL` 再 gen+1 [SQL-REPRO t1/t2 changes 均1] |
| 二.3 superseded Task SQL 别名 bug | 修复 `tasks.` 未声明 → 子查询自关联 `t.owner_key/t.blob_ref`,实测 changes=1 [SQL-REPRO] |
| 二.4 claimed_at 唯一方案 | **弃 B**：唯一「重建」+ `sqlite_sequence` 高水位写回 [SQL-REPRO: 迁移后新插入 seq>历史不复用] |
| 二.6 未知解析 claimed → failed | migration 转 failed+last_error+retry [SQL-REPRO revoked] |
| 四.3 registerBlobRef 事务所有权 | **不在外层 withTx 内再开 BEGIN**；只复用外层事务 [SOURCE sqlite-provider withTx:101] |
| 三.1 统一认领协议 | pending→Worker claim→unlink→terminal；所有来源先落 pending 可立即领 [SQL-REPRO] |
| 五.7 sqlite_sequence | 保留历史高水位，清空记录不复用 seq |
| 顶基线 | 修正为审查提交 4d61c56 / 父 09d8486 |

## 17. rev4 证据索引追加（SQL-REPRO，`%TEMP%`, node:sqlite 3.51.3 / Node 24 / Windows）
- reserve_at CHECK 反例：WRITING(tok,at)通过、WRITING无at拒、ACTIVE带token拒、COMMIT→ACTIVE+NULL通过。
- takeover t1/t2 每步 changes=1；同步清旧 token/at。
- superseded UPDATE（修正别名后）changes=1。
- 重建迁移：`ALTER RENAME` 改 sqlite_sequence 名 → 需 `UPDATE sqlite_sequence` 写回高水位；清空记录后新插入 seq>历史不复用。
- 无法解析 claimed→failed 回池；pending 即时被 runCleanup 领取（无 300s 等待）。

## 18. UNVERIFIED（如实保留，不冒充已闭环）
- Linux 实测、断电/OS 崩溃档、叶子 symlink 的安全文件句柄级防护（Linux/Windows）——待实施后双平台验证，非本轮。

---

## 19. 与正式 DDL 完全一致的验证结果（verify-ddl, `%TEMP%/verify-r4.mjs`; Node 24 / SQLite 3.51.3 / Windows）

> 按任务书九要求：复制正式 DDL 建完整库 → 逐条执行正文 SQL → 反例验失败路径 → 原始输出。**临时库所有 DDL 与正式 DDL 逐字一致。**

| 项 | 结论 | 原始输出摘录 |
|---|---|---|
| V1 合法状态链（WRITING→ACTIVE→DELETING→DELETED） | **VERIFIED** | 首写 changes=1 typeof=int；commit changes=1→ACTIVE tok/at=NULL；purge=1；worker DELETED=1 |
| V2 非法 CHECK（WRITING 无 token / ACTIVE 带 token / DELETING 带 at / gen 负数） | **VERIFIED** | 均 CHECK constraint failed (compact） |
| V3 takeover 清旧 token+at | **VERIFIED** | ①②③ 每步 changes=1；对象 gen=1 WRITING token=nt；旧代 task gen=0 pending token=null |
| V4 旧 writer 接后 commit | **VERIFIED** | changes=0 |
| V5 register 外层 BEGIN IMMEDIATE（非嵌套） | **VERIFIED** | 未抛嵌套错；首登 changes=1；重登 preexisting gen 一致 |
| V6 pending 立即认领 | **VERIFIED** | pending→claimed changes=1（无 300s 等待）|
| V7 worker 竞争 | **VERIFIED** | A=1；B BEGIN IMMEDIATE 锁；仅一写者 |
| V8 旧 gen superseded 不改新对象 | **VERIFIED** | changes=1；对象 gen=1 WRITING 未动；task done/superseded |
| V9 scanner kind 冲突 | **VERIFIED(fail-closed)** | 异 kind changes=0 被识别而非静默幂等 |
| V10 claimed_at 迁移（仅 claimed 转 failed，pending/done 保留） | **VERIFIED** | 仅#1 failed；#2 保留 claimed；#3 保留 pending；#4 done 不送回 |
| V11 sqlite_sequence 三场景（有数据/清空保留历史/重建无复制） | **VERIFIED** | 高水位保留；新插 seq>历史不复用；重建写回 seq 后新插 id>历史 |
| V12 Migration 回滚 | **VERIFIED** | ROLLBACK 后仅残留原表（应用层事务标记，见 D5）|

**独立发现的实现层注意（非 P0，但写入设计约束）**：
- D5: **迁移中途 DDL 后 `node:sqlite` 的 `isInTransaction` 不可靠**（`ALTER` 后 VM 返回、`ROLLBACK` 报错）——迁移回滚**必须用应用层显式事务标记**，禁止以 `isInTransaction` 判定。
- takeover ①②实为两条独立 UPDATE，依赖「gen=:oldGen AND state='DELETING'」串联同一物理对象（已在正文步骤②补充）；BEGIN IMMEDIATE 保证写锁。
- DELETING 期 CHECK 拒了未清 token/at 的写入（fail-closed）；恢复路径已在正文补充。
- Scanner kind 冲突依赖应用层显式判定，不在 SQL 层（已在正文补充）。

## 20. UNVERIFIED（如实保留）
Linux 实测、断电/OS 崩溃档、叶子 symlink 的安全**文件句柄级**防护（Linux/Windows）——实施门禁验证，非本轮。

## 21. 变更说明
本轮为 docs-only 集中修订（一次提交）；未改 `src/**`、未创建 Migration 006、未动 P0-B2/R3、未合 main、未开 M1-C。审查基线：HEAD `fd54014`（父 `4d61c56`），远端一致。

---

## 22. 最终基线与本轮（P0-01~07）闭环对照（rev6）

> 本轮为一次集中式修订：建立唯一正式 DDL 基线（数据模型→状态约束→SQL→006→流程→验证→矩阵），并把 P0-01..07 真正修进正文。所有验证脚本（`docs/verification/p0a-rev5-final/`）与正式 DDL 同源，输出 `23 OK / 0 FAIL`。

| # | 问题 | 正文位置 | 修复 | 验证 |
|---|---|---|---|---|
| P0-01 | Reservation DDL 与 Takeover 不一致 | §1.3 接管 SQL / §2.1 CHECK / §6.1 DDL | Takeover 步骤①必须 `SET reserve_token=NULL,reserve_at=NULL` + `gen=:oldGen`/`kind`/`reserve_at=:oldReserveAt` CAS；commit 精确校验完整身份；接管后旧 Writer commit 必 0 | V01/V02/V03 |
| P0-02 | Migration 006 结构不完整 | §6.1（正式三表 DDL + 回填 + 索引 + sqlite_sequence） | 给出完整 blob_objects/blob_refs/blob_cleanup_tasks 正式结构；gen/reserve_at/claimed_at 均 INTEGER+非负；claimed_at 只回填 claimed 异常、pending/done 保留；sqlite_sequence 仅处理本次迁移表、高水位 INSERT-not-update、其它表不受影响 | V05/V06/V07/schema |
| P0-03 | Reference 事务所有权 | §3.1 | registerBlobRef 不得自行 BEGIN/COMMIT/ROLLBACK；复用外层 withTx 事务；状态/kind/hash/插入/preexisting 同一事务 | V04 |
| P0-04 | Cleanup 原子认领 + fencing | §4.1 | 单条 UPDATE+RETURNING 全身份（或等效原子事务）；终态 fencing `seq+owner+ref+gen+claim_token+status`；当前代才推进对象 DELETED；旧代 superseded；unlink 未确认不得 done | V08/V09 |
| P0-05 | Scanner 不得静默吞 kind 冲突 | §4.3 | INSERT OR IGNORE changes=0 必须回查既有任务核对 owner/ref/gen/kind/status；kind 不一致 fail-closed 隔离（不静默） | V10 |
| P0-06 | Blob Root 信任模型 | §5.0 | 可信服务独占 Root + Linux 权限/Windows ACL + 同身份进程属信任边界 + 句柄级 no-follow（openat2/O_NOFOLLOW） | （句柄实现留实施门禁，设计已定稿）|
| P0-07 | Generation 高水位 + Down 无歧义 | §6.1 Down / §1.2 | 普通 Cleanup 只删物理文件、不 DELETE blob_objects 逻辑行；gen 永不回退/复用；Down 只用真实表字段 + 安全拒绝 | V12 |

## 23. 本轮回测与门禁

- verify-ddl.mjs 使用与 `schema.sql` 相同的正式 DDL，逐条执行正文 SQL；`run-output.txt` 为原始输出（**23 OK / 0 FAIL**）。
- UNVERIFIED（实施门禁）：Linux 实测、断电/OS 崩溃、叶子 symlink 的 Linux/Windows 安全句柄实现。
- 本轮零 `src/**`、零 Migration 006 生产实现、零 P0-B2/R3 改动、零 main 合并。
