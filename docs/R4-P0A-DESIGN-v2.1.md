# 河图 HeTu · P0-A v2.1 设计补充（Generation 隔离与 Cleanup 并发安全）

> **状态**：设计补充，**不含任何 `src/**` 代码改动**（本轮禁改代码）
> **基线**：`r4/employee1-continuation` @ `3428295`（v2 设计已提交）
> **本文取代 v2 文档中的「迁移 / 保留协议 / 调用链 / 测试」四处未闭环部分**，v2 保留为方向性记录。
> **硬门槛**：本设计通过架构复审后才可进入 P0-A v2 编码。

---

## 0. 结论先行（四项补充各自解决了什么）

| 编号 | 原缺口 | 本设计的回答 | 消除的不确定性 |
|---|---|---|---|
| **P0-A-01** | `gen` 字段存在但"逻辑引用→物理文件"映射未定义；历史 revision 可能读到新 gen 文件 | 引入 **三元组模型**（Logical Ref / Generation / Physical Path）+ **per-generation 对象行**（`blob_objects` 主键改为 `(owner_key, blob_ref, gen)`）+ 读取**只经 `blob_refs.gen`** 解析 | 历史读取不再依赖 `blob_objects` 当前最新行 → **不可能**读到新一代文件 |
| **P0-A-02** | put/minimize/revive 的真实顺序是「先写文件、后登记」，与"先分配 gen 再写"相矛盾 | **Generation Reservation / Write Completion 协议**：新增 `WRITING` 状态 + 两阶段提交（预留事务 → 文件 I/O → 完成事务），并逐条给出真实调用链改造点 | 「写入中的 gen 被 Cleanup 认领删除」**不可能**（claim 只认 `ACTIVE`）；并发写入有唯一 PENDING 行仲裁 |
| **P0-A-03** | `blob_objects` 主键与 `blob_refs` 唯一约束无法用 `ALTER ADD COLUMN` 达成 | **Migration 006**：`blob_objects` / `blob_cleanup_tasks` 走 SQLite 12 步 table rebuild（保 `seq`、索引、数据），`blob_refs` 仅 `ADD COLUMN`（唯一约束**不变**）；Down 在 `gen>0` / `WRITING` 存在时**拒绝回滚**并报错 | 回滚不再"表面成功、实际丢代" |
| **P0-A-04** | v1 测试伪造 claim 记录、B 完成后新起 A、新写入未走登记协议 | **真实异步故障注入**：真跑 `runCleanup()` 并在其 await 栈内用 Promise barrier 暂停 → B 独立连接接管 → 新 gen 经**真实预留+完成协议**登记并落盘 → 释放原栈 | 证明的是「原执行栈迟到执行」而非「新调用空跑」 |

---

## 1. P0-A-01 · 逻辑引用 ↔ Generation ↔ 物理路径

### 1.1 三个概念（严格定义）

| 概念 | 定义 | 载体 |
|---|---|---|
| **Logical Blob Ref** | 稳定的、内容寻址的逻辑标识。**不含**世代信息，跨世代不变 | `blob_objects.blob_ref` / `blob_refs.blob_ref` / `blob_cleanup_tasks.blob_ref` / `nodes.content_ref` / `nodes.minimized_blob_ref` |
| **Generation（gen）** | 该 Logical Ref 的第 N 次**物理落盘**版本。单调递增、**永不复用** | `blob_objects.gen`（per-gen 行）、`blob_refs.gen`（该引用所属世代）、`blob_cleanup_tasks.gen`（本任务清理的世代） |
| **Physical Blob Path** | 由 (Logical Ref, gen) 唯一确定的文件路径 | `BlobStore.genRefFor(logicalRef, gen)` |

### 1.2 路径规则（唯一入口）

```
genRefFor(logicalRef, gen):
  gen === 0 && logicalRef === ''            → 拒绝（调用方须先取 logicalRef）
  gen === 0                                 → logicalRef                       // 兼容既有，路径不变
  gen  >  0                                 → `${logicalRef}.g${gen}`          // 世代专用，永不复用
```

- **同时适用于 Main 与 Archive**：`logicalRef` 已是 `workspaces/<ok>/blobs/…` 或 `…/archive/…`，gen 只追加后缀，不区分 kind，因此一个函数覆盖两类。
- `gen` 只接受 `Number.isSafeInteger(gen) && gen >= 0`，否则 `BlobPathError`（防注入 `../../` 或非整数）。
- `.g<gen>` 后缀落在**同一目录**内，`secureResolve` 的逐级父目录 symlink 防护与 `..` 拦截**原样适用**，无需新增逃逸面。

### 1.3 数据流（逐场景，含"历史读取不得串代"的证明）

#### ① Blob 写入（`putWithRevision`）
```
调用方：logicalRef = BlobStore.mainRefFor(ownerId, hash)      // 逻辑引用，不含 gen
  1. reserveGeneration(ownerKey, logicalRef, 'main', hash)     // 独立事务，返回 gen（见 §2）
  2. absPath = genRefFor(logicalRef, gen)
  3. writeAtomic(absPath, content) → 校验 sha256(content) === hash
  4. commitGeneration(ownerKey, logicalRef, gen, {nodeId, revisionId})  // 与 insertNode 同事务
       UPDATE blob_objects SET state='ACTIVE' WHERE (owner_key,blob_ref,gen)=(…) AND state='WRITING'
       INSERT blob_refs(owner_key, blob_ref, node_id, revision_id, kind, gen)
       INSERT nodes(... content_ref = logicalRef )              // 节点存逻辑引用，不存 gen
```
> **节点永远只存 logicalRef**。gen 的唯一事实来源是 `blob_refs.gen`。

