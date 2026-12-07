# R4 P0-A · Employee 1 / Employee 2 双向接力交接文档

> 本文件是 R4 P0-A 阶段的**唯一持续交接文档**。每次员工切换、每个阶段完成都只更新本文件，不另建互相冲突的副本。
> 下一位员工接手時：① 先读本文件；② 核对 GitHub 最新 HEAD（本文件记录的 SHA 可能已过时，以 `git ls-remote` 为准）。

---

## 1. 当前项目状态

| 项 | 值 |
|---|---|
| 仓库 | `AutumnRainSong/hetu-memory` |
| 工作分支 | `r4/employee1-continuation` |
| 当前最新 HEAD（员工2 结算时） | `[见「9. Git 提交记录」最新一行；以下为接手基线]` |
| 员工2 接手基线 SHA | `954a4186983171a5ad2917c9607c3f7694d92c53` |
| 接手基线提交说明 | `fix(R4-P0A): address cross-review — wire Down FS preflight into maintenance API; EINVAL as BlobIoError` |
| 接手时远端一致性 | ✅ `git ls-remote` 确认 `origin/r4/employee1-continuation` = `954a418`（本地此前落后于 GitHub，已 `git fetch` 对齐） |
| 接手时工作区 | 干净（无未提交、无未推送） |
| CI（接手基线） | Run `47476153148`，ubuntu ×12 步 + windows ×12 步均 success |

> **注意**：员工2 首次运行 `git fetch` 时遇到过 GitHub TLS 中断（`unexpected eof`）。已通过本机凭据管理器/Git 凭据助手的认证方式恢复（不把 PAT 写入远端 URL 或提交到仓库）。**安全约定**：任何 token/PAT 一律不得以 `https://<token>@github.com/...` 形式写入 `.git/config`、`.git/config` 的 `remote.origin.url` 或任何被 git 跟踪的文件；认证应走系统凭据管理器（Git Credential Manager）或 CI 密钥，绝不落盘成明文 URL。若未来再遇 TLS/认证问题，参考 `.git/config` 已设的 `http.postBuffer` / `http.version=HTTP/1.1` 等网络调优项，而非回退到明文嵌入凭据。

---

## 2. 全局进度

### 2.1 已完成（Employee 1 + 更早，均已并入当前分支）

- **Migration 006**（`src/storage/migrations/006_generation_reservation.ts`）：`blob_objects` 重建（gen 列 + state CHECK + reserve_token/reserve_at/quarantine_reason）、`blob_refs` ADD COLUMN gen（唯一键 `(owner_key,blob_ref,revision_id,kind)` **保留不变**）、`blob_cleanup_tasks` 重建（claimed_at INTEGER + kind CHECK + last_error 保留）；Runner `BEGIN IMMEDIATE` + busy_timeout + 写锁后重读；sqlite_sequence 高水位 insert-not-update 保护。
- **BlobStore 安全**（`src/storage/blob-store.ts`）：no-replace 原子发布（`writeAtomic`：临时文件 + Hash 校验 + `fs.link` 硬链接，EEXIST 同 Hash 幂等 / 异 Hash→`BlobConflictError`，EXDEV/ENOTSUP/EINVAL/EPERM fail-closed）；安全句柄读（`open(O_RDONLY|O_NOFOLLOW)`→`fstat` 拒 symlink/目录→`readFile(fd)`→close，消灭 lstat-then-read TOCTOU）；gen 路径 `genRefFor`（0→canonical，>0→`.gN`）；错误分类 `BlobIoError`/`BlobConflictError`/`BlobUnsupportedError`；`exists()` 只认普通文件、非 ENOENT 不当缺失。
- **Reservation**（`src/storage/reservation.ts`）：Reserve→Write(gen)→Verify(Hash)→Commit→RegisterRef 纯 SQL 原语；`revive()` 已接入生产写链（主区首次/重写走 Reserve）；失败补偿 `abortOrphanGen`（unlink gen 路径 + pending Cleanup，无幽灵引用）。
- **Reference 一致性**（`registerBlobRef`）：仅引用已 Commit 的 ACTIVE；gen 单源从对象读，**永不写/推进 gen**；`removeBlobRef` 按 `(…,gen)` 精确删；唯一键冲突 node_id 拒绝、应用层核验。
- **Cleanup/Scanner**（`src/storage/blob-lifecycle.ts` + `src/storage/scanner.ts`）：原子认领 RETURNING 全身份、终态 fencing（含 seq/owner/ref/gen/claim_token/status）；`clearQuarantine` 要求 WRITING + oldGen/oldToken/oldReserveAt 精确匹配；Scanner `INSERT OR IGNORE changes=0` 回查身份、kind/gen/identity 冲突 fail-closed。
- **Down 预检**（`src/storage/down-preflight.ts` + Maintenance API `downPreflightBlobs`）：DB 侧 7 阻断 + FS 侧 `.gN`/`.del-*`/`.tmp-*` 阻断，零写入。
- **CI**：`cross-spawn` 7.0.6→7.1.2（修复高危漏洞）；Ubuntu+Windows 双平台矩阵 + `R4_QA_STRICT=1` 注入。

