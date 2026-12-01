# 河图 HeTu · P0-A v2.2.5 最终实现批准前定点整改

> **基线**：`d59bb73`（v2.2.4）　**性质**：最后一轮定点整改，**零 `src/**` 改动**
> **保留**：v2.2.4 全部已认可方向（P0-A-50..55 + 此前的 37..49）
> **本文**：P0-A-56..60 五项，合并自检表至 P0-A-60
> **证据边界**：已核对当前 BlobStore、Factory、Provider 和构建配置。§1 区分 OS 原语探测与待执行的双平台验收。本文 API、SQL 和故障注入结果栏均为设计及预期判据，不是源码测试结果。

---

## 0. 本轮五项

| 编号 | v2.2.4 缺陷 | v2.2.5 结论 |
|---|---|---|
| **56** | `lstat→confirmAbsent→rename` 仍有 TOCTOU | **改用同文件系统 `link(tmp,final)` 原子 no-replace + `unlink(tmp)`**；不支持 no-replace 的文件系统失败关闭 |
| **57** | WrittenProof 未强制 `sha256(content)===contentHash` | safePublish 发布前 Hash 校验；issueProof 只对 hash 匹配的正式文件签发；proofMatches 加 fileHash 且三 hash 一致 |
| **58** | legacy GenN 临时解析错误（`.g7.tmp-…` 的 `.g7` 残留） | 先分离 tmp 后缀再解析 `.gN` 再验 64hex；legacy 有限清理规则 |
| **59** | `build=tsc --noEmit` **不产生 dist**，exports 无法构建交付 | 改为 `tsc -p tsconfig.build.json`（emit dist/）；合法 JSON exports + `internal: null` |
| **60** | Minimize EXISTS 依赖调用方 `:nid` 传对 | EXISTS 用 `r.node_id=nodes.node_id AND r.revision_id=nodes.revision_id` 自关联 |

---

## 1.【P0-A-56】真正原子 no-replace 发布

### 1.1 线性化点与适用范围

正式路径来自私有 handle 的 `genRefFor(logicalRef,gen)`：g0 无后缀，g>0 为 `.gN`。唯一可创建正式名的操作是 `node:fs/promises.link(sealedTmpAbs, finalAbs)`。竞争由文件系统在创建目录项时裁决；目标存在时不替换。**不使用**普通 rename、先确认不存在再写、覆盖式 copy 或先创建空 final 再填内容。切换前停用/排空旧 writer 与旧 worker，禁止旧 rename 写路径和新协议并行写受管 Root。

