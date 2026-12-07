# 河图 HeTu · P0-A v2.2 设计整改（Generation / Reservation / Fencing / Migration）

> **基线**：`r4/employee1-continuation` @ `179c529`（v2.1）
> **性质**：**纯设计整改**，本轮**零 `src/**` 改动**
> **实证环境**：Node `v24.15.0` / 内置 `node:sqlite` → **SQLite 3.51.3**（下文 SQL 均已在此版本实测）
> **修订标注**：每条以 `【P0-A-2x】` 标注对应审查问题编号

---

## 0. 实测结论（先纠正 v2.1 的三个错误假设）

v2.1 声称「单条 `INSERT … ON CONFLICT … RETURNING` 覆盖全部并发状态」。**实测证伪**：

| 实验 | 实测结果 | 结论 |
|---|---|---|
| 主键 `ON CONFLICT(owner_key,blob_ref,gen)` 插入新 gen，但 partial unique 上已有 `ACTIVE` | **`UNIQUE constraint failed`**（未命中任何 conflict target） | **主键 UPSERT 无法仲裁 partial index 冲突** |
| 改以 partial index 为 conflict target：`ON CONFLICT(owner_key,blob_ref) WHERE state IN (...) DO UPDATE` | **静默成功但 `gen` 未写入**（行仍是旧 gen） | **更危险**：新代写入被吞掉 |
| `DELETING(gen=0)` + `ACTIVE(gen=1)` 同存 | **允许**（PK 不同、partial index 只约束 ACTIVE/WRITING） | per-gen 共存可行 |
| `BEGIN` 内再 `BEGIN IMMEDIATE` | **`cannot start a transaction within a transaction`** | Migration 006 **不得自开事务** |
| `ALTER TABLE … DROP COLUMN` | 支持；`seq` 与 AUTOINCREMENT 连续 | Down 可用 DROP COLUMN 而非 rebuild（见 §6） |
| `COALESCE(MAX(gen),-1)+1` | 正确 | 世代分配可用 |

**【P0-A-21】因此 Reservation 不是单语句 UPSERT，而是「IMMEDIATE 事务内的 读→分支→写」。**

---

## 1. Blob 数据模型与 ER

```
nodes(revision_id, node_id, content_ref, minimized_blob_ref, ...)
   │  content_ref / minimized_blob_ref  = Logical Blob Ref（不含 gen）
   │
   ├─(revision_id, kind)──────────────┐
   ▼                                   ▼
blob_refs(owner_key, blob_ref, revision_id, kind, gen)      ← gen 的唯一事实来源
   │  UNIQUE(owner_key, blob_ref, revision_id, kind)   ← 不变（v2.1 §3.2 理由保留）
   │  FK 语义（逻辑）：(owner_key, blob_ref, gen) → blob_objects
   ▼
blob_objects(owner_key, blob_ref, gen)   PRIMARY KEY(owner_key, blob_ref, gen)
   state ∈ {WRITING, ACTIVE, DELETING, DELETED}
   reserve_token, reserve_at          ← Reservation 所有权
   content_hash, size_bytes, kind, created_at, deleted_at

blob_cleanup_tasks(seq PK AUTOINCREMENT, owner_key, blob_ref, gen, kind,
                   status ∈ {pending, claimed, failed, done},
                   claim_token, claimed_by, claimed_at, retry_count, last_error)
   UNIQUE(owner_key, blob_ref, gen) WHERE status IN ('pending','claimed','failed')

partial unique: ux_blob_current(owner_key, blob_ref) WHERE state IN ('ACTIVE','WRITING')
```

**三代隔离维度**（本轮全链路唯一口径）：`(owner_key, blob_ref, gen, kind)`。
> **【P0-A-26 附/D-1】** 明确要求：`planPurge` 的引用去重、`refCountFor`、`claimForDeletion`、
> `runCleanup` 一律使用该四元组；**不得**只按 `blob_ref` 去重/计数，否则不同 gen 的引用被合并。

---

## 2.【P0-A-21】Generation Reservation 并发仲裁与写入所有权

### 2.1 分配规则

| 条件 | 分配结果 |
|---|---|
| 该 `(owner_key, blob_ref)` 无任何行 | **`gen = 0`**（首次创建） |
| 存在 `ACTIVE` 行 | **复用该行 gen**（不新建） |
| 存在 `WRITING` 行 **且 `reserve_token` 属于本调用方** | 复用（同一写入者重入） |
| 存在 `WRITING` 行，**token 属于他人且租约未过期** | **`IN_PROGRESS`**（不采纳、不刷新他人 token） |
| 存在 `WRITING` 行，**他人 token 且 `reserve_at` 已超租约** | **接管**：新 token 覆盖（带 fencing，§2.4） |
| 仅存在 `DELETING` / `DELETED` 行 | **`gen = COALESCE(MAX(gen),-1)+1`**（新世代，可与 DELETING 共存） |
| 存在 `ACTIVE` 但**文件缺失/损坏** | **不覆盖**，返回 `ACTIVE_BROKEN`（见 §2.6） |

### 2.2 v2.1 的「采纳他人 WRITING」被撤销

| v2.1 | v2.2（整改） |
|---|---|
| 第二调用者 `adopted=true` 并刷新 `reserve_token` | **禁止**：他人持有 WRITING 时返回 `IN_PROGRESS`（附 `reserve_at`、可重试提示）；仅**租约超时**才允许带 fencing 的接管（新 token） |

理由：采纳会造成「原写入者失去所有权、但第二个调用者未必已取得物理写入权」的双主状态 —— 正是审查指出的缺陷。

### 2.3 可执行 SQL：`reserveGeneration`

**必须**在 `BEGIN IMMEDIATE` 事务内（写锁串行化；`busy_timeout` 保证第二连接等待而非失败）。

```sql
-- ═══ 事务内（调用方持有 BEGIN IMMEDIATE） ═══
-- ① 读当前"在世"行（ACTIVE / WRITING / DELETING），按 gen DESC
SELECT gen, state, reserve_token, reserve_at, content_hash
  FROM blob_objects
 WHERE owner_key=:ok AND blob_ref=:ref
 ORDER BY gen DESC LIMIT 1;
```

分支（伪代码，`changes` 全判定）：

