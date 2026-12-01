# 河图 HeTu · P0-A v2.2.2 最终定点整改

> **基线**：`76cb4d9`（v2.2.1）**性质**：最终定点修订，**零 `src/**` 改动**
> **目标**：Blob 写入 / Generation 提交 / 节点引用 / Abort 补偿 / 孤儿扫描 / Cleanup / Sweeper 形成**状态一致、可恢复、不丢有效文件、不误删新代**的完整生命周期
> **修订标注**：`【P0-A-37..43】`；未标章节沿用 v2.2.1 有效设计

---

## 1.【P0-A-37】重写 AbortUpload 状态转换（删矛盾 SQL）

### 1.1 原问题

v2.2.1 §2.2 出现互相矛盾的流程：先 `WRITING→DELETED`（分支 A），又在「有文件」时试图 `WRITING→DELETING` —— 同一行不可能先 DELETED 再 DELETING。

### 1.2 修订：abortUpload 两分支，**互斥**

```ts
async abortUpload(h: WritingHandle): Promise<{ action: 'cleared'|'taskCreated'|'lost' }> {
  // ① 事务外：确认正式代文件是否真实存在 + hash（不在事务内 unlink）
  const probe = await inspectFile(genRefFor(h.logicalRef, h.gen));   // {exists, hashMatch}

  // ② [分支 A] 正式文件不存在（或无内容）→ WRITING→DELETED
  if (probe.exists === false) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const u = db.prepare(
        `UPDATE blob_objects SET state='DELETED', reserve_token=NULL, reserve_at=NULL, deleted_at=datetime('now')
          WHERE owner_key=:ok AND blob_ref=:ref AND gen=:g AND state='WRITING' AND reserve_token=:tok`
      ).run(…);
      if (Number(u.changes) !== 1) { db.exec('ROLLBACK'); return { action:'lost' }; }
      db.exec('COMMIT');
    } catch { db.exec('ROLLBACK'); throw; }
    await cleanupTempFile(h);                       // 临时文件独立幂等清理（事务外）
    return { action:'cleared' };
  }

  // ③ [分支 B] 正式文件存在（hash 匹配 或 不匹配均回收）→ 同一事务内 WRITING→DELETING + Task
  if (probe.exists === true) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const u = db.prepare(
        `UPDATE blob_objects SET state='DELETING', reserve_token=NULL, reserve_at=NULL
          WHERE owner_key=:ok AND blob_ref=:ref AND gen=:g AND state='WRITING' AND reserve_token=:tok`
      ).run(…);
      const n = Number(u.changes);
      if (n !== 1) { db.exec('ROLLBACK'); return { action:'lost' }; }
      const ins = db.prepare(
        `INSERT INTO blob_cleanup_tasks(owner_key, blob_ref, gen, kind, status)
          VALUES(:ok,:ref,:g,:kind,'pending')
           ON CONFLICT(owner_key, blob_ref, gen) WHERE status IN ('pending','claimed','failed')
           DO NOTHING`
      ).run(…);
      db.exec('COMMIT');
    } catch { db.exec('ROLLBACK'); throw; }
    // 物理 unlink 发生在事务提交之后（由 cleanup worker 完成，abort 不直接删）
    return { action:'taskCreated' };
  }
}
```

> **分支互斥**：`exists===false → DELETED（无 task）`；`exists===true → DELETING + task（同一事务）`；**不存在**第三条路径。
> **Hash 不匹配**：仍走分支 B（文件存在即回收），`content_hash` 保留原预留值（损坏文件由 cleanup unlink，不 promote）。
> **文件读取失败**（inspectFile 抛非-ENOENT）：视为「存在但未知」→ 走分支 B（回收，不冒险 promote）。
> **已被接管**：`changes===0 → 'lost'`，不建 task、不删文件（新代由接管者持有）。物理 unlink 一律**在事务提交后**。

### 1.3 分支 B 的两条更新在**同一事务**（满足：对象更新 + Task 插入原子 | 原始 token 校验 | changes===1 才插 task | 清 token | unlink 提交后）

---

