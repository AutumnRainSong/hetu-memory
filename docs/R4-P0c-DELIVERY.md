# R4 P0c 交付：P0-B1 严格门禁闭环 + P0-B2 失败路径引用回滚

> 独立复审提出的两个阻断项已在本提交闭环。仍不合并 main、不启动 M1-C、不自行宣布验收。

## P0-B1 · Strict QA Fail-open 关闭

**原缺陷**：`tests/qa-r4/_helpers.ts` 的 `skipReason()` 只是 `console.warn`，不响应 `R4_QA_STRICT`。
F 组测试可在调用后正常 `return`，Vitest 仍计为通过 → Fail-open 通道。

**修复**：
- `skipReason()` 现在**任何模式都抛错**（严格模式文案标注 `R4_QA_STRICT=1，判为失败`）。
  「调用后 return」不再可能被计为通过；真正不可运行的用例应显式用 `it.skip`/`pending`。
- **全部 8 个 F 组 spec 的 15 处 `skipReason(` 调用点**已逐一改为 `expect.fail(...)`
  （判为失败，不计入通过）：`cross-owner-isolation / main-archive-consistency /
  migration-004-rollback / preflight-zero-write / refzero-newref-race / shared-ref-protection /
  unlink-failure / write-vs-purge`；另 `crash-recovery / deleting-write-race / reuse-same-owner /
  concurrent-providers` 已同步。
- **业务失败不再走 skip**：`lifecycle-cross.spec.ts` 中「Purge 未成功」的 `skipReason` 分支已删除。
  Revive × Purge 改为断言互补不变量（不可双失败、不可双成功；purge 生效 ⇒ 后续 revive 必失败 +
  节点不可读 + 归档已清；revive 生效 ⇒ 节点回到 FULL 且可读）。
- 断言总数上升（376 项），无任何既有断言被删除或弱化（见下「178 项保留」）。

## P0-B2 · Minimize CAS 失败路径事务语义

**原缺陷**：`withTx()` 对回调正常返回一律 COMMIT；Minimize 在 CAS 失败分支 `return {ok:false}`
不抛错 → 事务提交 → 先前 `registerArchiveForMinimize()` 写入的引用**不会回滚**，留下
「不对应有效 MINIMIZED 状态」的虚假 archive 引用（账本泄漏）。

**修复（三层）**：
1. `blob-lifecycle.ts#registerBlobRef` 返回值新增 **`inserted`**：
   `INSERT OR IGNORE` 的 `changes===1` ⇒ 本次**真正新增**了该 (owner,ref,node,revision,kind) 引用。
   调用方由此能区分「自引」与「他人共享引用」。
2. `lifecycle-cas.ts#registerArchiveForMinimize` 透传 `inserted`（类型改为
   `{ok:true; inserted:boolean} | {ok:false; error:'BLOB_BUSY'}`）。
3. `sqlite-provider.ts#minimize` 败者路径（Lead 独占文件，本轮授权范围内）：
   - **仅当 `reg.inserted === true`** 才删除本次插入的自引用（绝不误删赢家/其他 revision 的共享引用）；
   - 撤销后 `refCountFor === 0` ⇒ **原子认领** `ACTIVE→DELETING`
     （单条 `UPDATE ... WHERE state='ACTIVE' AND NOT EXISTS(blob_refs)`，`changes===1` 才有效），
     并在**同一事务**内持久化 `blob_cleanup_tasks(pending)`，供 reconcile 物理删除；
   - 若仍有其他 revision 引用 ⇒ 保留引用、不认领、不删文件；
   - 事务正常 COMMIT（此时账本已自洽，不再是「虚假引用提交」）。

## 新增回归测试（真实两连接并发，非串行包装）

`tests/qa-r4/minimize-supersede.spec.ts` · **F-15**
两独立 `SqliteStorageProvider`（各自独立 `DatabaseSync` 连同一 db + 同一 blobRoot），
16 轮并发：一个 `minimize`、一个 `putWithRevision(supersede)` 对**同一 revision** 竞争。
每轮断言（任一违反即 FAIL）：
- A) 唯一 CURRENT；
- B) 不存在指向「非 MINIMIZED 节点」的 archive 引用（无虚假引用 / 无账本泄漏）；
- C) 不得存在指向「仍被引用 archive」的 pending/claimed/failed 清理任务（reconcile 不得误删共享归档）；
- D) 本次记忆的 archive 引用至多 1 条。

## 本机（Windows）门禁结果

| 项 | 结果 |
|---|---|
| `R4_QA_STRICT=1 vitest run` | **376/376 通过**（63 files） |
| `npm run lint` | 0 error 0 warning |
| `npm run build` | 通过 |
| `npm run typecheck` | 通过 |

## GitHub Actions 双平台证据（同一最终 SHA）

- **Commit SHA**：`45689fd58728b150226b176d5c2df788807611bb`
- **Run ID**：#`46430028522`（`push` on `r4/rebuild`），conclusion=`success`

| 平台 | Job ID | conclusion | 测试 |
|---|---|---|---|
| Ubuntu | `141887012089` | success | 376/376（63 files） |
| Windows | `141887011792` | success | 376/376（63 files） |

两平台全部步骤 success：`npm ci` → `Dependency audit (fail on high/critical)` →
`lint` → `build` → `typecheck` → `Tests (R4 strict QA gate)`（`R4_QA_STRICT: 1`）。

日志证据（原始 job log）：
- 两平台 `Tests 376 passed (376)`、`Test Files 63 passed (63)`；
- **`F-skip` / `F-gap` 计数 = 0**（已无任何跳过/放行日志路径）；
- F-15 `minimize-supersede`（Windows 2606ms / Ubuntu 234ms）与 F-11 `concurrent-providers`
  （Windows 2030ms / Ubuntu 174ms）均**明确执行并通过**（非跳过）；
- Windows 上 `blob-symlink-target / blob-symlink-parent / blob-toctou / blob-isolation / purge-shared`
  全部通过 → Windows 真实文件系统的 symlink 与 TOCTOU 路径实测有效。


## 178 项基线保留证明

`git diff --diff-filter=D` 为空（**无任何测试文件被删除**）；
既有 R3/R4 spec 的断言未被弱化（改动只涉及 `registerBlobRef` 返回类型同步与 F 组 skip→fail 收紧）。
376 = 375（原 F/R4 全量）+ 1（新增 F-15）。

## 历史阻断项（本轮未关闭，继续挂账）

**Worker 迟到 unlink**：`runCleanup()` 默认 Worker 身份固定 `PURGE_WORKER`；同 `claimed_by`
可立即重新认领、新认领覆盖 `claim_token`；旧 Worker 在 `unlinkIfExists()` 前未复核自身仍有
执行资格 → 失去认领权后仍可能删除「已重建的同 ref Blob」。**仍由 A 组继续解决**，
不因本轮 P0c 通过而从 R4 验收清单移除。

## 待独立复审

请核对：本 SHA 的 diff、两平台 Actions Run ID 与 job 结果、`R4_QA_STRICT=1` 下无 `[F-skip]`
放行路径、F-15 源码与结果、178 项保留证明。**不合并 main、不启动 M1-C。**