```ts
// 无行 → 首次
if (!row) {
  const ins = db.prepare(`INSERT INTO blob_objects(owner_key,blob_ref,gen,kind,state,content_hash,
                            size_bytes,reserve_token,reserve_at)
                          VALUES(:ok,:ref,0,:kind,'WRITING',:hash,:size,:tok,datetime('now'))`)
               .run(...);
  assert(Number(ins.changes) === 1);          // 若为 0 → 抛（不应发生）
  return { gen: 0, token: :tok, adopted: false };
}

switch (row.state) {
  case 'ACTIVE':
    if (row.content_hash !== :hash) return { error: 'CONTENT_CONFLICT' };   // 同 ref 不同 hash = 逻辑异常
    return { gen: row.gen, token: null, adopted: true };                   // 复用，不写文件
  case 'WRITING':
    if (row.reserve_token === :tok) return { gen: row.gen, token: :tok, adopted: true };  // 本调用方重入
    if (leaseValid(row.reserve_at))  return { error: 'IN_PROGRESS', reserveAt: row.reserve_at };
    // 租约超时 → 接管（fencing：新 token 覆盖）
    const up = db.prepare(`UPDATE blob_objects SET reserve_token=:tok, reserve_at=datetime('now')
                            WHERE owner_key=:ok AND blob_ref=:ref AND gen=:g
                              AND state='WRITING' AND reserve_token=:oldTok`)   // ← 必须比对旧 token
                 .run(...);
    if (Number(up.changes) !== 1) return { error: 'IN_PROGRESS' };          // 有人抢先接管
    return { gen: row.gen, token: :tok, adopted: false, takeover: true };
  case 'DELETING':
  case 'DELETED': {
    // 新世代（可与 DELETING 共存；旧代清理不动它）
    const g = Number(db.prepare(`SELECT COALESCE(MAX(gen),-1)+1 AS g FROM blob_objects
                                  WHERE owner_key=:ok AND blob_ref=:ref`).get(...).g);
    const ins = db.prepare(`INSERT INTO blob_objects(owner_key,blob_ref,gen,kind,state,content_hash,
                              size_bytes,reserve_token,reserve_at)
                            VALUES(:ok,:ref,:g,:kind,'WRITING',:hash,:size,:tok,datetime('now'))`).run(...);
    assert(Number(ins.changes) === 1);   // UNIQUE 冲突（并发抢先）→ 捕获后返回 IN_PROGRESS
    return { gen: g, token: :tok, adopted: false };
  }
}
```

> **为什么不用 `ON CONFLICT`**：§0 实测 —— 主键目标接不住 partial index 冲突；以 partial index
> 为目标会静默吞掉 gen。因此**读→分支→写**，由 `BEGIN IMMEDIATE` 的写锁 + `changes` 判定 +
> partial unique 兜底共同保证正确。

### 2.4 `reserve_token` 生命周期

| 阶段 | 规则 |
|---|---|
| 创建 | `tok-<worker>-<pid>-<ts>-<rnd>`（>=128 bit 熵），同 `(ok,ref,gen)` 唯一有效 |
| 校验 | `commitGeneration` / 接管 / sweep 均须 `WHERE … reserve_token=:tok` |
| 替换 | **仅**租约超时的接管（且带旧 token 比对）；其他任何情形不得替换 |
| 失效 | ①`commitGeneration` 成功后置 `NULL`；②`abortReservation` 显式清空；③租约超时被接管；④`sweep` 判定为死代 |
| 租约 | `RESERVE_LEASE = 10 min`（可配）；`reserve_at` 用 `datetime('now')` |

### 2.5 `commitGeneration`（必须验证所有权）

```sql
UPDATE blob_objects
   SET state='ACTIVE', reserve_token=NULL, reserve_at=NULL, deleted_at=NULL
 WHERE owner_key=:ok AND blob_ref=:ref AND gen=:g
   AND state='WRITING' AND reserve_token=:tok;       -- ← 三重条件
-- changes === 1 才视为成功；否则 STATE_CONFLICT / LOST_OWNERSHIP
```

### 2.6 `ACTIVE` 复用前的文件校验（不覆盖可疑文件）

```
ACTIVE 复用：必须 readVerified(genRefFor(ref, gen), content_hash) 成功才可被节点引用；
  · 文件缺失 → 返回 ACTIVE_BROKEN（不新建写、不覆盖）
  · hash 不匹配 → ACTIVE_BROKEN（同上）
更正路径：仅允许 reconcile 走 BREAK_ACTIVE 流程 —— 见 §7/F-11（置该 gen 为 DELETING + cleanup task，
         由 worker 物理删除；新的 Reservation 才可分配 gen+1）。**绝不原地覆盖**。
```

### 2.7 并发时序证明（两连接）

```
C1: BEGIN IMMEDIATE ──► SELECT(无行) ──► INSERT gen=0 WRITING ──► COMMIT   (写锁释放)
C2: BEGIN IMMEDIATE ──► (等待写锁) ──► SELECT → 看到 gen=0 WRITING(token=C1)
                        → leaseValid → 返回 IN_PROGRESS（不改任何行）
```
若 C1 崩溃未提交 → 行不可见（事务回滚），C2 走「无行」分支创建 gen=0。
若 C1 已提交但进程死 → 行 WRITING(token=C1)，C2 得到 `IN_PROGRESS`，直到 C1 租约超时后可接管。

---

## 3.【P0-A-22】Blob Upload / Reservation API 与现有 SPI 衔接

### 3.1 事实约束（读取真实代码后确认）

| 事实 | 结论 |
|---|---|
| `putWithRevision(node, edges, outbox, auth, cas)` **不接收内容** | Provider 无法独立完成"写文件" |
| `BlobHandle{ref, hash, inArchive}` 无 gen/token | 需扩展但**不是**业务面 |
| `MaintenanceApi.blobRef(ownerId, hash)` 只给逻辑定位 | 需增加"按 revision 解析物理路径"能力 |
| `spi.ts` 只含 5 个业务方法 | **上传能力不得进入业务面** |

### 3.2 新 API：`BlobUploadApi`（挂 `maintenance` 面，**服务层专用**）

```ts
// src/storage/maintenance.ts（维护面扩展）
export interface UploadHandle {
  readonly ownerKey: string;      // 内部摘要，不外泄
  readonly logicalRef: string;    // 逻辑引用
  readonly gen: number;           // 已预留世代
  readonly reserveToken: string;  // 所有权凭据（**不得**出现在业务面/日志）
  readonly kind: 'main' | 'archive';
}

export interface BlobUploadApi {
  /** ① 预留世代（IMMEDIATE 事务），失败返回 BLOB_BUSY / IN_PROGRESS / CONTENT_CONFLICT */
  beginUpload(ownerId: string, kind: 'main'|'archive', contentHash: ContentHash,
              opts?: { token?: string }): Promise<Result<UploadHandle>>;
  /** ② 写物理文件到 genRefFor(logicalRef, gen) 的唯一临时路径，成功后 rename 到代路径 */
  writeUpload(h: UploadHandle, content: Buffer): Promise<Result<{ sha256: string }>>;
  /** ③ 提交世代：WRITING→ACTIVE + 绑定 (nodeId, revisionId)；changes===1 才成功 */
  commitUpload(h: UploadHandle, bind: { nodeId: string; revisionId: string }): Promise<Result<void>>;
  /** ④ 放弃：清 token + 置该 gen DELETED（若文件存在则入 cleanup 队列） */
  abortUpload(h: UploadHandle): Promise<Result<void>>;
  /** ⑤ 维护读取：按 (revisionId, kind) 解析物理绝对路径（供 reconcile / 运维） */
  physicalPathFor(revisionId: RevisionId, kind: 'main'|'archive'): Promise<Result<string>>;
}
```

