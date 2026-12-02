# 河图 HeTu · R4 P0-A 最终架构设计 v2.4.0（定稿 / 待架构复核）

> **审查基线**：分支 `r4/employee1-continuation`；核实 HEAD = `d06cdc4336f15d57101d631d8bf6ddec4e33acd9`（父 `74c8573`）；远端一致，无他人新提交。
> **性质**：只设计，不施工。本轮**只允许一次 docs-only commit**；未改 `src/**`、未创建 Migration 006、未动 P0-B2/R3 基线、未合并 main、未开 M1-C。
> **本文取代**：v2.2.5 / v2.2.6 / v2.2.7 / v2.3.0 中一切与之冲突的条款。被 **DESC** 标记的旧决策一律失效，实施者不得再用。
> **证据标注**：`SOURCE`=已读真实源码（附行号）｜`SQL-REPRO`=独立 SQLite 3.51.3 实测（原始输出）｜`INFERENCE`=推导｜`UNVERIFIED`=未获足够证据。所有仓库外实验都不是 HeTu 源码测试。

---

## 0. 本轮结论（当我方最终裁决冲突的方法）

v2.3.0 的三大方向（单行 gen、无 tombstone、整数 reserve_at）经两轮独立审查后**部分成立、部分需修正**。对抗审查挖出的 5 个真实缺口必须闭环：

| # | v2.3.0 主张 | 对抗审查结论 | v2.4.0 裁决 |
|---|---|---|---|
| 1 | 单行+gen，refs=0 才前进 | **缺陷**：bump 谓词只查 refs=0，两并发写者可各 bump、双写同路径；且可从他人 VALID WRITING 翻 ACTIVE [SQL-REPRO] | **修正**：bump 只在 `reserveGeneration` 内、且受「同 ref 无其他活跃写权」保护；IN_PROGRESS 串行化 |
| 2 | 无 tombstone、删除目标=gen 路径 | **缺陷**：`WRITING` 接管若不换 gen，旧 gen 路径在接管窗口仍可复用 ⇒ 不可复用前提破碎 [SQL-REPRO+FS] | **修正**：接管必**换 gen** ⇒ 删除/写入口永远不相交（回到 v2.2.5 方案 A 的思路，但不改主键） |
| 3 | quarantine 单列即隔离 | **缺陷**：只写标记不改 state，不挡 commit，旧 token 仍能提交 [SQL-REPRO] | **修正**：commit 谓词加 `AND quarantine_reason IS NULL` |
| 4 | registerBlobRef 不改 SQL | **矛盾**：代码不写 blob_refs.gen，`blob_refs.gen` 全 0，「真实身份校验」落空 [SOURCE] | **修正**：registerBlobRef 必须写 gen（唯一键仍不变） |
| 5 | 错误分层「已闭环」 | **与代码不符**：`read()` 跟随叶子 symlink 读出外部文件 [SOURCE+FS-REPRO]；`secureResolve` EACCES 吞错 [SOURCE]；`mainRefFor` 大小写敏感 `sha256:` [SOURCE] | **修正**：read() 叶子防护+hash 校验；secureResolve 只 ENOENT 继续；hash 小写归一 |

以下是完整体设计。旧文档中一切与下表冲突的 SQL / 状态转换 / 矩阵一律作废。

---

## 1. 全局身份与状态模型（唯一事实来源）

### 1.1 四个身份维度，统一定义

| 维度 | 定义 | 载体 | 不变量 |
|---|---|---|---|
| **owner** | 工作空间命名空间摘要 | `ownerKeyFor(ownerId)` = sha256(NFC)[0:32] | 稳定 |
| **logicalRef** | 内容寻址逻辑引用，**不含代际**，由内容 hash 决定 | `nodes.content_ref` / `minimized_blob_ref` / blob 三表 | 同 ref = 同内容 |
| **gen** | 物理落盘世代，单调递增、**永不复用** | `blob_objects.gen` + `blob_refs.gen` + `blob_cleanup_tasks.gen` | 同 (owner,ref) 内严格单调 |
| **kind** | `main` / `archive` | 各表 `kind` | 由路径段 `blobs`/`archive` 推导并校验 |

物理路径唯一入口：`genRefFor(logicalRef, gen)` —— `gen===0 → logicalRef`（无后缀）；`gen>0 → logicalRef + ".g" + gen`。

### 1.2 世代单调性（任务书 §五-P0-A #1–#5 逐条）

