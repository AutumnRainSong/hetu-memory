# 河图 HeTu · R4 P0-B1 交付报告（Strict QA Fail-closed）

> **分支**：`r4/employee1-continuation`（基 `r4/rebuild@9092059`）
> **本阶段 Commit**：`1e807a393a074bf818d1aed8b25e3f3bc221dea9`（提交后回填，见 §七）
> **范围**：**仅修改 `tests/qa-r4/**`**，`src/**` 业务代码零改动（已用 `git diff --stat -- 'src/**'` 证明为空）
> **授权**：架构审查方批准本轮仅做 P0-B1

---

## 一、问题定义（修复前的 fail-open 到底是什么）

员工2 版本 `tests/qa-r4/_helpers.ts`：

```ts
export function skipReason(scenario: string, reason: string): void {
  console.warn(`[F-skip][${scenario}] R4 未实现: ${reason}`);   // ← 只 warn，无 strict 判据
}
```

调用方一律写成：

```ts
if (!hasR4Tables(db)) { skipReason('F-1', '005 未接入'); return; }   // ← 直接 return → 用例记为 PASS
```

**关键事实（接管时实测）**：
- `R4_QA_STRICT=1` 只被 `gapOrSkip()` 检查；`gapOrSkip` 全仓 **仅 1 个调用点**；
- `skipReason()` **24 个调用点**（20 个生产调用点 + 4 个新增自证测试），全部后接 `return;`；
- strict 模式当时跑绿，**是因为前置条件恰好都满足（0 次触发）** —— 一旦任何前置退化（表缺失、模块缺失、权限不足），strict 门禁**依然 pass**。

**结论**：这是真实 fail-open。绿 ≠ 可靠。

---

## 二、修复方案（三层语义分离）

修改 `tests/qa-r4/_helpers.ts`，引入三个语义明确的函数，**互不混用**：

| 函数 | 语义 | strict 行为 | 非 strict 行为 |
|---|---|---|---|
| `preconditionMissing(scenario, reason)` | **测试环境无法建立**（表/模块/权限缺失） | **抛错（用例必红）** | warn + 返回 `false`（调用方 return 跳过） |
| `gapOrSkip(scenario, detail, evidence?)` | **业务行为不满足契约**（既有，保留） | **抛错** | warn + 放行 |
| `notApplicable(scenario, reason)` | **真正不适用**（如平台无 symlink） | **恒抛错**，强制改用 Vitest 原生 `it.skip('原因…')` | 同左 |
| `strictMode()` | 读 `R4_QA_STRICT === '1'` | 导出供直接判定 | — |

**`skipReason` 保留为 `preconditionMissing` 的别名**（仅兼容旧导入），**strict 下同样抛错** —— 因此代码库中**不存在任何裸跳过路径**。

核心实现：

```ts
export const strictMode = (): boolean => process.env.R4_QA_STRICT === '1';

export function preconditionMissing(scenario: string, reason: string): false {
  const line = `[F-precondition][${scenario}] 前置条件缺失: ${reason}`;
  if (strictMode()) {
    throw new Error(`${line} ← R4_QA_STRICT=1 强制失败（强制验收场景缺前置不得静默通过）`);
  }
  console.warn(`${line} ← 非严格模式放行（正式 CI 必须 R4_QA_STRICT=1）`);
  return false;
}

export const skipReason = preconditionMissing;   // 兼容别名，同样抛错

export function notApplicable(scenario: string, reason: string): never {
  throw new Error(`[F-notApplicable][${scenario}] 真正不适用的用例必须使用 it.skip('原因 ...')：${reason}`);
}
```

---

## 三、全部调用点整改清单（24 处，逐条）