**不变量**：`UploadHandle.reserveToken` 只在 `maintenance` 面流转；`service` 面的 `StorageProvider`
**不存在**任何 upload 方法（运行时 `'beginUpload' in service === false`）。

### 3.3 职责划分（回答 10 个问题）

| # | 问题 | 答案 |
|---|---|---|
| 1 | 内容由谁提供 | **服务层**（Token 验证后的受信任代码）；Provider 不持有内容 |
| 2 | 谁发起 Reservation | 服务层经 `beginUpload`（内部走 `reserveGeneration`） |
| 3 | 谁写物理文件 | `writeUpload` → 内部 `BlobStore.writeAtomic(genRefFor(...))`（**唯一入口**） |
| 4 | 谁持有 Handle | 服务层在一次业务操作（put/minimize/revive）作用域内持有，**不跨请求** |
| 5 | 谁提交 Generation | `commitUpload`（可由服务层显式调用，或由 `putWithRevision` 内部自动提交，见 §5.1） |
| 6 | 如何绑定 Revision | `commitUpload(h,{nodeId,revisionId})` 同事务 `INSERT blob_refs(…,gen)` |
| 7 | 节点只存逻辑引用 | 是：`nodes.content_ref = h.logicalRef`（**不含 gen**） |
| 8 | 读取如何定位 gen | `blob_refs WHERE (revision_id, kind)` → `gen`；再 `blob_objects(ok,ref,gen)` 必须 ACTIVE |
| 9 | Maintenance 如何取物理路径 | `physicalPathFor(revisionId, kind)`（经 ⑧，再 `genRefFor`） |
| 10 | 中断/重复提交/重复上传/失败恢复 | 见 §7 异常矩阵（`IN_PROGRESS`、`IDEMPOTENT_REPLAY`、`LOST_OWNERSHIP`） |

### 3.4 幂等行为

| 重复操作 | 行为 |
|---|---|
| `beginUpload` 同 hash 同调用方 token | 返回同一 handle（`adopted=true`） |
| `beginUpload` 同 hash 不同调用方 | `IN_PROGRESS`（或租约超时后接管） |
| `writeUpload` 同 handle 二次 | 覆盖自身临时路径；rename 幂等（目标已同内容 → `IDEMPOTENT_REPLAY`） |
| `commitUpload` 同 handle 二次 | 第二次 `changes===0` → `IDEMPOTENT_REPLAY`（非错误，但**不重复插入 refs**：先查 `blob_refs` 是否已有同 `(revision,kind)` → 有则返回已提交） |

---

## 4.【P0-A-23】T1/T2/T3 事务与失败补偿（含物理发布 Fencing）

### 4.1 事务边界（修订 v2.1，明确"谁拥有写权"）

```
T1  BEGIN IMMEDIATE ── reserveGeneration ── COMMIT        【预留提交；token 生效】
T2  无事务           writeAtomic(tmp: abs.u-<token>.tmp) → 校验 sha256 → rename(tmp → genPath)
T3  BEGIN IMMEDIATE ── commitGeneration(changes===1) + INSERT blob_refs + 业务写(insertNode/CAS) ── COMMIT
T4  无事务           unlink(genPath)                      【cleanup】
T5  BEGIN IMMEDIATE ── object→DELETED(EXISTS task 校验) + task→done(changes===1) ── COMMIT
```

### 4.2 异常恢复矩阵（逐项对应审查要求）

| 场景 | 结果 | 机制 |
|---|---|---|
**T1 成功，T2 写入失败** | 预留行留 `WRITING`；**不产生有效引用** | 同步 `abortUpload`：清 token → 置该 gen `DELETED`；若临时/代文件存在 → 插 `cleanup_task`。异常退出时由 `sweepWriting` 兜底（§7） |
**T2 成功，T3 CAS 失败** | 代文件已在 genPath，但 `WRITING`、无 refs | T3 事务内 CAS 失败 → **ROLLBACK**（不提交 commitGeneration）；随后 `abortUpload`（同上）。gen 路径永不被复用 → **不会破坏任何其他代** |
**T2 成功，进程崩溃** | 遗留 `WRITING` + 代文件 + 可能 tmp | `sweepWriting`：按 hash 判定 → 无 refs 且 hash 匹配 → 置 `DELETING` + 插 task → worker 回收；**绝不 promote 成 ACTIVE**（因为业务未提交） |
**Reservation 租约过期** | 旧进程失去发布权 | ①`commitGeneration` 的 `reserve_token=:tok` 条件使其 `changes===0` → `LOST_OWNERSHIP`；②接管者用新 token；③旧进程即便已 rename 成功，写到的也是**旧 gen 路径**，与新代路径不同 |
**Reconcile 已清理旧 gen，旧写入者恢复** | 旧写入者不得重新发布 | 其 `WRITING` 行已被置 `DELETING/DELETED`；`commitGeneration` 要求 `state='WRITING' AND token=:tok` → `changes===0` → 拒绝；若旧进程强行 rename，落点是 `.g<oldGen>`，**sweep 再回收** |
**多调用者并发提交** | 仅 token 持有者成功 | `commitGeneration` 三重条件 + `changes===1`；败者 `LOST_OWNERSHIP` |

### 4.3 物理文件发布 Fencing（**明确区分三件事**）

审查要求：不得仅凭 DB token 校验就宣称文件系统发布已 Fencing。**正面回应**：

| 正确性问题 | 保证方式 | 是否绝对 |
|---|---|---|
| **A. 数据库状态安全** | `commitGeneration` 三重条件 + `changes===1`；败者无法置 ACTIVE、无法插 refs | **绝对**（单语句 + IMMEDIATE 事务） |
| **B. 物理文件安全（不破坏新代）** | **代路径不可复用**：旧写入者的落点 `genRefFor(ref, gOld)` 与 `gNew` 不同（`MAX(gen)+1` 单调 + `DELETED` 不复用）。因此旧进程"迟到 rename"只能落到**自己的旧代路径**，**物理上不可能覆盖新代文件** | **绝对**（命名隔离 + 单调 gen，与进程时序无关） |
| **C. 孤儿文件最终可回收** | ①唯一临时路径 `abs.u-<token>.tmp`（token 唯一 → 不互相覆盖）；②`sweepWriting` 扫 `WRITING` 超时行 → 置 `DELETING`+task；③`sweepOrphanFiles` 扫 `*.u-*.tmp` 与无对应 `WRITING/ACTIVE/DELETING` 对象的 `.gN` 文件 → 入 cleanup 队列 | **最终一致**（非即时，但保证可发现可回收） |