0. **单一推进入口**：`gen` 只在 `reserveGeneration` 内部更新。**不存在**任何独立 `bump gen` 语句。
1. **同一时刻至多一个活跃世代**：`(owner,ref)` 的 `blob_objects` 单行 `state` 构成一个文化序列 `无行 / WRITING / ACTIVE / DELETING / DELETED`（一次一个，见 §1.3）。**DELETING 期间新写返回 `BLOB_BUSY`**（等待清理完成）[SQL-REPRO 已证同 ref 串行] —— 这是「保住单行主键」的代价：同 ref 重写需等清理完，换来主键不变、ON CONFLICT 不变、392 测试主键断言不变。
2. **前进条件**（reserve 内，事务原子）：
   - 无行 → `gen=0, WRITING`
   - `DELETED` → `gen = gen+1, WRITING`（`gen` 为该行现值）
   - `ACTIVE` 且同 hash → **ReuseHandle**（不建 WRITING、不 bump gen，仅登记引用）
   - `WRITING` 他人、未过期 → `IN_PROGRESS`（不 bump）
   - `WRITING` 他人、**已过期** → **接管**：事务内 ①旧 `WRITING(gen)→DELETING`（带旧 token 校验，触发清理旧 gen 中间文件）②`gen=gen+1` ③新 `WRITING(gen+1, 新 token)`
3. **前进受「无其他活跃写权」约束**：`IN_PROGRESS` 防止两写者同 bump；接管换 gen 保证写入口不相交；`WRITING` token 是唯一写权。
4. **永不回退 / 永不重置**：`gen` 只 `+1`；`blob_objects` 行**永不删除**，`DELETED` 保留 `gen` 值直到下次前进（避免回到 gen=0）。
5. **无引用也不等于可任意 bump**：bump 只看对象 state（无行/DELETED）且受 `IN_PROGRESS` 串行；引用数不参与 bump 决策，但任务仍持有「认领当前 gen」的读证。

### 1.3 世代状态机（含全部迁移）

每个转换给出 `前置 → SQL 条件 → 文件操作 → DB 变化 → 成功判据 → 失败补偿 → 崩溃恢复`。

```
无行 ──reserve──▶ WRITING(gen=0) ──commit──▶ ACTIVE(0) ──purge──▶ DELETING(0) ──worker──▶ DELETED(0)
                          │                      │ (同 hash 复用)          (worker 删 path(0))
                          │ ◀── ReuseHandle ──────┤
                          ▼
             WRITING(gen) 他人过期 ──接管──▶ 旧→DELETING(gen) + WRITING(gen+1)[新token]
                          │ 他人未过期 → IN_PROGRESS（不推进）
   WRITING ──abort/sweep──▶ DELETED(gen)（无文件） 或 DELETING(gen)+task（有文件/损坏）
   DELETED ──reserve──▶ gen=gen+1, WRITING
```

| 转换 | 前置 | SQL 条件（事务内） | 文件 | DB 成功判据 | 失败 | 崩溃恢复 |
|---|---|---|---|---|---|---|
| reserve(首写) | 无行 | `INSERT(gen=0,state='WRITING',reserve_token,reserve_at=unixepoch('now'))`；`changes===1` | 无（写权预留） | changes=1 | UNIQUE 冲突→重试 IN_PROGRESS | WRITING→sweep |
| reserve(复用) | ACTIVE+同hash | `SELECT gen WHERE owner=? AND ref=? AND state='ACTIVE' AND content_hash=:h` | 校验 path(gen) 存在 | 返回 ReuseHandle | hash/文件不符→隔离 | — |
| reserve(接管) | WRITING 他人已过期 | 事务：①`UPDATE ... SET state='DELETING' WHERE state='WRITING' AND reserve_token=:oldTok AND reserve_at <= now-lease`(changes=1) ②`UPDATE ... SET gen=gen+1,state='WRITING',reserve_token=:new,reserve_at=now`(changes=1) | 触发旧 gen 中间文件 cleanup | 两段 changes=1 | changes=0→IN_PROGRESS/仍他人 | 旧 gen DELETING→sweep 收口 |
| commit | WRITING+自己 token | `UPDATE ... SET state='ACTIVE',reserve_token=NULL,reserve_at=NULL,quarantine_reason=NULL WHERE state='WRITING' AND reserve_token=:tok AND content_hash=:h AND reserve_at>=now-GRACE AND reserve_at<now+lease AND quarantine_reason IS NULL`(changes=1) | path(gen) 已由 no-replace 发布+hash 校验 | changes=1 | 任一不符→changes=0 | WRITING→sweep |
| purge | ACTIVE | `UPDATE ... SET state='DELETING' WHERE state='ACTIVE' AND NOT EXISTS(refs)`+插 task(gen,claimed) | 无 | changes=1 + task | HAS_REFS（保留） | ok |
| worker 删 | DELETING+task(gen) | `unlink(path(gen))` 事务外 | 删 path(task.gen) | ENOENT=幂等；成功需事后 `UPDATE state='DELETED' ... WHERE seq AND claim_token AND state='DELETING' AND gen=:taskgen`(changes=1)+task done 同事务 | 权限/EIO→task failed | task.failed→重跑 |
| abort/sweep | WRITING | 无文件→DELETED；有文件→DELETING+task | 幂等 | changes=1 | 已接管→changes=0 放弃 | sweep 重扫 |
| 新写(DELETED) | DELETED | reserve 内 gen+1 | — | changes=1 | IN_PROGRESS | sweep |

