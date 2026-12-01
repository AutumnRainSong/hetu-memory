# 河图 HeTu · P0-A v2.2.4 最终实现批准前定点修订

> **基线**：`120d08c`（v2.2.3）　**性质**：定点修订，**零 `src/**` 改动**
> **保留**：v2.2.2/v2.2.3 全部已认可方向（P0-A-37..49）
> **本文**：P0-A-50..55 六项，合并 §12 自检表至 P0-A-55
> **实据已核对**：`writeAtomic tmp 命名`、`BlobStore.read/readVerified 错误包装`、`factory.ts createStorage`、`package.json`（无 exports 白名单）、`sqlite-provider.ts withTx`

---

## 0. 六项总览

| 编号 | v2.2.3 缺陷 | v2.2.4 结论 |
|---|---|---|
| **50** | parsePhysicalPath 只声明正则不执行；Scanner 临时命名 `.u-<token>.tmp` 与实际 `writeAtomic` 的 `.tmp-<pid>-<ts>-<rnd>` **不一致** | 完整可执行算法 + **统一临时命名策略**（上传走保留 token 的临时名；Scanner 兼容两者 + 关联规则） |
| **51** | `createStorage` 仍是 export 却声称不外导，矛盾 | 真封闭：**唯一公共入口 `createPublicStorage` 只给 service**；内部组合根不导；package `exports` 白名单 |
| **52** | `BlobStore.read()` 把 EACCES/EIO 也包成 `BlobMissingError`，AbortUpload 分类失效 | 修订 read/readVerified 错误语义保留原始 IO/Path 错误；abort 只对 ENOENT 走 no-file |
| **53** | writeAtomic 的 POSIX `rename` 可无条件替换普通文件目标 | 新增 **no-replace 发布语义**（目标不存在才新建；已存在同 hash 幂等；不同 hash 拒绝） |
| **54** | WeakMap key 是普通 object + 可读 `_k` 属性，可复制伪造 | 改 **`WeakMap<WrittenProof, Record>` + Object.freeze(proof) + 无 `_k`** |
| **55** | `reserve_at` 用 `>=` 比较，未要求精确一致 | 改**精确相等**比较；T-47-B 标注为违规注入 |

---

## 1.【P0-A-50】可执行 PhysicalPath 解析 + 统一临时命名

### 1.1 完整可执行算法