**结论**：物理发布**不依赖**"rename 前再查 token"（承认那不足）。安全性来自 **gen 命名不相交**（B 绝对）；C 由 sweep 保证最终回收。若某进程在任何时刻 rename 到 `gOld`，它**始终**只是复活/更新一个已死代的文件，读者永不会通过 refs 指向它。

### 4.4 关键澄清（审查第 4.2 条要求）

> 「即使无法从文件系统层面绝对阻止旧进程创建已经失效的旧 Generation 文件，
> 也必须证明它不能破坏新 Generation，并确保旧 Generation 的迟到文件能够被发现和回收。」

- **不能破坏新代**：§4.3-B（gen 路径不相交，单调递增）→ **已证明**。
- **可被发现回收**：§4.3-C（`sweepWriting` + `sweepOrphanFiles`，均幂等）→ **已设计**。
- **不宣称**：文件系统层无绝对发布栅栏；仅**代路径隔离**提供物理安全。此为诚实边界。

---

## 5.【P0-A-24】Cleanup Task 与 Blob Object 双重 Token Fencing

### 5.1 v2.1 缺陷

`UPDATE blob_objects SET state='DELETED' WHERE (owner,ref,gen) AND state='DELETING'`
→ 只校验对象自身状态，**未证明调用者仍持有该 task 的 claim_token** → 过期 worker 可推进对象状态。

### 5.2 修订：对象更新必须 `EXISTS` 关联 task 所有权

**同一事务内、两步、均 `changes===1`：**

```sql
BEGIN IMMEDIATE;

-- ① 对象 → DELETED：必须证明"我仍持有该 seq 的 claim"
UPDATE blob_objects
   SET state='DELETED', deleted_at=datetime('now')
 WHERE owner_key=:ok AND blob_ref=:ref AND gen=:g
   AND state='DELETING'
   AND EXISTS (
     SELECT 1 FROM blob_cleanup_tasks t
      WHERE t.seq=:seq AND t.owner_key=:ok AND t.blob_ref=:ref AND t.gen=:g
        AND t.status='claimed' AND t.claim_token=:tok
   );
-- changes 必须 === 1，否则 ROLLBACK 并判 LOST_OWNERSHIP（不得报告成功）

-- ② Task → done（同样带全部条件）
UPDATE blob_cleanup_tasks
   SET status='done', updated_at=datetime('now')
 WHERE seq=:seq AND owner_key=:ok AND blob_ref=:ref AND gen=:g
   AND status='claimed' AND claim_token=:tok;
-- changes 必须 === 1

COMMIT;
```

### 5.3 事务边界与三态分离

```
T4 (事务外)  unlink(genRefFor(ref, gen))  → 'removed' | 'absent' | throw
T5 (事务内)  ①对象→DELETED (EXISTS 校验, changes===1)
             ②task→done    (changes===1)
             任一 changes!==1 → ROLLBACK（对象回 DELETING，task 回 claimed）
```

`RunCleanupResult`（**三态独立报告**）：

```ts
{
  claimed:   number,                    // 本次领取数
  filesDeleted: number,                 // 物理 unlink 成功（含 absent 幂等）
  objectsUpdated: number,               // changes===1 的对象更新数
  tasksUpdated: number,                 // changes===1 的任务完成数
  lostOwnership: number,                // EXISTS 校验失败（被接管）
  failed: { seq, ref, gen, stage: 'unlink'|'object'|'task', error }[]
}
```
> 严禁把 `filesDeleted>0` 当作 `tasksUpdated>0`。审查 §三 要求已落实。

### 5.4 失效 worker 的最强约束

即使过期 worker **已完成** unlink（文件已消失），它仍无法推进任一状态（两项 `changes===0`）；
新 worker 接手后 `unlink` 得 `absent`（幂等）并正常推进。**对象状态与 task 状态永远由 token 持有者推进。**

---

## 6.【P0-A-26】Migration 006 与 Runner 集成

### 6.1 事务归属（修订 v2.1 的嵌套事务缺陷）

`src/storage/migrate.ts` 实测：
```ts
runMigrations(): db.exec('BEGIN'); try{ m.up(db) ... COMMIT } catch { ROLLBACK }
rollbackTo():    db.exec('BEGIN'); try{ m.down(db) ... COMMIT } catch { ROLLBACK }
```
→ Runner **已持事务**；`BEGIN IMMEDIATE` 嵌套实测报错 `cannot start a transaction within a transaction`。

**因此 006 的 `up`/`down` 必须是「函数形态、不开事务、不 COMMIT/ROLLBACK」**：

```ts
export const migration: Migration = {
  version: 6,
  name: 'blob-generation',
  up(db: Db) { /* 仅 db.exec / db.prepare().run()，异常直接 throw 交给 Runner 回滚 */ },
  down(db: Db) { /* 同上；先校验，抛 Error 即 Runner 回滚，数据与结构不变 */ },
};
```

### 6.2 Up（不省略任何语句）

```ts
up(db) {
  // ── 前置校验（异常 → throw Error，由 Runner ROLLBACK） ──
  // C1: 逻辑引用不得已带 .gN 后缀
  const badRef = db.prepare(
    `SELECT owner_key, blob_ref FROM blob_objects
      WHERE blob_ref GLOB '*.g[0-9]*' LIMIT 5`
  ).all();
  if (badRef.length) throw new Error(`MIGRATION_ABORTED: 006 前置校验失败——blob_ref 已含世代后缀：${JSON.stringify(badRef)}`);
  // C2: state 不得含未知值（无法降级解释）
  const badState = db.prepare(
    `SELECT DISTINCT state FROM blob_objects
      WHERE state NOT IN ('ACTIVE','DELETING','DELETED')`
  ).all();
  if (badState.length) throw new Error(`MIGRATION_ABORTED: 006 前置校验失败——未知 state：${JSON.stringify(badState)}`);

  // ── ① blob_objects：rebuild（主键 + CHECK + 新列 + 新索引） ──
  db.exec(`
    CREATE TABLE blob_objects_v6 (
      owner_key     TEXT NOT NULL,
      blob_ref      TEXT NOT NULL,
      gen           INTEGER NOT NULL DEFAULT 0,
      kind          TEXT NOT NULL CHECK (kind IN ('main','archive')),
      state         TEXT NOT NULL CHECK (state IN ('WRITING','ACTIVE','DELETING','DELETED')),
      content_hash  TEXT NOT NULL,
      size_bytes    INTEGER,
      reserve_token TEXT,
      reserve_at    TEXT,
      created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
      deleted_at    TEXT,
      PRIMARY KEY (owner_key, blob_ref, gen)
    );
    INSERT INTO blob_objects_v6(owner_key,blob_ref,gen,kind,state,content_hash,size_bytes,created_at,deleted_at)
      SELECT owner_key,blob_ref,0,kind,state,content_hash,size_bytes,created_at,deleted_at FROM blob_objects;
    DROP TABLE blob_objects;
    ALTER TABLE blob_objects_v6 RENAME TO blob_objects;
    CREATE UNIQUE INDEX ux_blob_current ON blob_objects(owner_key, blob_ref)
      WHERE state IN ('ACTIVE','WRITING');
    CREATE INDEX idx_blob_objects_state ON blob_objects(state) WHERE state <> 'ACTIVE';
  `);

  // ── ② blob_refs：仅 ADD COLUMN（UNIQUE 不变；seq 天然保留） ──
  db.exec(`ALTER TABLE blob_refs ADD COLUMN gen INTEGER NOT NULL DEFAULT 0;`);
  db.exec(`CREATE INDEX idx_blob_refs_gen ON blob_refs(owner_key, blob_ref, gen, kind);`);

  // ── ③ blob_cleanup_tasks：ADD COLUMN + 换 partial unique 索引（seq 保留） ──
  db.exec(`ALTER TABLE blob_cleanup_tasks ADD COLUMN gen INTEGER NOT NULL DEFAULT 0;`);
  db.exec(`DROP INDEX IF EXISTS idx_cleanup_active;`);
  db.exec(`CREATE UNIQUE INDEX idx_cleanup_active
             ON blob_cleanup_tasks(owner_key, blob_ref, gen)
           WHERE status IN ('pending','claimed','failed');`);
}
```