**关键不变量（§1.2+1.3 已共同保证）**：
- gen 单调：每次 reserve 只 +0（复用/首写 0）或 +1（接替/新写）。
- 同一 (owner,ref) 至多一个活跃写权（`IN_PROGRESS` 串行）。
- **接管必换 gen** ⇒ 任意旧 writer 的发布目标（旧 gen）与新代（gen+1）物理不相交——迟到发布只能落到自己的旧 gen，永不可覆盖新代 [SQL-REPRO + FS-REPRO]。
- 单行主键：`blob_objects` 主键仍是 `(owner_key,blob_ref)`，006 重建只加 `WRITING` CHECK 与列，不动主键 [SQL-REPRO 主键重建不变]。

---

## 2. Reservation / Token / 时间（P0-B）

### 2.1 时间契约（S3 + 修正）

- **存储**：`reserve_at INTEGER`（Unix 秒）。写入唯一入口是 SQL `unixepoch('now')`；应用层不写。
- **类型约束**：`CHECK (reserve_at IS NULL OR typeof(reserve_at)='integer')`——防止 TEXT 伪值混入。
- **常量**：`RESERVE_LEASE_SECONDS=600`、`CLEANUP_LEASE_SECONDS=300`、`GRACE=5`（容忍同秒采样抖动/轻微回拨）；单一常量文件，SQL 全部绑定参数。
- **判定表达式（全路径唯一）**：
  ```
  elapsed    := unixepoch('now') - reserve_at
  VALID      : reserve_at IS NOT NULL AND elapsed >= -GRACE AND elapsed < :lease
  EXPIRED    : reserve_at IS NOT NULL AND elapsed >= :lease
  QUARANTINE : reserve_at IS NULL OR reserve_at <= 0 OR elapsed < -GRACE
  ```
- **未来戳 / 时钟回拨**：不再在数据层区分；`elapsed < -GRACE` 一律 `QUARANTINE`（方向安全：不 ACTIVE、不自动删），`-GRACE <= elapsed < 0` 判 VALID（容忍抖动）。这是对「未来 vs 回拨不可分」的取舍；大于 GRACE 的回拨会隔离一批在途 reservation，需运维按 §5.3 处置——**方向安全优于此路可运维性**，接受此代价。
- **边界**：`elapsed == :lease` → EXPIRED（含等号，恰好达到即过期）。

### 2.2 写权唯一性与 Token

- 每次 reserve（含接管）**分配全新 token**：`tok-<worker>-<pid>-<ts>-<rnd>`。
- `WritingHandle` 私有记录必须持有：`ownerKey/LogicalRef/gen/kind/token/contentHash/reserveAt`。
- `commitGeneration` **逐字段**复验（含 `reserve_at` **精确相等**），且要求对象为本人 WRITING + `quarantine_reason IS NULL`。
- `WrittenProof`：私有 `WeakMap<WrittenProof, FrozenRecord>` 以**实例为 key** + `WeakMap<Handle, Proof>`；签发前必须 `readVerified(path(gen), contentHash)` 真实读回字节；`record.fileHash === record.contentHash === expected.contentHash`。
- **SQL hash ≠ 文件字节**：SQL 的 `content_hash=:h` 只证明「调用传值==DB 记录」；文件真实性仅由签发 Proof 前的 `readVerified` 保证，两者缺一不可。

### 2.3 Quarantine（修正 S3）

- 写入：`blob_objects.quarantine_reason = 'future'|'unparseable'|'clock-skew'|'<reason>'`（**不改 state**）。
- 阻止提交：**commit 谓词必须含 `AND quarantine_reason IS NULL`**（adversary R3 已证原设计不挡 commit）[SQL-REPRO]。
- 阻止回收：Sweeper 的 EXPIRED 判定不含 QUARANTINE 行（`state='WRITING'` 仍满足但命令式 `WHERE quarantine_reason IS NOT NULL` 排除）。
- 旧凭据失效：隔离即旧 token/Proof 永久失效；恢复只能新 gen+新 token。

---

## 3. Generation-aware Blob Reference（P0-C + P0-B2）

### 3.1 `blob_refs.gen` 必须参与真实身份校验

- **登记必须显式写 gen**（adversary/codex 矛盾点已裁）：
  ```sql
  -- registerBlobRef（保持唯一键不变）
  INSERT INTO blob_refs(owner_key,blob_ref,node_id,revision_id,kind,gen)
  SELECT :ok,:ref,:nid,:rid,:kind, o.gen
    FROM blob_objects o WHERE o.owner_key=:ok AND o.blob_ref=:ref AND o.state='ACTIVE'
  ON CONFLICT(owner_key,blob_ref,revision_id,kind) DO NOTHING
  ```
  - `changes===1` ⇒ `inserted`；否则 `preexisting`（P0-B2 语义保留）。
  - 登记时对象非 ACTIVE → `BLOB_BUSY`。