#### ② Blob 读取（`get` / `unsafeInternalGet` / `revive` 读归档）
```
readRevisionBlob(revisionId, kind):
  row = SELECT gen FROM blob_refs WHERE (owner_key, blob_ref, revision_id, kind)     // 该 revision 自己的 gen
  obj = SELECT state FROM blob_objects WHERE (owner_key, blob_ref, gen)             // 必须 ACTIVE
  if (!obj || obj.state !== 'ACTIVE') → ARCHIVE_MISSING                            // 绝不回退到"最新 gen"
  return genRefFor(logicalRef, row.gen)
```
**证明历史安全**：解析只经过 `(revision_id, kind) → blob_refs.gen`，**从不读** `blob_objects` 的"当前行"。即便同一 Logical Ref 后来产生 gen=k，历史 revision 的 `blob_refs.gen` 仍是旧值，路径仍是旧文件。

#### ③ Minimize
```
1. 读 revision 的 main gen（经 blob_refs）→ 读主区文件 → 校验 hash
2. archiveLogicalRef = BlobStore.archiveRefFor(ownerId, hash)
3. reserveGeneration(…, archiveLogicalRef, 'archive', hash) → genA
4. writeAtomic(genRefFor(archiveLogicalRef, genA), content)
5. 同事务：commitGeneration(genA) + buildMinimizeUpdate 的 CAS UPDATE（带 version_state/content_state）
   changes!==1 → 回滚整个事务（预留行随之 ROLLBACK，不产生 WRITING 残留）
```

#### ④ Revive
```
1. 读 revision 的 archive gen（经 blob_refs, kind='archive'）→ 校验 hash
2. mainLogicalRef = mainRefFor(ownerId, hash)
3. reserveGeneration(…, mainLogicalRef, 'main', hash) → genM        // 若当前 ACTIVE 且文件在 → 复用既有 gen
4. writeAtomic(genRefFor(mainLogicalRef, genM), content)
5. 同事务：commitGeneration(genM, {nodeId, revisionId, kind:'main'}) + buildReviveUpdate CAS
```

#### ⑤ Purge（`planPurge`，阶段一事务内）
```
对每个 revision 的每个 (kind, logicalRef)：
  gen = blob_refs.gen（该 revision 的世代）
  DELETE FROM blob_refs WHERE (owner_key, blob_ref, revision_id, kind)      // 只删本 revision 的行
  claimForDeletion(ownerKey, logicalRef, gen)                              // 按 (owner,ref,gen) 认领
     成功 → scheduled.push({ref, gen}); INSERT cleanup_task(owner, ref, gen, 'claimed', worker)
     HAS_REFS → retained（其他 revision 仍有 refs 指向该 gen）
```
**Purge 只认领"自己 revision 用过的 gen"**，不会波及同 Logical Ref 的其他世代。

#### ⑥ Cleanup（`runCleanup`，事务外）
```
领取任务（status pending/failed 或 超时 claimed）→ (seq, owner_key, blob_ref, gen, claim_token)
  assertOwnership: SELECT 1 FROM blob_cleanup_tasks
                   WHERE seq=? AND claim_token=? AND status='claimed'   -- changes/命中校验
  删除: unlink( genRefFor(blob_ref, gen) )                              -- 只删任务绑定的 gen 路径
      ENOENT → 'absent' 幂等；EACCES/EIO → BlobDeleteError
  推进（三条独立判定，绝不合并）：
    filesDeleted  = (unlink 结果 ∈ {removed, absent})
    objectUpdated = UPDATE blob_objects SET state='DELETED'
                      WHERE (owner_key,blob_ref,gen)=(…) AND state='DELETING'   → changes===1
    taskUpdated   = UPDATE blob_cleanup_tasks SET status='done', updated_at=…
                      WHERE seq=? AND claim_token=?                             → changes===1
```
**三者分开报告**（`RunCleanupResult` 扩展为 `{filesDeleted, objectsUpdated, tasksUpdated, failed:[…]}`），杜绝"文件删了但状态没更"被当成整体成功。

#### ⑦ Reconcile
```
1) 扫 WRITING 残留（见 §2.6 崩溃恢复决策表）
2) runCleanup（pending/failed/超时 claimed）
3) 清理 status='done' 陈旧行
4) （不再有"按 refCount 事后补偿"路径；v1 的 ACTIVE gate 路径废弃）
```

---

## 2. P0-A-02 · Generation Reservation / Write Completion 协议

### 2.1 为什么必须改调用时序（真实代码事实）

| 现状 | 冲突点 |
|---|---|
| `putWithRevision`：路径由**调用方**先给出，`registerBlobRef` 只在事务内 | 若把 gen 放进路径，调用方必须先知道 gen → 需前置预留；登记必须与节点插入同事务 |
| `minimize`：先 `write(archiveRef)`，后 `registerArchiveForMinimize` | 文件先落盘（无 gen）→ 需改为「预留 → 写 gen 路径 → 完成事务」 |
| `revive`：先 `write(mainRef)`，后 CAS 更新 | 同上 |
| `planPurge` / `runCleanup` / `reconcile` | 全部改为按 `gen` 认领与删除 |

### 2.2 状态机（`blob_objects.state`，**per-gen 行**）