```ts
import { relative, posix } from 'node:path';

export class ParseError extends Error { constructor(public readonly type: string){super(type);this.name='ParseError';} }

const RE_OWNER = /^[0-9a-f]{32}$/;
const RE_SLOT  = /^[0-9a-f]{2}$/;
const RE_HEX   = /^[0-9a-f]{64}$/;
const RE_GEN   = /\.g(?<gen>\d+)(?=$|\.u-)/;             // 正整数，锚定文件末尾或 .u- 前
const RE_TMP   = /\.u-(?<tok>[A-Za-z0-9._-]+)\.tmp$/;    // 临时文件 token 从文件名真实提取
const RE_LEGACY_TMP = /\.tmp-\d+-\d+-[0-9a-z]+$/;        // 兼容 writeAtomic 现命名

export type ParsedPhysical =
  | { type:'canonical'; logRef:string; kind:'main'|'archive'; gen:0; tmp?:false }
  | { type:'genN';      logRef:string; kind:'main'|'archive'; gen:number; tmp?:false }
  | { type:'tmp';       logRef:string; kind:'main'|'archive'; gen:0|number; token:string|'__legacy'; tmp:true };

export function parsePhysicalPath(realRoot: string, canonicalAbs: string): ParsedPhysical {
  // ① 归一化相对路径（跨平台）
  const rel = relative(realRoot, canonicalAbs).split('\\').join('/');   // Windows → '/'
  if (rel.startsWith('../') || rel.includes('/../')) throw new ParseError('ESCAPE');
  // ② containment（真实路径前缀）
  if (!(canonicalAbs === realRoot || canonicalAbs.startsWith(realRoot + '/'))) throw new ParseError('OUT_OF_ROOT');

  const seg = rel.split('/');
  if (seg.length !== 5 || seg[0] !== 'workspaces') throw new ParseError('SHAPE');
  if (!RE_OWNER.test(seg[1])) throw new ParseError('INVALID_OWNER');
  const kind = seg[2]==='blobs' ? 'main' : seg[2]==='archive' ? 'archive' : (()=>{throw new ParseError('UNKNOWN_KIND')})();
  if (!RE_SLOT.test(seg[3]))    throw new ParseError('INVALID_SLOT');
  const fname = seg[4];
  // hash 分段必须 == 文件名 hash 前两位
  const base = fname.replace(RE_GEN,'').replace(RE_TMP,'').replace(RE_LEGACY_TMP,'');   // 去 后缀
  if (!RE_HEX.test(base)) throw new ParseError('INVALID_HASH');
  if (base.slice(0,2) !== seg[3]) throw new ParseError('SLOT_MISMATCH');               // 关键校验

  // ③ 三类解析
  const g = fname.match(RE_GEN);
  const tmpMatch = fname.match(RE_TMP);
  const legacy = !tmpMatch && RE_LEGACY_TMP.test(fname);
  const gen = g ? safeGen(g.groups!.gen, fname) : 0;              // safeGen 拒绝非安全整数/前导零歧义
  const logRef = `workspaces/${seg[1]}/${seg[2]}/${seg[3]}/${base}`;
  if (tmpMatch || legacy) return { type:'tmp', logRef, kind, gen, token: tmpMatch? tmpMatch.groups!.tok : '__legacy', tmp:true };
  if (g) return { type:'genN', logRef, kind, gen, tmp:false };
  return { type:'canonical', logRef, kind, gen:0, tmp:false };
}

function safeGen(s: string, f: string): number {
  if (!/^(0|[1-9]\d*)$/.test(s)) throw new ParseError('INVALID_GEN');      // 拒绝 '-1'、'1e3'、' 3'
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 1) throw new ParseError('INVALID_GEN'); // 正整数+安全
  return n;
}
```

**错误总表**（任一非法即拒绝解析）：SHAPE / OUT_OF_ROOT / ESCAPE / INVALID_OWNER / UNKNOWN_KIND / INVALID_SLOT / **SLOT_MISMATCH** / INVALID_HASH / INVALID_GEN / INVALID_TOKEN。

### 1.2 统一临时命名（解决写入器/扫描器命名不一致）

**决策：双轨解析 + 上传统一走带 token 命名。**

- **新上传路径**：`writeUpload` 用**保留 token 的临时名** `genRefOf(h) + \`.u-\${h.reserveToken}.tmp\``（经 `safePublish` 发布，见 §4/§1.3）→ Scanner 用 `RE_TMP` 精确关联到 `WRITING(reserve_token=token)`。
- **兼容旧路径**：现有 `writeAtomic` 用 `.tmp-<pid>-<ts>-<rnd>`（实测 `blob-store.ts:204`）。Scanner 以 `RE_LEGACY_TMP` 识别，并按「其对应正式路径」关联：若正式 `genRefOf` **无** WRITING/ACTIVE/DELETING 对象 → 视为孤儿回收；若**有**活跃对象但无 `reserve_token`（旧路径写完成）→ 跳过（属正常已 commit 或活跃写）。

**关联规则（Scanner）**：
```
tmp 文件 → 解析出 logRef/gen/token
  token != '__legacy'：查 blob_objects(ok,ref,gen) 的 reserve_token
      === token → 跳过（合法进行中 Reservation）
      !== token / 无 WRITING 行 → 孤儿 → unlink(tmp)
  '__legacy'：查 (ok,ref,gen) 是否有 ACTIVE/WRITING/DELETING
      有 → 跳过（写已完成/进行中）
      无 → 孤儿 → unlink(tmp)
```

> 这样写入器与扫描器**统一**：新写经 `safePublish`（带 token 临时名），Scanner 兼容历史 `writeAtomic` 命名并给出明确关联。

### 1.3 上传安全发布（safePublish）—— 统一命名 + P0-B2 保护

