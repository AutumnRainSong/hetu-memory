# 河图 HeTu · P0-A v2.3.0 统一设计（实施就绪版）

> 分支 `r4/employee1-continuation`；接管 HEAD `74c8573d5ce17bfe7b87679b3dcabfdcb77380aa`（父 `c7e6163`），核对时未发现他人新推进。
> 本文**取代** v2.2.5～v2.2.7 中与下文冲突的条款，并**撤销**一处已批准但对本项目代价过高的决策（见 §1.1、§7-Q1）。
> 本轮**只写设计**：未改 `src/**`、未创建 Migration 006、未改 `package.json`/`tsconfig`、未动 P0-B2 与 R3 基线、未合并 main、未开 M1-C。
> 文中标注 **[实测]** 的结论来自仓库外独立 SQLite 3.51.3 / Windows NTFS 探针，**不是 HeTu 源码测试**。

---

## 0. 本轮基本判断（先说结论）

P0-A 拖了 7 个版本，根因不是「问题太多」，而是**三个"加"的设计把简单问题做成了复杂问题**：

| 症状 | 真正的病 | 本轮处方 |
|---|---|---|
| gen 要进 `blob_objects` 主键、要改 `ON CONFLICT`、要动 `blob_refs` 唯一键 | 把「物理防误删」和「逻辑引用身份」绑成一件事 | **gen 不进主键**：仍是 `(owner_key, blob_ref)` 单行，另加 `gen` 列表示"当前在世世代" [实测] |
| tombstone 崩溃恢复永远设计不完 | tombstone 的删除目标**本来就是可复用路径**，只能靠另一个临时名补救 | **废除 tombstone**：删除目标 = 该 gen 的不可复用路径本身 [实测] |
| 时间格式/类型/未来戳/非法日期修了三轮 | 一直在**解析文本** | **`reserve_at` 存 INTEGER 秒**，不再解析 [实测] |

这三条一旦改掉，P0-A 剩余的设计量降到可实施规模，且 **392 项既有测试不需要改断言**（§10 有逐条依据）。

---

## 1. 三处"减"的决策与实测证据

### 1.1 决策 S1（撤销 v2.2.5 §9.1 D-1）：gen 不进主键，用单行 + `blob_objects.gen`

v2.2.5 要求主键改 `(owner_key, blob_ref, gen)`，理由是「旧代 DELETING 与新代 ACTIVE 需共存」。本轮实测证明：**这个共存根本不需要**。

逻辑引用是内容寻址的（`workspaces/<ok>/blobs/<hash[0:2]>/<hash>`，`hash` 由内容决定）——**同一个 logicalRef 永远只有一种内容**。所以「同一 ref 的多个世代」在网上只可能是**时间上先后**的重建，不可能是**同时**的两种内容。用 `gen` 列 + 只在该 ref 引用归零时前进来表达，等价且不炸任何现有约束。

```sql
-- 006 后的 blob_objects（主键不变！）
CREATE TABLE blob_objects_v6 (
  owner_key    TEXT NOT NULL,
  blob_ref     TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('main','archive')),
  state        TEXT NOT NULL CHECK (state IN ('WRITING','ACTIVE','DELETING','DELETED')),
  content_hash TEXT NOT NULL,
  size_bytes   INTEGER,
  gen          INTEGER NOT NULL DEFAULT 0,      -- 当前在世世代；只在 refs 归零时前进
  reserve_token TEXT,
  reserve_at    INTEGER,                        -- epoch 秒（§1.3）
  quarantine_reason TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  deleted_at   TEXT,
  PRIMARY KEY (owner_key, blob_ref)             -- 与 005 完全一致
);
```

**世代前进的唯一条件**（单语句原子）：

```sql
UPDATE blob_objects
   SET gen = gen + 1, state='ACTIVE', content_hash=:hash, deleted_at=NULL, quarantine_reason=NULL
 WHERE owner_key=:ok AND blob_ref=:ref
   AND NOT EXISTS (SELECT 1 FROM blob_refs WHERE owner_key=:ok AND blob_ref=:ref);
```

**关键不变量（本轮全部安全性的地基）**：

> `gen` 只在「该 ref 的引用数为 0」时前进。任何在册 `revision` 的引用都保证 `refs > 0`，因此在册引用指向的 gen **永不失效**。

[实测] 有在册引用时 bump `changes = 0`；引用归零后才 `changes = 1`。这条不变量把「历史读串代」这个 v2.2.5 用 4 个章节防守的问题**从根上消灭**——不需要 `blob_refs.gen` 参与唯一键，也不需要"读取时先解析 gen"。

**对既有代码的冲击 [实测]**：主键不变 ⇒ `PRIMARY KEY(owner_key, blob_ref)` 仍是 `['blob_ref','owner_key']`（`tests/storage/blob-schema.spec.ts:19` 的断言原样通过）；`src/storage/blob-lifecycle.ts:57` 的 `ON CONFLICT(owner_key, blob_ref) DO UPDATE` 原样可用。若改主键，同一句会报 `ON CONFLICT clause does not match any PRIMARY KEY or UNIQUE constraint` [实测 3.51.3]——这正是 v2.2.5 埋下的地雷。