```
                    ┌──────────────────────── reserveGeneration() ───────────────────────┐
                    ▼                                                                     │
  (no row) ──► WRITING ──── commitGeneration() ──► ACTIVE ──── claimForDeletion() ──► DELETING
                 │                                                                    │
                 │ abandon / 崩溃超时                                                  │ unlink 成功 + changes===1
                 ▼                                                                    ▼
              DELETED ◄───────────────────────────────────────────────────────────── DELETED
```
- **WRITING**：已预留、文件可能正在写。**不可被 cleanup 认领**（claim 的 `WHERE state='ACTIVE'` 天然排除）。
- **ACTIVE**：文件已落盘且校验通过、引用已登记。可读、可被 purge 认领。
- **DELETING**：已认领，禁止新引用（`registerBlobRef` 返回 `BLOB_BUSY`）。文件待删或已删。
- **DELETED**：已清理。该 gen **永不复用**。

**完整性不变量（partial unique index 强制）**：
```sql
CREATE UNIQUE INDEX ux_blob_current ON blob_objects(owner_key, blob_ref)
  WHERE state IN ('ACTIVE','WRITING');
```
→ 同一 Logical Ref **至多一个** ACTIVE/WRITING 世代（多世代共存只能是一个"当前"+若干 DELETING/DELETED）。

### 2.3 逐问作答（任务书 P0-A-02 的 8 个问题）

| # | 问题 | 答案 |
|---|---|---|
| 1 | gen 何时分配 | **文件 I/O 之前**，在独立事务内 `reserveGeneration()` 完成并提交 |
| 2 | 并发写同一 (owner, logicalRef) 如何避免重复分配/覆盖 | 单条 `INSERT … ON CONFLICT(owner_key,blob_ref,gen) DO UPDATE … RETURNING` **单语句原子**；冲突目标由 partial unique index 仲裁（见 §2.4 规则表） |
| 3 | 文件未写完时 Cleanup 如何判断不可删 | 该 gen 行 `state='WRITING'`；claim 的 `WHERE state='ACTIVE'` 不命中 → `NOT_ACTIVE` 拒绝 |
| 4 | 如何避免 Cleanup 与进行中的 put/minimize/revive 竞争 | **状态互斥**：`WRITING` ⇏ claim；`DELETING` ⇏ reserve（返回 `BLOB_BUSY`，写入方重试）。两者不可能同时成立 |
| 5 | 写入成功后如何原子完成状态+引用 | 同一事务内：`UPDATE … SET state='ACTIVE' WHERE (owner,ref,gen) AND state='WRITING'`（`changes===1`）+ `INSERT blob_refs` + `INSERT nodes`；任一失败 → 整事务 ROLLBACK |
| 6 | 写入失败/崩溃/临时残留如何恢复 | 见 §2.6 决策表：`writeAtomic` 自清 tmp；`WRITING` 行由 reconcile 超时扫描，按"文件是否存在且 hash 匹配"决定 promote 或清理 |
| 7 | 预留了但最终无有效引用如何回收 | reconcile 把"超时 WRITING 且 refs=0"→ 置 `DELETING` 并**插入 cleanup_task(该 gen)**，由 worker 实际 unlink |
| 8 | Purge 与新一代写同时发生 | 老 gen 被 claim 为 `DELETING`（按 gen 独立）；新一代写需先 reserve：若当前行是 `DELETING` → `BLOB_BUSY`；若已 `DELETED` → 分配 `gen+1`。老任务删除 `genRefFor(ref, oldGen)` ≠ 新路径 |

### 2.4 `reserveGeneration` 仲裁规则表（单语句原子）

`reserveGeneration(ownerKey, logicalRef, kind, contentHash) → {gen, adopted: boolean} | {error}`

| 当前对该 Logical Ref 的行状态 | 动作 | 返回 |
|---|---|---|
| 无行 | INSERT `gen=0, state='WRITING', reserve_token=T` | `{gen:0, adopted:false}` |
| `WRITING`（同 contentHash） | **采纳**（不新建行），刷新 `reserve_at`、`reserve_token=T` | `{gen, adopted:true}` |
| `WRITING`（不同 contentHash） | 拒绝：逻辑引用是内容寻址，不同 hash 必为不同 logicalRef，出现即异常 | `CONTENT_CONFLICT` |
| `ACTIVE` | 复用（文件已就绪），不新建行，不改 state | `{gen, adopted:true}` |
| `DELETING` | 拒绝 | `BLOB_BUSY` |
| `DELETED` | INSERT `gen+1, state='WRITING'` | `{gen+1, adopted:false}` |

> 并发正确性：上表全部由**一条** `INSERT … ON CONFLICT DO UPDATE … WHERE … RETURNING gen` 表达，`RETURNING` 无行即视为拒绝并二次查因。SQLite 单语句在 WAL 下对同一 PK 串行化，不存在"读-改-写"窗口。

### 2.5 事务边界（严格）

```
T1 (独立事务, 立即提交)   reserveGeneration()        ← 预留可见，cleanup 会看到 WRITING
T2 (无事务)               文件 I/O: writeAtomic + 读回校验
T3 (独立事务)             commitGeneration() + 业务写（insertNode / CAS UPDATE）
T4 (无事务)               runCleanup 物理 unlink
T5 (独立事务/自动提交)     blob_objects → DELETED, cleanup_task → done
```
**核心裁决保持**：物理 unlink（T4）**必须**在数据库事务提交（T3 及其后）之后。

### 2.6 崩溃恢复决策表（reconcile 对 `WRITING` 行）

