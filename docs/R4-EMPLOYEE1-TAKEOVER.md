# 河图 HeTu · R4 独立接管报告（员工1）

> **接管方**：员工1（原 R4 研发负责人）　**交接方**：员工2
> **接管日期**：2026-11-30（Asia/Shanghai）
> **接管基线**：`r4/rebuild` @ `9092059f85934a63be17a122c6be0fa20d3a3871`
> **R3 基线**：`ebcd1310e8aa0ac988bd0f6c9fdb1e50b220a148`
> **接管时 Actions Run**：`46283244984`（https://github.com/AutumnRainSong/hetu-memory/actions/runs/46283244984）
> **续作分支**：`r4/employee1-continuation`（自 `9092059` 建立，未改写任何员工2提交）

本报告为第一阶段交付物（`docs/R4-EMPLOYEE1-TAKEOVER.md`）。**本报告独立核实员工2成果，并给出 P0 阻断修复计划；报告本身不修改任何业务代码。**

---

## 一、独立核实结论（不采信转述，全部以 GitHub 事实为准）

### 1.1 分支与提交（GitHub 实拉）

```
远程分支（10 个）：
  main                 bd0842e1
  fix/review-r2         a608bec2
  fix/review-r3         ebcd1310
  r4/a-purge           ebcd1310
  r4/b-blobstore       ebcd1310
  r4/c-lifecycle       ebcd1310
  r4/d-api-isolation   ebcd1310
  r4/e-preflight       ebcd1310
  r4/f-qa              ebcd1310
  r4/integration       3329807f   ← 员工1上一轮集成分支（保留，未动）
  r4/rebuild           9092059f   ← 员工2 本轮基线
```

`r4/rebuild` 提交链（已核实 R3 ancestry 完整保留）：

| SHA | 说明 |
|---|---|
| `9092059` | CI 双平台门禁 + F-11 真双 Provider 并发 |
| `a3f105a` | BlobStore Windows 短路径/长路径规范统一修复 |
| `b1ed41f` | 以 R3 基线 `ebcd131` 重建 R4 内容 |
| `ebcd131` | **R3 基线（真实父提交，ancestry 保留 ✅）** |

**结论：未建立孤儿历史，`b1ed41f` 的父提交确为 R3 基线 `ebcd1310`。** 员工1已从 `9092059` 建 `r4/employee1-continuation`，**未 force push、未改写任何员工2提交**。

### 1.2 CI 门禁（Actions API 实拉 Run 46283244984）

| 项 | 实测值 |
|---|---|
| Workflow | `CI` |
| Event / Branch | `push` / `r4/rebuild` |
| head_sha | `9092059f85934a63be17a122c6be0fa20d3a3871` ✅ 与接管基线一致 |
| status / conclusion | `completed` / **`success`** |
| 创建时间 | 2026-11-29T16:18:18Z |
| Jobs | **2 个，均 success** |
| 平台矩阵 | `build-test (ubuntu-latest)` / `build-test (windows-latest)` |

两平台各 12 步全部 success：`npm ci` → Dependency audit → `npm run lint` → `npm run build` → Type contract tests（branded ids）→ **Tests (R4 strict QA gate)**。

日志实测测试数（两平台一致）：

```
ubuntu-latest : Test Files 62 passed (62) ; Tests 375 passed (375)
windows-latest: Test Files 62 passed (62) ; Tests 375 passed (375)
```

**`R4_QA_STRICT=1` 已真实注入 Test 步骤**（`ci.yml` 内 `env: R4_QA_STRICT: "1"`，已核实文件内容），非仅声明。

### 1.3 本机复跑（接管基线，`:9092059`）

| 门禁 | 结果 |
|---|---|
| `npx vitest run` | 62 文件 / **375 通过** |
| `npx tsc -p tsconfig.json --noEmit` | 0 错误 |
| `npx tsc -p tsconfig.typetest.json --noEmit` | 0 错误（Branded IDs） |
| `npx eslint src tests` | 0 errors / 0 warnings |
| `R4_QA_STRICT=1 npx vitest run tests/qa-r4/` | 16 文件 / **34 通过**，**无 F-skip / F-gap 触发**（0 次） |