- **读取必须校验 gen 一致**：`readVerified(path = genRefFor(ref, blob_refs.gen), contentHash)`；`blob_refs.gen !== blob_objects.gen` 但 path 存在 → `POS_GEN_MISMATCH` 隔离，不静默。
- **`P0-B2` 不削弱**：`inserted/preexisting`、共享引用保护（`claimForDeletion` 的 `NOT EXISTS(refs WHERE blob_ref=:ref AND gen=:objgen)`）、CAS 失败补偿（只删本次 inserted 引用）**全部保留**；仅把 `registerBlobRef` 改为写 gen（codex 已证 `removeBlobRef`、PK、`ON CONFLICT(owner,ref)` 在唯一键/主键不变下不需改动）[SQL-REPRO]。
- **禁止依赖 `DEFAULT 0`**：新代引用必须显式带 gen，不得让 0 代表全部。

### 3.2 `planPurge` 捕获完整元组

`planPurge` 的 `scheduled/retained` 由 `Map<ref,'main'|'archive'>` 改为**先 `SELECT (ref, gen, kind) FROM blob_refs ...` 捕获、再删引用**；禁止删完从最新 gen 反推。任务 `blob_cleanup_tasks.gen` 绑该捕获值。

### 3.3 Minimize / Revive

- Minimize：先 `commit` archive gen → `registerBlobRef(owner, archiveRef, revisionId, kind='archive', gen)` → CAS（`UPDATE nodes ... WHERE revision_id=? AND ... AND EXISTS(SELECT 1 FROM blob_refs r JOIN blob_objects o WHERE r.revision_id=nodes.revision_id AND r.node_id=nodes.node_id AND r.kind='archive' AND r.gen=:genA AND o.state='ACTIVE')`）——**外层请求约束 + 内层自关联**，任一不满足 `TransactionAbort` 全回滚，且失败仅 WritingHandle abort、ReuseHandle 不删共享。
- Revive：按 archive ref 的 gen 读 `path(archiveGen)`，再对 main 建新写权（复用 ACTIVE 则 ReuseHandle）。

---

## 4. Cleanup Worker · 无 Tombstone · Scanner（P0-D）

### 4.1 Cleanup 所有权（C-1 收窄谓词）

- 任务领取（事务内）：
  ```sql
  UPDATE blob_cleanup_tasks SET status='claimed', claim_token=:ct, claimed_by=:worker, claimed_at=unixepoch('now')
   WHERE seq IN (SELECT seq FROM blob_cleanup_tasks
                  WHERE status IN ('pending','failed')
                     OR (status='claimed' AND claimed_at IS NOT NULL
                         AND claimed_at <= :now - :cleanup_lease)
                  ORDER BY seq LIMIT :lim)
  RETURNING seq, owner_key, blob_ref, gen, kind, claim_token;
  ```
  - **去掉** `claimed_by = ?` 立即重领分支（避免同 worker 抢占自己）→ 只允许超时后由他人/重试接管。进程级并发 runCleanup 用进程级互斥锁。
  - `claimed_at IS NULL`：default 用 `unixepoch('now')` 填满；任何读取到 NULL 视为异常、不得据其「立即接管」（fail-closed）。
- **fencing（每条终态 UPDATE 都带）**：
  ```sql
  UPDATE blob_objects SET state='DELETED', deleted_at=unixepoch('now')
   WHERE owner_key=:ok AND blob_ref=:ref AND gen=:taskgen AND state='DELETING'
     AND EXISTS(SELECT 1 FROM blob_cleanup_tasks t WHERE t.seq=:seq AND t.claim_token=:ct AND t.status='claimed');
  UPDATE blob_cleanup_tasks SET status='done', terminal_reason='unlinked' WHERE seq=:seq AND claim_token=:ct;
  -- 两者同一 BEGIN IMMEDIATE；均须 changes===1，否则 ROLLBACK
  ```
- **修复 codex/对抗确认的三处现存缺陷**（SOURCE 行号）：
  | 位置 | 现状 | 修法 |
  |---|---|---|
  | `blob-lifecycle.ts:333-336` | 对象置 DELETED 不带 token | 加 token + 同事务 |
  | `blob-lifecycle.ts:312-314` | revived 分支置 done 不带 token | 加 token + 按 gen 判 superseded |
  | `blob-lifecycle.ts:327-331` | `unlinkIfExists`/`remove(ref)` 绕过 gen 守卫 | **删除该退化分支**，统一 `genRefFor(ref, task.gen)` |

### 4.2 无 Tombstone 崩溃恢复（P0-D+C-2/C-3）

删除目标 `path(task.gen)` 本身不可复用（gen 只前进），因此不需要隔离 rename。五个崩溃点可判定：