`RunCleanupResult` 与 `preflight` 需读 `gen` 列 → 006 之后 `migrate.ts` 的 `preflight` 查询同步加列（编码阶段改动，见 §9）。

### 6.3 Down（**拒绝优先 + 完整重建语句**）

```ts
down(db) {
  // ── 拒绝条件 R1–R5（任一成立 → throw，Runner ROLLBACK，**数据与结构不变**） ──
  const n1 = db.prepare(`SELECT COUNT(*) c FROM blob_objects WHERE gen > 0`).get().c;
  const n2 = db.prepare(`SELECT COUNT(*) c FROM blob_refs WHERE gen > 0`).get().c;
  const n3 = db.prepare(`SELECT COUNT(*) c FROM blob_cleanup_tasks WHERE gen > 0`).get().c;
  const n4 = db.prepare(`SELECT COUNT(*) c FROM blob_objects WHERE state='WRITING'`).get().c;
  const n5 = db.prepare(`SELECT COUNT(*) c FROM blob_objects WHERE reserve_token IS NOT NULL`).get().c;
  if (n1||n2||n3||n4||n5) throw new Error(
    `MIGRATION_ABORTED: 006 回滚被拒绝——gen>0(blob_objects=${n1},blob_refs=${n2},tasks=${n3})，` +
    `WRITING=${n4}，reserve_token=${n5}。旧 schema 无法表达世代；强制回滚会把 .gN 文件误解释为 canonical 路径导致不可读。` +
    `请先完成全部世代清理或使用 006 之前的备份。`);

  // ── ① blob_cleanup_tasks：DROP COLUMN + 恢复 005 索引（seq/AUTOINCREMENT 保留） ──
  db.exec(`DROP INDEX IF EXISTS idx_cleanup_active;`);
  db.exec(`ALTER TABLE blob_cleanup_tasks DROP COLUMN gen;`);
  db.exec(`CREATE UNIQUE INDEX idx_cleanup_active
             ON blob_cleanup_tasks(owner_key, blob_ref)
           WHERE status IN ('pending','claimed','failed');`);

  // ── ② blob_refs：DROP COLUMN + 删除 006 索引 ──
  db.exec(`DROP INDEX IF EXISTS idx_blob_refs_gen;`);
  db.exec(`ALTER TABLE blob_refs DROP COLUMN gen;`);

  // ── ③ blob_objects：rebuild 回 005 定义（完整、无省略） ──
  db.exec(`
    CREATE TABLE blob_objects_v5 (
      owner_key    TEXT NOT NULL,
      blob_ref     TEXT NOT NULL,
      kind         TEXT NOT NULL CHECK (kind IN ('main','archive')),
      state        TEXT NOT NULL CHECK (state IN ('ACTIVE','DELETING','DELETED')),
      content_hash TEXT NOT NULL,
      size_bytes   INTEGER,
      created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
      deleted_at   TEXT,
      PRIMARY KEY (owner_key, blob_ref)
    );
    INSERT INTO blob_objects_v5(owner_key,blob_ref,kind,state,content_hash,size_bytes,created_at,deleted_at)
      SELECT owner_key,blob_ref,kind,state,content_hash,size_bytes,created_at,deleted_at
        FROM blob_objects;                          -- 此时 gen 全为 0（R1 已拒绝）
    DROP TABLE blob_objects;
    ALTER TABLE blob_objects_v5 RENAME TO blob_objects;
    CREATE INDEX idx_blob_objects_state ON blob_objects(state) WHERE state <> 'ACTIVE';
  `);
}
```

> `blob_refs` / `blob_cleanup_tasks` 用 **DROP COLUMN**（实测 SQLite 3.51.3 支持，`seq` 连续、AUTOINCREMENT 保留），
> `blob_objects` 用 rebuild（主键与 CHECK 必须改）。

### 6.4 Runner 注册与执行顺序

| 项 | 值 |
|---|---|
| 注册 | `MIGRATIONS` 末尾追加 `m006`（`import { migration as m006 } from './migrations/006_blob_gen.ts';`） |
| `runMigrations` | 按 `version` 升序，006 在 005 之后、同一事务内 |
| `rollbackTo(target)` | 逆序；`target < 6` 时**先**执行 `preflight` 检查 005 的 `cleanupTasksIncomplete`（既有），再执行 006.down（其自身再校验 R1–R5）→ **两层拒绝** |
| 顺序保证 | 006.down 若 throw → Runner `ROLLBACK` → `schema_migrations` 不删 006 行 → 系统仍处 006 |

### 6.5 两项检查必须区分（审查明确要求）

| 检查 | 范围 | 006 能否证明 |
|---|---|---|
**检查 A：逻辑引用 `.gN` 后缀** | 仅数据库 `blob_ref` 字符串 | ✅ **能**（§6.2 C1，纯 SQL） |
**检查 B：文件系统实际存在 `.gN` 文件** | Blob Root 磁盘 | ❌ **不能**（006 是 DB 迁移，不扫盘） |

**检查 B 归属**：由**独立的维护期扫描**（`sweepOrphanFiles`，见 §7）在 **006 已应用之后**运行，其前置：
- 路径：`<blobRoot>/workspaces/**`（递归）
- 权限：进程需读权限；不足 → 记录 `SCAN_DENIED` 并**不阻塞迁移**
- 目录缺失：视为 `NO_BLOB_ROOT`（跳过，不报错）
- 符号链接：`lstat` 判定，**不跟随**（与 `secureResolve` 一致）；发现即列入报告
- 扫描失败：记录并告警，**不**使迁移失败（迁移只对 DB 负责）

