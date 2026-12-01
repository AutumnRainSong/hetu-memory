# 河图 HeTu · P0-A v2.2.3 最终复审前定点修订

> **基线**：`a67a4bd`（v2.2.2）　**性质**：最后一轮有限范围设计修订，**零 `src/**` 改动**
> **保留**：v2.2.2 全部七项整改方向（P0-A-37..43）及 v2.2.1/v2.2 有效内容
> **本文**：P0-A-44..49 六项，并合并 §10 自检表至 P0-A-49
> **实测**：Node v24 / `node:sqlite` → SQLite 3.51.3；BlobStore 源码路径与 `readVerified` 签名**已核对**

---

## 0. 本轮六项总览

| 编号 | v2.2.2 缺陷 | v2.2.3 结论 |
|---|---|---|
| **44** | `parsePhysicalPath` 的 `seg[3]` 当 kind（**错**：kind 在 `seg[2]`）；`path.relative` 未做跨平台归一化；临时文件 token/gen 用占位符 | 五段严格解析，`kindsIdx=2`，native 分隔符归一化，token/gen 从文件名真实提取 |
| **45** | 只用 `Object.freeze`/`in` 证明隔离；未给"不可信路径拿不到其余三面"的注入模型 | 明确**公共服务入口 vs 内部可信组合根**两路径 + factory 两套导出 + DI 证明 |
| **46** | `WrittenProof`/`readonly` 可伪造；`commitGeneration` 在写锁内 await 异步读盘；未给 P0-B2 文件安全衔接 | **私有 WeakMap 能力** + 事务外校验/事务内同步 SQL 明确切分 + 保留 B-* 安全检查 |
| **47** | Sweeper 事务内只复核 token，不复核 `reserve_at` | 固定租约（**不允许**同 token 续租）语义 + 事务内必须 `reserve_at` 仍过期；T-47-A/B/C 时序 |
| **48** | `abortUpload` 无 catch，ENOENT/哈希/权限/EACCES/EIO 分支不完整 | 完整异常决策表 + 故障注入 |
| **49** | Minimize CAS EXISTS SQL 未给全（owner/ref/revision/kind/gen+对象 ACTIVE）；`registerArchiveForMinimize` 演进分叉 | 完整 EXISTS SQL + 统一入口演进说明 |

---

## 1.【P0-A-44】修正 parsePhysicalPath（真实五段路径）

### 1.1 五段路径精确定义（对照真实 `BlobStore.mainRefFor/archiveRefFor`）

```
workspaces / <owner-key> / <kind> / <hash[0:2]> / <filename>
 seg[0]        seg[1]        seg[2]    seg[3]        seg[4]
```
- `seg[1]` owner-key：`^[0-9a-f]{32}$`（`ownerKeyFor` 输出 32 hex）。
- `seg[2]` **kind**：`blobs` → `'main'`，`archive` → `'archive'`；否则非法。
- `seg[3]` hash 分片：`^[0-9a-f]{2}$`。
- `seg[4]` 文件名，三类：
  - **Gen0 canonical**：`<hex>` = `^[0-9a-f]{64}$` → `gen=0, tmp=false`
  - **GenN**：`<hex>.g<N>` = `^[0-9a-f]{64}\.g(?<gen>\d+)$` → `gen=Number(gen)≥1, tmp=false`
  - **临时**：`<hex>.<whatever>.u-<token>.tmp` 或 `<hex>.g<N>.u-<token>.tmp`
    → **真实提取**：`token = /\.u-(?<tok>[A-Za-z0-9._-]+)\.tmp$/`，`gen` 自 `.g<N>` 段或无则 0。

### 1.2 跨平台归一化（`path.relative` 结果必须先归一化）

```ts
import { relative, posix, sep } from 'node:path';
function parsePhysicalPath(realRoot: string, canonicalAbs: string): ParsedPhysical {
  // (a) relative 后跨平台归一化：Windows 会出 '\\'，统一转 '/'
  let rel = relative(realRoot, canonicalAbs).split(sep).join('/');
  rel = rel.replace(/\\/g, '/');                       // 二次保险
  // (b) 拆段（POSIX 明确）
  const seg = rel.split('/');
  if (seg.length !== 5 || seg[0] !== 'workspaces') throw new ParseError('NOT_BLOB_PATH');
  // … → 见下 strict 校验
}
```

