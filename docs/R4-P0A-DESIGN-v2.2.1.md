# 河图 HeTu · P0-A v2.2.1 定点架构整改

> **基线**：`r4/employee1-continuation` @ `0398598`（v2.2）
> **性质**：定点修订，**不推翻 v2.2**；本轮**零 `src/**` 改动**
> **实证**：Node v24.15.0 / `node:sqlite` → **SQLite 3.51.3**（本文 SQL 已实测）
> **修订标注**：每条以 `【P0-A-3x】` 标注；未标章节沿用 v2.2 有效内容

---

## 0. 本轮定点修订总览

| 编号 | v2.2 的未闭环点 | v2.2.1 结论 |
|---|---|---|
| **P0-A-31** | `ACTIVE` 复用时 `reserveToken=null` 与 `UploadHandle.reserveToken:string` 类型矛盾；Upload 与业务写不在同一事务 | 拆分 **`WritingHandle` / `ReuseHandle`** 两种 Handle；新增 **`uploadedToken` 传递 + `putWithRevision` 接受 handle** 的原子提交接口 |
| **P0-A-32** | `abortUpload` / `sweepOrphanFiles` 与 Cleanup Task 状态机矛盾（对象已 DELETED 却要求 DELETING） | 定义 **三类文件 × 四类收敛** 的完整转移表；**孤儿文件走"先登记对象再走标准流程"**，不另立依赖 DELETING 的路径 |
| **P0-A-33** | 同 gen 接管共享同一物理路径，无严格证明 | **采用方案 A**：接管即分配新 gen，旧 gen 转 DELETING 回收；**撤销** v2.2 "旧进程写旧代" 的表述 |
| **P0-A-34** | `withTx` 正常返回即 COMMIT，`{ok:false}` 不回滚 | 引入内部 **`TransactionAbort`** 异常协议；对外仍返回既有错误类型 |
| **P0-A-35** | `sweepWriting` 用旧快照推进状态，未校验 token | 查询含 `reserve_token`，**写事务内二次校验**；`changes===1` 唯一判据；被接管即放弃 |
| **P0-A-36** | 四元组未统一；preflight 不能兼容 006 前的库 | **`kind` 纳入四元组**（实测可推导但加约束更安全）；preflight **按列存在性自适应**读 `gen` |

---

## 1.【P0-A-31】UploadHandle 两类化 + 与 Provider 原子提交

### 1.1 原问题（精确复述）

```ts
// v2.2 §3.2
export interface UploadHandle { … readonly reserveToken: string; }
// 但 §2.3 ACTIVE 复用分支：return { gen: row.gen, token: null, adopted: true };
```
→ `token: null` 与 `reserveToken: string` **类型矛盾**；且 `putWithRevision()` 不接收 handle，`commitUpload()` 是独立 API → **Upload 与 nodes/blob_refs 写入不在同一事务**。

### 1.2 修订：两种 Handle（判别式联合）

```ts
// src/storage/maintenance.ts（维护面）
export interface BaseHandle {
  readonly ownerKey: string;
  readonly logicalRef: string;
  readonly gen: number;
  readonly kind: 'main' | 'archive';
}

/** ① 新建 / 接管：本调用方持有 WRITING 行，可写文件、可提交 */
export interface WritingHandle extends BaseHandle {
  readonly type: 'writing';
  readonly reserveToken: string;      // 非空；本调用方所有权凭据
  readonly contentHash: string;       // 用于写后校验
  readonly written: boolean;          // writeUpload 成功后置 true
}

/** ② 复用：该 gen 已 ACTIVE（文件已就绪），无需再写；只需新增一条引用 */
export interface ReuseHandle extends BaseHandle {
  readonly type: 'reuse';
  readonly contentHash: string;       // 复用前已 readVerified 校验通过
}

export type UploadHandle = WritingHandle | ReuseHandle;
```

**类型矛盾消除**：`reserveToken` 只存在于 `WritingHandle`，用 `type` 判别式收窄；`ReuseHandle` 无 token。

### 1.3 两种 Handle 的提交行为

| Handle | 允许的操作 | 提交语义 |
|---|---|---|
| `WritingHandle` | `writeUpload` → `putWithRevision(…, handle)` | 事务内 `commitGeneration(gen, token)`（`WRITING→ACTIVE`）+ `INSERT blob_refs` + `insertNode` |
| `ReuseHandle` | **禁止** `writeUpload`（抛 `INVALID_HANDLE`） | 事务内**仅** `INSERT blob_refs`（对象已 ACTIVE，**不**要求再次 WRITING→ACTIVE） |

### 1.4 原子提交接口（真实签名）

```ts
// src/storage/spi.ts —— 业务面新增**重载**，仍只 5 个业务方法（不新增第 6 个凭据面）
export interface StorageProvider {
  // …
  put(node, edges, outbox, auth, cas?): Promise<TxResult>;
  /** 【新增】带 upload handle 的原子写：handle 由服务层经 maintenance 面获取后传入 */
  putWithUpload(
    handle: UploadHandle,
    node: MemoryNode,          // node.content_ref 必须 === handle.logicalRef
    edges: Edge[], outbox: OutboxEntry[], auth: AuthContext, cas?: Cas
  ): Promise<TxResult>;
}
```