`blob_refs.gen` **保留**（任务书 D 要求），但只作审计与防御性校验：登记时必须等于当时 `blob_objects.gen`，读取时若不等即判异常。**唯一键仍是** `(owner_key, blob_ref, revision_id, kind)`——因为「同一 revision 的引用」在内容寻址下只可能对应一个内容，不存在需要两条并存的合法场景（v2.2.5 §3.2 的理由成立，且 §1.1 的不变量让它真正成立）。

### 1.2 决策 S2（取代任务书 C-2/C-3）：废除 tombstone，删除目标 = gen 路径本身

现有代码的 tombstone 是 `ref.del-<seq>-<claimToken>`（`src/storage/blob-store.ts:325`）。**它的存在前提是"删除目标可复用"**——必须先 rename 走，才能保证不删到新代。gen 路径把这个前提消掉了：

| gen | 物理路径 |
|---|---|
| 0 | `workspaces/<ok>/blobs/<2hex>/<hex>`（无后缀，与现有全部文件一致） |
| n>0 | 同路径 + `.g<n>` |

**删除目标 = `genRefFor(ref, task.gen)`，且该路径不可复用**（因为 `gen` 只在 refs=0 时前进，且前进后旧路径永不再被写）。于是：

- 旧 Worker A 迟到的 unlink 只能落在**它自己的旧 gen 路径**；
- 新代写入落在 `path(newGen)`，**与 A 的目标不相交**——与进程时序无关；
- **不需要 rename、不需要 tombstone、不需要"unlink 前再查 token"**。

这直接消灭崩溃点 (b)(c)(e) 的不可判定性（原 tombstone 命名的 `<token>` 会随接管被覆盖，新 worker 永远找不到旧 tombstone——见 §8 实测与 C 组结论）：

| 崩溃点（原 C-2 关注） | 现在的判定谓词 |
|---|---|
| (a) 认领后、unlink 前 | `task.status='claimed' && object.state='DELETING'` → 重跑 unlink(path(gen))，幂等 |
| (b) unlink 完成、DB 未更 | 同上；文件 ENOENT 幂等 → 直接推进 |
| (c) 对象 DELETED、task 未 done | `object.state='DELETED'` 存在 → 仅收尾 task，不碰文件 [实测 changes=1] |
| (d) 已被新代顶替 | `object.gen <> task.gen` → task 置 `done/reason='superseded'`，对象不动 |
| (e) 目录里有旧 gen 文件但无对象 | Scanner 按 `splitFile` 识别：`gen` 有对象且 `state='DELETED'` 且 refs=0 → 重建 DELETING+task；无对象 → 原子登记孤儿对象 + task |

[实测] gen 前进 5 轮后仍只有 1 行、PK 不变、路径 `ref / ref.g1 … ref.g5` 全不重叠且不复用；崩溃重跑（对象 changes=1、任务 changes=1）可收敛。

**代价**：放弃「删除可回滚」（unlink 后无法恢复）——但 tombstone 方案同样在 unlink 后不可恢复，所以没有净损失。收益是少一个状态机、少一个命名协议、少三处崩溃不可判定。

### 1.3 决策 S3（取代 v2.2.6 §1.1 与 v2.2.7 §1）：`reserve_at` 存 INTEGER 秒

v2.2.6 规定 `TEXT` + `GLOB` + `strftime`；v2.2.7 改用 `unixepoch()`。两轮都在**围绕"解析文本"打补丁**，而 A 组实测发现了一个 GLOB 挡不住的洞：

[实测] `unixepoch('2026-02-30T00:00:00Z')` **不返回 NULL**，而是静默归一为 `2026-03-02T00:00:00Z`。`2027-04-31` 同样溢到 5-01。只有「月 > 12」「时 > 24」才会 NULL。

⇒ **只要 `reserve_at` 是文本，GLOB + `IS NOT NULL` 就无法拦截"格式合法但日期不存在"的值**；一个能写 `2026-02-30` 的恶意/错误写入者可以拿到一个合法 epoch，再撞进 `[now-lease, now]` 窗口提交 ACTIVE。

**存 INTEGER 秒则根本不存在解析**：写入时由数据库给出 `unixepoch('now')`，比较时直接整数减法。没有文本、没有往返校验、没有 GLOB、没有类型亲和、没有日上溢。

```sql
-- 写入（唯一形式；生产路径不允许应用层给值）
UPDATE blob_objects SET reserve_at = unixepoch('now') WHERE ...;
-- 读取/判定（单一表达式，全路径共用）
--   elapsed := unixepoch('now') - reserve_at
--   VALID       : reserve_at IS NOT NULL AND elapsed >= -GRACE AND elapsed < :lease
--   EXPIRED     : reserve_at IS NOT NULL AND elapsed >= :lease
--   QUARANTINE  : reserve_at IS NULL OR elapsed < -GRACE
```

`GRACE = 5` 秒（容忍库/进程在同一秒内的采样抖动与轻微时钟回拨）。这是本轮对「未来戳 vs 时钟回拨不可区分」的**正面回答**：不再靠数据区分，而是用容差把「可容忍抖动」与「真异常」分开——回拨 < 5s 不会把一批合法 Reservation 打成异常（A 组指出的可运维性问题），超过 5s 才隔离。

---

## 2. 六项全局一致性矩阵

### 2.1 Generation 状态矩阵