> 结论：006 **不承诺**证明"文件系统无 `.gN` 残留"；这是 sweep 的职责，二者不可混同。

---

## 7. 崩溃恢复：`sweepWriting` / `sweepOrphanFiles`

```sql
-- sweepWriting（reconcile 前置，事务内逐行）
SELECT owner_key, blob_ref, gen, content_hash, reserve_at
  FROM blob_objects
 WHERE state='WRITING' AND reserve_at < datetime('now','-10 minutes');
```
逐行（每行一个独立事务）：

| 磁盘事实 | refs | 动作 |
|---|---|---|
| 代文件存在 且 hash 匹配 | 0 | `UPDATE state='DELETING' WHERE …gen=:g AND state='WRITING' AND reserve_token=:tok`（changes===1）+ `INSERT cleanup_task(gen)` |
| 代文件存在 且 hash 匹配 | >0 | `UPDATE state='ACTIVE'`（**仅**在 refs 存在时，说明业务已提交但状态未推进） |
| 代文件不存在 | 任意 | `UPDATE state='DELETED'`（changes===1），不建 task |
| 代文件存在 hash **不匹配** | 任意 | **不 promote**；置 `DELETING` + task（回收损坏文件） |

```sql
-- sweepOrphanFiles（维护期；非迁移）
-- ① 残留临时文件
-- 文件系统枚举 *.u-<token>.tmp → 无对应 WRITING(reserve_token=token) → 入 cleanup 队列
-- ② 无对象的 .gN 文件（文件存在但 blob_objects 无 (ok,ref,gen) 行）→ 入 cleanup 队列
```

---

## 8.【P0-A-25】两套独立并发测试

### 8.1 测试 A · Generation 物理隔离（不得替代测试 B）

```
T0  node m1/r1 → 标准上传：beginUpload(main) → writeUpload(gen0) → commitUpload{r1}
      → blob_refs(main,r1,gen=0)；blob_objects(gen0)=ACTIVE
T1  planPurge(m1)：删 r1 的 refs(gen=0)；claimForDeletion(gen=0)→DELETING；task(seq,gen=0,claimed,tokenA)
      （不跑 phase2）
T2  runCleanup(dbA, gatedBlobs{worker:'A'})  ← **真实调用**
      领取 task（真实 claim → tokenA 覆盖）
      genRefFor(main,0) → P0
      gatedBlobs.unlink(P0) → **gateEntered() 后 await gate**   ← A 停在【原异步栈内】
T3  await gateEntered（断言已触发；**非 sleep**）
T4  UPDATE task SET claimed_at=datetime('now','-10 minutes')        -- A 租约失效
    runCleanup(dbB, realBlobs{worker:'B'})                            -- 独立连接接管
      → tokenB；unlink(P0)→removed；T5 事务：对象 gen0→DELETED(EXISTS校验) + task→done(tokenB)
T5  **新代走真实协议**：beginUpload(main, HASH) → gen=1,WRITING（因现存 gen0=DELETED）
    writeUpload(gen1) → P1 = main.g1
    commitUpload({nodeId:'m2',revisionId:'r2'}) → ACTIVE + refs(r2,gen=1)
T6  断言：P1 存在、内容==CONTENT、objects(gen1)=ACTIVE、refs(r2,gen=1) 存在
T7  **resolve(gate)** ← 恢复原栈；A 的 `gatedBlobs.unlink(P0)` 返回 absent（P0 已被 B 删）
T8  A 继续：对象更新 `WHERE …gen=0 AND state='DELETING' AND EXISTS(task token=tokenA)` → EXISTS 失败 → **changes===0**
          task 更新 `WHERE seq AND claim_token=tokenA` → **changes===0**
T9  断言：P1 仍在、内容正确；objects(gen1)=ACTIVE；refs(r2,gen1) 在；
          task 仍 `done` 且 `claim_token='tokenB'`（未被 A 覆盖）；objects(gen0)=DELETED
T10 reconcile×2 → P1 不被删、gen1 仍 ACTIVE、refs 不变（幂等）
```

### 8.2 测试 B · Worker Token Fencing（**不得与 A 合并**）

```
B0  node m1/r1 → upload(main,gen0) → commit → ACTIVE
B1  planPurge → task(seq,gen0) claimed by tokenA（不跑 phase2）
B2  runCleanup(dbA, gatedBlobs)  → claim(tokenA) → unlink(P0) 完成 → **gate（在对象更新前）**
      ▲ 此时对象仍 DELETING、task 仍 claimed(tokenA)
B3  UPDATE task claimed_at=-10min；runCleanup(dbB) → 接管 tokenB
      B 的 unlink(P0) → absent（已删，幂等）
      B **暂停在对象更新之前**（第二个 gate）
B4  **恢复 A**：A 执行对象更新（EXISTS token=tokenA）→ **changes===0**；task 更新 → **changes===0**
B5  断言：objects(gen0) 仍 `DELETING`；task 仍 `claimed` 且 `tokenB`（A 未覆盖）
B6  恢复 B：B 执行 T5 事务 → objects→DELETED（changes===1）+ task→done（changes===1）
B7  断言：objects=DELETED、task=done(tokenB)、filesDeleted=objectsUpdated=tasksUpdated 计数一致
```

> **关键差异**：A 测「新代文件不被旧 worker 删除/覆盖」（物理隔离）；
> B 测「过期 token 无法推进任何状态」（数据库 fencing）。二者**互为补充，不互相替代**。

### 8.3 追加故障注入（审查要求）

| 编号 | 场景 | 前置 | 期望 |
|---|---|---|---|
| F-1 | Reservation 租约过期 | WRITING(tokenA,reserve_at=-11min) | B 接管得 tokenB；A 的 commit → `LOST_OWNERSHIP` |
| F-2 | 旧写入者恢复（迟到发布） | A 被接管后仍 rename(tmp→genPath_old) | 落点为旧代；新代文件**不受影响**；sweep 回收旧代 |
| F-3 | 新代已提交后旧写入者提交 | 同上 + gen1 ACTIVE | A `commitGeneration` → `changes===0`；refs 不被重复插 |
| F-4 | Reconcile 与旧写入者并发 | sweep 与 A 的 commit 同时 | 二者串行化；A 得 `LOST_OWNERSHIP`；sweep 收敛 |
| F-5 | 同一 Reservation 多次提交 | 同 token 连提 2 次 | 第2次 `IDEMPOTENT_REPLAY`；refs 仍 1 条 |
| F-6 | 多 Worker 同时接管 | 5 连接并发 | 至多 1 个 `tasksUpdated===1` |
| F-7 | 文件删除成功、DB 提交失败 | unlink 成功 + 事务抛错 | `filesDeleted=1, objectsUpdated=0, tasksUpdated=0` **分开报告**；task 留 claimed → reconcile 重试 `absent` 幂等 |
| F-8 | DB 提交成功前崩溃 | 事务内 dt crash | 状态全回滚；对象仍 DELETING；reconcile 可继续 |
| F-9 | 历史 revision 不串代 | r1→gen0、r2→gen1 | 读 r1 得 gen0 路径，**不会**读到 gen1 内容 |
| F-10 | 共享引用保护（P0-B2 回归） | 两 revision 同 gen | purge 其一 → `HAS_REFS` → 无 task、文件保留 |
| F-11 | ACTIVE 文件损坏 | ACTIVE 行但文件缺失 | 读 → `ARCHIVE_MISSING`；`BREAK_ACTIVE` 置 DELETING+task，**不原地覆盖** |

