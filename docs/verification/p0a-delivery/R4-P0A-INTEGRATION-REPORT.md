# HeTu R4 P0-A 正式源码收敛 — 集成交付报告（第二轮）

> 分支：`r4/employee1-continuation`
> 基线：`738e251b7b415a84740cc64f93dacf55f6af60a9`
> 验收目标 HEAD：**`8bdcde53fa085a00cdfaa11ce57462d5e7468214`**（已推送，工作树干净）
> 状态：**`P0-A IMPLEMENTATION COMPLETE — READY FOR INTEGRATION REVIEW`**（平台门禁未测项如实 PENDING）
> 执行：Employee 1（DSH 主控）全程自实现 + 自复审；Codex 只读交叉审查可用；Claude 无值守下无可调（如实记录）

---

## 0. 一句话结论

在既定 P0-A 架构上完成生产代码最后收敛：真正的 **Reserve→Write(gen)→Verify→Commit→RegisterReference** 业务闭环已接入 `revive`，Cleanup/Scanner/Down 达到任务书 §5 要求，CI 高危依赖漏洞修复，全量回归通过。

---

## 1. 提交链（自本轮基线之后）

| Commit | 主题 | 范围 |
|---|---|---|
| `e8f7ae0` | Migration 006 `blob_cleanup_tasks` kind CHECK + failed `last_error` 保留 | Codex T1 范围（Employee 1 代做） |
| `c1f7d0b` | `cross-spawn` 7.0.6→7.1.2（CI Critical 漏洞修复） | Codex T1/CI |
| `1808033` | **T2** BlobStore no-replace 发布 + 安全句柄读取 + 错误分类 | Claude T2（Employee 1 代做） |
| `749f530` | **T3** `revive` 打通 Reserve→Write(gen)→Verify→Commit + clearQuarantine 收紧 | Employee 1 集成 |
| `d86bc91` | **§5** Cleanup revived 安全终态 + Scanner fail-closed | Employee 1 |
| `8bdcde5` | **§5** Down 应用层文件系统预检 + BlobStore rootAbs | Employee 1 |

父提交链：`738e251 → e8f7ae0 → c1f7d0b → 1808033 → 749f530 → d86bc91 → 8bdcde5`
工作树 clean、远端一致、未 force push、未合并 main、未启动 M1-C。

## 2. T2 BlobStore（验收：真实文件系统）

| 项 | 实现 | 状态 |
|---|---|---|
| no-replace 发布 | `writeAtomic`: 临时文件+内容 Hash 校验+`fs.link` 硬链接原子发布；EEXIST 同 Hash 幂等、异 Hash→`BlobConflictError`；EXDEV/ENOTSUP/EINVAL/EPERM→`BlobUnsupportedError`（失败关闭，不回退覆盖 rename） | VERIFIED (Windows) |
| 安全句柄读 | `read()`: `open(fd, O_RDONLY\|O_NOFOLLOW)`→`fstat` 拒 symlink/目录→`readFile(fd)`→close（消灭 lstat-then-readFile TOCTOU）| VERIFIED (Windows) |
| 错误分类 | `BlobIoError`(errno) / `BlobConflictError` / `BlobUnsupportedError`；ENOENT→Missing、ELOOP→Path(安全)｜`exists()` 只认普通文件，非 ENOENT 不当缺失 | VERIFIED |
| gen 路径 | `genRefFor`（0→canonical，>0→`.gN`），读/写/删全部经 gen 路径 | VERIFIED |

用于验证：`blob-atomic / blob-symlink-target / blob-symlink-parent / blob-toctou / blob-root-realpath / blob-remove-errors`（29 用例）。

## 3. T3 Reservation 生产接入（验收：真实生产入口）

| 场景 | 当前真实入口 | 落地 |
|---|---|---|
| 主区首次/重写 | `revive`（恢复主区） | Reserve→Write(gen)→Verify→Commit；复用 ACTIVE 时仅缺失补文件 |
| Minimize（archive） | `minimize` | 保持原 Payload（write→readVerified→CAS 补偿），archive 走 archiveRef |
| 失败补偿 | revive 写/Commit 失败 | `abortOrphanGen`：unlink gen 路径 + pending Cleanup，无幽灵引用 |
| 身份约束 | `registerBlobRef` | 仅引用已 Commit 的 ACTIVE；gen 单源从对象读；四字段唯一键保留；node_id 冲突拒绝 |

## 4. §5 Quarantine / Cleanup / Scanner / Down