| 前置 | 允许操作 | 禁止操作 | 成功 | 失败 | DB | 文件系统 | 补偿 | 测试 |
|---|---|---|---|---|---|---|---|---|
| 无行 | `reserve`（首次） | — | 插 `gen=0 WRITING` | UNIQUE 冲突→重试 | 单行 gen0 WRITING | tmp 写入中 | tmp 清理 | T-G1 |
| `WRITING` 且 token 是自己的 | commit | 他人 commit | `ACTIVE`，`reserve_at/token=NULL` | — | ACTIVE gen0 | path(0) 已发布 | — | T-G2 |
| `WRITING` 且他人 token 未过期 | 等 | 接管 | `IN_PROGRESS` | — | 不变 | 不变 | — | T-G3 |
| `WRITING` 且他人 token 已过期 | 接管（新 token，**不换 gen**） | 沿用旧 token | 旧 token 失效 | 旧 token 后续 commit `changes=0` | WRITING(新 token) | 不变 | 旧 writer abort | T-G4 |
| `ACTIVE` | 读、加引用、purge 认领 | 写 | 引用 +1 / `DELETING` | 引用>0 时认领→`HAS_REFS` | ACTIVE / DELETING | path(gen) 在 | — | T-G5 |
| `DELETING` | Worker unlink（持 token） | 新写、新引用 | `DELETED` | token 不符→`changes=0` | DELETED gen=g | path(g) 消失 | 重跑幂等 | T-G6 |
| `DELETED` 且 refs=0 | 新写（gen+1） | 旧 gen 复活 | `ACTIVE gen=g+1` | — | gen 前进 | path(g+1) | — | T-G7 |
| `DELETED` 且有 refs | —（不可能，见 §1.1 不变量） | — | — | 断言失败→异常 | — | — | 隔离 | T-G8 |
| 任意 + `quarantine_reason` | 运维处置 | 自动 commit / 自动删 | 清除标记后按新流程恢复 | — | 保持原状 | 保持 | 人工 | T-G9 |

### 2.2 Reservation 矩阵

| 场景 | `reserve_at` | `elapsed` | 判定 | commit 结果 | DB 后态 | 测试 |
|---|---|---|---|---|---|---|
| 刚创建 | now | 0 | VALID | 成功 | ACTIVE | T-R1 |
| 9 分钟 | now-540 | 540 | VALID | 成功 | ACTIVE | T-R2 |
| **恰 10 分钟** | now-600 | 600 | **EXPIRED** | `changes=0` | WRITING | T-R3 |
| 11 分钟 | now-660 | 660 | EXPIRED | `changes=0` | WRITING | T-R4 |
| 未来 +20 分钟 | now+1200 | -1200 | QUARANTINE | `changes=0` | WRITING + 标记 | T-R5 |
| 抖动 +3 s | now+3 | -3 | VALID（GRACE 内） | 成功 | ACTIVE | T-R6 |
| `NULL` | — | — | QUARANTINE | `changes=0` | WRITING + 标记 | T-R7 |
| 旧 token 迟到 | — | VALID 但 token 不符 | — | `changes=0` | ACTIVE(新 token 的) | T-R8 |
| 同一 token 二次 commit | — | — | 已非 WRITING | `changes=0` | ACTIVE | T-R9 |

### 2.3 Cleanup Task 矩阵

| status | token | 允许 | 终态推进条件 | 接管条件 | 崩溃后 | 测试 |
|---|---|---|---|---|---|---|
| `pending` | 无 | 任何 worker 领取 | — | 立即 | 重领 | T-C1 |
| `claimed` | 有 | 持有者推进 | `seq + claim_token + changes===1` | `claimed_at` 过期（≥300s） | 重领后幂等 | T-C2 |
| `claimed`（对象 gen 已变） | 有 | 置 `done/reason=superseded` | 同上 | — | 收尾 | T-C3 |
| `failed` | 有 | 任何 worker 重领 | `retry_count+1` | 立即 | 重领 | T-C4 |
| `done` | 保留 | 仅 reconcile 清理超龄行 | — | — | — | T-C5 |

**新增列**：`blob_cleanup_tasks.gen INTEGER NOT NULL DEFAULT 0`（任务绑定的世代）与 `terminal_reason TEXT`（`'unlinked'` / `'superseded'`）。二者均为 `ADD COLUMN`，`seq`/AUTOINCREMENT 保留 [实测]。

### 2.4 文件系统故障矩阵

| 故障 | 保证 | 落点 | 测试 |
|---|---|---|---|
| 目标已存在（内容不同） | 不覆盖，`EEXIST` [实测 NTFS 逐字节] | `BlobPublishConflict` | T-F1 |
| 目标已存在（内容相同） | 幂等成功 | `alreadySame` | T-F2 |
| 目标是 symlink / 悬空 / 目录 | `EEXIST`，不跟随 [实测] | `BlobPathError` | T-F3 |
| `EXDEV` / 不支持硬链接 | 失败关闭，**不退回 rename** | `NoReplaceUnsupported` | T-F4 |
| `EPERM`（反病毒/权限） | 记原码 + 退避重试，**不当 EEXIST** | `BlobIOError` | T-F5 |
| tmp 写入/清理失败 | 记 `tmpCleanupPending`，不谎报已发布 | 重试 | T-F6 |
| 父级 `EACCES`/`ELOOP` | **fail-closed**（现实现会当作"目录不存在"继续，必须修） | `BlobPathError` | T-F7 |
| 读 `EACCES`/`EIO` | **不是 Missing**（现实现全部折叠成 Missing，必须修） | `BlobIOError` | T-F8 |
| 大小写别名（Windows） | hash/ownerKey 强制小写归一 [实测：大写写入覆盖小写路径] | — | T-F9 |
| link 前后进程崩溃 | final 只可能"完整存在"或"不存在" [实测] | — | T-F10 |