**安全边界**：`UploadHandle` 由 `maintenance` 面（受信任服务层）产出，**不来自 Agent/MCP**。`service` 面的 `putWithUpload` 只接受 handle 对象；未持有合法 handle 的调用方无法凭空构造（`ownerKey` 是内部摘要，业务面不可伪造出有效 `reserveToken`）。

### 1.5 谁负责什么（回答 6 问）

| # | 问题 | 答案 |
|---|---|---|
| 1 | 谁持有 UploadHandle | **服务层**在单次业务操作作用域内持有；不跨请求、不缓存、不进日志 |
| 2 | 如何传给业务写入 | 显式实参传给 `putWithUpload(handle, node, …)`；**禁止**隐式全局/Provider 内部字段 |
| 3 | 三者同事务 | `putWithUpload` 内部 `withTx`：`commitGeneration` + `INSERT blob_refs` + `insertNode` **同一事务** |
| 4 | Put 失败如何整体回滚 | 见 §1.6 `TransactionAbort`：任一失败 `throw TransactionAbort` → `withTx` ROLLBACK → 再 `abortUpload` |
| 5 | Minimize/Revive 如何复用 | 同构：拿到 `WritingHandle` → 写文件 → `withTx`{`commitGeneration` + CAS UPDATE}（§1.7） |
| 6 | ACTIVE 复用时如何加引用而不重跑 WRITING→ACTIVE | 用 `ReuseHandle`：`withTx` 内**只** `INSERT blob_refs`（`ON CONFLICT DO NOTHING`），对象保持 ACTIVE |

### 1.6 事务中止协议（`TransactionAbort`）—— 同时解决 P0-A-34

**现状事实**（`sqlite-provider.ts:100-113` 实测）：`withTx` 的 `fn()` 正常返回即 `COMMIT`，只有 `throw` 才 `ROLLBACK`。因此业务回调返回 `{ok:false}` **不会回滚**。

```ts
/** 内部专用：仅用于触发 ROLLBACK，绝不外泄 */
class TransactionAbort extends Error {
  constructor(readonly payload: TxResult) { super('TX_ABORT'); this.name = 'TransactionAbort'; }
}

private async withTx<T>(fn: () => T | Promise<T>): Promise<T> {
  const run = async (): Promise<T> => {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = await fn();
      this.db.exec('COMMIT');      // ← 成功路径仅此一次 COMMIT
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      if (e instanceof TransactionAbort) return e.payload as unknown as T;  // 对外仍是业务错误
      throw e;
    }
  };
  const next = this.writeChain.then(run, run);
  this.writeChain = next.catch(() => undefined);
  return next;
}
```

### 1.7 三处真实调用时序（伪代码，均满足 P0-A-34 的 6 条要求）

#### ① Put

```ts
async putWithUpload(handle, node, edges, outbox, auth, cas?) {
  assertValidAuth(auth); assertCaps(...); assertOwnerMatch(...);
  assert(node.content_ref === handle.logicalRef, 'HANDLE_MISMATCH');

  try {
    const r = await this.withTx<TxResult>(() => {
      // ① Generation 完成（仅 WritingHandle；ReuseHandle 跳过）
      if (handle.type === 'writing') {
        const ch = commitGeneration(this.db, { ownerKey: handle.ownerKey, blobRef: handle.logicalRef,
                                                gen: handle.gen, token: handle.reserveToken });
        if (Number(ch.changes) !== 1) throw new TransactionAbort({ ok:false, error:'STATE_CONFLICT' });
      }
      // ② 引用登记（两种 handle 都要；幂等）
      const reg = registerBlobRef(this.db, { ownerKey: handle.ownerKey, blobRef: handle.logicalRef,
                                              nodeId: node.node_id, revisionId: node.revision_id,
                                              kind: handle.kind, contentHash: handle.contentHash,
                                              gen: handle.gen });
      if (!reg.ok) throw new TransactionAbort({ ok:false, error:'BLOB_BUSY' });
      // ③ 业务写（CAS 或新增）
      if (cas) {
        const tail = …;
        if (!tail || tail.revision_id !== cas.expectedRevision)
          throw new TransactionAbort({ ok:false, error:'CAS_CONFLICT', currentRevision: … });
        this.insertNode({...node, version_state:'SUPERSEDED'});
        this.db.prepare(`UPDATE nodes SET version_state='SUPERSEDED', superseded_by_revision=? WHERE revision_id=?`)
             .run(node.revision_id, tail.revision_id);
        this.db.prepare(`UPDATE nodes SET version_state='CURRENT' WHERE revision_id=?`).run(node.revision_id);
      } else this.insertNode(node);
      for (const e of edges) this.insertEdge(e, a);
      for (const o of outbox) this.insertOutbox(o, …);
      return { ok:true, revision_id: node.revision_id };
    });
    // ④ 回滚之后才做文件补偿（事务已结束）
    if (!r.ok && handle.type === 'writing') await this.abortUploadAfterRollback(handle);
    return r;
  } catch (e) {
    if (handle.type === 'writing') await this.abortUploadAfterRollback(handle);  // 异常同样补偿
    return this.asTxError(e);
  }
}
```