```ts
async safePublish(h, content): Promise<WrittenProof> {
  const refGen = genRefOf(h);                       // e.g. workspace.../blobs/ab/<hex>.g0
  const tmpRef = refGen + `.u-${h.reserveToken}.tmp`;
  await blobs.secureWriteFromTmp(tmpRef, refGen, content);   // 见 §4；自带 Root/symlink/no-replace + tmp 清理
  return issueProof(h, refGen, content);                     // 见 §5
}
```

---

## 2.【P0-A-51】真正封闭公共 Facade 导出边界

### 2.1 唯一公共入口 + 内部组合根（消除 `createStorage` export 矛盾）

```ts
// src/storage/internal/factory.ts  —— 内部模块，不 export 到公共 SPI
export function createStorage(provider): TrustedHandles { // maintenance/trustedWriter/uploadApi 只在此
  … 构造四面，Object.freeze …
}
// src/storage/internal/index.ts  —— 只 `export { createStorage }`（不 export 到公共出口）

// src/storage/public.ts  —— 唯一公共入口
import { createStorage } from './internal/factory.js';
export function createPublicStorage(provider): { readonly service: StorageProvider } {
  return { service: createStorage(provider).service };
}
// 不再 export createStorage、不再 export uploadApi/trustedWriter 到公共边界
```

- **内部可信组合根交付**：真实受信任服务层 `import { createStorage } from './internal/factory.js'`（内部路径），取 `maintenance/trustedWriter/uploadApi`。
- **Agent/MCP 注入路径**：只能 `import { createPublicStorage } from './public'` → 手里只有 `service`。**DI 结构保证**：若尝试 `import ... from './src/storage/internal/factory.js'` 被 package `exports` 白名单拦下（见 2.2）。

### 2.2 package.json `exports` 白名单

```json
{
  "exports": {
    ".": { "import": "./dist/storage/public.js" },
    "./storage": { "import": "./dist/storage/public.js" },
    "./storage/*": {
      "import": "./dist/storage/*.js",
      "types": "./dist/storage/*.d.ts"
    },
    "./storage/internal/*": null          /* ★ 显式拒绝内部 */
  }
}
```
- 外部包（及 `tests` + `src` 模拟 Agent 注入）`import 'pkg/storage/internal/factory'` → **解析失败**（`exports` 命中 `null`）。
- **避免深层路径导入**：`export` 白名单 + `types` 屏蔽 + 构建期 `rollup` 不把 internal 打进公共 bundle。

### 2.3 测试（P0-A-51）

| 用例 | 期望 |
|---|---|
| 公共入口 `createPublicStorage()` | 只有 `.service`，5 法 |
| `service` 无 `maintenance/trustedWriter/uploadApi` | `in` 全 false（运行时兜底）|
| 公共包路径导入 internal | **import 解析失败**（exports null）|
| 内部 trusted 层 import internal | 可取得四面 |
| Agent/MCP 注入路径 | 无可信内部能力（DI 只给 service）|
| UploadHandle/Token 流进 Agent DTO | 不出现（public 类型无 handle）|
| P0-B2 `factory.spec.ts` 隔离回归 | 断言转换后仍绿（不弱化）|

---

## 3.【P0-A-52】修正 read/readVerified 错误语义（保留 IO/Path 错误）

### 3.1 现缺陷（实据）

`blob-store.ts:246-251`：`read()` 的 `catch {}` 把 **所有** readFile 错误包成 `BlobMissingError` → EACCES/EIO 被当作"不存在" → AbortUpload 的 catch 分类失效。

### 3.2 修订：分层错误

```ts
async read(ref: string): Promise<Buffer> {
  const abs = await this.secureResolve(ref);          // 可能抛 BlobPathError（保留原文）
  let raw: unknown;
  try { raw = await readFile(abs); }
  catch (e: any) {
    if (e?.code === 'ENOENT') throw new BlobMissingError(`... 不存在 ${ref}`);
    if (e?.code === 'EACCES' || e?.code === 'EIO' || e?.code === 'EPERM')
      throw new BlobIOError(`IO_ERROR: ${ref} (${e.code})`, e);   // ★ 新增：保留原始 class/被包装
    throw e;                                              // 其它原样
  }
  return raw as Buffer;
}
// BlobHashMismatchError 由 readVerified 在校验时抛（保留）
```