### 2.5 业务生命周期矩阵

| 操作 | 读 gen 的依据 | DB 变更 | 文件变更 | 失败补偿 | 测试 |
|---|---|---|---|---|---|
| `put` | 由 `registerBlobRef` 取当前 gen | 单行 `ACTIVE`（或 gen+1）+ 插 ref | `path(gen)` 已由上传者发布 | 事务 ROLLBACK → `abortUpload` | T-L1 |
| `get` | `blob_refs(revision_id, kind)` → 行 `gen` | 无 | 只读 `path(gen)` | 校验失败→`ARCHIVE_MISSING` | T-L2 |
| `minimize` | 归档 ref 的 gen | `ACTIVE` + archive ref + CAS | 归档 `path(genA)` | 回滚→仅 Writing 撤销 | T-L3 |
| `revive` | 原 revision 的 archive ref gen | `ACTIVE`（main）+ CAS | `path(genM)` | 同上 | T-L4 |
| `purge` | **先读每个 revision 的 `(ref,gen)` 再删 refs** | `DELETING` + task(gen) | 由 worker 删 | 重试 | T-L5 |
| `abort` | 只撤销自己 token 的 gen | `DELETED` 或 `DELETING`+task | tmp 清理 | — | T-L6 |
| `reconcile` | 任务 `gen` ↔ 对象 `gen` 精确配对 | 收尾 DELETED/done | 幂等 unlink | — | T-L7 |

### 2.6 API 权限矩阵

| 能力 | 方法 | 持有者 | Agent/MCP |
|---|---|---|---|
| 5 业务方法 | `get/put/query/graphTraverse/vectorSearch` | `service` | ✅ 只有这些 |
| 维护 | `unsafeInternalGet/reconcile/close/blobRef` | `maintenance` | ❌ |
| 裸句柄 | `dangerousRawForTests` | 仅 Host 内部装配 | ❌ **必须移除生产可达性** |
| 可信写 | `putWithUpload(handle,…)` | `trustedWriter` | ❌ |
| 上传 | `beginUpload/writeUpload/commitUpload/abortUpload` | `uploadApi` | ❌ |
| Handle/Token | `UploadHandle.reserveToken` | 上述两个可信面 | ❌ 不进入任何 DTO |

---

## 3. 各工作包结论

### 3.1 A · Reservation 与写入权

- 采用 §1.3 的整数时间契约、§1.1 的单行 gen、§2.2 的九行矩阵。
- `WritingHandle` 内部凭据必须**自含** `ownerKey / logicalRef / gen / kind / token / contentHash / reserveAt`，`commitGeneration` 逐字段复验，且 `reserve_at` **精确相等**（不许"近似匹配"），否则身份链在时间维度上有缝。
- `WrittenProof` 绑定同一 handle 实例（`WeakMap<WrittenProof, Record>` + `WeakMap<Handle, Proof>`，无公开 key），并且 **SQL 的 `content_hash` 匹配只证明"DB 记录一致"，不证明文件字节**——文件真实性由签发 Proof 前的 `readVerified` 负责，两者缺一不可（这点必须写进评审口径，避免把 SQL 当内容证明）。
- 常量单源：`RESERVE_LEASE_SECONDS=600`、`CLEANUP_LEASE_SECONDS=300`，**现有 `src/storage/blob-lifecycle.ts:278` 的 `'-5 minutes'` 字面量一并改为常量派生**。

### 3.2 B · Quarantine 与旧凭据撤销

- **一旦进入隔离，旧 token 与旧 Proof 永久失效**；恢复只能走「新 gen + 新 token」，不允许"修好 `reserve_at` 再用旧 token"。
- 隔离必须先有**持久化载体**。v2.2.6/7 用"条件不命中 + 日志"实现，A 组指出：重启后无法回答"当前有多少行被隔离"，日志也不是状态。**006 尚未创建**，加一列的成本为零；因此新增 `blob_objects.quarantine_reason TEXT`（单列，不建新表）。
  - 发现：Sweeper 判定 `QUARANTINE` 时写 `quarantine_reason`（`'future'` / `'unparseable'` / `'clock-skew'`），并**不改 `state`**（避免被当成"可回收"）。
  - 查询：`SELECT COUNT(*) FROM blob_objects WHERE quarantine_reason IS NOT NULL` 即为隔离数，重启不丢。
  - 处置：`reconcile --quarantine` 子命令列出明细；运维决定「新 gen + 新 token 重建」或「保留待查」，**任何自动化都不允许把带标记的行提交 ACTIVE 或自动 unlink**。

### 3.3 C · Cleanup Worker 与崩溃恢复

三处必须修的现存缺陷（有行号，见 §8 证据）：

