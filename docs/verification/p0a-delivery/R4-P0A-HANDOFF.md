# R4 P0-A · 唯一持续交接文档（Employee 1 / Employee 2 接力）

> 本文件是 R4 P0-A 阶段的**唯一持续交接文档**。每次员工切换、每个阶段完成都只更新本文件，不另建互相冲突的副本。
> 下一位员工接手时：① 先读本文件；② 核对 GitHub 最新 HEAD（本文件记录的 SHA 可能已过时，以 `git ls-remote` 为准）。

---

## 1. 当前项目状态（2026-12-07 员工1 收口后）

| 项 | 值 |
|---|---|
| 仓库 | `AutumnRainSong/hetu-memory` |
| 工作分支 | `r4/employee1-continuation` |
| **当前真实 HEAD** | `3018263`（P0-A-ROOT 修复） |
| 上一提交 | `1f5d924`（Down 预检 unknown-entry fail-closed + 凭据指引修正） |
| Employee 2 提交 | `cafeb42`（down-preflight 内置枚举器 fail-closed） |
| 远端一致性 | ✅ `git ls-remote` = 本地 HEAD = `3018263`（待 push 后一致） |
| 工作区 | 干净 |
| **已确认 CI** | Run `47724868486`（对应 `1f5d924` 推送）：Ubuntu + Windows 均 success |
| 本轮 `3018263` 的 CI | **PENDING**（推送后自动触发 `r4/**`，待见 run 结果） |

> **凭据安全约定（已固化为硬约束）**：token/PAT 一律不得以 `https://<token>@github.com/...` 形式写入 `.git/config`、`remote.origin.url` 或任何被 git 跟踪的文件；认证只走系统凭据管理器（Git Credential Manager）或 CI 密钥。`.git/config` 已核实干净（无 PAT / 无内联明文 token URL）。若遇 TLS/认证问题，参考 `http.postBuffer` / `http.version=HTTP/1.1` 等网络调优项，**不回退到明文嵌入凭据**。

---

## 2. 全局进度

### 2.1 P0-A 已完成（本分支累计）

- **Migration 006**：`blob_objects` 重建（gen+CHECK+reserve_token/at/quarantine）、`blob_refs` ADD gen（唯一键四字段不变）、`blob_cleanup_tasks` 重建（claimed_at INTEGER + kind CHECK + last_error 保留）；Runner `BEGIN IMMEDIATE`+busy_timeout+写锁后重读；sqlite_sequence 高水位保护；Down 七条件安全拒绝。
- **BlobStore 安全**：no-replace 原子发布（`fs.link` 硬链接，EEXIST 同 Hash 幂等/异 Hash→`BlobConflictError`，EXDEV/ENOTSUP/EINVAL/EPERM fail-closed）；安全句柄读（`open(O_RDONLY|O_NOFOLLOW)`→fstat 拒 symlink/目录→readFile(fd)→close）；gen 路径 `genRefFor`；错误分类 `BlobIoError`/`BlobConflictError`/`BlobUnsupportedError`；`exists()` 非 ENOENT 不当缺失。
- **Reservation**：`reservation.ts` 纯 SQL 原语（reserve/commit/takeover/abort/quarantine/clearQuarantine）；`revive()` 已接入生产写链（Reserve→Write(gen)→Verify→Commit）；失败补偿 `abortOrphanGen`。
- **Reference**：`registerBlobRef` gen 单源（永不写/推进 gen）；`removeBlobRef` 按 (…,gen) 精确删；四字段唯一键 + node_id 应用层核验。
- **Cleanup/Scanner**：原子认领 RETURNING 全身份 + 终态 fencing；`clearQuarantine` 完整身份校验；Scanner `INSERT OR IGNORE` 回查身份 fail-closed。
- **Down 预检**：DB 侧 7 阻断 + FS 侧 `.gN`/`.del-*`/`.tmp-*` + symlink/unknown 条目阻断，零写入；维护 API `downPreflightBlobs` 已接线。
- **CI**：`cross-spawn` 7.0.6→7.1.2（高危漏洞修复）；Ubuntu+Windows 双平台矩阵 + `R4_QA_STRICT=1`。

### 2.2 本轮（员工1 收口）完成