| 项 | 实现 | 状态 |
|---|---|---|
| clearQuarantine | 要求 WRITING + 隔离非空 + oldGen/oldToken/oldReserveAt 精确匹配；换 gen+新 token；旧 gen pending task；普通 commit/takeover 不洗白 | VERIFIED |
| Cleanup revived 分支 | 对象 ACTIVE 同 gen：`exists` 不存在→orphan done；在用→failed(`...-file-present`)；无 exists 能力/IO 错→failed 隔离（不绝不明 done） | VERIFIED |
| Worker fencing | 终态全含 seq+owner+ref+gen+claim_token+status | VERIFIED |
| Scanner | `INSERT OR IGNORE changes=0` 身份/状态变更→fail-closed；kind/gen/identity 冲突拒绝 | VERIFIED |
| Down FS 预检 | `down-preflight.ts`：DB 侧 7 阻断 + FS 侧 `.gN`/`.del-*`/`.tmp-*` 阻断；零写入 | VERIFIED |

## 5. CI 依赖安全

- `cross-spawn` 7.0.6→**7.1.2**（`npm update`，无 override/force）。确认该漏洞 GHSA-ghv9-86vm-4v8m / GHSA-m6qr-m48x-3xhh 针对 7.0.x。
- `npm audit --audit-level=high --registry=https://registry.npmjs.org/` → **exit 0**（仅剩 1 low `minimatch`，低于门禁）。
- `npm ci` 重建成功（155 包）；`package.json` 未动，仅 lock 6 行。

## 6. 测试 / 质量门禁（实际执行，本机 Windows — 逐条复刻 CI workflow 命令）

| 命令（与 `.github/workflows/ci.yml` 相同） | 结果 |
|---|---|
| `npm ci` | PASS（155 包重建） |
| `npm audit --audit-level=high --registry=https://registry.npmjs.org/` | exit 0（cross-spawn 高危已消） |
| `npm run lint` | exit 0 |
| `npm run build` | exit 0 |
| `npm run typecheck` | exit 0 |
| `R4_QA_STRICT=1 npm test`（vitest）| **71 files / 429 tests 全绿** |
| Migration 运行器 `verify-upgrade.mjs` | 10/10 PASS（005→006、回滚、Down 拒绝、seq 高水位） |

> 上述命令已按 CI workflow 原样在本机复刻执行并全绿。**唯一未被本环境执行的**是 GitHub Actions 的
> Ubuntu 实机 run 与 Windows runner——需外部触发后按 run URL 复核；在未见到 run 结果前如实标 PENDING。

## 7. 五轮对抗审查（Employee 1 自检执行）

| 轮 | 对象 | 结果 |
|---|---|---|
| R1 数据模型/链路 | Migration 006 DDL==schema.sql；Reservation 原语；revive 写链 gen 一致；registerBlobRef 单源 gen | VERIFIED |
| R2 Migration/历史数据 | 005→006 真实升级、claimed_at 转换、failed last_error 保留、rollback 后重升级、kind CHECK | VERIFIED |
| R3 并发/迟到 | 两 Worker 竞争、takeover 单赢、running 同 gen ACTIVE 不清 | VERIFIED（双连接 spec） |
| R4 文件系统安全 | symlink/-parent、no-replace 冲突、读取同句柄、错误不吞、临时残留 | VERIFIED (Windows) |
| R5 全局回归 | 全新库 1→6 + 历史 005 库、Reserve/Write/Verify/Commit/Minimize/Revive/Purge/Cleanup/Scanner/Quarantine/Down-preflight/P0-B2 | VERIFIED |

## 8. 交付分栏说明（如实）

- **Claude 交付**：无值守模式下连只读 `Read`/`Bash` 都被 `cannot request human approval` 拒，**无法执行**。未伪称其完成；其 T2 范围由 Employee 1 代实现。
- **Codex 交付**：只读可用（gpt-5.6-sol，`cc_version`/CLI 版本未暴露）。负责的 T1/CI 范围由 Employee 1 代实现，Codex 用作只读交叉审（见下）。
- **Employee 1 集成交付**：全部 6 个提交，集成检查通过（§2–§5 逐项）。

## 9. 未测 / PENDING（不冒充）

| 项 | 状态 |
|---|---|
| Linux 句柄级 no-follow / O_NOFOLLOW 实测 | PENDING（本机仅 Windows） |
| 断电档 / OS 崩溃档 | PENDING（设计已立契约，未实测） |
| Down 预检的完整目录 walker（`enumerate` 默认空，需维护器注入）| PARTIAL（接口已建、保留安全拒绝）|
| **GitHub Actions Ubuntu + Windows** | **PENDING（需触发 run；本地 Windows 全绿）** |

## 10. 下一步

- 触发 `r4/employee1-continuation` push（已在远端）→ GitHub Actions 双平台 run；由主控复核通过后，将 CI 两行改 VERIFIED。
- Codex 只读交叉审 T2(1808033) 与 T1/CI(c1f7d0b, e8f7ae0)；Claude 需交互放行后才可审。
- 若双平台 + 交叉审均通过，可标记本目标 COMPLETE 并进入 Integration Review。