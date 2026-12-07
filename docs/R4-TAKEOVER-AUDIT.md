# R4 接管审查报告（P0）— TAKEOVER AUDIT

- 项目：HeTu 通用 Agent 记忆框架（hetu-memory）
- 基线要求：`ebcd1310e8aa0ac988bd0f6c9fdb1e50b220a148`（R3 / fix/review-r3 / PR#4 head）
- 集成分支 HEAD：`3329807fdf143048811cb3354e04acf0f5c7a3c0`
- 审查人：Lead（本轮独立接管审查，**fork 自远端真实状态，非复述原 QA 报告**）
- 审查环境：Windows 11，Node v24.22.3，npm 依赖已完成 `npm ci`（155 packages）
- 日期：2026-11-29

> 结论先行：R4 的**数据库层面生命周期/引用/并发逻辑本身是健康的**（纯逻辑用例全绿），
> 但 (a) 集成分支是**脱离基线的孤儿历史**；(b) 存在一个**跨平台一次性根因**导致当前 Windows
> 环境下 83 个文件 I/O 用例全部失败；(c) **R4 从未被 CI 覆盖**（"375 全绿"仅在 Linux 本地口头成立）。
> 三者都必须在本轮修复，缺一不可。

---

## 1 当前代码架构与实际执行流程（已核实）

以 `r4/integration@3329807` 为核对基准，`src/storage/` 结构与企业验收清单逐项对齐：

| 文件 | 角色 | 现状 |
|---|---|---|
| `migrations/001_init.ts` | 基础表 | 存在，未变 |
| `migrations/002_scope_revision.ts` | Scope 持久化 + RevisionId 分离 + 环/悬空检测（up 为函数式） | 存在，含 down（任务 A–F） |
| `migrations/003_persona_private_edges.ts` | persona/annotation 私有、边引用完整性 | 存在，up 首做悬空边中止，写 `migration_reports` |
| `migrations/004_purge_blob_marks.ts` | purge 持久化对账（R3-01） | 存在；down 带"未完成清理任务拒绝回滚" |
| `migrations/005_blob_objects.ts` | **R4** blob_objects / blob_refs / blob_cleanup_tasks | 存在，含 down；已在 `MIGRATIONS` 注册 |
| `migrate.ts` | 迁移运行器；dryRun 在 Runner 最外层拦截 | 存在；`preflight()` 共享判据；`rollbackTo` 对 004/005 弃队保护 |
| `preflight.ts` | **R4-E** 只读报告 | 存在：node 边悬空、supersedes revision 悬空、环、`cleanupTasksIncomplete`、blocking |
| `blob-store.ts` | **R4-B** BlobStore：owner namespace、原子写、symlink 防护 | 存在，**含致命跨平台缺陷（见 §4.2）** |
| `blob-lifecycle.ts` | **R4-A** planPurge / runCleanup / reconcileBlobs / registerBlobRef / claimForDeletion | 存在，逻辑正确 |
| `lifecycle-cas.ts` | **R4-C** buildMinimizeUpdate / buildReviveUpdate / assertSingleRow / recordOrphanForCleanup | 存在，CAS 条件更新正确 |
| `sqlite-provider.ts` | StorageTx 核心，get/put/minimize/revive/purge/reconcile | 存在，Lead 独占文件；已接入 R4 登记/CAS/两阶段 purge |
| `maintenance.ts` / `spi.ts` / `factory.ts` | **R4-D** 运行时隔离 | 存在；service/maintenance 冻结互斥；业务面无维护方法 |
| `tests/storage/**`、`tests/qa-r4/**` | A/B/C/E + C-D 独立 | 存在（统计见 §3） |

**Minimize 执行流程（集成后真实路径）**：读主区 → 校验 hash → 写归档（owner namespace）→
`readVerified` → 事务内（`registerArchiveForMinimize` 先登记，防 purge 认领不到导致泄漏）→
`buildMinimizeUpdate` CAS → `assertSingleRow` → 失败则 `recordOrphanForCleanup`。闭合正确。

**Purge 两阶段**：`planPurge`（事务内，Ledger 先行→删引用→`claimForDeletion` 单语句
`changes===1` 认领→删节点/边/覆盖层/outbox）→ COMMIT → 事务外 `runCleanup` → unlink →
`DELETING→DELETED` + 任务 done，失败保留 `failed` 由 reconcile 补偿。闭合正确。

## 2 已完成内容（有代码证据）