| 位置 | 现状 | 后果 | 修法 |
|---|---|---|---|
| `blob-lifecycle.ts:333-336` | 对象置 `DELETED` **不带 `claim_token`** | 失去所有权的 worker 仍能推进对象终态 | 加 `AND claim_token=?`，且与任务 `done` **同事务** |
| `blob-lifecycle.ts:312-314` | revived 分支置 `done` **不带 token** | 过期 A 可把 B 的任务改成 done，reconcile 再删除该行，B 的 claim 凭空消失 | 加 `AND claim_token=?`；且该分支必须按 §1.2 的 `gen` 判定 `superseded` |
| `blob-lifecycle.ts:327-331` | `unlinkIfExists`/`remove(ref)` 分支**绕过 gen 守卫**，直接删内容寻址 canonical | 旧 worker 删掉新 gen 重建的 canonical | **删除该退化分支**；所有受管删除必须走 `genRefFor(ref, task.gen)` |
| `blob-lifecycle.ts:396` | `DELETE FROM blob_cleanup_tasks WHERE status='done'` 无任何条件 | 多 worker 下可能误删刚被他人推进的行 | 限定 `updated_at` 超龄，且只清 `terminal_reason IS NOT NULL` |

另外：Worker 身份必须含**进程实例**（`worker` 目前是同名字符串，同进程两个 `runCleanup` 会互抢自己）；领取谓词的 `claimed_by=?` 分支必须加进程级互斥或改为只允许超时重领。

### 3.4 D · Generation 数据模型

见 §1.1 与 §5。`planPurge` 必须在**删除 refs 之前**把 `(ref, gen, kind)` 存进 `PlanPurgeArgs.scheduled/retained`，禁止删完再从"最新 gen"反推（现 `blob-lifecycle.ts:190-211` 只有 `ref→kind`，无 gen）。

### 3.5 E · Migration 006

`blob_objects` 必须**重建**（`CHECK` 不含 `WRITING`，SQLite 不能 `ALTER` 改 `CHECK` [实测]）；`blob_refs`、`blob_cleanup_tasks` 用 `ADD COLUMN`（`seq`/AUTOINCREMENT 保留 [实测]）。`preflight` 现有查询**从不读 gen**（`preflight.ts:139-148`），所以 v2.2.5 §5.3 的 `hasColumn` 自适应是**无的放矢**，删除该要求；保留 `SCHEMA_MISMATCH`（有列无版本行）即可。Runner 连接**未设 `busy_timeout`**（`migrate.ts:186`），并发迁移会立即 `database is locked`，需统一设置。详见 §4。

### 3.6 F · BlobStore

采纳「hard link 原子 no-replace」方向，并补三处**现存**安全缺口：

1. `secureResolve` 的 `catch` 把 `EACCES/ELOOP/EIO` 当"目录不存在"继续（`blob-store.ts:188-191`）→ 旁路逃逸判定，**必须只对 ENOENT 继续**。
2. `read()` 裸 `catch` 把一切折叠成 `BlobMissingError`（`blob-store.ts:246-253`）→ 必须分层（ENOENT→Missing；EACCES/EIO/EPERM→IO；symlink→Path）。
3. `exists()` 用 `access()` 且 `catch→false`（`blob-store.ts:267-274`）→ EACCES 被当"不存在"，Sweeper 可能据此提前回收。**禁止把 `exists` 当内容或缺失证据。**

[实测] `link` 在目标已存在时恒 `EEXIST`（普通文件/symlink/悬空/目录均如此），逐字节验证 final 未被改；`link` 后 `unlink(tmp)` final 完整、两名字同 inode。故「直接 link + EEXIST 分支」已足够，**不需要预 lstat**（预检只是分类，不承担安全）。

### 3.7 G · 持久性、运行环境、Host

- **必须显式化**（`sqlite-provider.ts:94-97` 现只设了 WAL / busy_timeout / foreign_keys，`synchronous` 靠默认）：
  ```sql
  PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
  ```
  启动期读回四值并断言，任一不符 fail-fast。[实测] 当前真实库：`wal / 2(FULL) / 0(:memory:) 或 5000(文件) / 1`，`integrity_check=ok`，`foreign_key_check` 0 行。
- **Blob 落盘无 fsync**（`blob-store.ts:206,218` 只有 `writeFile`+`rename`）。因此产品只能承诺：
  | 档位 | 承诺 |
  |---|---|
  | 进程崩溃 | DB 事务原子（WAL+FULL）；Blob 文件可能半写/缺失 |
  | OS 崩溃 | DB 主库基本完整；Blob 与 DB **不保证同一时间点** |
  | 断电 | **不承诺**「已 ACK 的 ACTIVE 必不丢」 |
  若要提升到断电级，必须 `fsync(tmp)` + 目录项持久化 + 显式 `synchronous=FULL` 并双平台验证；本轮**明确不做该承诺**（诚实划定边界，而不是含糊暗示）。
- **运行环境**：[实测] Node v24.15.0 下 `node:sqlite` **无需 flag**；但 `--experimental-strip-types` 会在 `blob-store.ts:114` 的**构造函数参数属性**上抛 `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` ⇒ **不能靠裸 TS 运行，必须走 emit**。最低 Node 建议 `>=22.6`（配 strip-types）或直接用编译产物；`node:sqlite` 仍属实验性 API，升级 Node 需回归。`unixepoch()` 自 SQLite 3.38 起可用，本机 3.51.3 [实测]。
- **Host**：现阶段 `createStorage` 是 `export`、`package.json` **无 `exports`** ⇒ "包名子路径不可导入 internal"在**当前仓库不成立**，它只是批准后的构建契约。`dangerousRawForTests` 直接透出 `DatabaseSync`（`factory.ts:40`），是**真实的生产击穿面**，必须在 Host 装配层移除，而不是靠 `exports`。
- **Lease × 负载**：源码无任何 blob 大小上限，`size_bytes` 从不被填（`registerBlobRef` 拿不到字节数）。[实测] 本机 100MB 写入 78ms（页缓存）。建议 MVP：**单 blob ≤ 128 MiB**，并在进入 T3 前断言「预计耗时 ≤ 0.5 × Lease」；600s 对 ≤128MiB 足够且富余，真实风险不在 Lease 而在「无 fsync」。