| 崩溃点 | 判定谓词 | 收敛 |
|---|---|---|
| (a) 认领后、unlink 前 | `task.status='claimed' && object.state='DELETING'` | 重跑 unlink(path(gen))，幂等 |
| (b) unlink 完成、DB 未更 | 同上 | 重跑 unlink→ENOENT 幂等→推进 |
| (c) 对象 DELETED、task 未 done | `object.state='DELETED'` | 仅收尾 task done（不碰文件）[SQL-REPRO changes=1] |
| (d) 对象 gen 已前进 ≠ task.gen | `object.gen <> task.gen` | task `done/reason='superseded'`（对象不动） |
| (e) 目录曾有旧 gen 文件但对象已 DELETED/无行 | 见 Scanner | 重建 DELETING+task 或登记孤儿 |

**从不把「canonical 不存在」当完成**；`ENOENT` 只在「已确认 path(gen) 不应存在」时才作幂等成功条件。`reconcileBlobs` 的 `DELETE ... WHERE status='done'` 限定 `terminal_reason IS NOT NULL` 且超龄。

### 4.3 Scanner 全范围（P0-D 客户端矩阵）

| 情形 | 判定 | 动作 |
|---|---|---|
| 旧 gen 文件迟到出现（对象已 DELETED） | object.state='DELETED' && file exists → 重新原子 DELETING+task | 经 task 清 |
| 当前 gen 文件缺失 | state='ACTIVE' && !exists(path(gen)) | 读时 fail `ARCHIVE_MISSING`；隔离 + `BREAK_ACTIVE`→DELETING+task 流程（不就地覆盖） |
| 对象 gen 已前进但旧 gen 文件仍在 | object.state='ACTIVE'(gen=g+1) && file(g) exists && refs(g)=0 | 按 (ref,g,kind) 登记/复用 task 清 |
| 文件存在但对象行不存在 | splitFile 解析 → 登记孤儿对象 DELETING+task | 原子登记后清 |
| 文件 gen > DB 当前 gen | splitFile 得 gen>object.gen | 不自动删；隔离上报 |
| 文件名不规范 / 无法归属 | splitFile 抛 | 隔离，不自动删 |
| 临时文件残留 | `.u-*`/legacy `.tmp-*` | 按 age/归属清（无归属的隔离） |
| 文件系统错误 | EACCES/EIO | 隔离，不删 |

未知文件**绝不自动删除**；无法证明归属的进入隔离/人工对账。

---

## 5. BlobStore 文件系统安全契约（P0-E）

### 5.1 错误分层（修复三处 SOURCE 确认的缺陷）

| 现实现（SOURCE 行号） | v2.4.0 |
|---|---|
| `secureResolve` catch 把 EACCES/ELOOP/EIO 当「目录不存在」继续（`blob-store.ts:188-191`） | 只 ENOENT 继续；EACCES/ELOOP/EIO/EPERM → `BlobPathError` fail-closed |
| `read()` 裸 catch 全折叠成 `BlobMissingError`（`:246-253`） | ENOENT→Missing；EACCES/EIO/EPERM→`BlobIOError`；symlink→`BlobPathError` |
| `exists()` `access()`+`catch→false`（`:267-274`） | 禁作内容/缺失证据；无法确认时隔离 |

### 5.2 叶子 symlink / 读防护（adversary FS-A 实锤）

- `read()` 必须做**叶子节点 lstat**（不跟随），symlink→`BlobPathError`；`readFile` 不得直接跟随叶子。
- 提供 `readVerified` 强制 hash 校验；生产读取路径一律 `readVerified`（除非 caller 明确只要 raw 且风险自担——本轮默认全部校验）。

### 5.3 hash 规范（修复大小写）

- `sha256()` 已返回 `'sha256:' + hex64`（小写）[SOURCE `blob-store.ts:63-64`]。
- **修正** `mainRefFor/archiveRefFor`：`String(hash).toLowerCase().replace(/^sha256:/,'')`——修复 `SHA256:` 大写前缀混入 `:` 的问题、以及 Windows 大小写别名双写（adversary FS-C 实锤：大写 hex 写入覆盖小写路径）[SQL-REPRO]。
- 真实入口（reserve/register/publish）强制 `typeof + sha256 前缀 + 64hex 小写` 校验，不依赖调用方自觉。

### 5.4 no-replace 发布（P0-E / v2.2.5 §1 保留）

- `publishNoReplace(tmpAbs, finalAbs)`：同卷 `fs.link(tmp,final)`；目标已存在 → `dataE` hash 相同→alreadySame、不同→`BlobPublishConflict`、symlink→`BlobPathError`；`EXDEV`/不支持→失败关闭，**不退回 rename**。[SQL-REPRO: link 目标已存在恒 EEXIST；link 后 unlink(tmp) final 完整同 inode]
- 临时文件用 `wx` 独占创建、写后 sync、关闭、发布、清理，错误确定性处理。
- **受管 Root 由可信服务独占**，不指定到网络/云同步/可重传 FS 启用 no-replace。