> 要点：`TransactionAbort` **只用于内部触发 ROLLBACK**；对外返回仍是 `{ok:false,error:'CAS_CONFLICT'}` 等既有类型 —— 不泄露 `TX_ABORT`（要求 5）。

#### ② Minimize

```ts
async minimize(nodeId, auth, cas) — 归档走 WritingHandle：
  h = await beginUpload(ownerId,'archive',contentHash)         // 事务外（T1）
  await writeUpload(h, original)                               // 事务外（T2）
  r = await withTx(() => {
        const ch = commitGeneration(db,{….token:h.reserveToken});
        if (changes!==1) throw new TransactionAbort({ok:false,error:'STATE_CONFLICT'});
        const spec = buildMinimizeUpdate({…});                 // CAS 条件含 EXISTS(blob_refs.gen)
        const u = db.prepare(spec.sql).run(...spec.params);
        if (Number(u.changes)!==1) throw new TransactionAbort({ok:false,error:'STATE_CONFLICT'});
        return {ok:true,revision_id:…};
      }
  if (!r.ok) await abortUpload(h);                             // 回滚后才做文件补偿
```

#### ③ Revive

```ts
async revive(revisionId, auth, cas):
  // ① 读归档 gen（经 blob_refs）→ readVerified
  // ② beginUpload(ownerId,'main',contentHash) → WritingHandle 或 ReuseHandle
  //    若 ACTIVE 且 readVerified 通过 → ReuseHandle（不写文件）
  if (h.type==='writing') await writeUpload(h, content)
  r = await withTx(() => {
        if (h.type==='writing') { commitGeneration(...) → changes!==1 → TransactionAbort }
        registerBlobRef(...gen=h.gen)
        buildReviveUpdate CAS（含 EXISTS(main gen)）→ changes!==1 → TransactionAbort
        return {ok:true,…}
      }
  if (!r.ok && h.type==='writing') await abortUpload(h)
```

**满足 P0-A-34 六条**：①CAS 失败触发回滚（`TransactionAbort`）②Reservation+引用于同一事务全回滚 ③回滚后才 `abortUpload` ④事务开启期间**不执行文件删除**（`abortUpload` 在事务外）⑤对外不泄露 `TX_ABORT` ⑥成功路径仅一次 `COMMIT`。

---

## 2.【P0-A-32】AbortUpload / 临时文件 / 孤儿 Cleanup 的统一状态机

### 2.1 三类文件 × 收敛动作（消除"对象已 DELETED 却要求 DELETING"矛盾）

| # | 文件状态 | DB 事实 | 收敛动作 | 是否建 Cleanup Task |
|---|---|---|---|---|
| 1 | **无物理文件** | `WRITING` 行 | `UPDATE → 'DELETED'`（`WHERE … gen, state='WRITING', reserve_token=:tok`，`changes===1`） | **否** |
| 2 | **正式文件存在** | `WRITING` 行 + 无 refs | `UPDATE → 'DELETING'`（同上条件）**+** `INSERT cleanup_task(gen, 'pending')` | 是 |
| 3 | **正式文件存在** | `WRITING` 行 + **有 refs** | `UPDATE → 'ACTIVE'`（说明业务已提交但状态未推进，仅此情形允许 promote） | 否 |
| 4 | **临时文件存在**（`.u-<token>.tmp`） | 任意 | **删除临时文件**（事务外，`unlink` 幂等）；DB 按 #1/#2 处理 | 视 DB 分支 |
| 5 | **无 DB 对象的 `.gN` 孤儿文件** | 无行 | **先登记对象行**（`INSERT blob_objects(…,gen, state='DELETING', content_hash=<实测 sha256>)`）**再** `INSERT cleanup_task` | 是 |
| 6 | 正式文件 hash **不匹配** | `WRITING`/`ACTIVE` | 置 `DELETING` + task（回收损坏文件）；**不 promote** | 是 |

> **矛盾消除**：v2.2 的 `sweepOrphanFiles` 直接借标准 Cleanup（其对象更新要求 `state='DELETING'`）—— 但孤儿文件**没有对象行**，必然矛盾。
> v2.2.1 规定：**孤儿必须先由 sweeper 登记一条 `DELETING` 对象行**（含实测 `content_hash`），此后走**完全相同**的标准 Cleanup 路径（对象 `DELETING` + task `claimed` → unlink → 对象 `DELETED` + task `done`）。
> 即：**Cleanup Task 的物理删除目标（`genRefFor(task.blob_ref, task.gen)`）与其最终状态更新条件（`state='DELETING'`）永远一致**。