---

## 4. Migration 006 定稿（只设计，不实施）

```sql
-- ★ Runner 已持事务（migrate.ts:112-125），006 的 up/down 不得自开事务
-- 前置检查（异常即 throw，由 Runner ROLLBACK）
--   ① blob_ref 不得以 .gN 结尾（DB 内）
--   ② state 不得含未知值
--   ③ 允许"文件系统存在未登记 .gN"时中止并列出（显式对账，不静默）

-- 1) blob_objects：重建（主键不变，改 CHECK + 加列）
CREATE TABLE blob_objects_v6 (
  owner_key TEXT NOT NULL, blob_ref TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('main','archive')),
  state TEXT NOT NULL CHECK (state IN ('WRITING','ACTIVE','DELETING','DELETED')),
  content_hash TEXT NOT NULL, size_bytes INTEGER,
  gen INTEGER NOT NULL DEFAULT 0,
  reserve_token TEXT, reserve_at INTEGER, quarantine_reason TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  deleted_at TEXT,
  PRIMARY KEY (owner_key, blob_ref)                 -- ★ 与 005 一致
);
INSERT INTO blob_objects_v6(owner_key,blob_ref,kind,state,content_hash,size_bytes,created_at,deleted_at)
  SELECT owner_key,blob_ref,kind,state,content_hash,size_bytes,created_at,deleted_at FROM blob_objects;
DROP TABLE blob_objects;
ALTER TABLE blob_objects_v6 RENAME TO blob_objects;
CREATE INDEX idx_blob_objects_state ON blob_objects(state) WHERE state <> 'ACTIVE';
CREATE INDEX idx_blob_writing ON blob_objects(state) WHERE state = 'WRITING';
CREATE INDEX idx_blob_quarantine ON blob_objects(quarantine_reason) WHERE quarantine_reason IS NOT NULL;

-- 2) blob_refs：仅加列（唯一键不变）
ALTER TABLE blob_refs ADD COLUMN gen INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_blob_refs_gen ON blob_refs(owner_key, blob_ref, gen);

-- 3) blob_cleanup_tasks：仅加列 + 换 partial index（seq 保留）
ALTER TABLE blob_cleanup_tasks ADD COLUMN gen INTEGER NOT NULL DEFAULT 0;
ALTER TABLE blob_cleanup_tasks ADD COLUMN terminal_reason TEXT;
DROP INDEX IF EXISTS idx_cleanup_active;
CREATE UNIQUE INDEX idx_cleanup_active
  ON blob_cleanup_tasks(owner_key, blob_ref, gen) WHERE status IN ('pending','claimed','failed');
```

**Down 拒绝条件**（任一成立即 `MIGRATION_ABORTED`，不改数据）：`gen>0` 存在 / `state='WRITING'` 存在 / `reserve_token IS NOT NULL` / `quarantine_reason IS NOT NULL` / `blob_cleanup_tasks.gen>0`。正常收敛后（全部 `gen=0`、无 WRITING、无 token）可回滚，`seq` 与行数不变。

---

## 5. 逐项映射到现有源码（施工图）

| 文件 | 函数 | 改动 |
|---|---|---|
| `migrations/006_blob_gen.ts`（新） | `up`/`down` | §4；函数形态，不开事务 |
| `migrate.ts` | `MIGRATIONS` | 注册 006 |
| `migrate.ts:186` | Runner 连接 | 加 `PRAGMA busy_timeout` |
| `preflight.ts:139-148` | `cleanupTasksIncomplete` | 不加 gen 读取（删除 v2.2.5 §5.3 要求）；新增 `SCHEMA_MISMATCH` |
| `blob-store.ts` | 新增 `genRefFor(ref, gen)` | gen0 无后缀，gen>0 `.gN` |
| `blob-store.ts:188-191` | `secureResolve` | 只 ENOENT 继续，其余 fail-closed |
| `blob-store.ts:246-253` | `read` | 分层错误 |
| `blob-store.ts:267-274` | `exists` | 不得当内容证据（改 tri-state 或仅供诊断） |
| `blob-store.ts` | 新增 `publishNoReplace(tmp, final)` | hard link + EEXIST 分类；失败关闭 |
| `blob-store.ts:323-354` | `isolateForDelete`/`unlinkTombstone` | **移除**（§1.2） |
| `blob-lifecycle.ts:104-113` | `claimForDeletion` | 读 `gen` 并写入任务；`NOT EXISTS(refs)` 不变 |
| `blob-lifecycle.ts:190-211` | `planPurge` | 去重键改 `(ref,gen,kind)`；删 refs 前先捕获 gen |
| `blob-lifecycle.ts:269-290` | 领取 | worker 加进程实例；`claimed_by=?` 加互斥或只允许超时 |
| `blob-lifecycle.ts:304-316` | revived 分支 | 改按 `gen` 判定 `superseded` + token 条件 |
| `blob-lifecycle.ts:318-332` | 删除分支 | **删掉 `unlinkIfExists`/`remove` 退化**；统一 `genRefFor` |
| `blob-lifecycle.ts:333-340` | 终态推进 | 加 `claim_token` + 同事务 + `changes===1` |
| `blob-lifecycle.ts:396` | reconcile 清理 | 限定超龄且 `terminal_reason` |
| `sqlite-provider.ts:94-97` | 构造 | 显式 PRAGMA + 读回断言 |
| `sqlite-provider.ts` | `get`/`minimize`/`revive`/`purge` | 经 ref 的 gen 定位路径 |
| `sqlite-provider.ts` | 新增 `reserveGeneration`/`commitGeneration` | §1.3 + §2.2 |
| `factory.ts:40` | `dangerousRawForTests` | **从生产装配移除** |
| `lifecycle-cas.ts` | `buildMinimizeUpdate` | CAS 的 EXISTS 关联 nodes 行 + archive gen |
| `types.ts` | — | `BlobGen`；`QuarantineReason` |