---

## 6. Migration 006 · Host · 运行环境（P0-F）

### 6.1 006 迁移（只设计）

- **`blob_objects`：重建**（加 `WRITING` CHECK + 列；**主键不变** `(owner_key,blob_ref)`）。SQLite 不能 ALTER 改 CHECK [SQL-REPRO]。
- **`blob_refs` / `blob_cleanup_tasks`：`ADD COLUMN`**（→`blob_refs` 加 `gen`，`blob_cleanup_tasks` 加 `gen`+`terminal_reason`；`seq`/AUTOINCREMENT 保留 [SQL-REPRO]）。
- 条件索引：`idx_blob_objects_state(state) WHERE state<>'ACTIVE'`；`idx_blob_writing(state) WHERE state='WRITING'`；`idx_blob_quarantine(quarantine_reason) WHERE quarantine_reason IS NOT NULL`；`idx_blob_refs_gen(owner,ref,gen)`；`idx_cleanup_active(owner,ref,gen) WHERE status IN('pending','claimed','failed')`。
- **Runner**：`runMigrations`/`rollbackTo` 连接统一设 `PRAGMA busy_timeout`（现 `migrate.ts:186` 未设）[SOURCE+SQL-REPRO]；用 `BEGIN IMMEDIATE`；取得写锁后**重读 `schema_migrations`** 防双进程重复执行；前置校验失败必须抛错（由 Runner ROLLBACK）。
- **Down 拒绝**：任一下列存在即 `MIGRATION_ABORTED`（列明细）：`blob_objects.gen>0` / `blob_refs.gen>0` / `blob_cleanup_tasks.gen>0` / `state='WRITING'` / `reserve_token IS NOT NULL` / `quarantine_reason IS NOT NULL` / 未完成 task / 文件系统存在未登记 `.gN`。
- **回填**：历史全部 `gen=0`（文件路径确无 `.gN` 产生路径，git 历史子建无 .gN 生成代码）——但对文件系统未登记 `.gN` 显式对账中止，不静默。

### 6.2 Host 能力边界

| 能力 | 方法 | 谁可拿 | Agent/MCP |
|---|---|---|---|
| 5 业务方法 | get/put/query/graphTraverse/vectorSearch | `service` | ✅ 只有这些 |
| 维护 | unsafeInternalGet/reconcile/close/blobRef | `maintenance` | ❌ |
| 裸句柄 | `dangerousRawForTests` | **必须从生产装配移除**（`factory.ts:40` 现状生产可达） | ❌ |
| 可信写 | putWithUpload | `trustedWriter` | ❌ |
| 上传 | beginUpload/writeUpload/commitUpload/abortUpload | `uploadApi` | ❌ |

- `package.json exports` **不是**同进程 JS 的沙箱；隔离靠 Host 只注入 `service` + 不导出 `createStorage`（当前 `factory.ts:26` 是 export，须收敛）+ 移除 `dangerousRawForTests`。
- 本轮不实现 M1-C / Agent-MCP 生产直连。

### 6.3 持久性承诺（诚实边界，不接受过度承诺）

[实测] 当前真实库 PRAGMA：`wal / synchronous=2(FULL) / busy_timeout=0(:memory:)或5000(文件)/ foreign_keys=1`；`writeAtomic` 无 fsync（`blob-store.ts:206,218`）。

| 档位 | 承诺 |
|---|---|
| 进程崩溃 | DB 事务原子（WAL+FULL）；Blob 文件可能半写/缺失（无 fsync） |
| OS 崩溃 | DB 主库基本完整；Blob 与 DB 不保证同一时点 |
| 断电 | **不承诺**「已 ACK 的 ACTIVE 必不丢」 |

启动期断言 `journal_mode=WAL; synchronous=FULL; busy_timeout>=5000; foreign_keys=ON`，任一不符 fail-fast。本轮明确只承诺进程崩溃档。

---

## 7. 六张完整矩阵（跨模块一致性核验点）

### 7.1 Generation 状态矩阵
（列：前置 / 允许 / 禁止 / 事务 / SQL 原子条件 / 文件 / 成功 / 失败补偿 / 崩溃恢复 / 测试）
已在 §1.3 以转换表形式给出，逐行含 SQL 与判据。