| 文件系统事实 | `blob_refs` | 判定 | 动作 |
|---|---|---|---|
| 文件存在且 `sha256 === content_hash` | 有引用 | 写入其实已完成，只是 T3 未提交 | **promote**：`UPDATE … SET state='ACTIVE' WHERE state='WRITING'`（`changes===1` 才继续） |
| 文件存在且 hash 匹配 | 无引用 | 完成但业务未落盘（孤儿） | 插 `cleanup_task(gen)` + 置 `DELETING`，由 worker unlink |
| 文件不存在 | 任意 | 未写成 | `UPDATE … SET state='DELETED'`（`changes===1`），不产生任务 |
| 文件存在但 hash **不匹配** | 任意 | 半写/损坏 | 不 promote；`DELETING` + `cleanup_task` 删除；**绝不宣称有效** |
| 行 `WRITING` 且 `reserve_at` 未超时 | — | 另一个进程正在写 | **跳过**（不动） |

超时阈值：`WRITING_LEASE = 10 min`（可配），远大于单次写耗时；与 cleanup 的 5 min 租约相互独立。

### 2.7 需要调整的真实调用链（逐文件）

| 文件 | 函数 | 改造 |
|---|---|---|
| `sqlite-provider.ts` | `putWithRevision` | 事务外先 `reserveGeneration` → 得 gen → 若 `adopted===false` **Provider 自己写文件**（`genRefFor`）→ 再开事务 `commitGeneration`+`insertNode`。若 `adopted===true && state==='ACTIVE'` 则跳过写。**注意**：调用方传入的 `content_ref` 仍是 logicalRef（对外契约不变） |
| `sqlite-provider.ts` | `minimize` | 归档：reserve(archive) → 写 gen 路径 → 同事务 commit + CAS |
| `sqlite-provider.ts` | `revive` | 主区：reserve(main) → 写 gen 路径 → 同事务 commit + CAS |
| `sqlite-provider.ts` | `get` / `unsafeInternalGet` | 经 `blob_refs.gen` 解析路径（§1.3②） |
| `sqlite-provider.ts` | `purge`（阶段一） | 传入每个 revision 的 `gen` 给 `planPurge` |
| `sqlite-provider.ts` | `reconcile` | 前置 WRITING 扫描（§2.6）+ `reconcileBlobs` |
| `blob-lifecycle.ts` | 新增 `reserveGeneration` / `commitGeneration` / `sweepWriting` | 见 §2.3–2.6 |
| `blob-lifecycle.ts` | `registerBlobRef` | 语义改为"完成登记"：必须带 gen，且该 gen 行须为 `WRITING` 或 `ACTIVE`；`DELETING` → `BLOB_BUSY` |
| `blob-lifecycle.ts` | `claimForDeletion` / `planPurge` / `runCleanup` | 全部 **gen 维度**：`WHERE owner_key=? AND blob_ref=? AND gen=?`；任务行写 gen |
| `blob-lifecycle.ts` | `refCountFor` | 增 gen 维度（默认 `gen` 必填，防止跨代误计） |
| `blob-store.ts` | 新增 `genRefFor(logicalRef, gen)` | §1.2 |
| `lifecycle-cas.ts` | `buildMinimizeUpdate` / `buildReviveUpdate` | CAS 条件追加 `minimized_blob_gen` 比对（`nodes` 增列或经 refs 解析，见 §8 决策 D-2） |
| `types.ts` | 新增 `BlobGen` branded type | 防与 `revision_id` 混用 |

---

## 3. P0-A-03 · Migration 006

### 3.1 字段与约束变更

| 表 | 变更 | 是否需 rebuild |
|---|---|---|
| `blob_objects` | 主键 `(owner_key,blob_ref)` → **`(owner_key,blob_ref,gen)`**；新增 `gen`、`reserve_token`、`reserve_at`；`CHECK(state)` 增加 `'WRITING'`；新增 partial unique `ux_blob_current` | **是**（PK 与 CHECK 都要改） |
| `blob_refs` | `ADD COLUMN gen INTEGER NOT NULL DEFAULT 0`；**UNIQUE 约束不变** | **否**（仅加列） |
| `blob_cleanup_tasks` | `ADD COLUMN gen INTEGER NOT NULL DEFAULT 0`；partial unique 索引改为 `(owner_key,blob_ref,gen)` | 索引可 `DROP/CREATE`，不需 rebuild |

### 3.2 为什么 `blob_refs` 不加 gen 到唯一约束（任务书 §三.3 的正面回答）

- **不存在"同一 revision 对应不同 generation"的合法常态**：revision→logicalRef 是 1:1，`gen` 只是该引用的物理落点属性，登记时确定、**不可变**。
- 若把 gen 塞进 UNIQUE，旧 gen 清理后同一 revision 可"再登记一条新 gen 引用"，会出现**同一 revision 两条 refs** → `refCountFor` 虚高、`claimForDeletion` 永不归零 → 与本轮目标（正确清理）直接冲突。
- 因此：**UNIQUE 保持 `(owner_key, blob_ref, revision_id, kind)`**；同一 revision 的 gen 变化只能通过 `UPDATE blob_refs SET gen=? WHERE … AND gen=?`（`changes===1`）在同一事务内完成，且仅用于"旧 gen 已确认删除后该引用必须重指"的显式重建路径（MVP **不启用**，见 §9）。

### 3.3 历史数据全部映射 `gen=0` 的依据

1. 005 之后所有写入的物理路径**不含** gen 后缀（`genRefFor(ref,0)===ref`）。
2. 迁移前不存在任何 `.gN` 文件（`.gN` 后缀只由 006 之后的 `reserveGeneration` 产生）。
3. 因此既有 `blob_objects` / `blob_refs` / `blob_cleanup_tasks` 的每一行天然对应"第 0 代" → `DEFAULT 0` 是**事实回填**，不是猜测。
4. 迁移脚本仍**校验**该前提：若扫描到 `blob_ref` 已以 `.g` + 数字结尾（异常前置）→ **拒绝迁移**并列出，避免把已带代的引用误当 0 代。