### 1.3 严格格式校验 + 三类解析结果

```ts
const ownerRe  = /^[0-9a-f]{32}$/;
const slotRe   = /^[0-9a-f]{2}$/;
const hexRe    = /^[0-9a-f]{64}$/;
const genRe    = /\.g(\d+)$/;
const tmpRe    = /\.u-([A-Za-z0-9._-]+)\.tmp$/;

function parseBase(seg: string[]) {
  if (seg.length !== 5) throw new ParseError('WRONG_DEPTH');
  if (seg[0] !== 'workspaces') throw new ParseError('NOT_WORKSPACE');
  if (!ownerRe.test(seg[1]))     throw new ParseError('INVALID_OWNER_KEY');
  const kind = seg[2] === 'blobs' ? 'main' : seg[2] === 'archive' ? 'archive' : (throw ParseError('UNKNOWN_KIND'));
  if (!slotRe.test(seg[3]))      throw new ParseError('INVALID_HASH_SLOT');
  return { ownerKey: seg[1], kind, slot: seg[3], base: seg[4] };
}

type ParsedPhysical =
  | { type:'canonical'; logicalRef:string; gen:0; }
  | { type:'genN';      logicalRef:string; gen:number≥1; }
  | { type:'tmp';       logicalRef:string; gen:0|number; token:string; };
```

| 文件名 | 解析 | logicalRef 重建 |
|---|---|---|
| `<hex>` | canonical | `workspaces/<ok>/<blobs\|archive>/<slot>/<hex>` |
| `<hex>.g3` | genN | 去 `.g3` → 同上 |
| `<hex>.g3.u-abc.tmp` | tmp, gen=3, token=`abc` | 去 `.g3.u-abc.tmp` → 同上 |
| `<hex>.u-abc.tmp` | tmp, gen=0, token=`abc` | 去 `.u-abc.tmp` → 同上 |
| 未知后缀 | ParseError | — |

### 1.4 symlink 逃逸防护（扫描仍在 Blob Root 内）

- 扫描入口用 `BlobStore` 已有的 `canonicalPath`/`secureResolve` 语义：对每个候选父目录逐级 `lstat`+`realpath`，任一级 `!contains(realRoot, real)` → 跳过并记录 `SYMLINK_ESCAPE`，**绝不跟随**。
- `path.relative(realRoot, cand)` 前先确认 `cand` 是 `realRoot` 的真实子路径（前缀 + 分隔符判定）—— 防止逃逸路径被误当作 Blob 文件回收。

### 1.5 测试矩阵（P0-A-44）

| 用例 | 输入 | 期望 |
|---|---|---|
| main×Gen0 | `workspaces/ok/blobs/ab/<hex>` | logicalRef 重建、gen0、kind=main |
| archive×Gen0 | `…/archive/cd/<hex>` | kind=archive, gen0 |
| main×GenN | `…/blobs/ab/<hex>.g3` | gen=3 |
| archive×GenN | `…/archive/cd/<hex>.g7` | gen=7, kind=archive |
| tmp(gen0) | `…/blobs/ab/<hex>.u-tokX.tmp` | gen=0, token=`tokX` |
| tmp(genN) | `…/archive/cd/<hex>.g2.u-tokY.tmp` | gen=2, token=`tokY` |
| 非法 owner | `workspaces/NOTHEX/blobs/ab/<hex>` | INVALID_OWNER_KEY |
| 非法 hash | `…/<hex 62 位>` | INVALID_HEX |
| 未知 kind | `…/misc/ab/<hex>` | UNKNOWN_KIND |
| 非法后缀 | `…/blobs/ab/<hex>.jpg` | ParseError |
| Windows 分隔符 | relative 产出 `\` | 归一为 `/` 后解析成功 |
| 临时 token 匹配/不匹配 | `tmp` token 对应 WRITING(reserve_token) 有/无 | 匹配→跳过；不匹配→回收 |
| symlink 逃逸 | 扫描遇父目录 symlink→BlobRoot 外 | 跳过 + 记录，不跟随 |

---

## 2.【P0-A-45】四面 Facade 的能力交付边界（注入路径证明）

### 2.1 两种能力交付（不靠 `freeze`/`in` 证明隔离）

```ts
// factory.ts —— 内部可信组合根（仅服务层可拿）
export function createStorage(provider: SqliteStorageProvider): TrustedHandles {
  const service       = buildService(provider);        // 5 法
  const maintenance   = buildMaintenance(provider);    // unsafeInternalGet/reconcile/close/blobRef/raw
  const trustedWriter = buildTrustedWriter(provider);  // putWithUpload
  const uploadApi     = buildUploadApi(provider);      // begin/write/commit/abort/physicalPathFor
  return Object.freeze({ service, maintenance, trustedWriter, uploadApi });  // provider 不暴露
}