- Migration 002/003/004/005 全部实现；004.down / 005 回滚保护在位。
- preflight 覆盖企业要求的全部悬空检测项（含普通边 node 悬空、supersedes edge revision 悬空、环）。
- dryRun 与真实迁移共用 `preflight()`（消除逻辑漂移）。
- Blob 引用登记、原子删除认领、cleanup worker 认领/重试/超时接管、reconcile 补偿逻辑完整。
- Minimize/Revive 事务内最终 CAS + affected rows===1 断言 + 孤儿登记。
- Factory 运行时隔离（service / maintenance 冻结互斥，业务面无 raw/reconcile/blobRef）。
- `tests/storage/` 20 个 spec、`tests/qa-r4/` 17 个 spec 已交付。

## 3 尚未完成 / 待验证内容

- **双 Worker 并发 + 旧 Worker 恢复**：`RunCleanupOptions.worker`/`claim_token` 认领方案存在，
  但**没有"旧 Worker 失去执行权后恢复不误删重建 blob"的可执行时序测试**。这是验收清单 6+§7 P0 的核心，
  当前为零覆盖。
- **R4 全量测试在真实 Windows/Linux 文件系统上的可信门禁**：当前 83 个用例因 §4.2 根因全挂；
  集成分支从未在 CI 上跑过。
- **F 组独立验收（严格模式）在集成分支上从未执行**：`tests/qa-r4/*` 大量使用
  `gapOrSkip(..., R4_QA_STRICT=1 才失败)` 与 `skipReason`，集成历史里没有 `R4_QA_STRICT=1` 的门禁记录；
  F 组 17 个 spec 中有 11 个含 skip 语义。**Fail-open 风险属实。**
- **GitHub Actions 对 R4 分支的触发**：缺失（见 §5.2）。
- **git 历史重建**：缺失（见 §5.1）。

## 4 已确认的缺陷

### 4.1 [Git 拓扑] 集成分支为脱离基线的孤儿历史（阻断性 · 必须重建）

远端核对：`r4/integration@3329807` 的 first-parent 链为
`3329807 ← e361162 ← 442466f ← 183429c ← 142450e ← 1801d8f`，且 **1801d8f 无父提交**，
即该分支是**从空树 graft 出来的 disconnected history**：

```
merge-base(ebcd131, 3329807) =  ∅      ← R3 基线不是 R4 祖先
merge-base(bd0842e, 3329807) =  ∅      ← main 也不是 R4 祖先
git merge-base --is-ancestor ebcd131 3329807 → exit 1
```

r4/{a-purge,b-blobstore,c-lifecycle,d-api-isolation,e-preflight,f-qa} 六个工作分支**全部指向
`ebcd131`（R3 基线）**，不含任何 R4 代码 —— 它们只是"锚点"，真正的 R4 内容全在孤儿集成分支上。
这直接违反《架构裁决》第 7.2 条"新 R4 历史必须以此固定基线为共同祖先"。

### 4.2 [BlobStore][阻断性] Windows 短名/长名不一致导致 secureResolve 误杀全部文件 I/O

这是**当前 83 个失败用例的唯一根因**（见 §6 复现证据）。

`src/storage/blob-store.ts`：
- 构造器 `L78`：`this.realRootPath = realpathSync(root)` → 在本机返回**短名**
  `C:\Users\SONGQI~1\AppData\Local\Temp\...`
- `secureResolve` 父目录漫游 `L121`：`await realpath(cursor)`（`node:fs/promises`）→ 返回**展开长名**
  `C:\Users\SongQiuYu\AppData\Local\Temp\...`
- 于是 `relative(this.realRootPath, real)` 因 `SONGQI~1 ≠ SongQiuYu` 重建出
  `..\..\..\..\..\SongQiuYu\...`，`startsWith('..')` → 判为"目录组件逃逸" → 抛 `BlobPathError`。

**影响**：一切 `writeAtomic/read/exists/remove/unlinkIfExists` 在含短名用户目录的 Windows 上
（这正是本项目运行环境 D:\河图 所在盘的用户目录）全部抛 `BLOB_PATH_REJECTED`，连带
purge 阶段二、minimize/revive 文件写、blob 物理清理全部无法运行。Linux 无短名机制所以不触发。

**性质判定**：这是**误杀（false positive）**——并非真正的 symlink 逃逸，而是两个 realpath
调用返回的规范形式不一致（sync 短名 vs async 长名）导致的等价比对失真。真正的 TOCTOU/symlink 意图
仍要保留防护。

### 4.3 [QA][Fail-open] F 组用例含 skip / gap 放行，严格模式未形成门禁