- **P0-A-ROOT 修复**（`3018263`）：Down 预检扫描根从 `rootAbs`（原始路径）改为 `realRoot`（构造时 realpath 规范化）。定点复现证明：root 为符号链接且构造后被重指时，原实现会扫到错误目标而漏扫真实存储 A 的 `.gN`（fail-open）。已修 + 定点测试 + UNKNOWN_MARKER/symlink/FIFO 测试。
- **Down 预检未知条目 fail-closed**（`1f5d924`）：socket/fifo/块设备等未知类型从「保守忽略」改为 `UNKNOWN_MARKER` 阻断；枚举异常与 symlink 分支补测试；修正交接文档凭据指引。

### 2.3 尚未完成 / P1/P2（如实登记，不阻断）

| 项 | 级别 | 说明 |
|---|---|---|
| Linux 句柄级 no-follow（O_NOFOLLOW+fstat）实测 | P1 | 本机仅 Windows；代码已实现，未真实 Linux 故障注入。CI ubuntu-latest 会跑 symlink 测试，但需确认覆盖 no-follow 注入 |
| Windows reparse point 实测 | P1 | 逻辑已实现（realpath/lstat 防护），未做真实 reparse 故障注入 |
| 断电档 / OS 崩溃档 | P1 | 设计只承诺进程崩溃档，未实测 |
| Down 预检完整目录 walker 的并发竞态 | P1 | 枚举期间若业务仍在写 Blob Root 有天然竞态；维护前置已声明停机上锁 |
| Reservation 接入 `put()` 首次上传 | M1-C 前置 | 见 §3，属 M1-C 设计任务，非 P0-A 缺陷 |

### 2.4 已明确推迟

- 无。P0-A 范围内可本地验证项均完成或如实 P1/P2。

---

## 3. Reservation 生产写入边界（M1-C 前置设计结论）

核查真实源码后，明确以下接口责任：

| 方法 | 职责 | 是否物理写入 | 是否 reserveGeneration |
|---|---|---|---|
| `putWithRevision()` | **纯引用登记**：CAS + insert node/edge/outbox + `registerBlobRef`（`node.content_ref` / `minimized_blob_ref`） | ❌ 不写 blob | ❌ 不 |
| `minimize()` | 读主区→校验→写归档 `archiveRef`（`blobs.write`）→readVerified→`registerArchiveForMinimize`→CAS | ✅ 写 archive | ❌（archive 暂未走 gen Reservation） |
| `revive()` | 读归档→校验→**Reserve→Write(gen)→Verify→Commit**→CAS | ✅ 写 main | ✅ 已接入 |
| `BlobStore.write/writeAtomic` | no-replace 物理发布（fs.link 硬链接） | ✅ 是唯一物理写入 | — |

**结论（4 条）**：

1. `putWithRevision()` 设计为**纯引用登记**，不负责物理写。调用方在调用前应已完成物理 Blob 写入，把 `content_ref`/`content_hash` 传入。
2. **首次 Blob 物理写入当前无生产上传入口**（`blobs.write` 只在 minimize/revive 内部被调用；put 路径不写 blob）。M1-C 的 Remember/Persist 需新建受信任写入入口。
3. **M1-C 的 Reserve→Write(gen)→Verify→Commit→RegisterRef 应在服务层（StorageTx 受信任面）实现**，不在 `BlobStore` 裸接口暴露 gen 推进。
4. **防绕过约束**：`BlobStore.write` 只写物理文件、不推进 DB 状态；gen 推进唯一入口是 `reserveGeneration`（DB 事务内），业务通过 StorageTx 受信任方法（minimize/revive/未来的 persist）调用。外部 Agent/MCP 不直接持有 BlobStore 或 StorageTx。失败补偿统一走 `abortOrphanGen`（unlink gen 路径 + pending Cleanup）与 Cleanup 一致。

> 本项为设计结论，**未改动 `sqlite-provider.ts` 或 Reservation 状态机**。

---

## 4. 验证证据

| 门禁 | 命令 | 结果 |
|---|---|---|
| 单元/集成/并发/异常 | `R4_QA_STRICT=1 npx vitest run` | **72 files / 438 tests 全绿** |
| TS 构建 | `npm run build` | 0 错误 |
| Branded 类型 | `npm run typecheck` | 0 错误 |
| Lint | `npm run lint` | 0 error |
| 依赖审计 | `npm audit --audit-level=high`（npmjs registry） | exit 0（1 low minimatch 低于门禁） |
| Migration | `node docs/verification/p0a-t1/verify-upgrade.mjs` | 10/10 PASS |
| CI（已确认） | Run `47724868486` | Ubuntu + Windows success（对应 `1f5d924`） |