### 3.4 Up（事务内，12 步 rebuild 只用于 `blob_objects`）

```sql
BEGIN IMMEDIATE;
-- 0) 前置校验（异常即 RAISE/回滚）
--    a. 任何 blob_ref 匹配 '\.g\d+$' → 拒绝
--    b. 任何 state NOT IN ('ACTIVE','DELETING','DELETED') → 拒绝（未来值不可降级解释）

-- 1) blob_objects rebuild
CREATE TABLE blob_objects_new (
  owner_key TEXT NOT NULL, blob_ref TEXT NOT NULL, gen INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL CHECK (kind IN ('main','archive')),
  state TEXT NOT NULL CHECK (state IN ('WRITING','ACTIVE','DELETING','DELETED')),
  content_hash TEXT NOT NULL, size_bytes INTEGER,
  reserve_token TEXT, reserve_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  deleted_at TEXT,
  PRIMARY KEY (owner_key, blob_ref, gen)
);
INSERT INTO blob_objects_new(owner_key,blob_ref,gen,kind,state,content_hash,size_bytes,created_at,deleted_at)
  SELECT owner_key,blob_ref,0,kind,state,content_hash,size_bytes,created_at,deleted_at FROM blob_objects;
DROP TABLE blob_objects;
ALTER TABLE blob_objects_new RENAME TO blob_objects;
CREATE UNIQUE INDEX ux_blob_current ON blob_objects(owner_key,blob_ref) WHERE state IN ('ACTIVE','WRITING');
CREATE INDEX idx_blob_objects_state ON blob_objects(state) WHERE state <> 'ACTIVE';

-- 2) blob_refs：仅加列（UNIQUE 不变，seq 天然保留）
ALTER TABLE blob_refs ADD COLUMN gen INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_blob_refs_gen ON blob_refs(owner_key, blob_ref, gen);

-- 3) blob_cleanup_tasks：加列 + 换 partial unique 索引（seq 保留）
ALTER TABLE blob_cleanup_tasks ADD COLUMN gen INTEGER NOT NULL DEFAULT 0;
DROP INDEX IF EXISTS idx_cleanup_active;
CREATE UNIQUE INDEX idx_cleanup_active
  ON blob_cleanup_tasks(owner_key, blob_ref, gen) WHERE status IN ('pending','claimed','failed');
COMMIT;
```
> `blob_objects` 无 `seq` 列（复合主键），rebuild 不丢自增序列；`blob_refs` / `blob_cleanup_tasks` **不 rebuild** → `seq` 与 AUTOINCREMENT 语义完全保留（任务书 §三.2 要求）。

### 3.5 Down（**拒绝**而非静默降级）

```sql
BEGIN IMMEDIATE;
-- 拒绝条件（任一成立即 REJECT，列出明细，不改任何东西）
--  R1: EXISTS blob_objects WHERE gen > 0
--  R2: EXISTS blob_refs    WHERE gen > 0
--  R3: EXISTS blob_cleanup_tasks WHERE gen > 0
--  R4: EXISTS blob_objects WHERE state='WRITING'
--  R5: EXISTS blob_objects WHERE reserve_token IS NOT NULL
```
**报错信息**：`MIGRATION_ABORTED: 006 回滚被拒绝——存在 gen>0 数据（N 行）或 WRITING 预留（M 行）。旧 schema 无法表达世代，强制回滚会把 .gN 文件误解释为 canonical 路径，导致数据不可读。请先完成全部世代清理或使用 006 之前的备份。`

仅在 R1–R5 全不成立时执行：
```sql
CREATE TABLE blob_objects_old (…005 原定义…);          -- 主键 (owner_key,blob_ref)
INSERT INTO blob_objects_old SELECT … FROM blob_objects WHERE gen=0;
DROP TABLE blob_objects; ALTER TABLE blob_objects_old RENAME TO blob_objects;
CREATE INDEX idx_blob_objects_state …;
DROP INDEX idx_blob_refs_gen;   -- SQLite 不支持 DROP COLUMN（旧版本），直接重建表或接受遗留列
DROP INDEX idx_cleanup_active; CREATE UNIQUE INDEX idx_cleanup_active ON blob_cleanup_tasks(owner_key,blob_ref) WHERE status IN ('pending','claimed','failed');
COMMIT;
```
> `gen` 列在 Down 中通过**表 rebuild** 移除（`blob_refs`），不留"半回滚"；`blob_cleanup_tasks` 同理 rebuild 以移除 `gen`。

### 3.6 006 边界测试方案（本轮设计，编码后实施）

| 用例 | 输入 | 期望 |
|---|---|---|
| T-006-1 | 干净 005 库 | Up 成功；数据 gen=0；路径不变 |
| T-006-2 | 含 `blob_ref` 以 `.g3` 结尾的伪造前置 | Up **拒绝**，错误列出该行 |
| T-006-3 | Up 后插入 `gen=1` 行 | Down **拒绝**，错误含计数 |
| T-006-4 | Up 后存在 `state='WRITING'` | Down **拒绝** |
| T-006-5 | Up 后全部 `gen=0` 且无 WRITING | Down 成功；`blob_refs`/`tasks` 无 `gen` 列；`seq` 与行数不变 |
| T-006-6 | Up 中断（事务内 RAISE） | 完全回滚，表结构仍为 005 |
| T-006-7 | 迁移后 `ux_blob_current` 生效 | 同 (owner,ref) 插第二条 ACTIVE → 唯一约束报错 |