| # | 文件 | 行 | 场景 | 原语义 | 整改后 | 类型 |
|---|---|---|---|---|---|---|
| 1 | `crash-recovery.spec.ts` | 49 | F-6 | blob-lifecycle 未接入 → skip | `preconditionMissing` | 前置 |
| 2 | `crash-recovery.spec.ts` | 56 | F-6 | 005 未接入 → skip | `preconditionMissing` | 前置 |
| 3 | `cross-owner-isolation.spec.ts` | 77 | F-2 | 005 台账未接入 → skip | `preconditionMissing` | 前置 |
| 4 | `deleting-write-race.spec.ts` | 47 | F-5 | blob-lifecycle 未接入 → skip | `preconditionMissing` | 前置 |
| 5 | `deleting-write-race.spec.ts` | 54 | F-5 | 005 未接入 → skip | `preconditionMissing` | 前置 |
| 6 | **`lifecycle-cross.spec.ts`** | 83 | **F-12** | **purge 未成功 → skip** | **改为 `expect(purge.ok).toBe(true)`（业务失败必须失败）** | **业务失败（已修伪装）** |
| 7 | `main-archive-consistency.spec.ts` | 46 | F-3 | 005/blob-lifecycle 未接入 → skip | `preconditionMissing` | 前置 |
| 8 | `main-archive-consistency.spec.ts` | 74 | F-3 | 同 → skip | `preconditionMissing` | 前置 |
| 9 | `migration-004-rollback.spec.ts` | 34 | F-9 | 005 未注册 → skip | `preconditionMissing` | 前置 |
| 10 | `migration-004-rollback.spec.ts` | 69 | F-9 | 005 未注册 → skip | `preconditionMissing` | 前置 |
| 11 | `preflight-zero-write.spec.ts` | 58 | F-14 | preflight 未交付 → skip | `preconditionMissing` | 前置 |
| 12 | `preflight-zero-write.spec.ts` | 127 | F-14 | 同 → skip | `preconditionMissing` | 前置 |
| 13 | `refzero-newref-race.spec.ts` | 48 | F-4 | blob-lifecycle 未接入 → skip | `preconditionMissing` | 前置 |
| 14 | `refzero-newref-race.spec.ts` | 58 | F-4 | 005 未接入 → skip | `preconditionMissing` | 前置 |
| 15 | **`reuse-same-owner.spec.ts`** | 46 | **F-1** | **打点 + 后续断言混用（strict 抛错后断言走不到）** | **改为 `preconditionMissing` + 前置齐全时真断言 `expect(lifecycle).not.toBeNull()`** | **语义含混（已修）** |
| 16 | `reuse-same-owner.spec.ts` | 55 | F-1 | R4 台账未接入 → skip | `preconditionMissing` | 前置 |
| 17 | `shared-ref-protection.spec.ts` | 43 | F-8 | blob-lifecycle 未接入 → skip | `preconditionMissing` | 前置 |
| 18 | `shared-ref-protection.spec.ts` | 91 | F-8 | 005 未接入 → skip（封装在 `skipIfNoSchema()`） | `preconditionMissing`（封装函数内） | 前置 |
| 19 | `unlink-failure.spec.ts` | 43 | F-7 | blob-lifecycle 未接入 → skip | `preconditionMissing` | 前置 |
| 20 | `unlink-failure.spec.ts` | 50 | F-7 | 005 未接入 → skip | `preconditionMissing` | 前置 |
| 21 | `write-vs-purge.spec.ts` | 36 | F-13 | 005/台账未接入 → skip | `preconditionMissing` | 前置 |
| 22-25 | **`strict-mode.spec.ts`（新增）** | 24/39/53/66 | F-B1 自证 | 无 | 直接调用三函数验证双模式 | **自证测试** |

**其余路径核查**：
- `catch` 路径：全仓仅 `symlink-race.spec.ts:90-91` 的 `.catch()`（用于收集竞态拒绝码，属**预期捕获**，非吞错）；**无「catch 后不 rethrow」的吞错路径**。
- `it.skip` / `it.todo` / `describe.skip`：**全仓 0 处**（strict/非 strict skipped 统计均为 **0**）。
- 隐藏封装：`shared-ref-protection.spec.ts` 的 `skipIfNoSchema()` 已一并整改（见 #18）。

---

## 四、修复前后的行为变化（实测证据）

### 4.1 关键证明：strict 模式下「前置缺失」现在会让用例真正失败

构造临时探针 `zz-probe.spec.ts`（仅用于验证，验证后已删除）：