### 1.4 员工2 已完成内容（逐项核实）

| 项 | 核实结果 |
|---|---|
| Git 历史重建（R3 ancestry 保留） | ✅ `b1ed41f` 父提交 = `ebcd1310` |
| Windows BlobStore 长/短路径规范统一 | ✅ `blob-store.ts` 已改为 `realpathSync` 统一 + ownerKey 摘要；`blob-root-realpath.spec.ts` / `blob-toctou.spec.ts` 相应调整 |
| CI 双平台（Ubuntu/Windows）+ `r4/**` 触发 + strict gate | ✅ Run 46283244984 双平台 success，strict env 已注入 |
| F-11 初步并发（12 轮双 Provider 双连接） | ✅ `tests/qa-r4/concurrent-providers.spec.ts` 已重写为 12 轮、每轮全新 ACTIVE fixture、断言恰一成功 + Archive + refs + cleanup tasks |
| Minimize CAS 失败路径误登记清理任务修复 | ✅ `sqlite-provider.ts` L404-413：CAS 失败时先 `refCountFor()===0` 才 `recordOrphanForCleanup()`（详见 §二 P0-B2 复核） |
| `lifecycle-cas.ts` 顺序约束注释 | ✅ 明确「先登记后 CAS、同事务原子回滚」，并记录了 F-11 round 0 复现的缺陷 |

---

## 二、四项 P0 阻断的独立复核（未修，仅取证 + 定性）

### P0-B1 · Strict QA Fail-open —— **缺陷成立，需修**

**实测证据**：
```ts
// tests/qa-r4/_helpers.ts:336
export function skipReason(scenario: string, reason: string): void {
  console.warn(`[F-skip][${scenario}] R4 未实现: ${reason}`);
}
```

- **`skipReason()` 完全不含 `R4_QA_STRICT` 判据**，而 `gapOrSkip()` 含（`process.env.R4_QA_STRICT === '1'` 则 `throw`）。
- 全仓 `gapOrSkip` 仅 **1 个调用点**（`concurrent-providers.spec.ts:59`）；
  **`skipReason` 有 20+ 个调用点，且全部后接 `return;`**（`crash-recovery`、`cross-owner-isolation`、`deleting-write-race`、`main-archive-consistency`、`migration-004-rollback`、`preflight-zero-write`、`refzero-newref-race`、`reuse-same-owner`、`shared-ref-protection`、`unlink-failure`、`lifecycle-cross` 等）。
- 当前 strict 跑通是因为**前置条件当下恰好全部满足**（`0` 次 F-skip 触发）。
  **一旦任何前置条件退化（表缺失、模块缺失、文件不可写），strict 模式仍会静默 pass** → 构成真实 fail-open 面。

**定性：P0（fail-open）。** 现绿不代表机制可靠；必须让 `skipReason()` 在 strict 下失败。

**与要求的差距**：
1. 需区分「环境无法建立」（可 skip）与「业务行为失败」（必须断言失败）；
2. 业务失败（Purge / Revive / 并发 / 引用计数 / Blob 清理）**must fail**，不得伪装 skip；
3. 真正不适用者用 **Vitest 原生 skipped 状态**（`it.skip`），而非 `console.warn + return`；
4. strict 与非 strict 两模式各需测试。

### P0-B2 · Minimize CAS 失败后的 Blob 引用一致性 —— **部分已修，仍有残余风险**

**员工2已修的部分**（`sqlite-provider.ts` CAS 失败分支）：
```ts
const rc = refCountFor(this.db, ownerKeyFor(row.owner_id), archiveRef);
if (rc === 0) { recordOrphanForCleanup(...) }
```
→ 避免「赢者仍引用该 archive 时误登记 pending 清理任务 → reconcile 误删共享归档」的**数据损坏**（F-11 round 0 复现）。
**这一修复方向正确，员工1继承并保留。**