### 2.2 员工2 本阶段完成

- **修复 Down 预检 fail-open 缺口**（对应任务书 §F.1 / §F.4）：
  - 根因：`down-preflight.ts` 在 `enumerate` 缺失时把 `paths` 落成**空数组** → 文件系统层静默 fail-open（扫不到 `.gN`/`.del-*`/`.tmp-*` 仍判安全）。
  - 修复：新增 `builtinEnumerate`（`readdir({withFileTypes:true})` 递归遍历 Blob Root；symlink/reparse 用专用 marker 标记阻断、绝不跟随）；无注入枚举器时退回内置递归枚举；枚举抛错（EACCES/EIO/ENOENT）直接 fail-closed。
  - 生产接线无需改动：`sqlite-provider.downPreflightBlobs` 原本就传 `blobs ?? null`，现在由 `downPreflight` 内部自动回退到 `builtinEnumerate`；`blobs === null` 仍走「未提供 BlobStore → 拒绝」分支。
  - 测试：`tests/storage/down-preflight.spec.ts` +3 用例（无注入真实扫到 `.gN` 拒绝 / 扫到 `.tmp-*`+`.del-*` 拒绝 / 干净空 Root 无注入 safe）。

### 2.3 尚未完成 / 已知未解决

| 项 | 状态 | 说明 |
|---|---|---|
| Linux 句柄级 no-follow（`O_NOFOLLOW` + `fstat`）实测 | PENDING | 本机仅 Windows；代码已实现，未在真实 Linux 故障注入下验 |
| 断电档 / OS 崩溃档 | PENDING | 设计已立契约（只承诺进程崩溃档），未实测 |
| Windows reparse point 实测 | PENDING | 逻辑已实现（realpath/lstat 防护），未做真实 reparse 故障注入 |
| symlink 阻断测试（Down 预检内置枚举器 symlink 分支） | PENDING | Windows 下创建 symlink 需特权，未加自动化用例 |
| Tombstone 残留 GC | DEFERRED | 已由 gen 路径方案取代（P0-A 从 tombstone 转向 gen 路径），无 tombstone 残留问题 |

### 2.4 已明确推迟

- 无。P0-A 范围内所有可本地验证项均已完成或如实标注 PENDING。

---

## 3. 技术决策

### 3.1 已确认架构决策

- **单行 gen + gen-changing takeover**（v2.4.0）：物理路径 `<logicalRef>`（gen0）/ `.gN`（gen>0）；旧 Writer 的删除目标物理上不可能是新 generation 的 canonical，从根上消除「迟到 unlink 误删新代」——取代早期 tombstone 方案（`isolateForDelete`/`unlinkTombstone` 已废弃）。
- **no-replace 原子发布**：`writeAtomic` 用 `fs.link` 硬链接发布而非 `rename` 覆盖，杜绝覆盖已存在目标文件的 TOCTOU。
- **唯一键** `(owner_key, blob_ref, revision_id, kind)` 保留不加 `node_id`；冲突走应用层核验。
- **registerBlobRef gen 单源**：gen 永远从 `blob_objects` 读，调用方不得提供/推进 gen。

### 3.2 已讨论但未定案 / 需架构审查

- 无未定案项。员工2 本次修复严格限定在「Down 预检 fail-closed」，未触碰任何核心架构语义。

### 3.3 被否决的方案

- **tombstone 删除协议**（`isolateForDelete`+`unlinkTombstone`）：P0-A 早期方案，后因 gen 路径方案更彻底地被采纳而废弃（文档 v2.3.0/v2.4.0 记录）。

---

## 4. 验证证据

| 门禁 | 命令 | 结果 |
|---|---|---|
| 单元/集成/并发/异常测试 | `R4_QA_STRICT=1 npx vitest run` | 71 files / **432 tests 全绿**（429 基线 + 3 新增） |
| TS 构建 | `npm run build`（`tsc -p tsconfig.json --noEmit`） | 0 错误 |
| Branded 类型契约 | `npm run typecheck` | 0 错误 |
| Lint | `npm run lint` | 0 error / 0 warning |
| 依赖审计 | `npm audit --audit-level=high` | exit 0（仅 1 low `minimatch`，低于门禁） |
| Migration 升/降/回滚/高水位 | `node docs/verification/p0a-t1/verify-upgrade.mjs` | 10/10 PASS |
| CI（接手基线 954a418） | Run `47476153148` | ubuntu + windows 均 success（×12 步） |