---

## 6. 待架构裁决事项（团队质疑，集中提交）

| # | 决策 | 默认方案 | 质疑理由（证据） | 替代方案 | 对比 | 对进度 | 验证方式 | 建议 |
|---|---|---|---|---|---|---|---|---|
| **Q1** | v2.2.5 §9.1 D-1（gen 进主键） | `PK(owner,ref,gen)` | 内容寻址下同 ref 无多内容共存需求；[实测] 改 PK 会使 `ON CONFLICT(owner_key,blob_ref)` 失效、`blob-schema.spec.ts:19` 断言红 | 单行 + `gen` 列，refs=0 才前进 | 安全性等价（[实测] 旧 worker 对象/任务更新均 `changes=0`）；迁移与测试破坏面从"未知"降到 0 | 直接让 P0-A 可实施 | §8 探针 + 回放 392 测试 | **改变默认（采纳替代）** |
| **Q2** | 任务书 C-2/C-3（tombstone 持久化身份 + 收敛） | tombstone 名绑定 `seq`（去掉 token） | 即便改名，tombstone 仍依赖"删除目标可复用"这一前提；[实测] gen 路径已使删除目标不可复用，tombstone 纯属多余状态 | 废除 tombstone | 少 1 个状态机、少 3 个不可判定崩溃点；失去"unlink 后可回滚"（原方案同样没有） | 简化 | §8 (a)~(e) 谓词全部可判定 | **改变默认（废除新表/新名）** |
| **Q3** | v2.2.6/v2.2.7 的 TEXT 时间 + GLOB | TEXT + GLOB + `unixepoch` | [实测] `unixepoch('2026-02-30T00:00:00Z')` 非 NULL，静默归一为 03-02 ⇒ GLOB 拦不住「格式合法但日期不存在」 | `reserve_at INTEGER` 秒 | 消除整类解析 bug；不再需要往返校验/GLOB/亲和讨论 | 简化 | §8 探针 | **改变默认（整数存储）** |
| **Q4** | 任务书 B「Quarantine 优先不新增表」 | 仅日志 + 条件不命中 | 重启后无法回答"当前多少行被隔离"；006 尚未创建，加列成本为零 | `blob_objects.quarantine_reason` 单列 | 可查询、可审计、可运维；代价 1 列 | 简化 | 计数查询 + 重启一致性 | 采纳（不新建表，仅加列） |
| **Q5** | 任务书 G-1 持久性承诺 | 未明确档次 | [实测] 无 fsync、`synchronous` 靠默认 | 明确只承诺「进程崩溃」档 | 诚实边界，避免过度承诺 | 不阻塞 | 断电测试需真实设备，本轮不做 | 采纳「只承诺进程崩溃」 |
| **Q6** | v2.2.5 §5.3 preflight `hasColumn` 自适应 | 需要 | [实测] `preflight` 从不读 gen（`preflight.ts:139-148`） | 删除该要求，保留 `SCHEMA_MISMATCH` | 少一处无用复杂度 | 简化 | 读 preflight 源码 | 采纳删除 |

---

## 7. 测试设计（与已完成实验分开标注）

### 7.1 本轮已实际完成的独立实验（仓库外，非 HeTu 测试）

| 实验 | 结果 |
|---|---|
| `typeof(strftime('%s',x))` / `unixepoch(x)` | `text` / `integer` |
| v2.2.6 式 `strftime>now-600` 对过期 4800s | 返回 `1`（误判有效）→ v2.2.7 修正确 |
| `unixepoch('2026-02-30T00:00:00Z')` | `1772409600` → `2026-03-02T00:00:00Z`（**非 NULL**，GLOB 挡不住）|
| 单行+gen：PK / `ON CONFLICT` | PK 仍 `['blob_ref','owner_key']`；旧 UPSERT 可用 |
| refs>0 时 bump gen | `changes=0`（在册引用永不失效）|
| gen 前进 5 轮 | 1 行、路径 `ref/.g1…/.g5` 不重叠不复用 |
| 旧 worker 迟到（gen 守卫 + 旧 token） | 对象 `changes=0`、任务 `changes=0` |
| 崩溃重跑（对象 DELETED/task 未 done） | 对象 1 / 任务 1，可收敛 |
| `link` 目标已存在（普通/symlink/悬空/目录） | 恒 `EEXIST`；final 逐字节未变 |
| `link` 后 `unlink(tmp)` | final 完整，同 inode |
| 跨卷 `link` | `EXDEV` |
| Windows 大小写 | 大写写入会覆盖小写路径（别名冲突真实存在）|
| 005 `INSERT state='WRITING'` | CHECK 拒绝（故 006 必须重建）|
| `ADD COLUMN gen` + 换 partial index | 成功，`seq` 保留 |
| 两连接 `BEGIN IMMEDIATE`（无 busy_timeout） | 立即 `database is locked` |
| PRAGMA（真实迁移库） | `wal / 2 / 0或5000 / 1`，`integrity_check=ok` |
| Node 24 裸 TS | 构造参数属性 `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` |

