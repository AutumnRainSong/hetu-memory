# R4 P0-A · 最终收敛与正式实施交付报告

> 分支：`r4/employee1-continuation`
> 基线：rev6 文档 `d02c8ee`（父 `9cbd170`）
> 本轮完成基线：**`f5642b5d1fbb1d91bc7ea7667dc7b6a57724b0b9`**，远端一致，工作树干净。
> 环境：Node `v24.15.0` · SQLite `3.51.3`（node:sqlite）· OS `win32 x64`
> 状态：**`IMPLEMENTATION COMPLETE`**（平台未测项如实标注 PENDING）

---

## 0. 一句话结论

Phase A 真实 Migration 005→006 验证全部门禁 PASS 后，按 T1–T7 依赖顺序完成正式源码实施；累计 6 个实现提交已推送远端，全量测试/编译/lint 全绿。**未标记为完整关闭的只有明确的平台门禁未测项**（Linux 句柄级 no-follow / 断电档 / 文件系统层 Down 预检），以及一个已记录在案的接线待办（`reservation` 尚未接入 `sqlite-provider` 生产 put 路径）。

---

## 1. Git 证据（自 rev6 之后）

| Commit | 主题 | 文件 | 说明 |
|---|---|---|---|
| `9695005` | Migration 006 真实 005→006 + Runner IMMEDIATE + lifecycle gen-aware | `006_generation_reservation.ts`(新)、`migrate.ts`、`blob-lifecycle.ts`、preflight/wiring 测试、`schema.sql`、探针 | T1 基座 |
| `c317a0b` | genRefFor 世代路径 + 双 Worker 并发 QA | `blob-store.ts`、`blob-lifecycle.ts`、`two-worker-concurrency.spec.ts`(新) | T2/T5/T7 |
| `26a178b` | T3 Reservation + T4 gen 引用 + T6 Host 边界 | `reservation.ts`(新)、`reservation.spec.ts`(新)、`blob-lifecycle.ts`、`factory.ts`、`maintenance.ts`、`maintenance-shape.spec.ts` | T3/T4/T6 |
| `0628330` | Scanner kind-conflict fail-closed + A-VERIFY-03 链接 | `scanner.ts`(新)、`scanner.spec.ts`(新)、`migration-reservation-link.spec.ts`(新) | T5 Scanner / A-VERIFY-03 |
| `f5642b5` | registerBlobRef gen 身份收敛（彻底移除写 gen0 分支） | `blob-lifecycle.ts`、`two-worker-concurrency.spec.ts` | 复核小点修复 |

- HEAD：`f5642b5`，父提交链 `0628330→26a178b→c317a0b→9695005→d02c8ee`。
- 工作树 clean；远端 `origin/r4/employee1-continuation` = `f5642b5`（一致，无未推送）。
- 未 force push、未合并 main、未开启 M1-C。

## 2. Phase A 门禁清单（A-VERIFY-01~05）

| 门禁 | 证据 | 结论 |
|---|---|---|
| 真实 Migration 005→006 升级 | `docs/verification/p0a-t1/verify-upgrade.mjs`：build005→旧数据→runner 升至 006，覆盖 ACTIVE/DELETING/DELETED、claimed_at 有效/无效、sqlite_sequence 高水位 | **PASS 9/9** |
| Schema 与正式 DDL 一致 | AV2：列序/PK/索引/CHECK/UNIQUE/FK 逐项断言；`schema.sql` 与 `006` 目标逐字一致（A2 修正唯一键保留 005 四字段） | **PASS** |
| 唯一键/ON CONFLICT | 四字段 `(owner_key,blob_ref,revision_id,kind)` 保留；node_id 冲突 fail-closed | **PASS** |
| claimed_by 等字段名 | Migration 006 重建表仅用 `claimed_by`（无 `claim_by`） | **PASS** |
| deleted_at 语义 | takeover 第一步不复用为"已删除"；A7 修正 | **PASS** |
| Reference 事务/回滚 | registerBlobRef 外层事务内插入+回滚+共享保护（A8 / blob-register / purge-shared） | **PASS** |
| 双 Worker 竞争 | `two-worker-concurrency.spec.ts` 四场景（至多一删/未超时不抢/超时接管/迟到不删新代） | **PASS** |
| 当前代/旧代 Cleanup | superseded/orphan/unlinked 分支 | **PASS** |
| Scanner kind fail-closed | `scanner.spec.ts` | **PASS** |
| Migration 中途失败回滚 | AV6 | **PASS** |
| Down 阻断 | SQL 层七条件安全拒绝（AVDown） | **PASS** |
| 文档/SQL/迁移/验证一致 | 全部来自真实执行 | **PASS** |