`tests/qa-r4/_helpers.ts#L350` `gapOrSkip` 默认**仅记日志放行**，只有 `R4_QA_STRICT=1` 才真正抛错；
`skipReason` 对"未接入/未实现"直接跳过。当前集成历史没有严格模式跑通的记录，且 F 组 17 个 spec
中 `F-1/2/3/4/5/6/7/8/9/11/12/13/14` 均含 skip/gap 分支。**不满足"测试不允许 Fail-open"。**

### 4.4 [缺陷待证]<下> F-11 跨连接 minimize "恰一成功"

`tests/qa-r4/concurrent-providers.spec.ts` 用 `gapOrSkip` 标记"两 Provider 均成功 = 冲突"，
且存在 `skipReason` 放行分支。多连接 SQLite 的提交冲突需在严格模式下实测确认（属于 C 组/Lead 接线验证）。

### 4.5 [非缺陷][环境] npm audit 本地端点不支持

本机 npm registry（npmmirror）未实现 `/-/npm/v1/security/*`，`npm audit` 本地报
`[NOT_IMPLEMENTED]`。这是**本地镜像问题**，CI 使用 `registry.npmjs.org` 不受影响（见 §5.2）。

## 5 Git 与 CI 现状

### 5.1 分支 / PR 核对（GitHub API 实测）

| ref | SHA | 说明 |
|---|---|---|
| `refs/heads/main` | `bd0842e1e0e2fe2ebb96360036755f25dde54623` | main 当前 |
| `fix/review-r3`（R3） | `ebcd1310e8aa0ac988bd0f6c9fdb1e50b220a148` | R3 基线；PR#4 head |
| `r4/integration` | `3329807fdf143048811cb3354e04acf0f5c7a3c0` | **孤儿历史**，见 §4.1 |
| `r4/{a-purge,b-blobstore,c-lifecycle,d-api-isolation,e-preflight,f-qa}` | `ebcd131…` | 全部锚在 R3 基线上，无 R4 内容 |
| PR #4 | open, mergeable_state=clean, merged=false, base=main, head=ebcd131 | R3 定点修订，未合并 |

PR #4 的 `head` 与 `fix/review-r3` 同名同 SHA，`/pull/4/head`=`ebcd131`、`/pull/4/merge`=`d738108…`。
RR4 工作线必须在 `ebcd131` 之上重建，**且不得直接篡改/删除** `r4/integration`（保留作历史参考）。

### 5.2 CI 触发缺陷（阻断）

`.github/workflows/ci.yml#L8-12`：

```yaml
on:
  push: { branches: [main, 'fix/**', 'feat/**'] }
  pull_request: { branches: [main] }
```

**`r4/**` 完全不在触发列表**。GitHub API `actions/runs` 实测：extreme 最近 40 条 run 无一条 `head_branch`
是 R4 分支——R4 从未被 CI 验证过，"375 全绿"只是在 Linux 本地口头达成，从未被门禁。
企业验收条款「CI 必须监听 `r4/**`，并在同一最终 SHA 上完成全部门禁」未满足。

## 6 复现证据（本次审查独立完成）

1. **基线测试**：`vitest run` @ `r4/integration@3329807`（Windows）→ **375 tests：292 通过 / 83 失败 / 62 files（24 fail）**。
   83 个失败全为 `BlobPathError: BLOB_PATH_REJECTED: 目录组件为逃逸符号链接 …（…\Temp\…\workspaces）`，
   抛点统一为 `blob-store.ts:124`。
2. **纯逻辑用例通过**：`blob-claim / purge-plan / lifecycle-cas-unit / blob-register / blob-schema / preflight-*`
   均绿；失败用例全部涉及真实文件 I/O（`blob-atomic / purge-shared / lifecycle-concurrent / blob-isolation / …`）。
   ⇒ 佐证 §1"生命周期 DB 逻辑健康、文件层跨平台未验证"。
3. **短名/长名不一致成立**：`_repro_realpath.mjs` 输出
   `realpathSync(root/workspaces)=C:\Users\SONGQI~1\…`，而 `fs.promises.realpath(same)`
   `=C:\Users\SongQiuYu\AppData\Local\Temp\…`，`relative()` 得
   `..\..\..\..\..\SongQiuYu\AppData\Local\Temp\…`（`starts.. = true`）。
4. **`apn` audit** 本地 `[NOT_IMPLEMENTED]`（本地镜像）；CI 官方源不受影响。

## 7 潜在的数据损坏风险（按严重度）

- **P0 · 误删**：§4.2 未修时，cleanup worker 对"本应保留的共享 blob"也会因 secureResolve 抛错而走
  `runCleanup` 的 catch → 记 `failed`；虽不直接删文件，但会让 purge/minimize 在 Windows 上**整体不可用**，
  且 `realpath` 不一致若恰好放行（例如目标被替换成指向 root 外/内别名）可能造成**越界删除**——必须修死。