### 2.2 `abortUpload`（真实签名与事务边界）

```ts
// 事务外；调用前提：T3 已 ROLLBACK
async abortUpload(h: WritingHandle): Promise<{ action:'cleaned'|'taskCreated' }>
```
```
1) 代文件存在？  readVerified？ → 是(P2) / 否(→ 按 2.1 #2/#6)
2) 事务 A：UPDATE blob_objects SET state='DELETED' WHERE (ok,ref,gen) AND state='WRITING' AND reserve_token=:tok
        changes===1 → 结束（无文件，或临时文件另行清理）
        changes===0 → 已被接管/已收敛 → 放弃（不建 task，不删文件）
3) 若有代文件（事务 A 的 #2 分支）：
   事务 B：UPDATE → 'DELETING'（同条件）changes===1 ＋ INSERT cleanup_task(gen,'pending')
4) 临时文件：unlink(tmpPath)（事务外，幂等）
```
**关键**：`abortUpload` 的每次 DB 变更都带 `reserve_token` 与 `changes===1`；**永不在事务开启期间 unlink**。

### 2.3 `sweepOrphanFiles`（独立回收，先登记后标准流程）

```
① 枚举 <blobRoot>/workspaces/**：匹配 `*.u-*.tmp` 与 `<hex>.g<N>`
② 对每个候选：
   a) 查 blob_objects（ok,ref,gen）是否已有行
      - 有 ACTIVE/WRITING/DELETING → 跳过（属活跃链路，或由 sweepWriting 处理）
      - 有 DELETED → 若文件仍存在，说明旧 worker 迟到发布 → **登记新 task** 指向该 (ref,gen)
      - 无行 → **INSERT blob_objects(state='DELETING', content_hash=实测 sha256, gen=解析值)**
              ＋ INSERT cleanup_task(pending)
   b) 临时文件：库内无对应 `WRITING(reserve_token=token)` → unlink（幂等）；有 → 跳过（活跃写）
③ 全程幂等：重复运行不产生重复 task（`idx_cleanup_active(ok,ref,gen)` 兜底）
```

---

## 3.【P0-A-33】Reservation 接管 —— 采用**方案 A（接管即新 gen）**

### 3.1 撤销 v2.2 的错误表述

> v2.2 §4.3-B 曾称「旧进程落点是旧代、新进程落点新代」—— 但 v2.2 §2.3 的接管是**在同一 `WRITING` 行上替换 token**，新旧写入者**共用同一 gen 路径**。该表述与接管逻辑不符，**本版撤销**。

### 3.2 方案 A 定义

租约超时接管时：

```
旧行 (gen=g0, state='WRITING', token=tokA)
  ↓ 接管事务内
① UPDATE blob_objects SET state='DELETING'
     WHERE (ok,ref,g0) AND state='WRITING' AND reserve_token='tokA'
   （changes===1）
② INSERT cleanup_task(ok, ref, g0, 'pending')          -- 旧代转为待回收
③ 新代：INSERT blob_objects(ok, ref, g1=MAX(gen)+1, state='WRITING', reserve_token='tokB', content_hash=:hash)
   （changes===1）
```

- 旧写入者 A 的**删除/发布目标仍是 `g0`**；`g1` 路径与其不相交 → **物理上不可能覆盖新代**（与进程时序无关）。
- A 的 `commitGeneration` 三重条件（`gen=g0 AND state='WRITING' AND token='tokA'`）此时 `changes===0` → `LOST_OWNERSHIP`；即使它强行 rename，落点是 `g0`，被 sweep/cleanup 回收。
- **不再需要** 方案 B 的「新旧写同路径、内容必一致、rename 覆盖语义」等一串难以严格证明的约束。

### 3.3 为什么可行（与 v2.2 §9.1 决策一致）

v2.2 D-1 已批准「不同 gen 可共存（`DELETING(g0)` + `ACTIVE(g1)` 实测允许）」→ 方案 A 不引入新约束，仅把「同 gen 换 token」改为「换 gen」。

### 3.4 方案 B 不可严格证明的点（记录以支撑选择）

| 需证明项 | 难度 |
|---|---|
| 新旧写入者内容必然一致 | 依赖调用方；跨进程无法强制 |
| 已存在目标文件不得被不同内容覆盖 | 需 rename 前 O_EXCL 语义；Windows 无统一支持 |
| rename 跨平台覆盖语义受约束 | POSIX `rename` 覆盖、Windows `MoveFileEx` 行为不同（`EPERM/EEXIST` 已见） |
| 迟到发布不破坏 ACTIVE | 同路径下**无法**在不换 gen 时证明 |
| 临时文件与正式文件都能回收 | 同 gen 下旧临时/正式文件归属同一逻辑命，难区分 |

→ **采用方案 A**。

---