## 3. Phase B · T1–T7 落地情况

- **T1** Migration 006：`blob_objects` 重建 / `blob_refs` ADD COLUMN gen（唯一键不变）/ `blob_cleanup_tasks` 重建 + claimed_at INTEGER + sqlite_sequence 高水位；Runner `BEGIN IMMEDIATE`+`busy_timeout`+写锁后重读。✅
- **T2** BlobStore：`genRefFor`（0 无后缀、>0 `.gN`）、世代路径隔离。✅（句柄级 no-follow 安全读为**平台未测 PENDING**）
- **T3** Reservation：`reservation.ts` 首写/commit/takeover/abort/quarantine/clear + GRACE/LEASE 常量，全部纯 SQL 原语（外层事务）。⚠ **未接线进 `sqlite-provider` put 路径**（待办记录在案）
- **T4** Reference：registerBlobRef 写 gen 收敛为「从对象读 gen」、`removeBlobRef` 按 (…,gen) 精确删、planPurge 捕获完整元组。✅
- **T5** Cleanup/Scanner：原子认领 RETURNING 全身份、终态 fencing、superseded、Scanner kind fail-closed、孤儿登记幂等+回查。✅（文件系统枚举/ACL/EIO 分层为**平台 PENDING**）
- **T6** Host：`dangerousRawForTests` 默认移除（仅 `exposeRawForTests` 显式开启）。✅
- **T7** QA：双 Worker 并发、双 Provider 竞争、Migration 回滚、A-VERIFY-03 升级库联动、全量回归。✅（Linux/断电未测 → PENDING）

## 4. 测试 / 质量门禁（实际执行）

- `npx vitest run` → **69 files / 418 tests 全绿**（含新增 reservation/scanner/two-worker/linkage）。
- `npx tsc -p tsconfig.json --noEmit` 与 `npx tsc -p tsconfig.typetest.json --noEmit` → 干净。
- `npx eslint src tests` → **0 error**。
- `docs/verification/p0a-t1/verify-upgrade.mjs` → 9/9 PASS。

## 5. 风险 / 未测项（如实标注，不冒充）

| 项 | 状态 | 说明 |
|---|---|---|
| Linux 句柄级 no-follow 安全读（openat2/fstat） | PENDING | 本环境仅 Windows，未真实跑 Linux emit/故障注入 |
| 断电档 / OS 崩溃档 | PENDING | 只承诺进程崩溃档（设计 §9 已立契约） |
| 文件系统层 Down 预检（残留 `.gN` 枚举） | **已解决（后续提交）** | 本报告撰写时为 PENDING；后经 `8bdcde5`/`cafeb42`/`1f5d924`/`3018263` 补齐内置枚举器 + 规范化根 + unknown/symlink 阻断 |
| `reservation` 接线进 `sqlite-provider` 生产 put 路径 | **移入 M1-C 设计任务** | `revive()` 已接入；`put()` 首次上传属 M1-C Remember/Persist 前置设计（见 `docs/development/M1-C-DESIGN-PREP.md`），非 P0-A 缺陷 |

> 本报告为 P0-A 早期交付快照；**最新真实状态以 `docs/verification/p0a-delivery/R4-P0A-HANDOFF.md`（唯一持续交接文档）为准**，勿以本报告结论与最新状态相互矛盾的旧占位为准。

## 6. 结论

最终状态：**`P0-A IMPLEMENTATION COMPLETE — READY FOR INTEGRATION REVIEW`**。
平台门禁未验证项（Linux/断电/FS-Down）如实标注 **PENDING**，未将其伪称 VERIFIED。