// 公共服务入口 —— 只交出 service
export function createPublicStorage(provider: SqliteStorageProvider): { service: StorageProvider } {
  return { service: createStorage(provider).service };
}
```

**DI 关系**：
```
[Agent/MCP 运行路径] → 只能调用 createPublicStorage(provider).service
                          └ 拿不到 maintenance / trustedWriter / uploadApi（组合根处不导出）
[受信任服务层]         → 调用 createStorage(provider) 取四面
```
- **不可信路径拿不到其余三面**：`createStorage` 是**内部模块**（不 export 到公共 SPI 出口），公共边界只暴露 `createPublicStorage`。
- **不依赖** `'x' in service === false` 作为隔离证明（那是**运行时兜底**断言，非主机制）。

### 2.2 运行时兜底断言（保留，作防御）

| 断言 | 期望 |
|---|---|
| `'beginUpload' in service` | false |
| `'putWithUpload' in service` | false |
| `'unsafeInternalGet' in service` | false |
| `'trustedWriter' / 'uploadApi' in service` | false |
| service / maintenance / trustedWriter / uploadApi 全 `Object.isFrozen` | true |
| 对任何 facade `Object.setPrototypeOf` / `Object.assign` 注入 | 抛错或无效（无 provider 引用可达） |
| Provider 实例 | **不**在任何 facade 原型链 / 属性上 |

### 2.3 防止上传 token 泄漏

- `UploadHandle.reserveToken` **只在** `uploadApi`/`trustedWriter` 的 trusted 内部流转。
- `service` 的任一方法**不接收** handle、**不返回** token。
- 日志/异常：`TxResult` 序列化时对 `reserve_token`/`reserveToken` 打码（`[redacted]`）。
- D-3 保持：`StorageProvider` 5 法，`putWithUpload` 在 `TrustedStorageWriter`。

### 2.4 P0-B2 隔离回归

- 保持 `'unsafeInternalGet' in service === false`、`createStorage` 返回结构含 service/maintenance。
- `TrustedStorageWriter`/`uploadApi` 新增不影响既有 `P0-B2` 已验收的 `factory.spec.ts` 隔离断言 —— 转换旧断言读取新结构，**不弱化**。

### 2.5 测试（P0-A-45）

| 用例 | 通过公共导出拿其它面？ |
|---|---|
| 公共入口 `createPublicStorage()` | 只能 `.service`；`.maintenance`/`.trustedWriter`/`.uploadApi` 不存在 |
| 内部组合根 `createStorage()` | 四面齐全 |
| 不可信运行路径 | 无法构造 `UploadHandle`（ownerKey 内部摘要 + WeakMap 能力不可见） |
| provider 泄露 | Object.keys/原型链/toString 均无 provider |
| P0-B2 隔离回归 | `factory.spec.ts` 断言更新后仍绿 |

---

## 3.【P0-A-46】WrittenProof 不可伪造 + 安全文件发布 + 事务锁冲突消除

### 3.1 WrittenProof 由内部能力创建（不可由调用方构造）

```ts
// 私有能力：模块级 WeakMap，持有者仅 writeUpload 内部
const proofRegistry = new WeakMap<object, WrittenProofRecord>();
interface WrittenProofRecord {
  ownerKey: string; logicalRef: string; gen: number; kind: 'main'|'archive';
  reserveToken: string; contentHash: string; fileHash: string; sizeBytes: number;
}