新增错误类型：`BlobIOError extends Error { code:'BLOB_IO_ERROR'; cause: unknown }`。

### 3.3 AbortUpload 正确分类（P0-A-48 在 52 上的落地）

```ts
let probe:'no-file'|'match'|'mismatch'|'unknown';
try {
  await blobs.readVerified(genRefOf(h), h.contentHash);
  probe='match';
} catch (e) {
  if (e instanceof BlobMissingError)            probe='no-file';      // 仅 ENOENT
  else if (e instanceof BlobHashMismatchError)  probe='mismatch';
  else if (e instanceof BlobIOError || e instanceof BlobPathError) probe='unknown';  // EACCES/EIO/Path → 安全回收
  else probe='unknown';
}
// no-file → 分支A(无 task)；其余单 task/已接管
```

### 3.4 测试（P0-A-52）

| 注入 | 期望 |
|---|---|
| ENOENT | no-file → **无 Task** |
| EACCES | unknown → **有 Task**（安全回收）|
| EIO | unknown → **有 Task** |
| HashMismatch | mismatch → **有 Task**，不 promote |
| BlobPathError(symlink) | unknown → **有 Task**，不误判 no-file |
| lost(被接管) | changes=0 → 不影响新 Gen |

---

## 4.【P0-A-53】正式 Generation 不可覆盖发布（no-replace）

### 4.1 现缺陷（实据）

`blob-store.ts:197-238 writeAtomic`：POSIX `rename(tmp, abs)` **可无条件替换普通文件**目标（仅对 symlink/非 ENOENT 做了处理；同内容只在 `EPERM/EEXIST` 分支吞掉）。不满足「已存在不同 hash 必须拒绝」。

### 4.2 no-replace 发布语义（safePublish/secureWriteFromTmp）

```ts
async secureWriteFromTmp(tmpRef: string, finalRef: string, content: Buffer): Promise<{ok:true}> {
  const tmpAbs  = await this.secureResolve(tmpRef);
  const finalAbs= await this.secureResolve(finalRef);
  // ① Root + 父目录 symlink（secureResolve 已做）
  await mkdir(dirname(tmpAbs), {recursive:true});  // tmp 归属目录
  await this.writeLegacyTmp(tmpAbs, content);       // 写入 tmp（真实 pending）
  // ② 目标存在性检查（no-replace）
  let finalState: 'absent'|'same'|'diff';
  try {
    const st = await lstat(finalAbs);
    if (st.isSymbolicLink()) throw new BlobPathError(`... 目标为 symlink ${finalRef}`);
    const cur = sha256(await readFile(finalAbs));
    finalState = cur === sha256(content) ? 'same' : 'diff';
  } catch (e:any) {
    if (e?.code==='ENOENT') finalState='absent'; else if (e instanceof BlobPathError) throw e; else throw new BlobIOError(...,e);
  }
  if (finalState==='same') { await unlink(tmpAbs).catch(()=>{}); return {ok:true,idempotent:true}; }  // 幂等
  if (finalState==='diff') { await unlink(tmpAbs).catch(()=>{}); throw new BlobPublishConflict(finalRef); } // ★ 拒绝覆盖
  // ③ absent → 原子发布（先再确认仍在无；临时文件 cleanup）
  await this.confirmAbsent(finalAbs);                 // rename 前再 lstat（缩小 TOCTOU）
  await rename(tmpAbs, finalAbs);                     // 此刻前方已无文件 → 创建语义
  return {ok:true};
}
// BlobPublishConflict extends Error { code:'BLOB_PUBLISH_CONFLICT' }
```