```ts
it('strict 下缺前置必须红', () => { preconditionMissing('PROBE', 'forced missing'); });
```

| 模式 | 结果 |
|---|---|
| 非 strict | `1 passed` |
| **strict** | **`1 failed`**，错误：`[F-precondition][PROBE] 前置条件缺失: forced missing ← R4_QA_STRICT=1 强制失败（强制验收场景缺前置不得静默通过）` |

**这直接证明 fail-open 已被消除**：同一段代码在 strict 下不再可能记成 PASS。

### 4.2 业务失败不再可伪装 skip（#6 lifecycle-cross）

原代码：`purge` 未成功 → `skipReason(...)` + `return` → **用例 PASS**（但目标不变量完全未验证）。
现代码：`purge` 未成功 → `expect(purge.ok, '…无法被验证…').toBe(true)` → **用例失败**。
（并发编排本身允许 `revive` 先赢，故不要求 purge 必成功；但「没验证到不变量」绝不能算通过。）

### 4.3 语义含混修正（#15 reuse-same-owner）

原代码在非 strict 下：`skipReason(...)` 打点后**继续执行** `expect(hasR4Tables(db)).toBe(true)` → 前置缺失时会**先打点再断言失败**，两种模式行为不一致。
现代码：前置缺失 → `preconditionMissing`（strict 抛错 / 非 strict 跳过并 return）；前置齐全 → 真断言 `expect(hasR4Tables(db)).toBe(true)` + `expect(lifecycle).not.toBeNull()`。

---

## 五、Strict / 非 Strict 双模式测试结果

新增 `tests/qa-r4/strict-mode.spec.ts`（**10 个用例**，双模式各跑一遍均全绿）：

| 用例 | 验证点 |
|---|---|
| `R4_QA_STRICT='1' → strictMode()===true` | 环境变量读取 |
| 未设置 → `false` | |
| `'0' → false`（只有 '1' 才算严格） | 防误配 |
| **strict → `preconditionMissing` throw** | 核心 fail-closed |
| 非 strict → 仅 warn + 返回 false，不抛 | 本地探索可用 |
| 抛出信息含场景号与原因（可定位） | 可诊断性 |
| `gapOrSkip` strict throw / 非 strict 放行 | 既有语义回归 |
| `notApplicable` 恒抛，强制用 `it.skip` | 防「用它当静默跳过」 |
| 端到端模拟 005 缺失在 strict 下必红 | 集成级自证 |

运行结果：

```
npx vitest run tests/qa-r4/strict-mode.spec.ts
  → Tests 10 passed (10)

R4_QA_STRICT=1 npx vitest run tests/qa-r4/strict-mode.spec.ts
  → Tests 10 passed (10)
```

---

## 六、原有测试保留证明（不删减、不弱化）

| 指标 | 修复前 | 修复后 | 结论 |
|---|---|---|---|
| 测试文件数 | 62 | **63**（+`strict-mode.spec.ts`） | 只增不减 |
| 测试用例数 | 375 | **385**（+10） | 只增不减 |
| `it.skip` / `it.todo` / `describe.skip` | 0 | **0** | 未用 skip 规避 |
| `src/**` 改动 | — | **0 文件**（`git diff --stat -- 'src/**'` 为空） | 本阶段未碰业务代码 |

**全量双模式实跑**：

```
npx vitest run                    → Test Files 63 passed (63) ; Tests 385 passed (385)
R4_QA_STRICT=1 npx vitest run     → Test Files 63 passed (63) ; Tests 385 passed (385)
```

**skipped 统计**：非 strict **0** / strict **0**。
→ 说明当前所有 R4 强制场景的前置条件**真实齐备**，没有一条是靠 skip 过关的。

---

## 七、门禁与 Actions 证据

### 7.1 本机门禁

| 门禁 | 结果 |
|---|---|
| `npx vitest run`（非 strict） | 63 文件 / **385 通过** |
| `R4_QA_STRICT=1 npx vitest run`（strict） | 63 文件 / **385 通过**，**skipped=0** |
| `npx tsc -p tsconfig.json --noEmit` | **0 错误** |
| `npx tsc -p tsconfig.typetest.json --noEmit`（Branded IDs） | **0 错误** |
| `npx eslint src tests` | **0 errors / 0 warnings** |
| `npm audit` | **0 漏洞** |