### 7.2 Reservation / Token 生命周期矩阵
| 步骤 | token | reserve_at | elapsed | 判定 | commit | DB 后态 | 测试 |
|---|---|---|---|---|---|---|---|
| 首写 | 新 | now | 0 | VALID | 成功 | ACTIVE | T-R1 |
| 9min | — | now-540 | 540 | VALID | 成功 | ACTIVE | T-R2 |
| 恰10min | — | now-600 | 600 | EXPIRED | changes=0 | WRITING | T-R3 |
| 11min | — | now-660 | 660 | EXPIRED | changes=0 | WRITING | T-R4 |
| 未来+1200 | — | now+1200 | -1200 | QUARANTINE | changes=0 | WRITING+标记 | T-R5 |
| 抖动+3s | — | now+3 | -3 | VALID | 成功 | ACTIVE | T-R6 |
| NULL | — | — | — | QUARANTINE | changes=0 | WRITING+标记 | T-R7 |
| 旧token迟到 | 旧 | 变 | — | 但对象非自己 WRITING | changes=0 | ACTIVE(新token) | T-R8 |
| 接管 | 新 | now | 0 | 换 gen | — | WRITING(新gen) | T-R9 |

### 7.3 Blob Reference 矩阵
`registerBlobRef`（写 gen，唯一键不变）/ `registerArchiveForMinimize` / `removeBlobRef` / `claimForDeletion`（带 gen）/ `planPurge`（先捕获 (ref,gen,kind)）——P0-B2 语义保留、SQL 按 gen 更新 [codex 逐条]。

### 7.4 Cleanup Worker 矩阵
见 §4.1/4.2。所有推进带 `seq+gen+claim_token+status` fencing，`changes===1`。

### 7.5 文件系统 + Scanner 矩阵
见 §4.3/§5。

### 7.6 Migration + Host API 权限矩阵
见 §6。

**跨矩阵一致性检查**（Employee1 亲查）：
- Generation 不允许的行为，Reference/Cleanup 无旁路（删除统一走 `task.gen`；register 统一写 `blob_objects.gen`）✓
- Cleanup 未完成的，Reconcile 不静默 done（`terminal_reason` 限定）✓
- Migration 不兼容旧结构时 Host 不启动（Runner 拒绝 + Host 启动 PRAGMA 断言）✓
- Reference 不能确认的 gen，Purge 不从当前行猜（捕获式）✓

---

## 8. 对抗审查结果（两轮，含本轮）

| 反例 | 结论 | 是否已闭环 |
|---|---|---|
| 无引用对象并发 bump gen 双写 | **成立** → 修正为 reserve 内 + IN_PROGRESS 串行 | ✅ |
| 两进程同时 Reserve | **成立** → IN_PROGRESS | ✅ |
| 同 worker 两并发 runCleanup | **成立** → 去 `claimed_by=?` 立即重领 + 进程互斥 | ✅ |
| 旧 Writer 失效后迟到发布 | **成立** → 接管换 gen，迟到落旧 gen 不相交 | ✅ |
| 新 gen 已立旧 gen 文件迟到 | ✅（Scanner 清） |
| 旧 Worker 接管后恢复 | **成立**（revived 不带 token）→ 加 token + gen 判 superseded | ✅ |
| 对象 gen 变但旧 task 有文件 | ✅（task.gen 定 path） |
| blob_refs.gen ≠ 对象 gen | ✅（登记写 gen + 读取校验 + 隔离 POS_GEN_MISMATCH） |
| Minimize CAS 失败共享补偿 | P0-B2 保留，register 写 gen 不破坏插入判定 | ✅ |
| Purge × Revive 并发 | 由事务 + token fencing + 对象 state 守卫 | ✅ |
| 迁移期间另一进程启动 | → Runner busy_timeout + 写锁后重读 schema_migrations | ✅ |
| Migration 中途失败 | → 事务 ROLLBACK | ✅ |
| 最终叶子 symlink | **成立**（read 跟随）→ read() 叶子 lstat 防护 | ✅ |
| read EACCES/EIO | → 分层错误 | ✅ |
| Windows 大小写别名 | **成立** → hash 小写归一 | ✅ |
| hardlink 不支持/跨卷 | → 失败关闭 | ✅ |
| Quarantine 后旧 token 提交 | **成立** → commit 加 `quarantine_reason IS NULL` | ✅ |
| 临时清理失败重启 | → sweep 幂等重扫 | ✅ |

---

## 9. 未解决问题与接受风险

**未解决（须架构裁决，Non-P0）**：
1. **断电持久性**：无 fsync ⇒ 只能承诺进程崩溃档。若需断电级，须 fsync+目录项持久化+双平台验证——本轮明确排除。
2. **`node:sqlite` 实验性**：Node 升级可能改 API；锁版本+回归。
3. **时钟大回拨**：>GRACE 回拨会隔离一批在途 reservation（方向安全，需运维）。
4. **128MiB 上限的吞吐断言**：写入耗时需在双平台实测；600s lease 对 ≤128MiB 充分。
5. **backup/Migration 与 Blob Root 的时点一致性**：DB 快照与 Blob 目录须取同一 coherence point（本轮立契约，不做工具）。