**no-replace 跨平台**：不依赖 `rename` 报错；由**发布前 `lstat` 分类**（absent/same/diff）+ **`confirmAbsent`** 决定动作 → Linux/Windows 语义一致。
- **保留**：Blob Root / 父目录 symlink / 目标 symlink / tmp 清理保护（`secureResolve` + `writeLegacyTmp` 自清）。

### 4.3 commitGeneration（结合 §3/v2.2.3）

```sql
-- 事务内（同步）；文件校验在 §3 事务外已完成
UPDATE blob_objects SET state='ACTIVE', reserve_token=NULL, reserve_at=NULL
 WHERE owner_key=:ok AND blob_ref=:ref AND gen=:g
   AND state='WRITING' AND reserve_token=:tok AND content_hash=:hash;   -- ★ 加 content_hash
-- changes===1 才成功
```

### 4.4 事务外校验后不再被同代写入覆盖 —— 解释（不得只靠扫尾）

- 正式文件 `finalRef` 一旦发布（absent→rename 成立）即为**不可覆盖**：后续任何 `safePublish(同 gen)` 走 no-replace：目标已存在 → `same`(幂等) 或 `diff`(拒绝)。**不存在**「同 gen 不同内容覆盖」路径。
- 旧 worker 迟到发布到 `gOld`：路径不相交 + no-replace → 若 `gOld` 已有 ACTIVE（内容已定）→ `diff` 拒绝；若无（已被 DELETED+回收）→ `absent` 可写，但 DB 无有效引用，sweep 回收。
- **剩余风险（明示）**：无文件系统绝对栅栏防「进程在 rename 语义内绕过」，但**发布本身**已由 no-replace 保证「正式 gen 一旦存在不可替换」；ACTIVE 若文件缺失/损坏 → `readVerified` 失败 → reconcile `BREAK_ACTIVE` → DELETING+task 回收（恢复路径，非"扫尾即可"，是确定性检测+回收）。

---

## 5.【P0-A-54】WrittenProof 运行时不可伪造

### 5.1 现缺陷

`WeakMap<object, Record>` + `_k` 属性可被复制；`private _k` 仅 TypeScript 层。

### 5.2 修订：`WeakMap<WrittenProof, Record>` + freeze + 无公开 key

```ts
const proofRegistry = new WeakMap<WrittenProof, ProofRecord>();

export class WrittenProof {
  // NO public/private ctor 字段 —— 开放 ctor 仍可 new，但 WeakMap 无条目 → 校验必失败
  constructor() {}
  // 无 _k 属性；只有 registry 能登记
}
interface ProofRecord {
  ownerKey, logicalRef, gen, kind:'main'|'archive',
  reserveToken, contentHash, fileHash, sizeBytes
}

function issueProof(h, finalRef, content): WrittenProof {
  const p = new WrittenProof();
  Object.freeze(p);                                   // 防扩展
  proofRegistry.set(p, { ownerKey:h.ownerKey, logicalRef:h.logicalRef, gen:h.gen, kind:h.kind,
                         reserveToken:h.reserveToken, contentHash:h.contentHash,
                         fileHash: sha256(content), sizeBytes: content.byteLength });
  return p;
}
function proofMatches(p: WrittenProof, expect: ProofExpect): boolean {
  const r = proofRegistry.get(p);                     // 伪造对象 → undefined → false
  if (!r) return false;
  return r.ownerKey===expect.ownerKey && r.logicalRef===expect.logicalRef && r.gen===expect.gen
      && r.kind===expect.kind && r.reserveToken===expect.reserveToken
      && r.contentHash===expect.contentHash;
}
```

- 伪造：外部 `new WrittenProof`、`as any`、`Object.create(proto)`、复制属性、替换 handle.writtenProof — 因 **WeakMap 无条目**（或条目与 handle/token/hash 不匹配）→ `proofMatches=false`。
- **只有 uploadApi 内部 `issueProof` 能登记**（README 级约束 + 内部模块不导出 `issueProof`）。
- commitGeneration 的 DB UPDATE 含 `content_hash=:hash`（§4.3）；若 DB `content_hash ≠ handle.contentHash` → `changes===0` → 拒绝。

### 5.3 伪造测试