---

## 9. D-1 / D-2 正式决策（含 v2.1 矛盾消解）

### 9.1 D-1：per-generation 主键 —— **保留批准，并解除矛盾**

| 问题 | 决策 |
|---|---|
| 是否允许不同 Generation 同时存在 | **允许**（实测：`DELETING(gen0)` + `ACTIVE(gen1)` 可共存） |
| 是否允许旧代未清理完就开始新代写入 | **允许**（这正是 per-gen 主键的存在理由） |
| 如何保证隔离 | 四元组 `(owner_key,blob_ref,gen,kind)` 贯穿 refs / objects / tasks / 物理路径 |
| v2.1「DELETING → BLOB_BUSY」矛盾 | **撤销**：DELETING 不阻止新代（只阻止**同一 gen** 的写入）。v2.1 §2.4 表中 `DELETING→BLOB_BUSY` 行改为「若唯一在世行为 DELETING → 分配 `MAX(gen)+1`」 |

**性能/可用性代价**：旧代 DELETING 期间同一 logicalRef 会短期存在两代物理文件（磁盘占用 +1 份，直至 worker 清理）；换取「purge 不阻塞新写入」。若改为禁止共存，则 purge 期间写入必须返回 `BLOB_BUSY`，可用性下降且 per-gen 主键失去意义。

### 9.2 D-2：不加 `nodes.*_gen` 列 —— **保留批准**

- `lifecycle-cas.ts` 的 CAS 必须**经 `blob_refs.gen` 关联**，不得依赖不存在的 `nodes.minimized_blob_gen`：

```sql
-- Minimize 最终 CAS（示意）：把"该 revision 的 archive gen"作为条件之一
UPDATE nodes
   SET content_state='MINIMIZED', stub_summary=COALESCE(stub_summary,:sum),
       minimized_blob_ref=:archiveRef, minimized_blob_hash=:archiveHash
 WHERE revision_id=:rid AND version_state='CURRENT' AND content_state='FULL'
   AND EXISTS (SELECT 1 FROM blob_refs r
                WHERE r.revision_id=:rid AND r.kind='archive'
                  AND r.owner_key=:ok AND r.blob_ref=:archiveRef AND r.gen=:gA
                  AND r.gen IS NOT NULL);
```
- Revive 同理，用 `kind='main'` 的 `gen` 作条件。
- **代价**：minimize/revive 的 CAS 每次多一次 `EXISTS` 子查询（同事务内，O(1) 索引查找）。

### 9.3 `planPurge` / 计数 / 认领的维度整改（审查第四节明确要求）

| 函数 | v2.1 现状（错） | v2.2（对） |
|---|---|---|
| `planPurge` 候选去重 | `Map<blob_ref, kind>` | **`Map<`${blob_ref}#${gen}`, {ref, gen, kind}>`** |
| `refCountFor` | `WHERE owner_key, blob_ref` | **`WHERE owner_key, blob_ref, gen`** |
| `claimForDeletion` | `WHERE owner_key, blob_ref` | **`WHERE owner_key, blob_ref, gen AND state='ACTIVE' AND NOT EXISTS(refs same gen)`** |
| `runCleanup` 删除目标 | `genRefFor(ref, 0)` 隐含 | **`genRefFor(task.blob_ref, task.gen)`** |
| `planPurge` 删 refs | `WHERE node_id, revision_id` | 同上 + **`k 与 gen` 一并定位**（防同 revision 多 gen 误删） |

---

## 10. 逐函数改造清单（编码施工图）

| 文件 | 函数 | 改动要点 |
|---|---|---|
| **新增** `migrations/006_blob_gen.ts` | `up` / `down` | §6.2 / §6.3（函数形态，自不开事务） |
| `migrate.ts` | `MIGRATIONS` | 追加 `m006` |
| `migrate.ts` | `preflight()` | 查询加 `gen` 列（`blob_cleanup_tasks` / `blob_objects`） |
| `blob-store.ts` | 新增 `genRefFor(logicalRef, gen)` | §1.2；`gen` 校验（safe integer ≥0，否则 `BlobPathError`） |
| `blob-store.ts` | 新增 `tmpPathFor(logicalRef, gen, token)` | `abs.u-<token>.tmp`（唯一临时路径） |
| `blob-store.ts` | 新增 `publishTmp(tmpAbs, genAbs)` | rename；已存在同内容 → `IDEMPOTENT_REPLAY` |
| `blob-lifecycle.ts` | 新增 `reserveGeneration(db, args)` | §2.3（须在 IMMEDIATE 事务内） |
| `blob-lifecycle.ts` | 新增 `commitGeneration(db, args)` | §2.5 三重条件 |
| `blob-lifecycle.ts` | 新增 `abortReservation(db, args)` | 清 token，置 DELETED / 入 task |
| `blob-lifecycle.ts` | 新增 `sweepWriting(db, blobs, opts)` | §7 |
| `blob-lifecycle.ts` | 新增 `sweepOrphanFiles(...)` | §7 ②（维护期，非迁移） |
| `blob-lifecycle.ts` | `registerBlobRef` | 改为「完成绑定」：必须带 `gen`；行须 `WRITING`(同 token) 或 `ACTIVE`；`DELETING`→`BLOB_BUSY` |
| `blob-lifecycle.ts` | `claimForDeletion` | 加 `gen`；`NOT EXISTS(refs WHERE …gen)` |
| `blob-lifecycle.ts` | `planPurge` | 候选去重/删refs/认领全部四元组 |
| `blob-lifecycle.ts` | `runCleanup` | §5.2 双重 EXISTS；三态结果 |
| `blob-lifecycle.ts` | `reconcileBlobs` | 前置 `sweepWriting` |
| `blob-lifecycle.ts` | `refCountFor(db, ok, ref, gen)` | 新增 gen 参数（**必填**） |
| `sqlite-provider.ts` | `putWithRevision` | 预留由 `beginUpload` 先行完成；事务内 `commitGeneration` + `INSERT blob_refs` + `insertNode`（不再内部写文件） |
| `sqlite-provider.ts` | `minimize` | 归档：`beginUpload(archive)` → `writeUpload` → 事务内 `commitGeneration` + CAS（带 `EXISTS(gen)`） |
| `sqlite-provider.ts` | `revive` | 主区：同上（`kind='main'`） |
| `sqlite-provider.ts` | `get` / `unsafeInternalGet` | 经 `blob_refs.gen` → `blob_objects(ACTIVE)` → `genRefFor` |
| `sqlite-provider.ts` | `purge` | 传 `gen` 给 `planPurge` |
| `sqlite-provider.ts` | `reconcile` | 前置 `sweepWriting`；再 `reconcileBlobs` |
| `maintenance.ts` | 新增 `BlobUploadApi` 五法 + `physicalPathFor` | §3.2 |
| `factory.ts` | `maintenance` facade | 挂 upload 面；`service` **仍只有 5 法** |
| `lifecycle-cas.ts` | `buildMinimizeUpdate` / `buildReviveUpdate` | CAS 加 `EXISTS(blob_refs … gen)`（§9.2） |
| `types.ts` | 新增 `BlobGen` branded；`PurgeCleanupStatus` 增 gen 明细 | — |