**仍存在的风险（需补）**：
1. `withTx()` 对回调**正常返回**一律 `COMMIT`（见 `withTx` 实现：只有 `throw` 才 `ROLLBACK`）。CAS 失败返回 `{ok:false}` 属**正常返回** → 之前 `registerArchiveForMinimize()` 的登记**不会自动回滚**。
2. 因此 CAS 失败后：本次新插入的 `blob_refs`（以及 `blob_objects` 从 DELETED→ACTIVE 复活）会**残留**在库里。当前靠 `refCountFor()===0` 判断把 archive 入清理队列，但**引用行本身未被撤销**，存在「幽灵引用」：后续 `refCountFor` 把该行计入 → 影响后续 purge 的 retained/refCount 计算与清理决策。
3. `registerBlobRef()` 当前**不区分**「本次新插入 / 幂等命中 / 其他 revision 共享」，故无法精确撤销「仅本次新增」的引用。
4. 要求 4–8（不得删共享引用 / 原子认领而非 SELECT+INSERT / 事务后删文件 / 失败可 reconcile）需按 P0-B2 任务逐条实现并配测试。

**定性：P0（数据一致性）。** 员工2的 `refCountFor` 补丁是有效缓解但非根治，需实现「仅撤销本次新增引用 + 原子认领」。

### P0-A · Cleanup Worker 迟到 unlink —— **缺陷成立，需修**

**读码证据**（`blob-lifecycle.ts` `runCleanup` 领取谓词）：
```sql
WHERE status IN ('pending','failed')
   OR (status='claimed' AND (claimed_at IS NULL
        OR claimed_at < datetime('now','-5 minutes')
        OR claimed_by = ?))     -- 同 worker 可立即重新认领自己的任务
```
- `claim_token` 只在**unlink 之后**更新任务状态时校验；**unlink 之前无排它证明**。
- 同 `claimed_by` 可立即重新认领 → **覆盖 `claim_token`**；旧 Worker 已失去认领权但**仍可继续执行 unlink**。
- 文件路径是**内容寻址、可复用**（同一 hash 同一路径）→ 旧 Worker 迟到 unlink 可删掉「重建后的新 generation」文件。

**定性：P0（数据丢失）。** 仅「unlink 前再查 token」不足（检查后暂停仍可被接管）。需 generation 路径 / 文件级排它锁 / 等价可证明机制。

### F-11 · 真实并发证据 —— **已较好，仍需加强确定性竞争**

**员工2已做**（`concurrent-providers.spec.ts`）：两独立 Provider + 两独立 DatabaseSync + 同库同 Blob root、12 轮、每轮全新 ACTIVE fixture、断言恰一成功 / 最终 MINIMIZED / Archive 存在 / blob_refs / cleanup tasks。
**已显著优于「Promise.all 就宣称竞争」。**

**仍需加强（任务书 P0 F-11 要求）**：
- 需**明确两操作读取了同一轮相同初始状态**；
- 需**并发屏障或受控 Hook** 让两者竞争**最终状态转换**（非仅同时发起）；
- 需 **Minimize × putWithRevision 专项**（先读旧 revision → 另一 Provider supersede → 旧 revision 的 Minimize 在最终 CAS 失败 → 断言无多余引用、共享 Archive 不被误删、清理任务与有效引用一致、reconcile 后共享 Archive 仍可读）；
- 需 reconcile 后文件完整性断言。

**定性：P1（证据强度）。**

---

## 三、边界核实（三条禁止项未被违反）

| 边界 | 核实 |
|---|---|
| 未合并 main | ✅ `main` 仍为 `bd0842e1`（R3 之前状态，未被 R4 触碰） |
| 未启动 M1-C | ✅ 仓库无 M1-C 业务代码 |
| 未宣称 R4 整体验收 | ✅ 员工2 文档（`R4-P0b-DELIVERY.md` / `R4-TAKEOVER-AUDIT.md`）仅陈述 P0b 交付，未作整体验收结论 |

---

## 四、代码所有权（本轮继续沿用，并明确）