**必须接受的风险（已与 P0 安全缺口分离，非阻塞）**：
- `package.json` 无 exports ⇒ 当前仓库「包名不可导入 internal」不成立；隔离靠 Host DI + 移除 `dangerousRawForTests`（实施任务）。
- 同进程不可信插件可 `import createStorage` — 不在本轮承诺。
- 多份旧文档（v2.2.5~v2.3.0）仍存在于 repo，但本节将其冲突条款全部 `DESC`；实施者必须以本 v2.4.0 为准。

---

## 10. 实施任务分组与门禁

### 10.1 任务分组
- **T1 Schema**：006 迁移（§6.1）+ Runner busy_timeout + preflight。
- **T2 BlobStore**：错误分层、叶子防护、hash 小写、no-replace（§5）。
- **T3 生命周期**：reserve/commit/abort/sweep/ReuseHandle（§2）+ 单行 gen（§1）。
- **T4 Reference**：registerBlobRef 写 gen、planPurge 捕获元组、Minimize/Revive（§3）。
- **T5 Cleanup/Scanner**：fencing、无 tombstone 删除、Scanner（§4）。
- **T6 Host**：TrustedWriter/UploadApi/移除 dangerousRawForTests、DI（§6.2）。
- **T7 QA**：六矩阵回归 + 双平台故障注入 + 19 反例自动化。

### 10.2 双平台门禁（批准后执行，本轮未跑）
- Ubuntu + Windows `npm ci && npm run build`（真实 emit，非 strip-type）→ typecheck/lint/tests 全绿。
- T-56 双进程竞争/崩溃、T-R1..R9、T-C1..C5、T-F1..F10、T-G1..G9、T-L1..L7。
- 19 个对抗反例自动化为 test。
- 断电/OS 崩溃测试：**本轮明确不承诺**，列为后续专项。

### 10.3 P0-B2/R3 回归保护
- 006 主键不变 ⇒ `tests/storage/blob-schema.spec.ts:17` PK 断言保持；`blob-lifecycle.ts:57` `ON CONFLICT(owner,ref)` 保持 [SQL-REPRO]。
- 需随 schema 演进**更新**（非弱化）：`blob-schema.spec.ts` 的 state 白名单加 `WRITING`、partial index 加 `gen`；`tests/storage/helpers/a-group.ts` 与 `tests/qa-r4/_helpers.ts` 的 `ON CONFLICT(owner,ref)` 保持。
- `registerBlobRef` 的 `inserted/preexisting`、共享引用保护、CAS 失败补偿语义**不弱化** [codex 逐条确认]。
- R3 178 / 392 基线：主键与 `ON CONFLICT` 不变 ⇒ 大部分保持；明确列出需改的断言，不允许为保绿而放宽。

---

## 11. 批准条件与最终结论

**本设计通过全部 P0 不变量闭检查**（Employer1 逐项）：
- 世代单调：reserve 内单点推进 + IN_PROGRESS + 接管换 gen ✓
- 旧 Writer 不能覆盖新代：gen 路径不相交 + no-replace ✓
- 旧 Worker 不能误删新代：task.gen 定 path + fencing ✓
- 旧引用不指向新代：blob_refs.gen 写实 + 读取校验/(POS_GEN_MISMATCH 隔离) ✓
- Cleanup 不提前完成：ENOENT 幂等需确认归属 + terminal_reason ✓
- Quarantine 后旧凭据失效：commit 加 quarantine IS NULL ✓
- Migration 可靠串行化：Runner busy_timeout + 写锁后重读 schema_migrations ✓
- 文件系统错误不误判 Missing：secureResolve/read/exists 分层 ✓
- P0-B2 共享引用补偿不弱化：register 写 gen 不破坏 inserted/preexisting ✓

**结论：`READY FOR ARCHITECTURE REVIEW`**（不代表已批准源码开发；仅表示设计完成，交架构方最终批准）。

**本轮执行动作**：提交本 v2.4.0（docs-only）；随后停止编码活动，等待架构复审。

---

## 12. 证据索引

[SQL-REPRO 探针] `%TEMP%/hetu-repro` 下：gen 双 bump（两进程均 changes=1→gen2）、quarantine 不挡 commit（changes=1→ACTIVE）、partial unique 冲突、link EEXIST/after unlink final 完整、主键重建不变、ON CONFLICT 有效、5x gen bomb 路径不重叠；[SOURCE] 见正文行号（blob-store.ts:63-64,121-131,188-191,246-253,267-274；blob-lifecycle.ts:57,67-72,104-140,180-227,312-316,327-340,396,415-429；migrate.ts:186；factory.ts:26,40；preflight.ts:139-148；tests/storage/blob-schema.spec.ts:17-78；tests/storage/helpers/a-group.ts:54-58；tests/qa-r4/_helpers.ts:174-202）。

所有运行于 SQLite 3.51.3（node:sqlite, Node 24）、Windows NTFS；Linux 侧未实机验证，标 UNVERIFIED（仅 per-文档契约）。