export class WrittenProof { private constructor(private readonly _k: object) {} }
// 只在 writeUpload 中构造：
async writeUpload(h: WritingHandle, content: Buffer): Promise<Result<WrittenProof>> {
  if (h.writtenProof !== undefined) throw new InvalidHandle('ALREADY_WRITTEN');   // 防重复写同一 handle
  // …文件写入/校验（见 3.3）…
  const k = {};
  proofRegistry.set(k, { ownerKey:h.ownerKey, logicalRef:h.logicalRef, gen:h.gen,
                         kind:h.kind, reserveToken:h.reserveToken, contentHash:h.contentHash,
                         fileHash, sizeBytes });
  return { ok:true, value: new WrittenProof(k) };
}
```
- **调用方无法** `new WrittenProof`（private ctor）或替换 registry 条目（模块私有 WeakMap，不可达）。
- **凭据绑定**：`record` 内含 owner/ref/gen/kind/token/contentHash —— 校验时**逐一比对**，任何不一致 → `INVALID_HANDLE`。
- **Handle 自动携带**：`WritingHandle` 的 `writtenProof` 由 `writeUpload` 返回后**由 uploadApi 内部注入**（`WritingHandle` 类型 `writtenProof?: WrittenProof`），**不是**写端自动变真 —— 明确写入行为。

### 3.2 commitGeneration 的 DB↔Gen↔Proof 三重校验（消除写锁内读盘）

**事务外**（T2 阶段，无 DB 锁）：
```ts
// readVerified 是「相对引用 + expectedHash → Buffer」的真实签名（已核对源码）
const buf = await blobs.readVerified(h.logicalRef + (h.gen?`.g${h.gen}`:''), h.contentHash);
// 或 genRefFor(h.logicalRef, h.gen)（posix 相对引用）
// 命中：FileVerified = {hash: sha256(buf), size: buf.byteLength}
```

**事务内**（T3，`withTx` 回调，**只同步 SQL，无 async I/O**）：
```ts
withTx(async () => {
  // ① 校验 DB Reservation 身份：owner/ref/gen/token/hash 全匹配且 state='WRITING'
  if (h.type==='writing' && !proofMatches(h)) throw new TransactionAbort({ok:false,error:'STATE_CONFLICT'});
  const ch = db.prepare(
    `UPDATE blob_objects SET state='ACTIVE', reserve_token=NULL, reserve_at=NULL
      WHERE owner_key=:ok AND blob_ref=:ref AND gen=:g AND state='WRITING' AND reserve_token=:tok`
  ).run(…);
  if (Number(ch.changes)!==1) throw new TransactionAbort({ok:false,error:'STATE_CONFLICT'});
  …
});
```
- **事务内不做 readVerified**（避免写锁内 await 读盘）——文件校验全部在 T2 完成。
- **DB↔Gen↔Proof 一致**：`commitGeneration` 的 UPDATE 用（ok,ref,gen,token) 匹配 DB WRITING 行，该方法又要求 `proofMatches(h)`（record 的 contentHash 与 DB content_hash、与磁盘 hashCode 一致）。三者闭环。

### 3.3 安全发布协议必须保留 P0-B2 的 B-* 检查（不绕过）

`writeUpload`/`publishTmp` 复用 `BlobStore.writeAtomic` **原路径**（而非新造）：

| P0-B2/B 组要求 | 承接 |
|---|---|
| Blob Root 边界校验 | `secureResolve` + `contains(realRoot,…)` |
| 父目录 symlink | `secureResolve` 逐级 lstat+realpath |
| 目标 symlink | `writeAtomic` rename 前 `lstat(abs)` 判 symlink → 拒绝 |
| 原子发布 | tmp+rename（`writeAtomic`） |
| 失败临时文件补偿 | `writeAtomic` catch 内 unlink(tmp) |
| 不允许不安全覆盖新 gen | `genRefFor` 路径按 gen 分离 + `writeAtomic` 已有「目标同内容才吞 EPERM/EEXIST」逻辑 |

> **关键**：`writeAtomic` 的 rename 前已对 `abs`（即 `genRefFor`）做 symlink/存在性判断；gen 路径不相交保证覆盖只能发生在「同 gen 内容一致」时（幂等），不会跨 gen 覆盖新代。

### 3.4 已校验文件被迟到写入覆盖的风险与恢复（诚实，不用"扫尾即可"糊弄）

| 风险 | 说明 | 缓解/恢复 |
|---|---|---|
| 事务外验证后、事务内 commit 前，同一 gen 被迟到写入覆盖 | 同 gen 且同 hash → 内容不变（无害）；同 gen 不同 hash → 逻辑异常（hash 冲突）：被覆盖后 DB `content_hash` 仍为原规划值，**不 promote**；后续读修 `readVerified` 失败 → `ARCHIVE_MISSING` + reconcile 走损坏回收 | **不提供绝对文件发布栅栏**（跨进程无锁）。恢复靠：gen 永不复用 + 损坏/缺失的 `ACTIVE` 经 `reconcile.BREAK_ACTIVE` → DELETING+task 回收，不误读 |
| 新 gen 被旧 worker rename 到旧 gen 路径 | §3.3 路径不相交 → 不可能发生 | — |

> **明示**：未提供文件系统层的绝对发布栅栏；一致性强依赖「gen 命名不相交」+「DB 状态门控」+「reconcile 幂等回收」。此为**必须接受的风险面**，不声称零风险。

### 3.5 测试（P0-A-46）

| 用例 | 期望 |
|---|---|
| 外部 `new WrittenProof` | 编译/运行拒绝（private ctor） |
| 构造替换 registry 条目 | 模块 WeakMap 不可达，无法注入 |
| commit 前 proof record 与 handle 任何字段不一致 | `INVALID_HANDLE` |
| commitGeneration 在写锁内触发 readVerified | **禁止**（T-46 用 hook 断言锁内无 async file I/O） |
| writeUpload 到 BlobRoot 外 / symlink 父目 / symlink 目标 / 半写失败 | 均拒绝/回滚（走 writeAtomic 既有行为） |
| 不打码日志含 reserve_token | 断言 `[redacted]` |

---

## 4.【P0-A-47】Sweeper 租约二次校验

### 4.1 固定租约语义（**不允许同 token 续租**）

- `reserve_at` 由 `reserveGeneration` 写一次，**唯一**允许更新 `reserve_at` 的路径是**租约超时接管**（换 token，方案 A）。
- **不允许**「同 token 续租」：若允许，sweeper 事务内只看 token 不够（同一 token 可能被"续租"复活）。
- **固定租约影响**：一次写入超过 `RESERVE_LEASE` 会失去所有权（重建写 = 超时；超时后必须重新 `reserveGeneration`）。写入应在租约内完成（`writeUpload`+`commit` 远小于 10 min）。

### 4.2 事务内二次校验（token + state + **reserve_at 仍过期**）

```ts
BEGIN IMMEDIATE;
// 取当前行（同步 SQL，锁内无 async）
const cur = db.prepare(
  `SELECT owner_key, blob_ref, gen, state, reserve_token, reserve_at
     FROM blob_objects
    WHERE owner_key=:ok AND blob_ref=:ref AND gen=:g`).get(…);