`new WrittenProof()`、`as any`、`Object.create`、复制属性、替换 handle.writtenProof、跨 handle 用不同 token 的 Proof、Proof 与 DB content_hash 不一致 → **全部 `proofMatches=false` → 提交拒绝**。

---

## 6.【P0-A-55】Sweeper `reserve_at` 精确一致 + T-47-B 语义

### 6.1 修订条件（精确相等，取消 `>=`）

```sql
SELECT owner_key, blob_ref, gen, state, reserve_token, reserve_at
  FROM blob_objects WHERE owner_key=:ok AND blob_ref=:ref AND gen=:g;
```
```ts
if (cur.state !== 'WRITING')                    throw_abandon();  // 已离开
if (cur.reserve_token !== c.reserve_token)      throw_abandon();  // token 变化
if (cur.reserve_at      !== c.reserve_at)       throw_abandon();  // ★ 精确一致（任何刷新即放弃）
if (now - parse(cur.reserve_at) < RESERVE_LEASE_MS) throw_abandon(); // 租约仍未过期
// 否则：仍 WRITING + token 精确一致 + reserve_at 精确一致 + 租约已过期 → 才回收
```

### 6.2 T-47-B 语义说明（审查要求）

> T-47-B 若**直接 UPDATE 库的 reserve_at**，是**违反固定租约规则的异常注入**（进入"token 未变但 reserve_at 被篡改"的异常态），**不是**合法续租 API。
> 合法路径中 `reserve_at` **只在**租约超时接管（换 token）时更新 —— 因此空闲 ReservVM 的 token 与 reserve_at 组合稳定；Sweeper 必须以两者**同时精确一致**才回收。

---

## 7. Minimize CAS 补充核验（建议采纳）

v2.2.3 §6.1 EXISTS 基础上追加：

```sql
... AND EXISTS (
  SELECT 1 FROM blob_refs r
   JOIN blob_objects o ON o.owner_key=r.owner_key AND o.blob_ref=r.blob_ref AND o.gen=r.gen
  WHERE r.owner_key=:ok AND r.blob_ref=:archiveRef AND r.revision_id=:rid
    AND r.kind='archive' AND r.gen=:genA
    AND o.state='ACTIVE'
    AND o.content_hash=:archiveHash          -- ★ 追加：内容 hash 一致
    AND r.node_id=:nid                       -- ★ 追加：与当前 node 对应
)
```
- 拒绝其他节点/其他内容引用满足 CAS。
- **ReuseHandle 失败**：只回滚事务，**不调 abortUpload**（不删共享）。

---

## 8. 测试矩阵（P0-A-50..55 汇总）

| 编号 | 场景 | 期望 |
|---|---|---|
**50-A** | main×Gen0 / archive×Gen0 / ×GenN / tmp(gen0,genN) | 解析 + logicalRef 重建 |
**50-B** | slot 与 hash 前两位不一致 | `SLOT_MISMATCH` |
**50-C** | 非法 gen / token / hash / owner | 各 ParseError |
**50-D** | Windows/Linux 分隔符 | 归一化后一致 |
**50-E** | writeAtomic 实际临时文件 `.tmp-<pid>-<ts>-<rnd>` | `RE_LEGACY_TMP` 识别 + 关联 |
**50-F** | 有效 Reservation token / 孤儿 token 匹配 | 匹配→跳过；不匹配→回收 |
**50-G** | symlink escape | 跳过+记录，不跟随 |
**51** | 公共入口只 service / internal 不可导入 / trusted 可取 / Agent 不可取 / handle 不流 DTO | 全部成立 |
**52** | read 错误分层；abort ENOENT/EACCES/EIO/HashMismatch/Path/lost | 按 §3.4 |
**53** | no-replace absent/same/diff；confirmAbsent；target=symlink; tmp 清理 | 符合 §4.2 |
**54** | 5 种伪造 WrittenProof | 全拒 |
**55** | reserve_at 精确一致；租约未过期放弃；T-47-B 违规注入 | 符合 §6 |

---

## 9. 对现有代码改动位置（施工图）