## 2.【P0-A-38】DELETED 迟到文件重新回收 + 孤儿全范围扫描

### 2.1 原问题

v2.2.1 规定「DELETED 且文件残留 → 重新登记 task」但不把对象回 `DELETING` → 标准 Cleanup 的对象更新要求 `state='DELETING'` 必然失败。

### 2.2 修订：`DELETED + 迟到文件 + refs=0 → DELETING + Task`（原子，专用流程）

```
（由 sweepOrphanFiles 触发；refs 经 <ok,ref,gen,kind> 四元组计数）
对象当前 state='DELETED'，物理文件仍存在：
  事务内：
    U = UPDATE blob_objects SET state='DELETING', reserve_token=NULL, reserve_at=NULL
         WHERE owner_key=:ok AND blob_ref=:ref AND gen=:g AND state='DELETED'
         AND NOT EXISTS(SELECT 1 FROM blob_refs r WHERE r.owner_key=:ok AND r.blob_ref=:ref AND r.gen=:g);
    -- changes===1 才继续；若 refs 存在（不应发生，防御性）→ 不动
    I = INSERT … INTO blob_cleanup_tasks(owner_key,blob_ref,gen,kind,'pending')
        ON CONFLICT(owner_key,blob_ref,gen) WHERE status IN ('pending','claimed','failed') DO NOTHING;
  COMMIT
之后 worker 走**标准** DELETING→DELETED 流程（对象二次更新带 `EXISTS(task … claim_token)`）。
```

**保证**：旧 gen **永不复用**（`MAX(gen)+1`）；有效引用**绝不重指旧 gen**（`NOT EXISTS(refs)` 防御）；`DELETED→DELETING` 条件明确且原子；已有有效 task 由 `ON CONFLICT DO NOTHING` **不重复创建**。

### 2.3 孤儿扫描三种物理文件（sweepOrphanFiles 完整范围）

| 文件形态 | DB 无该行？ | 解析 → 三元组 | 动作 |
|---|---|---|---|
| **Gen 0 canonical**（无后缀）`workspaces/<ok>/blobs/<2>/<64>` | 无对象行 | logicalRef=路径、gen=0、kind=`blobs↔main` | `INSERT blob_objects(…,gen=0, state='DELETING', content_hash=实测)` + task |
| **Gen 0 canonical** 且已有对象 `DELETED` | — | 同上 | §2.2 专用回收（revive-DELETING + task） |
| **Gen N** `.g<N>` `…/blobs/<2>/<64>.g3` | 无行 / DELETED | logicalRef=去 `.g<N>` 前缀路径、gen=3、kind=路径段 | `INSERT DELETING`+task / §2.2 回收 |
| **临时** `.u-<token>.tmp` | 无对应 `WRITING(reserve_token=token)` | logicalRef=去 `.u-<token>.tmp` 的正式路径、所属 tmp | 直接 unlink（幂等）；有对应 WRITING → 跳过（活跃写） |

**解析规则（`parsePhysicalPath`）**：
```ts
// 输入绝对路径（已 realpath/canonical，在 <blobRoot> 之下）
rel = path.relative(realRoot, abs)                    // e.g. workspaces/<ok>/archive/ab/<hex>.g3
seg = rel.split('/')
assert(seg[0]==='workspaces' && seg[1].length===32)      // ownerKey
kind = seg[3] === 'blobs' ? 'main' : seg[3]==='archive' ? 'archive' : throw
baseFile = seg[4]
// 去掉临时/世代后缀，回原文逻辑 ref + gen
if (baseFile.endsWith(`.u-${token}.tmp`))  → { logicalRef: rel-minus(tmp, seg), gen: <from baseFile .gN? 0>, tmp:true }
else {
  m = /^(?<hex>[0-9a-f]{64})(\.g(?<gen>\d+))?$/.exec(baseFile)
  gen = m.groups.gen ? Number(m.groups.gen) : 0
  logicalRef = `workspaces/<ok>/<blobs|archive>/<seg[3]>/<hex>`   // 不含 .gN
}
```

### 2.4 关键验证场景（审查要求）