## 4.【P0-A-35】`sweepWriting` 的 Token Fencing（修订 v2.2 §7）

### 4.1 原问题

v2.2 §7 的查询未取 `reserve_token`，随后直接 `UPDATE … WHERE … reserve_token=:tok`（`tok` 未定义/来自旧快照）→ 可能用过期快照推进被接管后的新 Reservation。

### 4.2 修订：两阶段（读候选 → 每行独立写事务二次校验）

```sql
-- 阶段 1：只读，取候选（**必须包含 reserve_token**）
SELECT owner_key, blob_ref, gen, content_hash, reserve_token, reserve_at
  FROM blob_objects
 WHERE state='WRITING' AND reserve_at < datetime('now','-10 minutes');
```

```ts
// 阶段 2：逐行独立事务，**用行内 token 做条件**（不用任何外部快照值）
for (const c of candidates) {
  db.exec('BEGIN IMMEDIATE');
  try {
    // 二次校验：仍在 WRITING 且 token 未变（否则已被接管 → 放弃）
    const still = db.prepare(
      `SELECT 1 FROM blob_objects
        WHERE owner_key=? AND blob_ref=? AND gen=? AND state='WRITING' AND reserve_token=?`
    ).get(c.owner_key, c.blob_ref, c.gen, c.reserve_token);
    if (!still) { db.exec('ROLLBACK'); continue; }          // 被接管 → 放弃

    const fileOk = await verifyFile(genRefFor(c.blob_ref, c.gen), c.content_hash);   // 真读盘
    const refs = refCountFor(db, c.owner_key, c.blob_ref, c.gen, c.kind);

    if (!fileOk.exists) {
      const u = db.prepare(`UPDATE blob_objects SET state='DELETED'
                             WHERE owner_key=? AND blob_ref=? AND gen=?
                               AND state='WRITING' AND reserve_token=?`)
                   .run(c.owner_key, c.blob_ref, c.gen, c.reserve_token);
      if (Number(u.changes) !== 1) throw new Error('LOST_OWNERSHIP');
    } else if (!fileOk.hashMatch) {
      // 损坏 → DELETING + task
      const u = db.prepare(`UPDATE blob_objects SET state='DELETING'
                             WHERE owner_key=? AND blob_ref=? AND gen=?
                               AND state='WRITING' AND reserve_token=?`)
                   .run(c.owner_key, c.blob_ref, c.gen, c.reserve_token);
      if (Number(u.changes) !== 1) throw new Error('LOST_OWNERSHIP');
      enqueueCleanupTask(db, c.owner_key, c.blob_ref, c.gen, c.kind);
    } else if (refs > 0) {
      // 业务已提交但状态未推进 → promote（**同一 token 条件**）
      const u = db.prepare(`UPDATE blob_objects SET state='ACTIVE', reserve_token=NULL, reserve_at=NULL
                             WHERE owner_key=? AND blob_ref=? AND gen=?
                               AND state='WRITING' AND reserve_token=?`)
                   .run(c.owner_key, c.blob_ref, c.gen, c.reserve_token);
      if (Number(u.changes) !== 1) throw new Error('LOST_OWNERSHIP');
    } else {
      // 文件在、hash 匹配、无引用 → DELETING + task
      const u = db.prepare(`UPDATE blob_objects SET state='DELETING'
                             WHERE owner_key=? AND blob_ref=? AND gen=?
                               AND state='WRITING' AND reserve_token=?`)
                   .run(c.owner_key, c.blob_ref, c.gen, c.reserve_token);
      if (Number(u.changes) !== 1) throw new Error('LOST_OWNERSHIP');
      enqueueCleanupTask(db, c.owner_key, c.blob_ref, c.gen, c.kind);
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); /* 记录 lostOwnership++; 不重试 */ }
}
```

**逐条满足 P0-A-35**：①查询含 `reserve_token` ✅ ②写事务内二次校验 ✅ ③所有状态修改都带原始 token ✅ ④不用旧快照推进（每行重查 + token 条件）✅ ⑤ACTIVE 推进有明确事务条件（`changes===1`）✅ ⑥`changes===1` 唯一判据 ✅ ⑦被接管即放弃 ✅。

### 4.3 新增并发测试（Sweeper × 接管）

```
S0: 造 WRITING(reserve_token=tokS, reserve_at=-11min)，文件存在且 hash 匹配，refs=0
S1: sweeper 读候选（得到 tokS）→ **暂停在写事务之前**（gate）
S2: 另一个调用方 reserveGeneration → 走「租约超时 → 方案 A 接管」
     ① 旧行 g0 → DELETING + task；② 新行 g1 WRITING(token=tokN)
S3: 释放 sweeper：其写事务内二次校验 `state='WRITING' AND token=tokS` → **查无行** → 放弃
S4: 断言：g0 仍 DELETING（未被 sweeper 改成 DELETED/ACTIVE）、g1 仍 WRITING(token=tokN)、task 只有 1 条(g0)
```