| 平台依据 | 已知与待验证 |
|---|---|
| Linux：[link(2)](https://man7.org/linux/man-pages/man2/link.2.html) 规定已有 `newpath` 不会被覆盖；[libuv Unix](https://github.com/libuv/libuv/blob/v1.x/src/unix/fs.c) 调用 `link(old,new)` | 支持硬链接的同一文件系统上，已占用名返回 `EEXIST`。核对了文档和调用映射；本机无 Linux 发行版，**未在 Ubuntu 实测**。 |
| Windows：[CreateHardLinkW](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-createhardlinkw) 要求同卷；[libuv Windows](https://github.com/libuv/libuv/blob/v1.x/src/win/fs.c) 调用该 API，[错误映射](https://github.com/libuv/libuv/blob/v1.x/src/win/error.c) 将已有目标映射为 `EEXIST` | 本轮 Windows、Node v24.15.0 临时目录做了 OS 原语探测：两次并发 link（同字节、不同字节）均恰一次创建、一次 `EEXIST`；删除两个临时名后 final 保留胜者字节。这不是 HeTu 源码测试、Node 22 双平台 CI 或所有卷的认证。 |

要求 tmp/final 在**同一已核验的真实父目录、同一挂载/卷**，不是仅比较两个路径前缀。实际部署卷须通过同目录 link、已占用目标不变、清 tmp 后 final 完整的能力探测；未认证的网络/用户态文件系统不在支持集。`EXDEV`、不支持、权限或结果未知，保留原始错误码、失败关闭；不把 `EPERM` 一律当作“不支持”或“文件存在”。没有降级发布路径。

### 1.2 T2 算法（均在数据库事务外）

```text
从私有 Handle 派生 finalRel；tmpRel = finalRel + '.u-' + reserveToken + '.tmp'。
核对 owner/kind/slot/hash 与真实根；逐级 lstat/realpath，拒绝越界、symlink/reparse 重定向、
非 ENOENT 的路径检查错误。建目录后及操作前重验父路径，拒绝末端 symlink（含悬空）。
§2 对输入取私有副本；wx 排他创建 tmp、限制权限，完整写入、sync、关闭所有可写 FD，
安全读回 tmp 核 hash。仅可发布已封口的普通文件。
try link(tmpAbs, finalAbs)   // 只捕获本次 link 的错误，不能把后续 unlink 的失败当作 link 失败
  成功 → created
  EEXIST → 安全检查目标；symlink/reparse/非普通文件 → BlobPathError（不跟随）；
           实读普通文件 hash 等于预期 → alreadySame；不同 → BlobPublishConflict。
           EEXIST 后目标消失 → 返回并发变化，无 Proof，不循环覆盖；交由 Reservation 重试。
  其他错误 → 不签发、不覆盖，记录可诊断原因。
created 和 alreadySame 均须读取正式相对路径后才可能签 Proof（§2）。
finally：只对本次 wx 成功取得且已关闭的临时名 unlink。ENOENT 幂等；其他错误记
  tmpCleanupPending 并由 Scanner 重试，不重做 link、不删除 final、不把发布成功说成未发布。
分别记录 publishOutcome、verification、tempCleanup。
```

**硬链接不是拷贝。** link 后 tmp 与 final 是同一文件的两个名字。任何流程均不得再经 tmp 写入、截断或修复；只可 unlink 临时名。同一 handle 的并发调用不能再取得写句柄；遇已有 tmp 不覆盖，已有 final 只验证。进程在 link 后、清 tmp 前崩溃，残留别名不构成第二写入口。保护边界是遵守协议的进程和服务独占的 Blob Root：若非受信进程可任意替换目录或持有可写 FD，纯路径检查不能保证安全，不得在此配置启用可信存储。

**与旧世代交错的时序：** A 预留 g 并封口 tmp 后暂停 → 超时接管事务使 g 退出 WRITING、清旧 token，B 预留 g+1 → B 发布并提交 g+1 → A 恢复只能尝试 link 到 g 或失败，旧 token 的 T3 必为 0 行。若 g 的 cleanup 已完成后 A 才 link，Scanner 对 DELETED(g)+零引用的迟到正式名按既有协议原子重建 DELETING+task，之后只 unlink g。即使 g 与 g+1 的内容相同，不能让 task 从“当前 gen”重新求目标。若 cleanup A 自己迟到，状态推进仍须持有原 task seq/token/元组；文件 absent 不代表它获准写 done。

### 1.3 故障注入：未来 Linux、Windows 均须通过

使用两个独立进程、独立 tmp、真实同卷目录。两者向父进程报告“tmp 实际校验完成、写句柄已关”，收齐后解除 **link 前屏障**；不用 sleep 或 Mock 的 errno 证明 OS 原子性。留存 OS/Node/卷信息及原始结果。

| 用例 | 安排与精确判据 |
|---|---|
| T-56-A | 相同字节争一个 final。恰一个 `created`、一个 `alreadySame`；正式文件逐字节相同，清两个 tmp 后仍可读，不产生重复业务引用。 |
| T-56-B | **原语级**给两份各自已封口、hash 不同的 tmp 同一目标名；仅一个 `created`，另一 `BlobPublishConflict`。记录胜者，比较 final 与胜者字节；冲突后不变。**上传级**对同一 Reservation 提交不同内容则须更早在 §2 拒绝，不假设系统允许两个合法的不同 hash Reservation 指向同一路径。 |
| T-56-C | 预置不同字节的普通目标 → 冲突且原字节不变。 |
| T-56-D | 预置 symlink（含悬空）或逃逸父目录 → 路径错误，外部哨兵不变，无 Proof。Windows CI 必须能建立该前置，不能静默 pass。 |
| T-56-E | 在 link 前终止子进程：无 final；在 link 成功后、unlink(tmp) 前终止：final 完整，可能还有 tmp 别名。重启后按 §3 回收 tmp，核对 final 字节及 DB，不能有部分 final/虚假 ACTIVE。 |
| 扩展 | 不支持、`EXDEV`、权限/不支持、已发布但清 tmp 失败分别注入；不得调用 rename/copy 退路；前几者不签 Proof，最后一种不得破坏已发布文件。 |

---

## 2.【P0-A-57】WrittenProof 证明内容符合 Reservation

### 2.1 校验链与凭据签发

`BlobStore.readVerified(ref: string, expectedHash: string): Promise<Buffer>` 使用 Root **相对**引用，返回 Buffer，不返回 hash；`H(x)=sha256(x)` 的格式为 `sha256:<64hex>`。不使用会吞 I/O 错的 `exists()` 作内容证明。

```text
从已发行 Handle 的私有记录读取 expected；核对 ownerKey/logicalRef/gen/kind/token/contentHash
与可信业务请求，且 logicalRef 的 hex 与期望哈希相符。登录后的调用者不能自行指定物理路径。
(1) snapshot = Buffer.from(content)（独立副本）；H(snapshot) !== expected.contentHash → 立即失败，未创建 final。
(2) 私有 tmp wx → writeAll(snapshot) → sync/close；
    tmpBytes = await blobs.readVerified(tmpRel, expected.contentHash)；H(tmpBytes) 必须等于预期。
(3) §1 link 发布；created 与 alreadySame 两个分支都要执行：
    finalBytes = await blobs.readVerified(finalRel, expected.contentHash)。
    fileHash = H(finalBytes)；sizeBytes = finalBytes.byteLength。取正式路径实际字节，不用 snapshot 冒充。
(4) 仅内部 issueProof(h, fileHash, sizeBytes) 可签发；不等于期望 hash 或任一操作失败 → 无 Proof。
    创建冻结的空 Proof 实例 p；proofRegistry.set(p, 冻结的真实记录)；
    proofForHandle.set(h,p)；返回同一个 p。无公开可替换字段、无序列化 token、无 _k。
```

私有 `WeakMap<WrittenProof, FrozenRecord>` 直接以实例为 key；另有 `WeakMap<WritingHandle, WrittenProof>` 与已发行 handle 表。`proofMatches(h,p,expected)` 要求 handle 已发行、`proofForHandle.get(h)===p`、registry 中存在该实例；ownerKey、logicalRef、gen、kind、reserveToken、contentHash 逐字段同时匹配内部 handle 记录与 expected，**`record.fileHash === record.contentHash && record.contentHash === expected.contentHash`**。同字段不同实例、跨 handle 或跨 token 均不能借证。Proof 不证明磁盘从此不会变化；跨调用提交前在 T3 **之外**重新验证正式相对路径，不在写锁内 await I/O。

### 2.2 T3 的唯一发布权（事务内仅同步 SQL）

```sql
UPDATE blob_objects
SET state='ACTIVE', reserve_token=NULL, reserve_at=NULL, deleted_at=NULL
WHERE owner_key=:ok AND blob_ref=:ref AND gen=:g AND kind=:kind
  AND state='WRITING' AND reserve_token=:tok AND content_hash=:hash
  AND reserve_at > datetime('now','-10 minutes');
```

示例固定租约 10 min，相等即到期。`changes!==1` 或业务 CAS 未命中 → `TransactionAbort` 触发真正 ROLLBACK，不提交有效引用；仅在事务结束后对仍属自己的 WritingHandle 补偿。ReuseHandle 不写盘、不升代：事务外校验同代正式文件，事务内重查 ACTIVE、完整元组和 hash，才允许加引用。正常协议不覆盖正式文件；外部改写或硬件损坏不在 Proof 能力内，异常 ACTIVE 读失败时隔离并报告，不返回别代、不就地覆盖、不强删有效引用。

### 2.3 T-57 设计判据

正常 Buffer 须 input/tmp/final 三处证据一致才签发；错误 Buffer → 不创建 final/不签发；link 前实际损坏 tmp → 不发布；关闭后的正式回读故障 → 不以输入散列签 Proof。私有校验单测注入 `record.fileHash != contentHash`（不开生产后门）、跨 handle、跨 token、复制/伪造 Proof 均拒；DB token/hash 在提交前被改，SQL 精确影响 0 行。以上失败都要核对无本次 ACTIVE、无新增引用、无本次节点提交，不只断言异常。

---

## 3.【P0-A-58】修正 legacy GenN 临时解析 + 有限清理

### 3.1 解析顺序（先 tmp 后缀，再 `.gN`，再 64hex）

```ts
type Tmp = { tag: 'final' } | { tag: 'new'; token: string } | { tag: 'legacy' };
function splitFile(slot: string, name: string) {
  let tmp: Tmp = { tag: 'final' }, stem = name;
  const u = /\.u-([0-9a-f]{32})\.tmp$/.exec(name);
  const l = /\.tmp-([1-9][0-9]*)-([0-9]+)-([0-9a-z]+)$/.exec(name);
  if (u) { tmp = { tag: 'new', token: u[1] }; stem = name.slice(0, u.index); }
  else if (l) { tmp = { tag: 'legacy' }; stem = name.slice(0, l.index); }
  const m = /^([0-9a-f]{64})(?:\.g([1-9][0-9]*))?$/.exec(stem);
  if (!m || m[0] !== stem) throw new Error('INVALID_FILENAME');
  const hex = m[1], gen = m[2] === undefined ? 0 : Number(m[2]);
  if (!Number.isSafeInteger(gen)) throw new Error('INVALID_GEN');
  if (slot !== hex.slice(0, 2)) throw new Error('SLOT_MISMATCH');
  if ((u && u.index+u[0].length !== name.length) || (l && l.index+l[0].length !== name.length))
    throw new Error('INVALID_SUFFIX');
  return { hex, gen, tmp };
}
```
**修正前 v2.2.4 的 bug**：`RE_GEN` lookahead 只允许 `.gN` 后是结尾或 `.u-`，但 legacy tmp 是 `…<hex>.g7.tmp-…`（`.g7` 后是 `.tmp-`），lookahead 不匹配 → `.g7` 残留 → 64hex 校验失败。
**v2.2.5**：先剥 tmp（new 或 legacy），再剥 `.gN`，再验 64hex → 全兼容。

前置：实根包含性与逐级 lstat/realpath 通过，扫描不跟随链接/junction。按宿主 OS 拆出五段 `workspaces/<32个小写hex>/<blobs|archive>/<2个小写hex>/<filename>`，Windows 分隔符归一，POSIX 字面反斜线拒绝。seg[2] 决定 kind，前四段加 hex 重建 logicalRef；`.g0`、前导零、多重后缀、非法 token 不作猜测性清理。新 reserveToken 规范编码为 16 个随机字节的 32 位小写 hex。

### 3.2 Gen0 canonical 语义

- **Gen0 canonical 无 `.g0` 后缀**（`mainRefFor/archiveRefFor` 输出即无后缀）。解析 `rest=64hex` → `gen=0, canonical`。
- **修正 safePublish 示例**：正式文件名用 `genRefFor(logicalRef, gen)` —— `gen=0` 时**不加 `.g0`**（与 parser 一致），`gen>0` 才加 `.g<gen>`。

### 3.3 legacy 临时文件有限清理（不无限跳过）

| 对应对象状态 | 处理 |
|---|---|
| **ACTIVE** | 核实正式文件仍存在且 hash=对象 content_hash；**清理无用 tmp**（只 unlink 冗余名字，不写 inode）。正式文件缺失/损坏则不拿 tmp 自动 promote；将异常记录、限期转诊断隔离，不按对象 ACTIVE 永久跳过。 |
| **WRITING** | 仅在租约过期且 age≥G 时，短写事务重验同代 WRITING、旧 token、精确 reserve_at 及仍过期，按既定规则撤销旧代写权再清 tmp。未到期则安排在下一次资格时间复查；不因新代活跃而保留旧代 tmp|
| **DELETING** | 该对象正待清理，tmp 一并加入该对象回收（unlink tmp + 由绑定该代任务的 worker 处理正式对象）|
| **DELETED 或无对象** | tmp age≥G 且复查无活跃写 → 回收 tmp 名，ENOENT 幂等；不把无对象 tmp 登记成正式 Generation|
| 新格式 tmp | 仅完整元组和未过期 WRITING token 匹配才视为活跃；不匹配不归属新写者。过期按 state/token/reserve_at 精确复核，撤销旧权后再清其私有 tmp。 |
> `G = TRASH_AGE` 为保守等待期（例 1h，按实际 stat.mtime，不按文件名时间戳判断）；时钟异常、权限错误或文件仍占用 → 记录、限流重试/运维隔离，不宣称已删除。候选枚举和文件 I/O 在事务外；删除前复核代、文件类型及路径身份。

### 3.4 不可恢复信息边界

legacy tmp **无法关联旧 Reservation**（token 已被旧 `writeAtomic` 丢弃）→ **绝不**错误归属给**当前**新 Reservation；只按「对象状态 + 文件 age」处理，且**不**把 legacy tmp 当作任何新代写入的证明。

### 3.5 测试（P0-A-58）

Gen0 canonical / GenN canonical / Gen0 new tmp / GenN new tmp / Gen0 **legacy** tmp / GenN **legacy** tmp（`<hex>.g7.tmp-…`）/ ACTIVE 遗留 tmp / 超时 WRITING 遗留 tmp / DELETING 遗留 tmp / 无对象孤儿 tmp / 无效 token / slot 不一致 → 全部按 §3.1/3.3 分别断言类型、逻辑引用、gen、token（legacy 明确无 token）及保留/回收结果。补测 `.g0`、前导零/超安全整数、恶意后缀、Linux/Windows 分隔符、symlink 逃逸、本次生成的新 tmp、旧 `writeAtomic` 实际生成的 legacy tmp；重复扫描后正式文件内容、对象及有效引用不变。

---

## 4.【P0-A-59】公共 exports 真实构建与交付

### 4.1 现缺陷

`package.json: build="tsc -p tsconfig.json --noEmit"` → **不产生 `dist/storage/public.js`**；tsconfig 有 `outDir=dist/rootDir=src/declaration=true` 但 `noEmit=true` 禁掉 emit。

### 4.2 构建契约（以下为批准后的配置，不声称已生成产物）

包名 `hetu-memory`、ESM、Node ≥22、`module` 和 `moduleResolution` 均为 `NodeNext`；现 TS 配置允许相对 `.ts` 导入，本机安装 TS 5.9.3。当前没有根 `src/index.ts` 入口。拟新增该入口，仅从 `./storage/public.js` 显式重导出 `createPublicStorage` 与必要的公共 SPI 类型；新增 `src/storage/public.ts`。不提供额外包名子路径、危险 wildcard、CJS 或 `.d.cts` 承诺。

拟合并到 `package.json` 的字段（合法 JSON；既有依赖、其他 scripts 与 typecheck 门禁保留）：

```json
{
  "name": "hetu-memory",
  "type": "module",
  "types": "./dist/index.d.ts",
  "exports": {
    ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" },
    "./internal": null,
    "./internal/*": null,
    "./storage/internal": null,
    "./storage/internal/*": null,
    "./storage/factory": null,
    "./*": null
  },
  "files": ["dist"],
  "scripts": {
    "build": "tsc -p tsconfig.json --noEmit && node scripts/clean-dist.mjs && tsc -p tsconfig.build.json && node scripts/check-exports.mjs"
  }
}
```

拟新增 `tsconfig.build.json`（把 TypeScript 最低版本限定至支持 `rewriteRelativeImportExtensions` 的 ≥5.7，lockfile 固定实际 CI 版本）：

```json
{
  "extends": "./tsconfig.json",
  "compilerOptions": {
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "rootDir": "./src",
    "outDir": "./dist",
    "noEmit": false,
    "noEmitOnError": true,
    "emitDeclarationOnly": false,
    "declaration": true,
    "rewriteRelativeImportExtensions": true
  },
  "include": ["src/**/*.ts"],
  "exclude": ["node_modules", "dist", "tests"]
}
```

`clean-dist.mjs` 只清本包固定输出目录；真实入口应产出 `dist/index.js`、`dist/index.d.ts`、`dist/storage/public.js`、`dist/storage/public.d.ts`。`check-exports.mjs` 检查白名单目标存在、ESM 可加载、根命名导出与声明一致。公开声明链用 `.js` 相对说明符；已有 `.ts` 相对实现导入在 emit 时改写；动态/非字面说明符和声明引用另做产物检查。不假设 `tsc` 会改写所有字符串。公开 `.d.ts` 不引用未打包文件、不导出 handle/token/provider 类型。

### 4.3 四面能力的交付路径

- 唯一可信部署组合根以**包内相对说明符**导入内部 factory，创建并持有 provider，将 maintenance、trustedWriter、uploadApi 留给受信任的服务层。内部 JS 可以是实际构建的一部分，**不可从包名子路径导入**；不把 TS 的 `exclude` 当作安全机制，也不让 trusted 层自我导入被 `null` 封掉的包名子路径。
- 公共包入口仅包装宿主已授权的 `serviceOnlyBinding`（显式闭包转接五法），适配器只通过该入口获得 service。不得为普通调用者提供指定生产库/Root 或索取裸 provider 的能力。Agent/MCP 不得拿到整个 handles 或 upload token。
- `exports` 只管**包名子路径**，不能阻止同包相对路径、绝对路径、`file:` URL 或同进程任意 JS。对适配器 import 图（含动态及相对导入）设单独禁边检查；任意本机代码执行/文件访问权限不属此接口隔离承诺。

### 4.4 T-59：只接受真实构建产物

批准实施后在双平台从干净树 `npm ci && npm run build`，执行原 typecheck/lint/tests，再 `npm pack`、在仓库外新消费者中安装 tarball。用 Node ESM 的**包名**导入根并检查恰五法；用独立 TS NodeNext 消费者（无仓库 paths alias、`skipLibCheck:false`）解析根声明。`hetu-memory/storage/internal/factory`、`hetu-memory/storage/factory`、`hetu-memory/dist/...`、未知子路径须 `ERR_PACKAGE_PATH_NOT_EXPORTED`；根命名导出中无 `createStorage/uploadApi/UploadHandle`。用构建后的可信宿主入口（包内相对装配，不是对外 export）完成上传+事务写；用构建后的适配器装配测试检查只拿到 service，DTO/错误/日志无 token。任一生成物缺失、白名单不符或消费者解析失败 → 构建不合格，不发布。保留 `tests/api/**` 与 P0-B2 断言；本轮不新增入口或消费测试。

---

## 5.【P0-A-60】Minimize EXISTS 与外层节点精确关联

现 `sqlite-provider.ts:minimize` 调用 `registerArchiveForMinimize` 与 `lifecycle-cas.ts:buildMinimizeUpdate`。拟保留单一登记入口：T2 事务外校验 → T3 Writing 先 commitGeneration、Reuse 仅查该代 ACTIVE → 两者均登记该 revision 的 Archive 引用并核实幂等命中的完整身份 → 以下 CAS；任一失败均真正回滚。

```sql
UPDATE nodes
   SET content_state='MINIMIZED', stub_summary=COALESCE(stub_summary,:sum),
       minimized_blob_ref=:archiveRef, minimized_blob_hash=:archiveHash
 WHERE nodes.owner_id = :ownerId AND nodes.node_id = :requestedNodeId
   AND nodes.revision_id = :rid AND nodes.content_hash = :archiveHash
   AND nodes.version_state='CURRENT' AND nodes.content_state='FULL'
   AND EXISTS (
     SELECT 1
       FROM blob_refs r
       JOIN blob_objects o ON o.owner_key=r.owner_key AND o.blob_ref=r.blob_ref AND o.gen=r.gen AND o.kind=r.kind
      WHERE r.owner_key    = :ok
        AND r.blob_ref     = :archiveRef
        AND r.revision_id  = nodes.revision_id      -- ★ 自关联，不用 :nid
        AND r.node_id      = nodes.node_id          -- ★ 自关联：node_id 必须匹配 nodes.node_id
        AND r.kind         = 'archive'
        AND r.gen          = :genA
        AND o.kind         = 'archive'
        AND o.state        = 'ACTIVE'
        AND o.content_hash = :archiveHash
   );
```
- **不依赖调用方传入 `:nid`**：`r.node_id = nodes.node_id` + `r.revision_id = nodes.revision_id` 由**被更新行自关联**。
- 错误请求 nodeId 在外层直接被拒；即使请求 nodeId 正确，登记在其他节点或 revision 的 archive 也无法通过内层自关联。外层与内层分别做反例，不用“调用者传对了”代替归属证明。
- **ReuseHandle 失败路径**：只回滚事务，**绝不 abortUpload**（不删共享）。

### 测试（P0-A-60）
`:requestedNodeId` 只作外层请求约束，不用它替代 EXISTS 自关联；`:ok=ownerKeyFor(授权并匹配外层的 ownerId)`。正确 Writing 和 Reuse 两路径均测；分别注入错误请求 nodeId（外层 0 行）、相同 rid 但 refs 指向其他 node（内层 0 行）、相同 node 其他 revision、错误 owner/ref/gen/kind、对象非 ACTIVE 或错误 hash。保留其他条件正确，断言 `changes===0`、`TransactionAbort` 后节点仍 FULL、无本次新增引用；Reuse 不调用 abort，另一节点引用、字节与 reconcile 后可读性不变。T3 中断不会单独提交引用或节点。

---

## 6. 与真实源码/构建的对应关系汇总

| 设计点 | 真实源码依据 |
|---|---|
| 原子发布 | 现 `writeAtomic` 走 rename；§1 是拟新增的不覆盖发布器，Windows 原语探测与 Linux 契约依据分列 |
| build 需 emit | `package.json build=tsc --noEmit`（现）→ 改 `tsconfig.build.json` + `noEmit:false` |
| tsconfig emit 输出 | 现 `outDir=dist/rootDir=src/declaration=true`（保留）+ `noEmit:false` |
| read 错误分层 | `blob-store.ts read`（现 catch→BlobMissingError）→ 目标为 P0-A-52 分层语义（尚未实施） |
| 临时命名 | `writeAtomic tmp=.tmp-<pid>-<ts>-<rnd>`（实测）→ §3 处理 |

---

## 7. 自检表（P0-A-37 .. P0-A-60）

| 编号 | 保留或修订的约束（设计，非验收结论） | 章节 |
|---|---|---|
| 37 Abort | 仅确定 ENOENT 无 task；其余按原 token 在单一事务置 DELETING+task | §2/沿用 |
| 38 迟到文件 | gen0/genN 均扫；DELETED 且无 refs 的迟到 final 重新原子认领，tmp 独立 | §3 |
| 39 Archive 引用 | 两类 handle 均先登记 archive，再 CAS；失败不清理共享 | §5 |
| 40 文件凭据 | 正式相对路径读回，以真实 Buffer 取 hash/size，不使用布尔标志 | §2 |
| 41 TrustedWriter | 五方法 service；trustedWriter 独立；maintenance/uploadApi 仅在可信侧 | §4 |
| 42 锁时长 | T1/T3 和 sweep 写锁内只同步 SQL；hash/link/unlink 在事务外 | §1–3 |
| 43 token 清理 | 所有退出 WRITING 的状态更新同时清 reserve_token、reserve_at；Down 区分在途与异常残留 | 沿用 |
| 44 路径 | 五段、seg[2]=kind，slot 与 hex 互证；越界/链接不跟随 | §1/3 |
| 45 能力交付 | 真实打包消费者 + 宿主 DI 双路径验证，冻结不是权限证明 | §4 |
| 46 可信 Proof | 私表按实例、按 handle 绑定；文件读取校验不进入 SQLite 锁 | §2 |
| 47 固定租期 | 不提供同 token 续租；时刻被注入变化属异常，不可按旧快照回收 | §2/3 |
| 48 错误分类 | hash 错、EIO、EACCES、路径错误不是 Missing；不因未知而 promote | §1/2 |
| 49 Archive EXISTS | 引用须匹配本 revision、archive、gen，且对象 ACTIVE | §5 |
| 50 解析与命名 | `.u-<token>.tmp` 与实际 `.tmp-<pid>-<ts>-<rnd>` 双轨识别；无非法后缀回退 | §3 |
| 51 包导出 | 根入口显式导出；否定内部/未知子路径；相对内部装配不冒充包权限 | §4 |
| 52 分层读错 | 现 read 吞错与目标契约分开，未来注入 ENOENT/EIO/权限/路径故障检查 | §2/6 |
| 53 发布不可覆盖 | 撤销 confirmAbsent+rename；唯一发布点是成功的同卷 hard link | §1 |
| 54 Proof 防伪 | 实例作 WeakMap key，私有 handle→proof，无拷贝 key；跨凭据拒绝 | §2 |
| 55 Sweeper fencing | state/token/原 reserve_at 精确匹配且仍过期、changes===1 才提交；不依赖旧文件快照 | §3/沿用 |
| 56 并发与崩溃 | T-56-A..E 分别测同/不同内容、已有文件、symlink、link 前后进程退出，另测不支持与 EXDEV | §1 |
| 57 Hash 链 | 输入副本、封口 tmp、正式文件、Proof、DB CAS 串联；任何不一致不 promote | §2 |
| 58 Legacy GenN | 先剥 tmp 再剥 `.gN`，严格验 hex 与 slot；按状态/租约/年龄有限回收，不反推所有权 | §3 |
| 59 实物交付 | 合法 JSON、真实 emit、tarball 外部消费者与内部装配两种验收 | §4 |
| 60 CAS 相关性 | 外层请求约束 + EXISTS 自关联 nodes.node_id/revision_id + archive 对象 hash/state；错节点反例 | §5 |

### 残余风险（明示）
1. **link 硬链接依赖同文件系统**：跨 FS → `EXDEV` → fail-closed（不降级）。
2. **不支持硬链接 FS** → `BlobNoReplaceUnsupported`（运维处理，不静默）。
3. **legacy tmp 无法反推原 Reservation**：信息不可恢复，只按对象状态+age 回收，**不归属新 Reservation**（§3.4）。
4. **exports 不拦相对路径**：白名单、可信宿主 DI 与适配器依赖图检查共同限定包 API，不承诺沙箱（§4）。
5. 进程退出不等于任意掉电；若要求掉电后不丢已 ACK 的 ACTIVE，还要在目标 OS/FS 验证文件与目录项持久化顺序、SQLite 同步级别；不能验证的配置不得作此承诺。固定租约/NTP 回拨、路径长度和扫描成本沿用。

---

**本轮仅提交本设计文件。收到明确实施批准前，不修改 `src/**`、不开发 Migration 006、不进入 P3/P4/P5。**