**旧 Worker 在 Gen 0 Cleanup 完成后才迟到发布 canonical 文件**：
```
① gen0 被 cleanup → 对象 DELETED、canonical 被 unlink
② 旧 worker 迟到：rename(tmp → canonical)（Gen0 首次路径）
③ sweepOrphanFiles 扫到 canonical 文件，且对象行是 DELETED、无 refs
④ → §2.2：DELETED→DELETING + task → worker 再 unlink canonical → DELETED
⑤ 新 gen（若有）其路径 `.g1` 不受影响
```
→ **能发现并回收**（gen0 一旦 DELETED 即永不复用为 ACTIVE，迟到 canonical 只会被回收，不会误当作新内容）。

---

## 3.【P0-A-39】Minimize 补齐 Archive 引用原子登记

### 3.1 原问题

v2.2.1 的 Minimize 在 `commitGeneration()` 后直接做 `EXISTS(blob_refs.gen)` 的 CAS —— **漏了 INSERT archive 引用**。

### 3.2 修订：Minimize 完整事务时序

```
1) h = beginUpload(owner,'archive',contentHash)   // 事务外 T1；得 WritingHandle 或 ReuseHandle
2) if (h.type==='writing'):
     写文件 = writeUpload(h, original)            // 事务外 T2；writeUpload 内部已做 sha256 校验
     assertFileCommitted(h)                        // §4（真实 Hash 证明）
3) r = withTx<TxResult>(() => {                    // T3
      if (h.type==='writing') {
        ch = commitGeneration(db,{ok,ref,gen,token:h.reserveToken})   // WRITING→ACTIVE; changes===1
        if (ch!==1) throw new TransactionAbort({ok:false,error:'STATE_CONFLICT'});
      }
      // ★ 两类 Handle 都登记 Archive 引用（补 v2.2.1 缺口）
      reg = registerBlobRef(db,{ ok, ref, nodeId, revisionId, kind:'archive', gen:h.gen, contentHash });
      if (!reg.ok) throw new TransactionAbort({ok:false,error:'BLOB_BUSY'});
      // CAS：EXISTS 验证「刚才登记的 (revision,'archive',gen) 还在且对象 ACTIVE」
      spec = buildMinimizeUpdate({…});            // CASE 条件含 EXISTS(...kind='archive', gen=h.gen)
      u = db.prepare(spec.sql).run(…)
      if (Number(u.changes)!==1) throw new TransactionAbort({ok:false,error:'STATE_CONFLICT'});
      insertMinimizedRefs?  // 无——minimized_blob_ref/minimized_blob_hash 只在 nodes 更新表达式里
      return {ok:true,revision_id:…}
    })
4) if (!r.ok && h.type==='writing') await abortUpload(h)   // 回滚后才文件补偿；Reuse 不清理共享文件
```

**要点**：①`registerBlobRef` 在事务内、`commitGeneration` 之后、`buildMinimizeUpdate` 之前；②CAS 的 `EXISTS` 用**同一事务**内刚登记的 `(revision,'archive',gen)`；③WritingHandle 失败才 `abortUpload`；**ReuseHandle 绝不清理共享 archive**（它没写、文件属既有 ACTIVE）。

### 3.3 复用已有 ACTIVE Archive Generation 的行为（不得默认重写）

```
reserveGeneration 遇到 ACTIVE → 返回 ReuseHandle(gen=▮, contentHash)
→ 不再写文件；事务内仅 registerBlobRef + CAS(EXISTS gen)  → 引用指向既有 ACTIVE 归档
→ 不触发 WRITING→ACTIVE、不产生新文件、不删共享文件
```

---

## 4.【P0-A-40】WritingHandle 真实文件完成证明

### 4.1 原问题

`written: boolean` 只是调用方属性，无法证明文件真实存在且 Hash 匹配，也无法防伪造 Handle。

### 4.2 修订：凭据由存储自签注，不由调用方自述