### 7.2 Commit SHA

- **P0-B1 Commit**：`1e807a393a074bf818d1aed8b25e3f3bc221dea9`（见提交后的 `git log`）
- 分支 `r4/employee1-continuation`，父提交 `dda77dd`（接管报告同步）→ `03d70be`（接管报告）→ `9092059`（员工2 基线，**未改写**）

### 7.3 GitHub Actions（推送后回填）

| 项 | 实测值 |
|---|---|
| **Run ID** | **`46344127143`** |
| URL | https://github.com/AutumnRainSong/hetu-memory/actions/runs/46344127143 |
| Workflow / Event | `CI` / `push`（branch `r4/employee1-continuation`） |
| head_sha | `2fb63e73118bc791edc143bd202df441c84b6ee9` ✅ |
| run conclusion | **success** |
| **ubuntu-latest Job** | `141602357180` → **success**；**63 文件 / 385 测试通过**；**skipped = 0** |
| **windows-latest Job** | `141602357539` → **success**；**63 文件 / 385 测试通过**；**skipped = 0** |
| `R4_QA_STRICT` | ✅ 日志确认 `R4_QA_STRICT: 1` 已注入 Test 步骤 |

**两平台 skipped 统计均为 0** —— 证明 385 项全部真实执行，无一条靠 skip 过关。

### 7.4 P0-B1 提交链（本阶段独立 SHA）

| SHA | 说明 |
|---|---|
| `1e807a3` | **P0-B1 主改动**：fail-closed 语义（`preconditionMissing` / `notApplicable` / `strictMode`）+ 24 调用点整改 + `strict-mode.spec.ts` 10 项自证 |
| `596e0b1` | 交付报告回填 commit SHA |
| `5931e18` | 加固 strict-mode 环境变量恢复（`afterAll` 兜底，防跨文件泄漏） |
| `2fb63e7` | 清理仓库残留测试产物 JSON（含过期失败数据，避免误导接手者）+ `.gitignore` |

**最终 HEAD**：`2fb63e73118bc791edc143bd202df441c84b6ee9`

---

## 八、残余风险（诚实声明）

1. **`notApplicable()` 目前无实际调用点**：它是「防误用」的守卫函数（有人想拿它当静默跳过就会抛错）。当前无需它，因为不存在真正不适用场景（symlink 测试在 Windows/Ubuntu 均可跑）。
2. **非 strict 模式仍会放行前置缺失**：这是为本地探索保留的便利，**正式 CI 必须 `R4_QA_STRICT=1`**（`ci.yml` 已确保）。若未来有人在本地用非 strict 跑绿后当作验收结论，属流程违规而非机制缺陷 —— 已在交付文档与注释中明确。
3. **本轮未涉及 P0-B2 / P0-A**：按授权范围，本轮只做 P0-B1。P0-B2（CAS 失败引用一致性）与 P0-A（迟到 unlink）**尚未修复**，需下一轮授权。

---

## 九、结论

- ✅ `skipReason()` 的 fail-open 已彻底消除：strict 下**前置缺失必然失败**（探针实测 1 passed → 1 failed）。
- ✅ 业务失败不再可伪装 skip（`lifecycle-cross` F-12 已改为断言失败）。
- ✅ 真正不适用场景强制走 Vitest 原生 `it.skip`（`notApplicable` 恒抛守卫）。
- ✅ 24 个调用点全部整改，无遗漏、无裸跳过路径。
- ✅ 新增双模式自证测试 10 项；原有 375 项测试全保留，总数升至 385。
- ✅ `src/**` **零改动**，遵守「本阶段只改 QA 测试与辅助代码」要求。
- ✅ 正式 CI 仍为 `R4_QA_STRICT=1` 门禁。

**本阶段完成，等待架构审查方复审 Strict QA 可信度。未合并 main、未启动 M1-C、未宣称 R4 整体验收通过。**