---

## 5.【P0-A-36】四元组统一 + Migration preflight 兼容

### 5.1 `kind` 是否可由 Logical Ref 推导

**实测事实**：`mainRefFor` 产出 `workspaces/<ok>/blobs/<2hex>/<hex>`；`archiveRefFor` 产出 `workspaces/<ok>/archive/<2hex>/<hex>` → **`kind` 可由路径段 `blobs` vs `archive` 唯一推导**。

**但**：字符串推导易被未来路径改造/异常引用破坏 → **决策：四元组保留 `kind`**，并在 schema 与代码中双保险：

1. **schema**：`blob_cleanup_tasks UNIQUE(owner_key, blob_ref, gen)` — v2.2 已含 `kind` 列；**唯一键不含 kind**（因 kind 由 ref 决定，加 kind 会造成同 (ok,ref,gen) 可插两条的漏洞）。
2. **代码约束**：`registerBlobRef` / `claimForDeletion` / `planPurge` 入口断言 `kindOf(blobRef) === kind`，不匹配即 `INVALID_REF`（**验证方法**：`blobRef.includes('/archive/') ? 'archive' : 'main'`，或更严格的正则 `^workspaces/[0-9a-f]{32}/(blobs|archive)/[0-9a-f]{2}/[0-9a-f]{64}(\.g\d+)?$`）。
3. **索引**：`idx_blob_refs_gen(owner_key, blob_ref, gen, kind)` 保留 kind 供**查询过滤**（不参与唯一性）。

> 结论：**kind 参与四元组运算与索引，但不参与唯一键**；并加运行时一致性断言。

### 5.2 统一清单（v2.2 §9.3 已列，本版补充依据）

| 项 | 四元组实现 |
|---|---|
| `planPurge` 候选去重 | `Map<key, {ref, gen, kind}>`，`key = \`${ref}#${gen}#${kind}\`` |
| `refCountFor(db, ok, ref, gen)` | `WHERE owner_key AND blob_ref AND gen`（kind 由 ref 断言一致，查询可加 `AND kind=?` 走索引） |
| `claimForDeletion` | `WHERE ok AND ref AND gen AND state='ACTIVE' AND NOT EXISTS(refs 同 gen)` |
| `blob_cleanup_tasks` 唯一约束 | `UNIQUE(owner_key, blob_ref, gen) WHERE status IN ('pending','claimed','failed')` |
| Cleanup 目标定位 | `genRefFor(task.blob_ref, task.gen)` |
| Migration 数据检查 | 见 §5.3（三表都查 + 自适应列） |

### 5.3 preflight 兼容 006 前后（修订 v2.2 的缺陷）

**问题**：v2.2 让 `preflight` 直接读 `gen` 列 → 006 **之前**的库（无 `gen` 列）Dry Run 会报错；R3 的 178 项回归里 `dryRun` 在 005 库上跑 → **必炸**。

**修订（按实际列结构自适应）**：

```ts
function hasColumn(db: Db, table: string, col: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return rows.some(r => r.name === col);
}

/** preflight：一切对 gen 的读取都必须先判列存在 */
const hasGen = {
  objects: hasColumn(db, 'blob_objects', 'gen'),
  refs:    hasColumn(db, 'blob_refs', 'gen'),
  tasks:   hasColumn(db, 'blob_cleanup_tasks', 'gen'),
};
// 006 之前：gen 视为 0（单代库等价）；006 之后：真实列
const genExpr = (t: 'objects'|'refs'|'tasks') => hasGen[t] ? 'gen' : '0 AS gen';

// 清理任务未完成数（不依赖 gen）
cleanupTasksIncomplete = db.prepare(
  `SELECT COUNT(*) c FROM blob_cleanup_tasks WHERE status IN ('pending','claimed','failed')`).get().c;
```

**Migration 006 的历史数据检查（三表都查）**：

```ts
// ① blob_objects
SELECT owner_key, blob_ref FROM blob_objects WHERE blob_ref GLOB '*.g[0-9]*' LIMIT 5
// ② blob_refs（v2.2 遗漏！）
SELECT owner_key, blob_ref FROM blob_refs     WHERE blob_ref GLOB '*.g[0-9]*' LIMIT 5
// ③ blob_cleanup_tasks（v2.2 遗漏！）
SELECT owner_key, blob_ref FROM blob_cleanup_tasks WHERE blob_ref GLOB '*.g[0-9]*' LIMIT 5
```
任一非空 → `MIGRATION_ABORTED` 并列出行（不改数据结构）。

**版本判定**：`appliedVersions(db).has(6)` 或 `hasColumn(db,'blob_objects','gen')`——**两者取或**更稳（兼容"已部分应用"的异常库）。若 `hasColumn` 为真但 `schema_migrations` 无 6 行 → 视为**不一致**，preflight 报告 `SCHEMA_MISMATCH`（不静默）。

---

## 6. 测试补充（对应本轮六项）