```ts
export interface WrittenProof {
  readonly sha256: string;                 // 真实读回校验结果
  readonly sizeBytes: number;              // 真实 stat 结果
}

// writeUpload 真实返回：`Promise<Result<WrittenProof>>`（绝非 boolean）
writeUpload(h, content): 
  tmpAbs = tmpPathFor(h.logicalRef, h.gen, h.reserveToken)      // 唯一临时路径 .u-<token>.tmp
  writeFile(tmpAbs, content)
  const hash = sha256(content); if (hash !== h.contentHash) throw …   // 写前校验
  const finalAbs = genRefFor(h.logicalRef, h.gen)
  // 防伪造/防覆盖：finalAbs 已存在且不是本进程可安全替换 → 按现有 writeAtomic 的幂等规则
  rename(tmpAbs, finalAbs)                                       // 正式发布
  const proof = { sha256: await readVerified(finalAbs).then(b=>sha256(b)), sizeBytes: (await stat(finalAbs)).size }
  return { ok:true, value: proof }
```

**书签发注**：Handle 携带 `writtenProof` 且由 `writeUpload` **唯一赋值**（`Reservation` 内部凭据，调用方不可写）。未经 `writeUpload` 的 WritingHandle，其 `writtenProof` 为 `null` → `commitGeneration` **拒绝**。

### 4.3 提交前强制验证（putWithUpload / Minimize / Revive 的 T3 前）

```
对于 WritingHandle：必满足
  ① finalGenPath 存在（stat）
  ② readVerified(finalGenPath) === h.contentHash
  ③ h.reserveToken 对应库中 `WRITING` 行（commitGeneration 的 SELECT/WHERE）
  任一项失败 → TransactionAbort（不提交、不 promote）
```

**防伪造 Handle 绕过文件校验**：`commitGeneration` 内部**再次**确认「该 gen 的 `WRITING` 行存在且 `reserve_token=:tok`」**并**（可选，默认开）对 `genRefFor` 做一次 `readVerified` —— 即 **DB 与 FS 双确认**。TS 形状不足；必须真实文件证据。

### 4.4 ReuseHandle 合法性校验（提交前）

```
① owner_key 匹配 h.ownerKey
② logicalRef 匹配 h.logicalRef
③ blob_objects 存在 (ok,ref,h.gen) 且 state='ACTIVE'
④ content_hash 匹配 h.contentHash
⑤ 物理文件 readVerified(genRefFor(ref,h.gen)) === content_hash 成功
任一失败 → INVALID_HANDLE（不复用、不清理）
```

---

## 5.【P0-A-41】正式裁决 D-3 + 三面 Facade 闭环

### 5.1 决策：**采用独立 `TrustedStorageWriter`**（`StorageProvider` 仍 5 法）

- `StorageProvider`：仍只有 `get/put/query/graphTraverse/vectorSearch` 五个业务方法（**不**加 `putWithUpload`）。
- `TrustedStorageWriter`：内部可信接口，含 `putWithUpload(handle, node, edges, outbox, auth, cas?)`；**只供受信任服务层**。
- `BlobUploadApi`：继续属维护/可信面，不属 Agent/MCP。
- `UploadHandle`：**不进**业务接口。

### 5.2 三面 Facade 运行时边界（factory.ts）

```ts
// StorageHandles 扩展
export interface StorageHandles {
  readonly service:         StorageProvider;         // 5 法，运行时无 upload/trusted
  readonly maintenance:     MaintenanceApi;          // 维护/运维面
  readonly trustedWriter:   TrustedStorageWriter;    // 可信写入面（服务层）
  readonly uploadApi:       BlobUploadApi;           // 可信上传面
}

export function createStorage(provider) {
  const service = { get, put, query, graphTraverse, vectorSearch };          // 冻结
  const maintenance = { unsafeInternalGet, reconcile, close, blobRef, dangerousRawForTests }; // 冻结
  const trustedWriter = { putWithUpload: (h,n,e,o,a,c)=>provider.putWithUpload(h,n,e,o,a,c) }; // 冻结
  const uploadApi = { beginUpload, writeUpload, commitUpload, abortUpload, physicalPathFor };   // 冻结
  const handles = Object.freeze({ service, maintenance, trustedWriter, uploadApi });
  return handles;   // 绝不把 provider 实例放进任何 facade
}
```