| 文件 | 改动 | 对应 |
|---|---|---|
| `blob-store.ts` | `read`/`readVerified` 分层错误；`secureWriteFromTmp`(no-replace)；`BlobPublishConflict`；`BlobIOError`；解析辅助供 Scanner 内部用 | 52/53 |
| 新增 `parse-physical.ts` | `parsePhysicalPath`/`parseBase` 可执行实现 | 50 |
| `blob-lifecycle.ts` | `sweepOrphanFiles` 用 parse-physical + 双轨临时；`abortUpload` 用新错误分类；commitGeneration 加 content_hash | 50/52/53 |
| `maintenance.ts` | `BlobUploadApi.writeUpload → safePublish(带 token 临时名)`；`WrittenProof` 新实现 | 50/54 |
| 新增 `internal/factory.ts` + `public.ts` | 真封闭导出；`createPublicStorage` 唯一公共入口 | 51 |
| `package.json` | `exports` 白名单（internal → null） | 51 |
| `spi.ts` / `factory.ts` | 保留 5 法；`ServiceProvider` 不变；迁移 test import 路径 | 51 |
| `sqlite-provider.ts` | commitGeneration 事务内同步 SQL + content_hash 条件 | 53 |
| `lifecycle-cas.ts` | Minimize EXISTS 追加 content_hash/node_id | 7 |
| `types.ts` | `BlobPublishConflict`、`BlobIOError`、`WrittenProof`(WeakMap 版本) | 52/54 |
| `preflight.ts`/`migrate.ts` | token 分类、三表 `.gN`、preflight 自适应 gen | (沿用) |

---

## 10. 残余风险（明示，不声称零风险）

1. **无文件系统绝对发布栅栏**：no-replace 保证"正式 gen 一旦存在不可替换（同 gen 不同内容拒绝）"，但无法防"进程在 rename/verify 间隙绕过"；恢复靠确定性的 `BREAK_ACTIVE`+回收（§4.4）。
2. **`RESERVE_LEASE` 未标定**（默认 10 min）。
3. **NTP 回拨**：单调时间未实现，`reserve_at` 误判风险存在。
4. **双轨临时命名**：历史 `writeAtomic` 临时留存走 legacy 关联；若升级前有残留且无对象 → 按孤儿回收，但无法反推原 Reservation（信息已失）—— 属接受边界。
5. **`.gN` 路径长度 / 多进程 migrate 无锁**（沿用）。
6. **`sweepOrphanFiles` 全盘扫描成本**未优化。

---

## 11. 自检表（P0-A-37 .. P0-A-55）

| 编号 | 关键要求 | 章节 | 闭环 |
|---|---|---|---|
| 37..43 | v2.2.2 已认可（abort/回收/minimize/token/facade/sweep 语义） | 沿用 | ✅ |
| 44..49 | v2.2.3 已认可（路径/facade/proof/lease/abort/minimize-exists） | 沿用 | ✅ |
| **50** | 可执行解析；三类文件；slot==hash[0:2]；gen/token 严格校验；跨平台；symlink；writeAtomic 临时命名统一 | §1 | ✅ |
| **51** | 唯一公共入口只 service；internal 不可导入；package exports；token 不流 DTO | §2 | ✅ |
| **52** | read 分层错误；abort 只对 ENOENT 走 no-file；EACCES/EIO→task | §3 | ✅ |
| **53** | no-replace absent/same/diff；confirmAbsent；跨平台；不能覆盖不同 hash；保留 B-* 保护 | §4 | ✅ |
| **54** | WeakMap<proof,record>+freeze+无 `_k`；只内部登记；proofMatches 全字段；DB 含 content_hash | §5 | ✅ |
| **55** | reserve_at 精确一致；租约未过期放弃；T-47-B 违规语义 | §6 | ✅ |
| — | Minimize EXISTS 补 content_hash/node_id；ReuseHandle 不 abort | §7 | ✅ |

---

**本轮仅提交本设计文件。收到明确实施批准前，不修改 `src/**`、不开发 Migration 006、不进入 P3/P4/P5。**