| 编号 | 时序要点 | 断言 |
|---|---|---|
**T-31-A** | `WritingHandle` 全流程：begin→write→`putWithUpload` | 三表同事务；成功仅 1 次 COMMIT |
**T-31-B** | `ReuseHandle`：ACTIVE 复用新增修订 | **不**再 WRITING→ACTIVE；refs +1；对象仍 ACTIVE |
**T-31-C** | Put 内 CAS 失败 | `TransactionAbort` → ROLLBACK → 对象/refs/node **全部未变** → 之后 `abortUpload` |
**T-32-A** | abort：无文件 | 对象 → DELETED，**无 task** |
**T-32-B** | abort：有正式文件 | 对象 → DELETING + task（且 worker 能推进：目标=DELETING 条件一致） |
**T-32-C** | 孤儿 `.gN`（无对象行） | sweeper **先登记** DELETING 对象 + task，标准流程可跑通 |
**T-32-D** | 临时 `.u-*.tmp` | 无对应 WRITING → 删除；有 → 保留 |
**T-33** | 租约超时接管 | 旧 g0 → DELETING+task；新 g1 WRITING(tokN)；旧 A `commitGeneration` → `LOST_OWNERSHIP` |
**T-33-B** | 旧 A 迟到 rename 到 g0 | g1 文件/内容/对象/refs **不变** |
**T-34** | 三处 abort 时序 | 回滚后才有文件操作（用 hook 记录"事务内是否发生 unlink"→ 必须为 0） |
**T-35** | sweeper × 接管并发 | 二次校验失败 → 放弃；g0 保持 DELETING、g1 保持 WRITING |
**T-36-A** | 005 库（无 gen 列）dryRun | **不报错**；pending 含 6 |
**T-36-B** | 006 已应用 dryRun | 正常读 gen |
**T-36-C** | 三表 `.gN` 前缀检查 | 任一处命中即 `MIGRATION_ABORTED` |

---

## 7. 对现有代码的具体改动位置（增补 v2.2 §10）

| 文件 | 改动 | 对应 |
|---|---|---|
| `maintenance.ts` | `BaseHandle`/`WritingHandle`/`ReuseHandle`/`UploadHandle`；`BlobUploadApi` 六法 | 31 |
| `spi.ts` | `StorageProvider` 新增 `putWithUpload(handle, …)`（业务方法数仍为 6，**不含**任何 token 面） | 31 |
| `sqlite-provider.ts` | 新增 `private class TransactionAbort`；`withTx` 捕获并回滚转业务结果；`putWithUpload`；`minimize`/`revive` 改用 handle + abort-after-rollback | 31/34 |
| `sqlite-provider.ts` | `get`/`unsafeInternalGet` 经 `blob_refs.gen` | 31 |
| `blob-lifecycle.ts` | `reserveGeneration`（含**方案 A 接管**）、`commitGeneration`、`abortUpload`、`sweepWriting`（§4.2）、`sweepOrphanFiles`（§2.3 先登记）、`registerBlobRef(+gen)`、`claimForDeletion(+gen)`、`planPurge(四元组)`、`refCountFor(+gen)`、`runCleanup(§v2.2 §5 双重 EXISTS)` | 31–36 |
| `blob-store.ts` | `genRefFor(logicalRef, gen)`、`tmpPathFor(logicalRef, gen, token)`、`parseGenRef` | 32/33 |
| `preflight.ts` | `hasColumn` + 自适应 `gen` 表达式（§5.3） | 36 |
| `migrate.ts` | 注册 m006；006 内三表 `.gN` 检查 | 36 |
| `lifecycle-cas.ts` | CAS 加 `EXISTS(blob_refs … gen)` | 31 |
| `types.ts` | `BlobGen` branded；`PurgeCleanupStatus` gen 明细；`UploadHandle` 引用类型 | 31 |

---

## 8. 逐条自检（P0-A-31 ~ 36）