---

## 4. P0-A-04 · 真实异步并发故障注入（时序图）

### 4.1 关键设计：如何在**不新增生产代码钩子**的前提下暂停真实 Worker A

`runCleanup(db, blobs, opts)` 的 `blobs` 是注入的 `WorkerLike`。测试构造一个**包装对象**：

```ts
const gated = {
  genRefFor: (ref, gen) => blobs.genRefFor(ref, gen),
  unlink: async (absPath) => { gateEntered(); await gatePromise; return realUnlink(absPath); },
};
```
→ `await` 发生在 **`runCleanup` 的真实异步栈内**，A 的执行栈被原地挂起（不是重开调用），完全满足任务书 §一.4 与 §六.B.3。

### 4.2 时序（12 步，对应任务书 §二·P0-A-04 的 1–12）

```
T0  建立：node m1/r1 → put → reserve(main) → write(genRefFor(main,0)) → commit → refs(main,gen=0), ACTIVE
T1  planPurge(m1) 阶段一：删 r1 的 refs(main,gen=0) → claimForDeletion(gen=0) → DELETING + task(seq,gen=0,claimed,tokenA)
     （不跑 phase2，以便控制时序）

T2  Worker A 真启动：runCleanup(dbA, gatedBlobs, {worker:'workerA'})
      → 领取 task，UPDATE … SET claim_token='tokenA'（真实）
      → genRefFor(main, 0) 得到旧路径 P0
      → 进入 gated.unlink → gateEntered() 触发，A 的等待态 data 仍持有 P0 与 tokenA
                                        ▲ A 现在【停在原执行栈内】

T3  断言 gateEntered 已触发（不是 sleep）：await gateEnteredPromise
T4  B 独立连接： UPDATE task SET claimed_at = datetime('now','-10 minutes')   -- 让 A 租约失效
     runCleanup(dbB, realBlobs, {worker:'workerB'})
      → 领取该 task（因 A 超时）→ claim_token='tokenB'
      → unlink(P0) 成功 → blob_objects(gen=0) → DELETED（changes===1）
      → task → done, claim_token='tokenB'（changes===1）

T5  新世代（走真实协议，不用裸 write）：
       reserved = reserveGeneration(ownerKey, main, 'main', HASH)
         → 当前 (owner,ref) 唯一行是 gen=0 DELETED → 返回 gen=1, state='WRITING'
       writeAtomic(genRefFor(main,1), CONTENT)              // P1 = main.g1
       commitGeneration(ownerKey, main, 1, {nodeId:'m2', revisionId:'r2', kind:'main'})
         → UPDATE blob_objects SET state='ACTIVE' WHERE (owner,ref,1) AND state='WRITING' (changes===1)
         → INSERT blob_refs(owner,ref,'m2','r2','main', gen=1)
T6  断言新世代就绪：P1 存在、内容==CONTENT、blob_objects(gen=1).state='ACTIVE'、refs 存在

T7  释放 A：resolve(gatePromise)                    ← 恢复【原执行栈】
T8  A 继续：gated.unlink(P0) 返回 absent/removed（P0 已被 B 删除 → ENOENT 幂等）
      → A 随后尝试 UPDATE blob_objects SET state='DELETED'
          WHERE (owner,ref,gen=0) AND state='DELETING'   → 命中 0 行（已是 DELETED）→ changes===0
      → A 尝试 UPDATE task SET status='done' WHERE seq=? AND claim_token='tokenA' → changes===0
      → A 按 changes===0 判定"已失去执行权"，**不重试、不覆盖**

T9  断言（核心）：P1 仍存在且内容正确；blob_objects(gen=1) 仍 ACTIVE；refs(m2,r2) 仍存在；
      task 仍 done 且 claim_token='tokenB'（未被 tokenA 覆盖）；blob_objects(gen=0) 仍 DELETED
T10 reconcile（dbB）：不会把 gen=1 置 DELETED/删除 P1；无 active task 残留
T11 再次 reconcile 幂等：状态与文件不变
T12 清理临时目录
```

### 4.3 必测断言（与任务书 §二·P0-A-04 逐条对应）

| 断言 | 实现 |
|---|---|
| `gen+1` 文件存在 | `existsSync(P1)` |
| 内容一致 | `readFile(P1) === CONTENT` |
| `blob_objects` 新 gen `ACTIVE` | `SELECT state … gen=1` === `'ACTIVE'` |
| 新 `blob_refs` 存在 | `SELECT COUNT(*) … revision_id='r2' AND gen=1` === 1 |
| B 的 task 未被 A 覆盖 | `status='done' AND claim_token='tokenB'` |
| A 的过期 token 无权改状态 | A 的两次 UPDATE 均 `changes===0`（测试显式捕获并断言） |
| reconcile 不删新 gen | reconcile 后 P1 仍存在、gen=1 仍 ACTIVE、refs 不变 |
| 真实 DB + 真实文件 | 无 mock：`DatabaseSync` + `BlobStore` 真读写 |

---

## 5. 故障注入与边界测试矩阵