if (!cur || cur.state !== 'WRITING') { ROLLBACK; continue; }                       // 已离开
if (cur.reserve_token !== c.reserve_token) { ROLLBACK; continue; }                // token 变化（接管）
if (cur.reserve_at >= candidate.reserve_at) { ROLLBACK; continue; }               // ★ reserv_at 被刷新 → 租约续期 → 放弃
// 仅当 reserve_at 仍 == 候选（未刷新）才继续（固定租约下应相等；不等即续期过）
const delta = Date.now() - parseSQLiteDate(cur.reserve_at);
if (delta < RESERVE_LEASE_MS) { ROLLBACK; continue; }                              // ★ 租约未过期 → 放弃
// 否则（仍过期、token 未变）→ 执行状态转换
```

### 4.3 时序测试

| 用例 | 步骤 | 断言 |
|---|---|---|
**T-47-A** | Sweeper 读候选，得旧 `reserve_at`(t0) 与 token | 候选持久化含 t0+token |
**T-47-B** | Sweeper 事务外检查文件期间，同 token 续租（reserve_at→t1>t0） | DB `reserve_at=t1` |
**T-47-C** | Sweeper 再入事务 | token 相同但 `reserve_at` 已刷新 → **放弃**，不改状态 |
| F-47-X | 文件在事务外检查后发生变化 | 见 §4.4 |

### 4.4 文件在检查后变化的故障注入 + ACTIVE 不迟到覆盖

- 若文件在事务外检查后、事务内 commit 前被（同 gen 同 hash）覆盖 → 内容不变，无害（校验通过仍 promote）。
- 若被同 gen **不同 hash** 覆盖 → DB `content_hash` 未变 → **不 promote**（`proofMatches` 或 commit 后 read 失败）→ 走损害回收（§3.4）。
- 若新 gen 由迟到发布产生于**旧 gen 路径** → 路径不相交不可能（gen 单调）；若旧 gen 已被 DELETED、迟到发布 canonical → §2.4 扫到并回收，**不当作 ACTIVE**。
- **核心保证**：ACTIVE 只由「持有有效 token 的 commitGeneration」从 WRITING 提升产生；拒不接受「无 token」的迟到 promote。

---

## 5.【P0-A-48】AbortUpload 文件读取异常分支（完整 catch）

```ts
async abortUpload(h: WritingHandle) {
  // 文件探测（事务外），显式区分 5 类
  let probe: 'no-file'|'match'|'mismatch'|'unknown';
  try {
    const buf = await blobs.readVerified(genRefOf(h), h.contentHash);   // 相对ref+期望hash
    probe = buf ? 'match' : 'unknown';
  } catch (e) {
    if (code(e) === 'ENOENT' || e instanceof BlobMissingError)     probe = 'no-file';
    else if (e instanceof BlobHashMismatchError)                   probe = 'mismatch';
    else                                                          probe = 'unknown';  // EACCES/EIO/其他
  }

  if (probe === 'no-file') {
    // 事务A：WRITING→DELETED（清 token），changes===1；无 task
  } else {
    // 'match' | 'mismatch' | 'unknown' 均→事务B：WRITING→DELETING + task（同一事务）
    //   'unknown'(权限/EIO)：按存在但未知处理，进安全回收（不误判无文件）
    //   'mismatch'：回收（不 promote）
  }
  // Rescue 分支：Abort 时若事务内 UPDATE 抛非锁错 → ROLLBACK 后重试；被接管 changes=0 → {action:'lost'} 不影响新代
}
```

| 读取结果 | 分支 | 是否建 task | 是否可 promote |
|---|---|---|---|
| ENOENT / BlobMissing | A | 否 | — |
| Hash 匹配 | B | 是 | 否（abort 语义，不 promote） |
| Hash 不匹配 | B | 是 | 否 |
| EACCES/EIO/其他 | **B(unknown)** | 是 | 否（安全回收，不误判无文件） |
| Reservation 被接管 | changes=0 → lost | 否 | 不影响新代 |

> 全分支**不会漏建 task**（mismatch/unknown 一定走 B）、**误删新代**（lost 不动新代；B 只回收自己的 gen）、**错误 promote**（abort 永不 promote）。

**测试（P0-A-48）**：no-file→无task；match→task；mismatch→task 且不 promote；EACCES/EIO→B(unknown)+task+不误判；lost→不影响新代。

---

## 6.【P0-A-49】Minimize Archive 引用 CAS 完整 EXISTS

### 6.1 完整 EXISTS SQL（事务内，同步）

```sql
UPDATE nodes
   SET content_state='MINIMIZED',
       stub_summary   = COALESCE(stub_summary, :summary),
       minimized_blob_ref  = :archiveRef,       -- 逻辑引用（不含 gen）
       minimized_blob_hash = :archiveHash
 WHERE revision_id = :rid
   AND version_state = 'CURRENT'
   AND content_state = 'FULL'
   AND EXISTS (
     SELECT 1
       FROM blob_refs r
       JOIN blob_objects o ON o.owner_key=r.owner_key AND o.blob_ref=r.blob_ref AND o.gen=r.gen
      WHERE r.owner_key    = :ok
        AND r.blob_ref     = :archiveRef
        AND r.revision_id  = :rid
        AND r.kind         = 'archive'
        AND r.gen          = :genA
        AND o.state        = 'ACTIVE'
   );
