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

**接管 SQL（同一 `BEGIN IMMEDIATE`）**，注意步骤④旧代 task「对象无关」：
```sql
-- ① 旧 WRITING→DELETING（校验 token + 过期 + 非 quarantine）
UPDATE blob_objects
   SET state='DELETING', quarantine_reason=NULL
 WHERE owner_key=:ok AND blob_ref=:ref
   AND state='WRITING' AND reserve_token=:oldTok
   AND quarantine_reason IS NULL
   AND unixepoch('now') - reserve_at >= :lease;      -- EXPIRED
--   ★每步都须 changes===1；步骤①=1 才继续；任一 0 则整事务 ROLLBACK 放弃
-- ② gen+1 → 新 WRITING（新 token）
UPDATE blob_objects
   SET gen=gen+1, state='WRITING', reserve_token=:newTok, reserve_at=unixepoch('now')
 WHERE owner_key=:ok AND blob_ref=:ref AND **gen=:oldGen** AND state='DELETING';
--   ★步骤②必须以「gen=:oldGen AND state='DELETING'」串联①的同一物理对象（①已置 DELETING 且清 token/at；
--     ②据此唯一匹配旧代，避免①②在并发/触发器下命中不同行）。steps ①②均须 changes===1，否则整事务 ROLLBACK。
-- ③ 持久化旧代 Cleanup Task：只以 **pending** 入库（不虚构 claimed / 无 claim_token），
--    由真正 Worker 后续经 runCleanup 领取才置 claimed。若无 worker 接单，任务保持 pending（可被领取），
--    不得把无主工作写成 claimed。 ✓009 [SQL-REPRO]
INSERT INTO blob_cleanup_tasks(owner_key, blob_ref, kind, gen, status, claim_token, claimed_at, created_at, updated_at, terminal_reason)
VALUES(:ok, :ref, :kind, :oldGen, 'pending', NULL, NULL, strftime('%Y-%m-%dT%H:%M:%SZ','now'), ..., NULL);
```
**双进程判据**：以上均须 `BEGIN IMMEDIATE`；若两进程同时接管，写锁使第二个 `BEGIN IMMEDIATE` 等待（设 busy_timeout）或失败关闭，重读 `reserve_token/state` 后 `changes` 判定——只有一个能把旧 `WRITING` 翻 DELETING（其余 `changes=0` 放弃）。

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

### 3.1 registerBlobRef（rev3 修：同一写事务 + kind/hash 校验 + preexisting 全身份）
> 状态读取、引用登记、冲突核验在**同一 `BEGIN IMMEDIATE`**（复审三.3）。对象 `kind` 与 `content_hash` 必须在登记时显式核对（复审三.1）。
```sql
BEGIN IMMEDIATE;
-- ① 显式状态门 + kind/hash 校验（不只看 state）
SELECT state, gen, kind, content_hash FROM blob_objects
 WHERE owner_key=:ok AND blob_ref=:ref;
--   state='DELETING' 或无行 → BLOB_BUSY；state='DELETED' → BLOB_BUSY（不可复活）
--   kind <> :wanted_kind 或 content_hash <> :wanted_hash → fail-closed 隔离（不幂等）
--   state='ACTIVE' 且 kind/hash 匹配 → 继续
-- ② 登记（写 gen）
INSERT INTO blob_refs(owner_key,blob_ref,node_id,revision_id,kind,gen)
SELECT :ok,:ref,:nid,:rid,:kind, o.gen FROM blob_objects o
 WHERE o.owner_key=:ok AND o.blob_ref=:ref AND o.state='ACTIVE'
ON CONFLICT(owner_key,blob_ref,revision_id,kind) DO NOTHING;
-- ③ 判定
--   changes===1 → inserted（新引用入库）
--   changes===0 → 二次查既有引用：
--     SELECT gen, node_id, revision_id, kind FROM blob_refs WHERE (owner,ref,rev,kind);
--     ✓ 行存在 且 existing.gen===object.gen 且 node_id/revision_id/kind 逐项一致 → preexisting（完整一致）  复审三.2
--     ✗ 行存在但任一身份字段不一致 → fail-closed 隔离（POS_GEN_MISMATCH / POS_ID_MISMATCH），**不得**静默幂等
COMMIT;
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

### 4.1 所有权与 fencing（C-1 + 终态世代分支）
- **统一认领协议：`pending → Worker claim → unlink → terminal`**：所有来源（①Purge 认领 ②接管旧 gen ③Scanner 孤儿 ④失败重试）都先以 **`pending`** 落库（无 claim_token/claimed_at），再由 `runCleanup` 统一领取置 `claimed`。**`pending` 可被立即领取**（不受移除 `claimed_by` 自领后 300s 影响）[VERIFIED / SQL-REPRO]；超期 `claimed`（integer epoch 判定）由他人接管。
- **fencing（每条终态更新都带）**：
```sql
-- 当前世代 task 成功（对象仍 DELETING + gen=task.gen 才置 DELETED）
UPDATE blob_objects SET state='DELETED', deleted_at=unixepoch('now')
 WHERE owner_key=:ok AND blob_ref=:ref AND gen=:taskgen AND state='DELETING'
   AND EXISTS(SELECT 1 FROM blob_cleanup_tasks t
              WHERE t.seq=:seq AND t.claim_token=:ct AND t.status='claimed' AND t.gen=:taskgen);