| 编号 | 场景 | 注入方式 | 期望 |
|---|---|---|---|
| F-1 | 写入中断（T2 后崩溃，无 T3） | reserve 后不 commit，直接结束 | `WRITING` 行残留；reconcile 超时后按 §2.6 收敛；**DB 不宣称有效** |
| F-2 | 半写文件（hash 不匹配） | 写入错误内容后 commit | commit 前 hash 校验失败 → 回滚 → `WRITING` 清理；**绝不 promote** |
| F-3 | Lease 过期 + 接管 | A claimed_at 置 -10min；B runCleanup | B 获 tokenB 并完成；A 后到 `changes===0` |
| F-4 | 重复 Cleanup（同 token 两次） | 连跑两次 runCleanup | 第二次 `attempted===0` 或 `ENOENT→absent`；状态一致 |
| F-5 | Reconcile 重试幂等 | 连跑 3 次 reconcile | 文件/状态/refs 三次后完全一致 |
| F-6 | Purge × 新写并发 | 同一 logicalRef：purge 认领 gen=0 与 reserve 并发 | 二者互斥：purge 成功则 reserve 得 `BLOB_BUSY`；reserve 成功（gen=1 WRITING）则 purge 只动 gen=0 |
| F-7 | 历史 revision 读取不串代 | r1→gen=0，r2→gen=1 后读 r1 | 读 `genRefFor(ref,0)`；**不会**读到 gen=1 内容 |
| F-8 | Down 拒绝 | 存在 gen>0 | `MIGRATION_ABORTED`，数据不变 |
| F-9 | 多 Worker 竞争同一 task | 5 连接并发 runCleanup | 至多 1 个 `tasksUpdated===1`；其余 `changes===0` |
| F-10 | 共享引用保护（P0-B2 回归） | 两 revision 引用同 gen | purge 其一 → `HAS_REFS` → 保留，无 task |

---

## 6. 兼容性、异常恢复、回滚

| 维度 | 策略 |
|---|---|
| 路径兼容 | `genRefFor(ref,0) === ref` → 既有全部文件可读，零迁移成本 |
| 二进制兼容 | 005 数据 `gen=0`（事实回填）；`005` 迁移本身不改 |
| 旧 `.del-*` tombstone（v1） | **保留 API**（`isolateForDelete`/`unlinkTombstone`），**不再在主 Cleanup 链路使用**；后续由 P3 的 tombstone GC 使用或删除。主链路安全**不依赖**它 |
| 崩溃恢复 | §2.6 决策表；所有状态推进 `changes===1` 判据 |
| 回滚 | §3.5：`gen>0`/`WRITING` 存在即**拒绝**，报错列明细；不静默丢代 |
| 降级读取 | 旧 revision 若其 gen 行已 `DELETED` → `ARCHIVE_MISSING`（**不**回退最新 gen） |

---

## 7. 现有代码改动清单（编码阶段的施工图）

| 文件 | 改动 | 行数估计 |
|---|---|---|
| `src/storage/migrations/006_blob_gen.ts` | 新增（§3.4/3.5） | ~120 |
| `src/storage/migrate.ts` | 注册 m006 | ~2 |
| `src/storage/blob-store.ts` | `genRefFor()`；`parseGenRef()`（异常前置校验用） | ~25 |
| `src/storage/blob-lifecycle.ts` | `reserveGeneration` / `commitGeneration` / `sweepWriting`；`registerBlobRef` 带 gen；`claimForDeletion`/`planPurge`/`runCleanup`/`refCountFor`/`reconcileBlobs` 全 gen 维度；`RunCleanupResult` 三态分离 | ~200 |
| `src/storage/sqlite-provider.ts` | `putWithRevision` 预留→写→完成；`minimize`/`revive` 同构；`get`/`unsafeInternalGet` 经 refs.gen 解析；`purge` 传 gen；`reconcile` 前置 sweep | ~180 |
| `src/storage/lifecycle-cas.ts` | CAS 增 gen 条件（决策 D-2） | ~15 |
| `src/storage/types.ts` | `BlobGen` branded type；`PurgeCleanupStatus` 增 gen 维度明细 | ~20 |
| `tests/qa-r4/p0a-stale-unlink.spec.ts` | **重写**（§4 时序） | ~260 |
| `tests/migrations/006-gen.spec.ts` | 新增（§3.6 七个用例） | ~180 |
| `tests/storage/blob-gen-path.spec.ts` | 新增：`genRefFor` / 历史不串代 | ~90 |

---

## 8. 待架构确认的两个决策点（不阻塞设计，但影响编码细节）

| 决策 | 选项 | 建议 |
|---|---|---|
| **D-1** `blob_objects` 主键是否改为 per-gen | (a) per-gen 行（本文采用）／(b) 单行 + `current_gen` 指针 | **(a)**：(b) 无法表达"旧 gen 正在 DELETING、新 gen 已 ACTIVE"的共存，与本轮目标冲突 |
| **D-2** `nodes` 是否新增 `minimized_blob_gen` / `content_gen` 列 | (a) 新增两列（CAS 直接比对）／(b) 只经 `blob_refs.gen` 解析（不加列） | **(b) MVP**：(a) 需再改 `nodes` 表且与"节点只存逻辑引用"原则冲突。代价：minimize/revive 的 CAS 需一次 refs 查询（同事务内，可接受） |

---

## 9. MVP 实施边界（本轮**不做**）

1. **不做** `blob_refs.gen` 的"同 revision 重指"（§3.2 说明的显式重建路径）——若文件丢失即 `ARCHIVE_MISSING`。
2. **不做** 跨世代去重优化（不同 gen 各自一份物理文件；同 gen 内仍内容寻址共享）。
3. **不做** tombstone GC（v1 `.del-*` 维护任务推迟到 P3）。
4. **不做** 多进程文件锁（依赖状态机互斥 + 单语句原子性，不依赖 OS 锁）。
5. **不做** Vector/Graph 路径的 gen 化（当前未使用 blob）。
6. **不改** P0-B2 已验收实现（minimize CAS 补偿逻辑保留，仅把"登记"换为"预留+完成"）。
7. 不触 R3 的 178 项断言；不合并 main；不启动 M1-C；不开放 Agent/MCP。