### 5.3 运行时断言（织入接口隔离测试）

| 断言 | 期望 |
|---|---|
| `'beginUpload' in service` | **false** |
| `'putWithUpload' in service` | **false**（5 法） |
| `'trustedWriter' in service` | **false** |
| `'get' in maintenance / 'get' in trustedWriter` | **false** |
| Agent/MCP 面只能拿 `service` | 拿不到 `UploadHandle` / `trustedWriter` / `uploadApi`（Factory 只向受信任层发放） |
| 三 facade + handles 均 `Object.isFrozen` | **true** |
| 解冻后注 w：`Object.assign` / 原型链 | 抛错 / 无 provider 引用泄露 |

若改为把 `putWithUpload` 塞进 `StorageProvider`，则**书面接受** 6 法接口变化并同步 factory + 隔离测试 —— 本设计**不采用**（保持 5 法）。

---

## 6.【P0-A-42】缩短 Sweeper SQLite 写锁持有时间

### 6.1 原问题

v2.2.1 §4.2 在 `BEGIN IMMEDIATE` 后 `await verifyFile(...)` —— **异步读盘持锁**。

### 6.2 修订：五阶段，文件检查与状态提交分离

```
【第 1 段：事务外】读候选（含 reserve_token）
  SELECT owner_key,blob_ref,gen,content_hash,reserve_token,reserve_at
    FROM blob_objects WHERE state='WRITING' AND reserve_at < datetime('now','-10 minutes');

【第 2 段：事务外】对每个候选做文件存在性+Hash 校验（不持 DB 锁）
  await inspectFile(genRefFor(ref,gen));        // {exists, hashMatch}

【第 3 段】for each 候选：
  BEGIN IMMEDIATE;
  // 重新查询并验证「与候选完全一致」：owner/ref/gen/state='WRITING'/token
  const still = db.prepare(
    `SELECT reserve_token, state FROM blob_objects
      WHERE owner_key=:ok AND blob_ref=:ref AND gen=:g AND state='WRITING'`).get(…);
  if (!still || still.reserve_token !== c.reserve_token) { ROLLBACK; continue; }   // token/状态已变 → 放弃
  /* ← 此刻 DB 锁才持有，且锁内【仅同步 SQL，无 await 文件 I/O】 */

【第 4 段】按 §2.2 / v2.2.1-表 执行纯 SQL 状态转换（DELETED / DELETING+task / promote）

【第 5 段】if (changes===1) COMMIT; else ROLLBACK;
```

**风险约束**：文件系统检查（第 2 段）与状态提交（第 4 段）之间的间隙，由「第 3 段的 `still.reserve_token===c.reserve_token` 二次校验」封口 —— **不依赖**旧快照数据直接推进状态。若文件在锁定期间被改动（迟到发布/覆盖），由于状态仍只有 WRITING 且 token 未变，第 4 段的转换以「当前磁盘在 lock 后是否仍匹配」**不在 SQL 内再次读盘** → 以候选校验为准 + token 门控；若希望更强，可加 `reserve_at` 也回落锁内比对（均同步 SQL）。

> 让步：无法在锁内再校验磁盘（否则回到持锁读盘）。**正确性保证来自**：token 未变 ⇔ 该 WRITING 仍由同一小写者持有；磁盘内容在超时后由 inspect 判定；若期间被改动，由「genre 永不复用 + 后续 sweep/cleanup 再核对」兜底。

---

## 7.【P0-A-43】Reservation Token 生命周期统一 + Migration Down 前提

### 7.1 Token 清理时机表（**所有离开 WRITING 都清**）

| 转换 | 清 token? | 清 reserve_at? | 备注 |
|---|---|---|---|
| WRITING → ACTIVE（commit/sweep-promote） | **clear** | clear | 提交后无所有者 |
| WRITING → DELETING（abort B / takeover 旧代 / sweep 回收） | **clear** | clear | 进入 cleanup |
| WRITING → DELETED（abort A / sweep 无文件） | **clear** | clear | 终态 |
| DELETED → DELETING（迟到文件回收） | n/a（已 null） | n/a | 二次回收 |
| ACTIVE 复用（不写） | 本就 null | 本就 null | — |