| 编号 | 要求 | 章节 | 闭环 |
|---|---|---|---|
| **31** | 修正 `reserveToken` 类型矛盾 | §1.2 判别式联合 | ✅ |
| **31** | 两种 Handle 及各自提交行为 | §1.2/1.3 | ✅ |
| **31** | 谁持有 handle / 如何传 / 三者同事务 / 失败整体回滚 / Min-Rev 复用 / ACTIVE 复用加引用 | §1.5 六问表 + §1.6/1.7 | ✅ |
| **31** | 真实接口定义 + 时序 + 事务伪代码 | §1.4/1.6/1.7 | ✅ |
| **31** | 不得依赖隐式全局/未定义内部状态/调用方猜测 | §1.5#2 显式实参；§1.4 安全边界 | ✅ |
| **32** | 三类文件统一状态转换 | §2.1 六行表 | ✅ |
| **32** | 无文件→DELETED 不建 task | §2.1#1 | ✅ |
| **32** | 正式文件→DELETING+task | §2.1#2 | ✅ |
| **32** | 临时文件明确回收机制 | §2.1#4 + §2.3② | ✅ |
| **32** | 无对象孤儿不得复用依赖对象状态的流程 | §2.1#5 + §2.3（**先登记**对象再走标准流程） | ✅ |
| **32** | 删除目标与最终状态更新条件一致 | §2.1 末段（目标 `genRefFor(ref,gen)` ↔ 条件 `state='DELETING'`） | ✅ |
| **32** | 不得出现对象已 DELETED 而 worker 要求 DELETING | §2.3：孤儿先 INSERT **DELETING**；已 DELETED 且文件残留 → 新登记 task（不要求对象回 DELETING，而是按 `DELETED→重新登记 task` 的显式分支） | ✅ |
| **33** | 明确选择方案 A 或 B | **方案 A**（§3.2） | ✅ |
| **33** | 撤销不符当前接管逻辑的表述 | §3.1 显式撤销 | ✅ |
| **33** | 若选 B 需证明 5 项 | §3.4 列出不可严格证明点，支撑选 A | ✅ |
| **34** | 内部事务中止协议 | §1.6 `TransactionAbort` + `withTx` | ✅ |
| **34** | CAS 失败触发回滚 | §1.7 ①②③ 均 `throw TransactionAbort` | ✅ |
| **34** | Reservation + 引用全回滚 | 同一事务内，ROLLBACK 全撤 | ✅ |
| **34** | 回滚后才 abortUpload | §1.7 ④ | ✅ |
| **34** | 事务开启期间不删文件 | §2.2 事务外 unlink；T-34 用 hook 断言 | ✅ |
| **34** | 对外不泄露 TX_ABORT | §1.6 `catch` 转 `payload` | ✅ |
| **34** | 成功仅一次 COMMIT | §1.6 `COMMIT` 单点 | ✅ |
| **34** | 三处时序证明 | §1.7 ①Put ②Minimize ③Revive | ✅ |
| **35** | 查询含 reserve_token | §4.2 阶段 1 | ✅ |
| **35** | 写事务内二次校验 | §4.2 阶段 2 `still` 查询 | ✅ |
| **35** | 所有状态修改校验原始 token | §4.2 每条 UPDATE 均带 token | ✅ |
| **35** | 不用旧快照推进 | §4.2 逐行重查 | ✅ |
| **35** | ACTIVE 推进明确事务条件 | §4.2 `refs>0` 分支 | ✅ |
| **35** | `changes===1` 唯一判据 | §4.2 每分支 | ✅ |
| **35** | 被接管即放弃 | §4.2 `continue` | ✅ |
| **35** | Sweeper × 接管并发测试 | §4.3 S0–S4 | ✅ |
| **36** | 四元组统一六项 | §5.2 表 | ✅ |
| **36** | kind 可推导？约束+验证 | §5.1（可推导，但仍纳四元组；加正则断言 + 唯一键不含 kind 的理由） | ✅ |
| **36** | 006 三表都查 `.gN` | §5.3 ①②③ | ✅ |
| **36** | preflight 兼容 006 前库 | §5.3 `hasColumn` + `genExpr` | ✅ |
| **36** | 按版本或列结构决定读 gen | §5.3 末段（取或 + `SCHEMA_MISMATCH`） | ✅ |
| **36** | 不因缺列使旧库 Dry Run 报错 | §5.3 显式设计 + T-36-A | ✅ |

---

## 9. 仍需裁决 / 必须接受的风险（沿用 v2.2 §11 + 本轮新增）

| # | 项 | 说明 |
|---|---|---|
| R-1 | `RESERVE_LEASE` 具体值 | 10 min 为设计值，需压测 |
| R-2 | NTP 回拨误判 sweep | 未实现 monotonic 备选 |
| R-3 | `spi.ts` 业务方法从 5 → 6（新增 `putWithUpload`） | **需架构确认**：是否为可接受的面扩张（D-3 待决） |
| R-4 | `sweepOrphanFiles` 全盘扫描成本 | 未做增量/水位优化 |
| R-5 | 旧代 DELETING 期磁盘 +1 份 | D-1 已明示代价 |
| R-6 | 文件系统层无绝对发布栅栏 | 依赖 gen 命名不相交 + sweep 回收（诚实边界） |
| R-7 | `.gN` 路径长度 | 未压测 |
| R-8 | 多进程同时 migrate 无锁 | 既有限制，未改 |

> **D-3（新增待裁决）**：`putWithUpload` 进入 `spi.ts` 会使业务方法由 5 变 6。替代方案是把 handle 作为**可选参数**加到现有 `put`（不新增方法）：
> `put(node, edges, outbox, auth, cas?, upload?: UploadHandle)`。
> 二者都满足原子性；**前者接口更清晰，后者面扩张更小**。请在复审时裁定，编码前必需明确。

---

**本轮仅提交本设计文件。收到明确实施批准前，不修改 `src/**`、不开发 Migration 006、不进入 P3/P4/P5。**