---

## 10. 未解决的残余风险（不粉饰）

1. **`WRITING` 超时阈值的经验值**：10 min 为设计值，未在生产负载下标定；过短会误回收活跃写入，过长会延迟孤儿回收（后续压测标定）。
2. **reconcile 与正在写文件的进程**：sweep 以 `reserve_at` 超时为判据；时钟回拨（NTP）可能造成误判 → 需 monotonic 备选（未实现）。
3. **`ALTER TABLE` 与旧 SQLite 版本**：Node 22 内置 SQLite 支持 `DROP COLUMN` 吗？Down 采用 **rebuild** 规避该不确定性，但 rebuild 期间需事务 + 无并发写入（迁移期默认独占，未加运行时互斥）。
4. **`.gN` 路径长度**：`ref + ".g" + gen` 在极端深度/长 owner 场景接近上限，未做路径长度压测。
5. **多进程同时 migrate**：未加迁移锁（既有行为，本轮不改）。

---

## 11. 自检声明（逐项对照任务书）

| 任务书要求 | 是否满足 | 依据 |
|---|---|---|
| P0-A-01 三元组模型 + 统一解析接口 | ✅ | §1.1–1.3；`genRefFor(logicalRef, gen)` 同时覆盖 main/archive |
| P0-A-01 历史 revision 不得读新 gen | ✅ | §1.3② 解析只经 `blob_refs.gen`，从不读"最新行" |
| P0-A-02 gen 分配时点 | ✅ | §2.3#1（文件 I/O 之前的独立事务） |
| P0-A-02 并发写所有权规则 | ✅ | §2.4 仲裁规则表（单语句原子） |
| P0-A-02 写入中不可被清理 | ✅ | §2.2 `WRITING` ⇏ claim |
| P0-A-02 与 put/minimize/revive 互斥 | ✅ | §2.3#4 状态互斥（WRITING/DELETING 不可共存） |
| P0-A-02 原子完成状态+引用 | ✅ | §2.3#5 同事务 + `changes===1` |
| P0-A-02 崩溃/残留恢复 | ✅ | §2.6 决策表（含 hash 不匹配不 promote） |
| P0-A-02 预留未成引用的回收 | ✅ | §2.3#7 |
| P0-A-02 Purge × 新写 | ✅ | §2.3#8（按 gen 独立，路径不同） |
| P0-A-02 结合真实调用顺序 | ✅ | §2.7 逐文件逐函数改造点 |
| P0-A-03 rebuild vs ADD COLUMN | ✅ | §3.1（`blob_objects` rebuild；`blob_refs` 仅 ADD） |
| P0-A-03 保 seq/索引/数据 | ✅ | §3.4（不 rebuild 的两表保 `seq`；`blob_objects` 无 seq） |
| P0-A-03 gen 是否入 UNIQUE + 合法场景 | ✅ | §3.2（不入，且说明"同 revision 多 gen"非法） |
| P0-A-03 历史回填依据 | ✅ | §3.3（路径无后缀 + `.gN` 前置校验） |
| P0-A-03 新增索引与场景 | ✅ | §3.4（`ux_blob_current` / `idx_blob_refs_gen` / `idx_cleanup_active(gen)`） |
| P0-A-03 Up/Down 事务保护 | ✅ | §3.4/3.5 `BEGIN IMMEDIATE` |
| P0-A-03 Down 不静默丢代 | ✅ | §3.5 R1–R5 拒绝 + 明确错误文案 |
| P0-A-04 真启动 A 并暂停原栈 | ✅ | §4.1 注入式 `WorkerLike` 包装（`await` 在 runCleanup 栈内） |
| P0-A-04 gateEntered 信号非 sleep | ✅ | §4.2 T3 |
| P0-A-04 B 独立连接接管 + lease 过期 | ✅ | §4.2 T4 |
| P0-A-04 新 gen 走真实预留+完成协议 | ✅ | §4.2 T5（`reserveGeneration` + `commitGeneration` + `INSERT blob_refs`） |
| P0-A-04 恢复原 A 栈非新调用 | ✅ | §4.2 T7 `resolve(gatePromise)` 后 `await minPromise` 同一异步链 |
| P0-A-04 A 不能删/覆盖新 gen | ✅ | §4.2 T8 + §4.3 断言表 |
| P0-A-04 真实 DB + 真实文件、无 mock | ✅ | §4.3 末行 |
| 三态分离不混为一个成功 | ✅ | §1.3⑥ `filesDeleted` / `objectUpdated` / `taskUpdated` |
| 所有状态更新校验 owner/ref/gen/token + changes===1 | ✅ | §2.2/§2.5/§4.2 T8 |
| v1 `.del` 接口保留并说明边界 | ✅ | §6「旧 `.del-*`」行 |
| 本轮不改 `src/**` | ✅ | 本提交仅新增文档 |
| 不做 P3/P4/P5、不合并 main、不 force push、不启动 M1-C | ✅ | §9.7 |
| 不把 v1 测试数当 v2 正确性证明 | ✅ | §4 全部重写，v1 用例**不作为**依据 |

---

**本设计提交架构复审。收到明确实施批准前，不修改任何 `src/**`、不开发 Migration 006。**