**移交后待复核的 CI**：员工2 本次修复推送后的 GitHub Actions Run（见 §9 最新提交行，推送后自动触发 `r4/**`）。在看到新 Run 结果前，本条链的 CI 属 PENDING。

---

## 5. 当前风险

| 类别 | 风险描述 | 状态 |
|---|---|---|
| 文件系统 | Linux `O_NOFOLLOW` 语义依赖 POSIX，Windows 用 realpath/lstat 近似；跨平台 no-follow 强度不完全对等 | 代码已实现，平台侧 PENDING 实测 |
| 文件系统 | Windows reparse point 实际拦截强度未做真实故障注入 | PENDING |
| 并发 | `downPreflight` 内置枚举器在枚举期间若业务仍在写 Blob Root，存在枚举→结论之间的天然竞态（维护模式前置条件已声明需停机上锁） | 已文档化前置条件，天然限制 |
| Migration | Down 预检 DB 侧 7 阻断 + FS 侧阻断，但「完整目录 walker」此前仅注入式；本次已补内置枚举器 | 已缓解 |
| 未真实验证 | 断电档 / OS 崩溃档只承诺进程崩溃档 | DEFERRED（设计契约） |

---

## 6. 下一位员工的明确行动

1. **第一步**：`git fetch origin --prune` 后 `git log -1 origin/r4/employee1-continuation`，核对是否已超过本文件 §9 最新 SHA；以远端为准。
2. **最优先任务**：若无新需求，当前 P0-A 已达 `IMPLEMENTATION COMPLETE — READY FOR FINAL ARCHITECTURE REVIEW`；剩余是**架构审查 + 平台门禁补齐**，不是继续扩功能。
3. **平台门禁补齐（可实施）**：
   - Linux 实机（CI ubuntu-latest 已跑，但需确认是否覆盖 O_NOFOLLOW 故障注入）：在 Linux 上跑 `tests/storage/blob-symlink-*.spec.ts` 的真实 symlink 场景。
   - Windows reparse point：若需，`mklink /D` 建立 junction 验证 `blob-root-realpath` / `blob-toctou` 拦截。
   - Down 预检 symlink 分支：在支持创建 symlink 的环境补 1 个内置枚举器 symlink 阻断用例。
4. **依赖**：不要再重新设计 Reservation / Cleanup / Migration 006 / no-replace 发布——它们已完成且有证据。
5. **验收判据**：见 §4 门禁；任何新改动须保证 432 用例不退化，且 Migration `verify-upgrade.mjs` 仍 10/10。
6. **绝对不能重复**：Migration 006 重建逻辑、Reservation 生命周期、Scanner fail-closed、Down DB 侧 7 阻断、no-replace 发布——禁止另起实现。
7. **不能擅自改变**：唯一键四字段语义、gen 单源（registerBlobRef 永不写 gen）、单行 gen + gen-changing takeover、Migration 006 DDL。

---

## 7. Agent 工作记录

| Agent | 角色 | 任务范围 | 实际完成 | 主负责人复核 |
|---|---|---|---|---|
| (无子 Agent) | — | 员工2 本次全部自实现（Down 预检 fail-closed 修复 + 测试 + 交接文档） | 见 §2.2 | 员工2 本人（lead）自复核：lint/build/typecheck/strict/audit/migration 全绿 |

> 本次未启动子 Agent（单点、可逆、局部，无并行隔离需求）。团队树中有 `lead`（本会话根）可用；如需并行平台验证，再按独立 Worktree 派发。

---

## 8. 文件改动清单（本阶段）

| 文件 | 改动 |
|---|---|
| `src/storage/down-preflight.ts` | 新增 `readdir` 内置递归枚举器 + symlink marker；无注入枚举时 fail-closed 而非空数组 fail-open；枚举异常 fail-closed |
| `tests/storage/down-preflight.spec.ts` | +3 用例（内置枚举器真实扫 `.gN`/`.tmp-*`/`.del-*`/空 Root） |

---

## 9. Git 提交记录（倒序，最新在上）

> 员工2 在每次 `git push` 后回填本表，并同步 §1 的 HEAD。

| SHA | 说明 |
|---|---|
| (本阶段提交，SHA 以 `git log -1 r4/employee1-continuation` 为准) | fix(R4-P0A): down-preflight built-in enumerator — fail-closed on missing/incomplete FS enumeration |
| `954a418` | fix(R4-P0A): address cross-review — wire Down FS preflight into maintenance API; EINVAL as BlobIoError（接手基线） |

---

## 10. 员工切换声明

- 员工2 未 force push、未改写历史、未合并 main、未启动 M1-C、未开放子 Agent。
- 所有结论以 GitHub 真实提交 + 本机可复跑门禁为准，未将 PENDING 冒充 VERIFIED。