UPDATE blob_cleanup_tasks SET status='done', terminal_reason='unlinked'
 WHERE seq=:seq AND claim_token=:ct AND status='claimed' AND gen=:taskgen;
-- 两者同一 BEGIN IMMEDIATE，均需 changes===1 否则 ROLLBACK
```
- **ESC 缺陷修复（rev1→rev2）**：把 rev1 里 `gen=:taskgen AND state='DELETING'` 的对象 UPDATE 区分成两类：
  - **当前世代 task**：对象仍 `gen=task.gen AND DELETING` → 置 DELETED（§4.1）。
  - **旧代 task / 对象已前进**：`object.gen != task.gen` ⇒ **不可**要求对象保持 DELETING。见 §4.2。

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
| Scanner 建孤儿 task | 用 `INSERT OR IGNORE INTO blob_cleanup_tasks(owner,ref,gen,kind,...,status='pending')` + 新 partial index | **幂等**：若该 (owner,ref,gen,kind) pending 已存在则 `changes=0`，不再重复触发 UNIQUE 冲突 [SQL-REPRO dup changes=0] |
| EACCES/EIO/symlink | 分层检查 | 隔离，不删 |
**Scanner kind 冲突必须在应用层显式判定**（唯一索引不保证 kind）：partial unique `(owner,ref,gen)` 不绑 kind，`INSERT OR IGNORE` 同 (owner,ref,gen) 但异 kind 会 `changes=0` 被静默吞。因此 Scanner 须：`SELECT ` kind FROM 既有活动任务 → 与待建孤儿 kind 比对 → 不一致 ⇒ fail-closed 隔离/人工对账（不覆盖、不忽略）；一致才按幂等处理。【verify-ddl V9】
**未知文件绝不自动删；无法证明归属进隔离/人工对账。**
**启动恢复 + 持续 Reconcile 契约**：Scanner 启动时全盘对账一次，之后按周期增量对账；确保旧 writer 迟到发布的旧代文件最终能被重新发现并清（§4.3 各孤儿行）。

---

## 5. BlobStore 文件系统安全契约（P0-E）

- **错误分层**（rev1 保留，SOURCE 行号）：secureResolve 只 ENOENT 继续（`blob-store.ts:188-191`）；read() 分层（`:246-253`）；exists() 禁当缺失证据（`:267-274`）。
- **叶子 symlink**（rev2 再强调）：read()/readVerified() 必须做叶子 lstat（不跟随），symlink→BlobPathError；生产读一律 readVerified hash 校验。
- **hash 规范**：`mainRefFor/archiveRefFor` 强制 `String(hash).toLowerCase().replace(/^sha256:/,'')`（修 Windows 大小写别名，`blob-store.ts:121-131`）。
- **no-replace 发布**：`publishNoReplace(tmp,final)` 同卷 `fs.link`；已存在→hash 相同 alreadySame/不同 conflict/symlink patherror；EXDEV/不支持→失败关闭不退回 rename。

---

## 6. Migration 006 · Host · 运行环境（P0-F）

### 6.1 006（rev2 D 组闭环）
- **blob_objects 重建**（改 CHECK 加 `WRITING` + 加列；主键不变 `(owner_key,blob_ref)`；`PRAGMA table_info` 复验 PK）。`gen INTEGER NOT NULL DEFAULT 0 CHECK(typeof(gen)='integer' AND gen>=0)`；`reserve_at INTEGER CHECK(typeof(reserve_at)='integer')`；`quarantine_reason TEXT`。
- **blob_refs ADD COLUMN gen**（唯一键不变）；**blob_cleanup_tasks ADD COLUMN gen** + `terminal_reason`（seq/AUTOINCREMENT 保留 [SQL-REPRO]）。
- **时间协议统一为 epoch（复审二.1~4）**：⚠**不得仅 CAST 更新原 TEXT-affinity 列**——`typeof()` 实测 CAST 后仍是 `text`（见 §2.1），整数会被存成 `"1796255626"` 或 `"… .0"`，与 `unixepoch` 比较失效。故 006 采取：
  - **唯一方案A（弃 B）：重建 `blob_cleanup_tasks`**，`claimed_at INTEGER` 声明（INTEGER affinity）+ 逐行 `CAST(strftime('%s',...) AS INTEGER)` 回填 → `typeof()='integer'` [VERIFIED / SQL-REPRO]。
  - **保留 `sqlite_sequence` 历史高水位**：重建流程 = ①`ALTER TABLE x RENAME TO x_dep` ②建 `x_v6`(INTEGER claimed_at) ③copy ④`DROP x_dep` ⑤`ALTER x_v6 RENAME TO x` ⑥**确保 sqlite_sequence 中 `name='x'` 的行存在并等于迁移前高水位**。⚠ **`ALTER TABLE ... RENAME` 会改写 sqlite_sequence 条目名**（RENAME 到临时名，DROP 旧表时其 sequence 行被删，最终 `x` 的 sequence 行**可能缺失**）——若仅 `UPDATE sqlite_sequence` 会 no-op，必须：先 `DELETE FROM sqlite_sequence WHERE name <> 'x'`（清重建产生的临时名残留），再 `INSERT INTO sqlite_sequence(name,seq) VALUES('x',<高水位>)`（若行不存在）否则 `UPDATE`，且与整个 006 同一迁移事务。[VERIFIED / SQL-REPRO：RENAME 后 sqlite_sequence=[]，仅 UPDATE no-op，INSERT 后高水位写回、新插 seq>历史不复用]
  - **迁移前检查历史 claimed_at**：`strftime('%s', claimed_at) IS NULL`（无法解析）或 `claimed_at IS NULL` 的 Task：**不得留下永久无法接管的 claimed**——统一置 `status='failed', last_error='unparseable-claim-timestamp'` 并 `retry_count+1`，使它们回到可领取池（配合 §4.1 认领 pending/failed）；能解析的才回填 epoch。claim lease 一律整数算术 `unixepoch('now')-claimed_at >= :cleanup_lease`。
- **索引（复审二.5/6）**：**明确 `DROP INDEX idx_cleanup_active`（旧 `(owner_key,blob_ref)`）**；新建部分唯一索引
  ```sql
  CREATE UNIQUE INDEX idx_cleanup_active_v6
    ON blob_cleanup_tasks(owner_key, blob_ref, gen) WHERE status IN ('pending','claimed','failed');
  ```
  [SQL-REPRO: `(owner,ref,gen)` 下 gen=0/gen=1 两代 pending 并存 OK，`seq` 连续保留]
- **Runner**：`migrate.ts` 连接加 `PRAGMA busy_timeout=5000`；`BEGIN` 改 `BEGIN IMMEDIATE`；取得写锁后**重读 `schema_migrations`** 防双进程重复。[SQL-REPRO: 无 busy 时 B 的 BEGIN IMMEDIATE→locked]
- **Down 拒绝**（对象/引用/任务三层面 gen 一致）：`blob_objects.gen>0 OR blobs WRITING OR reserve_token NOT NULL OR quarantine_reason NOT NULL` / `blob_refs.gen>0` / `blob_cleanup_tasks.gen>0` / 未完 task / 文件系统未登记 `.gN` → `MIGRATION_ABORTED`。回填与新写入同事务，避免 DEFAULT 0 被当「0=全部」复权。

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