```
校验项：owner_key / blob_ref / revision_id / **kind='archive'** / **gen** / blob_objects.state='ACTIVE'。

### 6.2 `registerArchiveForMinimize` 演进（避免新旧逻辑分叉）

```ts
// 现状（v1/v2.2.1）：registerBlobRef(…, {kind:'archive'})  无 gen
// v2.2.3 统一入口：
async function registerArchiveGen(db, args:{ ok, archiveRef, archiveHash, nodeId, revisionId, gen, handleType }) {
  // WritingHandle → 事务内：commitGeneration(gen, token) 优先，再 registerBlobRef(archive, gen)
  // ReuseHandle  → 事务内：仅 registerBlobRef(archive, gen)（对象已 ACTIVE）
  // 统一：registerBlobRef(db,{ ok, blobRef: archiveRef, nodeId, revisionId, kind:'archive', gen, contentHash })
  // 并校验：blob_objects(ok, archiveRef, gen).state==='ACTIVE'
}
```
- **移除**旧无-gen 的 `registerArchiveForMinimize` 分支；Minimize 只走 `registerArchiveGen`。
- 复用的 ACTIVE archive：`reserveGeneration` 返回 `ReuseHandle`，只登记引用，**不新建不覆盖**。

### 6.3 测试

| 用例 | 期望 |
|---|---|
| WritingHandle | commit→registerBlobRef(archive,gen)→CAS(EXISTS 命中) |
| ReuseHandle | 只 register → CAS(EXISTS 命中)，不新建/覆盖共享 |
| CAS 失败 | TransactionAbort 回滚：registerBlobRef 与 commitGeneration 都撤，后续 abortUpload(仅 Writing) |
| 共享 archive 不误删 | ReuseHandle 失败仅回滚事务，不调 abortUpload |

---

## 7. §10 自检表更新（P0-A-37 .. P0-A-49）

| 编号 | 关键要求 | 章节 | 闭环 |
|---|---|---|---|
| **37** | abort 两分支互斥 SQL、同事务对象+task、token 校验、unlink 事务后 | §1 (v2.2.2)/§5(48 复述) | ✅ |
| **38** | DELETED 迟到文件→DELETING+task；gen0/genN/tmp 扫描分离 | §2 (v2.2.2) + **§1(44)** | ✅ |
| **39** | Minimize 补 registerBlobRef(archive,gen)+CAS EXISTS；不误删共享 | **§6(49)** | ✅ |
| **40** | WrittenProof 不可伪造、commit 双确认、FS+DB | **§3(46)** | ✅ |
| **41** | StorageProvider 5 法 + TrustedStorageWriter；运行时边界 | **§2(45)** | ✅ |
| **42** | sweep 锁内无 async I/O、五阶段、token 二次校验 | (v2.2.2 §6) + **§4(47)** | ✅ |
| **43** | 离 WRITING 清 token/reserve_at；Down 分类 | (v2.2.2 §7) | ✅ |
| **44** | 五段路径按 seg[2]=kind、跨平台归一化、token/gen 真实提取、symlink 防护 | **§1** | ✅ |
| **45** | 公共入口 vs 内部组合根；不可信路径拿不到三面；token 不泄漏 | **§2** | ✅ |
| **46** | WrittenProof 私有能力、写锁内不读盘、保留 P0-B2 文件安全、迟到覆盖风险明示 | **§3** | ✅ |
| **47** | 固定租约、事务内复核 reserve_at、T-47-A/B/C | **§4** | ✅ |
| **48** | abort EA/CESS/IO 等完整 catch、未知按安全回收 | **§5** | ✅ |
| **49** | Minimize EXISTS 全条件、registerArchiveGen 统一入口 | **§6** | ✅ |

### 必须明示的残余风险（不声称无风险）

1. **文件系统层无绝对发布栅栏**（§3.4）：一致性靠 gen 命名不相交 + DB 状态门控 + reconcile 幂等回收；不保证文件系统级不可绕过的发布隔离。
2. **`RESERVE_LEASE` 固定值未标定**：默认 10 min，超长写入会失权需重写。
3. **NTP 回拨**可致 `reserve_at` 误判（未实现 monotonic）。
4. **`sweepOrphanFiles` 全盘扫描成本**未做增量优化。
5. **多进程同时 migrate 无锁**（既有限制）。
6. **`.gN` 路径长度**未压测。
7. **公共 SPI 出口收敛**：需在 `index.ts` 保证只导出 `createPublicStorage`，不导出 `createStorage`（防误用）——实现期务必核对。
8. **旧 `.del-*`（v1）接口**保留但**不再纳入主链路**；是否删除由后续阶段决定。

---

**本轮仅提交本设计文件。收到明确实施批准前，不修改 `src/**`、不开发 Migration 006、不进入 P3/P4/P5。**