### 7.2 实施后必须补的门禁（本轮**未执行**）

- **双平台**：T-56 A/B（两进程竞争同一 final）、T-F1..F10、T-R1..R9、T-C1..C5、T-G1..G9、T-L1..L7。
- **系统级 5 反例**：Reservation 撤销后旧 writer 迟到写；文件已删但 DB 未更的重启收敛；Purge 后旧 revision 不得 Revive；Task 被接管后旧 worker 不得改状态；006 失败后旧协议不得写新结构。
- **392 项回归**：006 后必须仍全绿（§10 列出关键兼容点）。
- **断电/OS 崩溃**：本轮明确不做（§3.7 只承诺进程崩溃档）。

---

## 8. 未解决与风险

1. **`node:sqlite` 实验性**：Node 升级可能改 API 形状；需锁版本 + 回归，不是"设计能解决"的问题。
2. **无 fsync ⇒ 断电不承诺**：若产品将来要求断电级，需 `fsync(tmp)` + 目录项持久化 + 双平台验证；本轮明确排除。
3. **备份一致性**：DB 快照与 Blob Root 必须取同一时点（先冻结写入再整体快照），否则不承诺恢复一致。本轮立契约，不实现工具。
4. **时钟**：墙钟无单调性；`GRACE=5s` 只覆盖小抖动，大回拨仍会隔离一批合法 Reservation——方向安全（不误删、不误提交）但需运维介入。
5. **大量存量测试的夹具**（`tests/**` 手写 `mainRefFor`+`blobs.write` 共 179 处）在引入上传协议后需要逐步迁移到「handle 驱动」，这是实施期工作量，不是设计缺口。
6. **`dangerousRawForTests`** 目前生产可达；必须由 Host 装配移除，`exports` 不能解决同进程访问。

---

## 9. R3 / P0-B2 回归保护声明

- **不动 R3 基线**：006 只加列/改 CHECK/换 index，不改 `nodes/purge_ledger` 语义；`purge_ledger` 与逻辑删除流程原样。
- **不动 P0-B2**：`registerBlobRef` 的 `inserted/preexisting` 与 minimize CAS 失败补偿保持；006 后其 SQL **无需改**（因主键未变，见 §1.1 [实测]）。唯一新增要求是补偿路径里的 `claimForDeletion` 要带 `gen`，属参数扩展而非重写。
- **兼容断言**：`tests/storage/blob-schema.spec.ts` 的 PK 断言、`blob_refs` UNIQUE 断言、`blob_cleanup_tasks` partial index 断言，在 006 后**部分需更新**（`state` 白名单加 `WRITING`、task 索引加 `gen`），但**不是弱化**，而是随 schema 演进同步；明确列在实施清单，不允许"为了让测试绿而放宽断言"。

---

## 10. 结论：是否还存在阻止 P0-A 进入源码实现的 P0 问题

| # | 前置条件 | 状态 |
|---|---|---|
| 1 | 旧 Token 不能滥用写入权 | **设计已闭环**（§2.2 + 精确 `reserve_at` 匹配） |
| 2 | Generation 在文件与 DB 有唯一身份 | **已闭环**（§1.1 单行 gen + 不可复用路径） |
| 3 | 有效引用不被并发清理误删 | **已闭环**（refs=0 才前进 + claim 的 `NOT EXISTS`） |
| 4 | 旧 Worker 不能破坏新 Worker 结果 | **已闭环**（gen 守卫 + token 条件 + 同事务） |
| 5 | Tombstone/临时文件/Cleanup 崩溃可收敛 | **已闭环**（§1.2 废除 tombstone 后 (a)~(e) 全部可判定 [实测]） |
| 6 | 迁移可安全升级、明确拒绝回滚 | **已闭环**（§4） |
| 7 | 文件系统错误不被误判为不存在 | **已闭环**（§3.6 三处错误分层） |
| 8 | DB ACTIVE 与文件状态的持久性契约明确 | **已闭环**（§3.7，明确只承诺进程崩溃档） |
| 9 | Host 与 Agent/MCP 边界可部署 | **部分**：`dangerousRawForTests` 与 `exports` 是实施任务，设计已指名 |
| 10 | 状态/SQL/测试矩阵无矛盾 | **已闭环**（§2 六矩阵 + §6 六项质疑集中裁决） |

**结论**：除「Host 装配的实施细节」与 §8 明列的 6 项已接受风险外，**没有阻止进入源码实现的 P0 设计问题**。阻止实施的只剩**裁决**：§6 的 Q1/Q2/Q3/Q4/Q6 需要架构方一次性确认，否则实施者会按 v2.2.5 的旧结论写代码，正是本轮要避免的"白干"。

**本轮到此停止，等待架构复审一次性集中裁决。**