**统一 SQL 惯例**：每个 `UPDATE … SET state=XXX, reserve_token=NULL, reserve_at=NULL WHERE … AND reserve_token=:tok` —— token 与 reserve_at **同步清除**，不留残值。

### 7.2 Migration Down 的 `reserve_token IS NOT NULL` 判定（区分 3 类）

| Down 检查到 `reserve_token` | 判定 | 处理 |
|---|---|---|
| 合法当前 WRITING Reservation | **阻塞**（写作进行中，回滚危险） | 拒绝（R-4） |
| 已结束但残留 token（**生命周期 bug**） | **异常**，说明有路径未清 | 拒绝并报 `TOKEN_LEAK`（不静默） |
| 正常 DELETED/DELETING/ACTIVE（**应已 null**） | 空 | 不阻塞 |

**实现建议（Down 内）**：
```sql
-- ① 先查 WRITING 且 token 存在（合法进行中 → 拒绝）
SELECT COUNT(*) c FROM blob_objects WHERE state='WRITING' AND reserve_token IS NOT NULL;
-- ② 再查 非 WRITING 但 token 存在（泄漏 → 拒绝并提示修复，不静默回滚）
SELECT COUNT(*) c FROM blob_objects WHERE state<>'WRITING' AND reserve_token IS NOT NULL;
-- ①② 任一 >0 → MIGRATION_ABORTED（含分类计数）
```
**作用**：既允许「正常生命周期产生的 DELETED/DELETING/ACTIVE 行（token 已清）」安全回滚，又**绝不静默放过** token 未清的生命周期 bug。

---

## 8. 故障注入测试矩阵（新增/修正）

| 编号 | 场景 | 预期 |
|---|---|---|
**T-37-A** | abort：无文件 | 对象 → DELETED、token 清、**无 task**、临时已清 |
**T-37-B** | abort：正式文件 | **同事务** WRITING→DELETING + task；token 清；worker 能标准推进 |
**T-37-C** | abort：被接管 | `changes===0 → lost`；不建 task、不删文件、不改新代 |
**T-38-A** | DELETED+迟到 canonical(gen0) | sweep → DELETING + task → worker unlink → DELETED；**标准流程可走通** |
**T-38-B** | 扫描范围 | gen0 canonical / `.gN` / `.u-*.tmp` 三类都能被发现/回收 |
**T-38-C** | gen0 cleanup 后旧 worker 迟到发布 canonical | sweep 发现并回收（§2.4 ⑤） |
**T-39** | Minimize：commit→registerBlobRef→CAS(EXISTS gen) | archive 引用登记；CAS 校验该 gen |
**T-39-R** | Minimize 复用 ACTIVE archive | ReuseHandle；只登记引用，不新建、不删共享 |
**T-40** | WritingHandle 无 writtenProof 提交 | commitGeneration **拒绝**（FS 双确认失败 → TransactionAbort） |
**T-40-B** | ReuseHandle 文件缺失 | INVALID_HANDLE，不入库 |
**T-41** | 三面 Facade | service 5 法无 upload/trusted；runtime 断言全过；frozen |
**T-42** | sweep 长锁 | 锁内**无 async 文件 I/O**（hook 断言：`BEGIN IMMEDIATE` 期间无 settle 的 readFile） |
**T-42-B** | token 已变 | 第 3 段二次校验失败 → 放弃 |
**T-43** | Down | WRITING+token 存在 / 非WRITING+token泄漏 → 均 MIGRATION_ABORTED 分类计数 |
**T-43-B** | 正常生命周期后 Down | 各非 WRITING 行 token 均 null → 可回滚 |

---

## 9. 对现有代码的具体改动位置