- **P0 · 孤儿文件泄漏**：先修 §4.2 前，minimize 的归档登记在异常路径可能不回滚；须以 §4.2 修复后的
  全绿验收兜底。
- **P1 · 双 Worker 竞态**：无时序测试，存在旧 Worker 迟到删除重建 blob 的理论窗口（§3）。
- **P1 · 回滚丢队**：004/005 down 的保护在 `preflight()`，若 preflight 与 runner 判据漂移会丢清理队列
  —— 目前二者共用，但缺失回归用例（E 组补）。

## 8 可复用 / 应重构或废弃

- **可复用（保留）**：002 scope/环/悬空迁移逻辑；003 persona/边完整性；004/005 表结构与 down 保护；
  `preflight()` 只读判据；`migrate.ts` runner；`blob-lifecycle.ts` planPurge/runCleanup/reconcileBlobs；
  `lifecycle-cas.ts` CAS 构建器；`factory.ts` 运行时隔离；`maintenance.ts`/`spi.ts` 接口形状。
- **需重构**：`blob-store.ts` 的 `secureResolve` 包含比对（统一 async 规范形式 + 大小写规范化，
  Windows 容忍、Linux 恒等）；`.github/workflows/ci.yml` 触发分支。
- **应废弃/不直接沿用**：`r4/integration` **作为集成分支身份的旧丢孤儿历史**（内容通过 diff 迁移继承，
  分支本体保留只读参考）；F 组 `gapOrSkip` 默认放行路径（严格模式必须在正式验收命令里强置）。

## 9 需要修改的文件与依赖关系

| 文件 | 责任 | 依赖 / 影响 |
|---|---|---|
| `src/storage/blob-store.ts` | Lead/B | 修复 §4.2；出口被 A/C/Provider 大量消费，先行 |
| `tests/storage/{blob-*,purge-*,lifecycle-*,provider}` | A/B/C | 依赖 §4.2 修复后全绿 |
| `src/storage/blob-lifecycle.ts` + `tests/qa-r4/*`(worker) | A（F 验） | 补双 Worker/旧 Worker 时序测试 |
| `src/storage/…`（Minimize/Revive Supersede 交叉） | C | 依赖 A 的引用接口 |
| `src/storage/sqlite-provider.ts` | **Lead 独占** | 吸收 A/B/C 契约、统一接线 |
| `.github/workflows/ci.yml` | Lead | 增加 `r4/**` + `R4_QA_STRICT=1` 严格门禁 |
| `tests/qa-r4/_helpers.ts` + F 各 spec | F | 消 Fail-open；严格模式入验收命令 |
| `docs/R4-{CONTRACTS,REMEDIATION-PLAN,TASK-BOARD,…}` | Lead | 本报告通行证 |

## 10 本轮修复计划与验收标准摘要

- **P0-先手（Lead）**：在 `r4/rebuild`（自 `ebcd131` 重建，按 §5.1）上先修 §4.2，本机全量回到；
  追加 `r4/**` CI 触发 + `R4_QA_STRICT=1` 严格门禁。
- **P1 并行**：A（双 worker 时序/崩溃恢复）、B（跨平台路径安全回归）、C（Minimize/Revive/Supersede/
  Purge 交叉 + 孤儿补偿）、D（隔离回归）、E（migration/preflight/004-005 回滚回归）。
- **P2 集成**：Lead 独占接 `sqlite-provider.ts`；put→登记、minimize→登记+CAS、revive→主区+CAS、
  purge→两阶段、reconcile→补偿。
- **P3 故障注入**：Put×Purge、Minimize×Purge、Minimize×Supersede、Revive×Purge、双 Worker×同任务、
  旧 Worker 恢复、同 Hash 新写×旧清理、unlink 失败×reconcile、进程中断×重启。
- **P4 独立 QA**：F 组严格模式，Fail-open=失败。
- **P5 门禁**：`npm ci / lint / build / typecheck / test(R4_QA_STRICT=1) / audit(high)` 同一最终 SHA。
  硬门禁不变。

**完成与否的判据（可核）**：`git rev-parse r4/rebuild` 祖先含 `ebcd131`；
`R4_QA_STRICT=1 vitest run` 结果为 **0 failed / 0 skipped / 全部 file-I/O 用例在 Windows 与 Linux 双绿**；
CI run 的 head_branch 为 `r4/**` 且结论 success；四份交付文档就位。