---

## 11. 剩余风险与后续

| # | 风险 | 现状 |
|---|---|---|
| R-1 | `RESERVE_LEASE=10min` 未标定 | 设计值；需压测 |
| R-2 | `sweepWriting` 依赖 `datetime('now')`，NTP 回拨可误判 | 未实现 monotonic 备选 |
| R-3 | `sweepOrphanFiles` 需读盘，权限/符号链接/缺失目录策略见 §6.5，**未实现** | 编码阶段实现 |
| R-4 | 旧代 DELETING 期间同 ref 双份物理文件 | 磁盘 +1，换取写入不阻塞（§9.1 明示代价） |
| R-5 | `.gN` 路径长度未压测 | — |
| R-6 | 多进程同时 migrate 无锁 | 既有行为，未改 |
| R-7 | v1 `.del-*` tombstone 保留但不属主链路 | 待 P3 决定删除或 GC |
| R-8 | 文件系统层无绝对发布栅栏 | §4.3 已诚实标注：安全依赖 gen 命名不相交 + sweep 回收 |

---

## 12. 自检（逐条对照 P0-A-21 ~ P0-A-26）

| 编号 | 要求 | 章节 | 闭环 |
|---|---|---|---|
| **21** | gen 分配时点/单调/首次 gen=0/避免重复/partial index 参与仲裁/SQL 兼容/多连接行为/同 hash 并发/不同 hash 异常/四态响应 | §2.1–2.3、§0 实测 | ✅ |
| **21** | 撤销「采纳他人 WRITING + 刷新 token」 | §2.2 | ✅ 撤销；改 `IN_PROGRESS` + 租约超时打包 fencing 接管 |
| **21** | `adopted=true` 且仍 WRITING 时行为 | §2.3（同 token 重入才 adopted；different token 不 adopted） | ✅ |
| **21** | token 创建/校验/替换/失效 | §2.4 | ✅ |
| **21** | `commitGeneration` 校验所有权 + 成功清 token | §2.5 | ✅ |
| **21** | ACTIVE 复用前校验文件+hash；缺失/损坏不覆盖 | §2.6 | ✅（`ACTIVE_BROKEN` + BREAK_ACTIVE 路径） |
| **21** | 状态转换图 / 事务边界 / 可执行 SQL / 并发时序 | §2.3/2.5/2.7 | ✅ |
| **22** | 内容由谁提供/谁发起/谁写/谁持 Handle/谁提交/绑 Revision/节点只存逻辑引用/读取定位 gen/Maintenance 取路径/中断幂等 | §3.3 十问表 + §3.4 幂等表 | ✅ |
| **22** | Handle 数据结构/创建失效/职责/写权/提交条件/幂等/失败回收 | §3.2 + §3.4 | ✅ |
| **22** | 不得只写"由 Provider 负责写文件" | §3.1 事实 + §3.3 Q1/Q3 | ✅ 明确 Provider **不持有内容** |
| **23** | 六项失败场景逐条结果 | §4.2 矩阵 | ✅ |
| **23** | 物理发布 Fencing（唯一临时路径/token 绑定/发布前校验/禁止发布/过期恢复/孤儿识别/幂等回收） | §4.3 + §7 | ✅ |
| **23** | 区分 DB 安全 / 物理安全 / 孤儿可回收 | §4.3 三行表 | ✅ |
| **23** | 不得仅凭 DB token 宣称文件系统 Fencing | §4.3 末行 + §4.4 | ✅ 已显式声明边界 |
| **24** | 对象更新须证明持 task 执行权（EXISTS seq+token+status） | §5.2 ① | ✅ |
| **24** | 对象与 task 同事务、均 changes===1、任一失败不报成功 | §5.2/5.3 | ✅ |
| **24** | 过期 worker 不得覆盖新 worker | §5.4 | ✅ |
| **24** | unlink 在事务外；三步分开报告 | §5.3 + `RunCleanupResult` | ✅ |
| **24** | 真实 SQL 与事务伪代码 | §5.2/5.3 | ✅ |
| **25** | 测试 A（11 步）与测试 B（11 步）分别定义、不得互相替代 | §8.1/8.2 + 关键差异说明 | ✅ |
| **25** | 8 项追加故障注入 | §8.3 F-1..F-11 | ✅ |
| **25** | 真实 Connection + 真实文件系统；Barrier 可包装但不得 mock DB/文件/token 判定 | §8.1 gatedBlobs 仅包装 unlink（真实 unlink 仍执行）；DB 全真 | ✅ |
| **26** | 事务归 Runner；006 不自开事务 | §6.1（实测 `cannot start a transaction within a transaction`） | ✅ |
| **26** | 兼容 SQL / 前置校验抛 Error / 不用 RAISE 假定 | §6.2（`throw new Error`）+ §0 | ✅ |
| **26** | Down 完整可执行、无省略、保 seq/约束/索引、拒绝条件、拒绝时不变 | §6.3 | ✅ |
| **26** | Runner 版本注册与 rollbackTo 顺序 | §6.4 | ✅ |
| **26** | 区分 DB `.gN` 检查 vs 磁盘扫描；扫描策略 | §6.5 | ✅ |
| **D-1** | 是否允许世代共存 / 理由 / 隔离 / 矛盾消解 / 代价 | §9.1 | ✅ |
| **D-2** | 不增 nodes 列；CAS 经 refs.gen；不得依赖不存在字段；Minimize/Revive 明确 gen | §9.2 | ✅ |
| **维度** | planPurge/去重/计数/认领按四元组 | §9.3 | ✅ |

---

**本轮仅提交本设计文件。收到明确实施批准前，不修改 `src/**`、不开发 Migration 006、不进入 P3/P4/P5。**