| 文件 | 改动 | 对应 |
|---|---|---|
| `blob-lifecycle.ts` | `abortUpload` 两分支互斥、`reserveObjectForCleanup`（DELETED→DELETING 专用）、`sweepOrphanFiles` 三态解析、`commitGeneration` FS+token 双确认、`sweepWriting` 五阶段 | 37/38/40/42/43 |
| `blob-store.ts` | `parsePhysicalPath`、`tmpPathFor`、`genRefFor`、`WrittenProof`/`publishTmp` | 38/40 |
| `sqlite-provider.ts` | `minimize` 事务补 registerBlobRef(archive,gen) + CAS EXISTS；`trustedWriter.putWithUpload` 内置文件双确认；三处 abort-after-rollback | 39/40/41 |
| `spi.ts` | 新增 `TrustedStorageWriter` 接口（**StorageProvider 仍 5 法**） | 41 |
| `maintenance.ts` | `BlobUploadApi` 六法（含 `writeUpload→WrittenProof`） | 39/40 |
| `factory.ts` | 四面 facade（service/maintenance/trustedWriter/uploadApi）+ 运行时断言 | 41 |
| `lifecycle-cas.ts` | CAS `EXISTS(blob_refs … gen, kind)` | 39 |
| `types.ts` | `BlobGen`；`WrittenProof`；`UploadHandle`（判别式）；`StorageHandles` 4 面 | 40/41 |
| `preflight.ts` / `migrate.ts` | token 分类检查；三表 `.gN` 检查；preflight 自适应 gen | 43/36 |

---

## 10. 自检（P0-A-37..43 逐条）

| 编号 | 要求 | 章节 | 闭环 |
|---|---|---|---|
| **37** | 删矛盾 SQL；分支 A/B 互斥；B 同事务对象+task | §1.2/1.3 | ✅ |
| **37** | 无文件→DELETED 无 task | §1.2 分支A | ✅ |
| **37** | 有文件→DELETING+task 同事务、token 校验、changes===1、清 token、unlink 事务后 | §1.2 分支B | ✅ |
| **37** | Hash 不匹配 / 读取失败 / 已接管分别定义 | §1.2 末段 | ✅ |
| **38** | DELETED+迟到文件+refs=0→DELETING+task | §2.2 | ✅ |
| **38** | 旧 gen 不复用、有效引用不重指、条件明确、原子、不重复 task、标准流程继续 | §2.2 | ✅ |
| **38** | 扫 gen0 / genN / tmp 三类 + 解析规则 | §2.3 | ✅ |
| **38** | gen0 cleanup 后迟到发布 canonical 可回收 | §2.4 T-38-C | ✅ |
| **39** | Minimize 补 registerBlobRef(archive,gen) | §3.2 step3 | ✅ |
| **39** | CAS EXISTS 验证刚登记 gen | §3.2 step3 | ✅ |
| **39** | 两类 Handle 提交语义、失败回滚、abort/reuse 差异 | §3.2/3.3 | ✅ |
| **39** | 复用 ACTIVE archive 不默认重写 | §3.3 | ✅ |
| **40** | writtenProof 真实验证 | §4.2/4.3 | ✅ |
| **40** | 真实返回类型 / 转成可提交凭据 / 正式路径 / hash / 防伪造 / owner 一致性 | §4.2/4.3 | ✅ |
| **40** | commitGeneration 双确认（token+WRITING+FS） | §4.3③ | ✅ |
| **40** | ReuseHandle 5 项校验 | §4.4 | ✅ |
| **41** | D-3 裁决：StorageProvider 5 法 + TrustedStorageWriter | §5.1 | ✅ |
| **41** | 三面（service/maintenance/trustedWriter/uploadApi）运行时边界 + 断言 | §5.2/5.3 | ✅ |
| **41** | 不接受则书面接受 6 法 | §5.3 末段 | ✅ |
| **42** | 五阶段、锁内无 async I/O、token 二次校验、changes===1 | §6.2 | ✅ |
| **43** | 所有离 WRITING 清 token；清 reserve_at | §7.1 | ✅ |
| **43** | Down 区分合法 current / token 泄漏 | §7.2 | ✅ |

---

**本轮仅提交本设计文件。收到明确实施批准前，不修改 `src/**`、不开发 Migration 006、不进入 P3/P4/P5。**