| 文件 | 独占 Owner | 备注 |
|---|---|---|
| `src/storage/sqlite-provider.ts` | **员工1（Lead）** | A/B/C/D 一律不得直改；只交接入说明 |
| `src/storage/types.ts` | 员工1 | 新类型需申请 |
| `src/storage/blob-store.ts` | B 线 | 员工2 的 Windows 修复**保留，不得退化** |
| `src/storage/blob-lifecycle.ts` | A 线 | P0-A 主战场 |
| `src/storage/lifecycle-cas.ts` | C 线 | P0-B2 协作点 |
| `src/storage/spi.ts` / `maintenance.ts` / `factory.ts` | D 线 | |
| `src/storage/preflight.ts` / `migrate.ts` | E 线 | |
| `tests/qa-r4/**` + QA 文档 | **F 线（只改测试与文档）** | 不得改 `src/**` |
| `.github/workflows/ci.yml` | 员工1 | 正式质量门禁，保持 strict |

**`sqlite-provider.ts` 跨线改动仍由员工1统一集成**——这是避免多人覆盖的核心纪律，本轮继续执行。

---

## 五、P0 修复计划（第二阶段，按依赖顺序）

| 序 | 任务 | 主要文件 | 关键验收 |
|---|---|---|---|
| 1 | **P0-B1** strict fail-closed | `tests/qa-r4/_helpers.ts` + 各 spec | `skipReason()` 在 strict 下抛错；业务失败一律断言失败；真正不适用用 `it.skip`；新增 strict/非 strict 双模式测试 |
| 2 | **P0-B2** CAS 失败引用一致性 | `lifecycle-cas.ts` / `blob-lifecycle.ts` / `sqlite-provider.ts` | `registerBlobRef` 返回 `inserted`；CAS 失败仅撤销本次新增且零有效状态的引用；共享不被删；归零走**原子认领**；删文件在提交后；reconcile 可重试；新增 Minimize×putWithRevision 双 Provider 测试 |
| 3 | **P0-A** 迟到 unlink | `blob-lifecycle.ts` | generation 路径或文件级排它锁；故障注入（A 认领→暂停→B 接管→重建同 Hash→A 恢复→新文件必须仍存在且内容正确） |
| 4 | **F-11** 加强 | `tests/qa-r4/concurrent-providers.spec.ts` + 新增专项 | 并发屏障/受控 Hook；证明两操作读同一初始态且竞争最终转换；reconcile 后完整性 |

**依赖**：1 → 2 → 3 → 4。P0-B1 先行，因为它是「证据可信度」的前置：若 fail-open 未除，后续所有"绿"都不可信。

---

## 六、第三～五阶段预告（P0 完成后即接续）

- **P3 故障注入**：SQLite 事务失败 / 写文件后 DB 提交失败 / cleanup unlink 失败 / 双 Worker 重复认领 / 旧 Worker 迟到 / Blob 重建 / Minimize-Revive-Purge 交错 / 同 owner 跨 revision 共享 / 跨 owner 同 Hash 隔离。
- **P4 独立 QA**：原 178 项保留且断言不弱化；强制场景真实执行；未执行单独列示（不得计 passed）；Ubuntu + Windows 双平台；lint/build/typecheck/audit/strict 全绿；同一最终 SHA 绑定。
- **P5 最终交付**：`docs/REMEDIATION-PLAN.md`、`docs/CONTRACTS.md`、`docs/TASK-BOARD.md`、`docs/QA-ACCEPTANCE-REVIEW-R4.md`、`docs/FINAL-DELIVERY.md`，附 Run ID / Job 状态 / Commit SHA / 故障注入报告 / 测试统计。

---

## 七、接管声明

1. **继承**员工2 全部有效成果（三提交、Windows 修复、CI 双平台、F-11 初版、CAS 误登记修复），**不重复造轮子、不重写历史、不 force push**。
2. **独立证明**上述四项阻断（尤其 P0-B1 fail-open 与 P0-A 迟到 unlink），修复后再推进整体研发。
3. 未获用户最终批准前：**不合并 main、不启动 M1-C、不开放 Agent/MCP 直连、不宣称 R4 整体通过**。
4. 所有测试与报告绑定**同一最终 SHA**。

**员工1接管自 `r4/employee1-continuation`（基 `9092059`），下一步按 §五 顺序执行 P0-B1。**