---

## 5. 当前风险（P1/P2，不自动升级为阻断）

| 类别 | 描述 | 级别 | 规避 | 后续阶段 |
|---|---|---|---|---|
| 文件系统 | Linux O_NOFOLLOW 强度与 Windows reparse 拦截未对齐实测 | P1 | 真实 Linux CI symlink 用例覆盖 | M1-C 集成前 |
| 文件系统 | Windows reparse point 未真实故障注入 | P1 | 逻辑防护已实现 | M1-C 集成前 |
| 并发 | Down 枚举与业务写入的天然竞态 | P1 | 维护前置：停进程/禁写/排空 Worker | 运维手册 |
| 未真实验证 | 断电/OS 崩溃档 | P1 | 设计只承诺进程崩溃档 | 线上加固 |

---

## 6. 下一位员工的明确行动

1. **第一步**：`git fetch origin --prune` → `git log -1 origin/r4/employee1-continuation`，核对是否超过本文件 §1 HEAD（`3018263`），以远端为准。
2. **P0-A 已退出**：无未解决 P0 阻断；剩余 P1/P2 已登记。**状态 = `P0-A IMPLEMENTATION COMPLETE — READY FOR NEXT MILESTONE`**。
3. **复核 `3018263` 的 CI**：见 run 结果后把 §4 CI 行更新为 VERIFIED（若双平台 success）。
4. **下一里程碑 = M1-C**（Remember → Persist → Recall 业务闭环 + 权限执行链），但**仅限设计准备，禁启动业务代码**（R4 执行计划 §七边界）。设计准备见 `docs/development/M1-C-DESIGN-PREP.md`。
5. **不得重复**：Migration 006 / Reservation 生命周期 / Scanner fail-closed / Down DB+FS 阻断 / BlobStore no-replace + 安全句柄 / RegisterBlobRef gen 单源。
6. **不得擅自改变**：唯一键四字段语义、gen 单源、单行 gen + gen-changing takeover、Migration 006 DDL。

---

## 7. 技术决策（已冻结，不得重开）

- 单行 gen + gen-changing takeover；物理路径 `<ref>`（gen0）/`.gN`（gen>0）。
- no-replace 发布（fs.link 硬链接，不用 rename 覆盖）。
- 唯一键 `(owner_key, blob_ref, revision_id, kind)`。
- registerBlobRef gen 单源。
- **Down 预检扫描根 = `realRoot`（规范化），非 `rootAbs`（原始）**（本轮 P0-A-ROOT 固化）。

---

## 8. 文件改动清单（近两轮）

| 文件 | 改动 |
|---|---|
| `src/storage/down-preflight.ts` | 内置枚举器 + UNKNOWN_MARKER + 扫描根改用 `realRoot` |
| `tests/storage/down-preflight.spec.ts` | +枚举异常/symlink/UNKNOWN_MARKER/FIFO 用例（12 tests） |
| `tests/storage/down-preflight-root-repoint.spec.ts` | 新增：root 重指定点复现（2 tests） |
| `src/storage/blob-store.ts` | （历史）no-replace/安全句柄/错误分类/rootAbs+realRoot |
| `docs/verification/p0a-delivery/R4-P0A-HANDOFF.md` | 本文档 |

---

## 9. Git 提交记录（倒序，最新在上）

| SHA | 说明 |
|---|---|
| `3018263` | fix(R4-P0A): P0-A-ROOT — Down preflight scan realRoot not rootAbs |
| `1f5d924` | fix(R4-P0A): Down preflight unknown-entry fail-closed + credential guidance |
| `cafeb42` | fix(R4-P0A): down-preflight built-in enumerator（Employee 2） |
| `954a418` | fix(R4-P0A): cross-review — wire Down FS preflight into maintenance API; EINVAL as BlobIoError |
| `75e2c9f` | docs(R4-P0A): CI workflow commands reproduced green locally |
| `f137c98` | docs(R4-P0A): integration report |
| （更早） | `8bdcde5` Down preflight / `d86bc91` Cleanup+Scanner / `749f530` T3 / `1808033` T2 / `c1f7d0b` CI / `e8f7ae0` Migration |

---

## 10. 员工切换声明

- 未 force push、未改写历史、未合并 main、未启动 M1-C 业务代码。
- 所有结论以 GitHub 真实提交 + 本机可复跑门禁为准，未将 PENDING 冒充 VERIFIED。