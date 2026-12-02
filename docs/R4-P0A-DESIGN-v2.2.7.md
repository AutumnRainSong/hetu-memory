# 河图 HeTu · P0-A v2.2.7：Reversing reservation lease time comparison to true numeric logic

基线：`docs/R4-P0A-DESIGN-v2.2.6.md`（提交 `c7e6163`，父 `5bd9ae4`）。本轮由员工1负责，**仅**修复 P0-A-61 的两个阻塞点；P0-A-56～60 及 v2.2.6 其余结论原样保留。**本文是设计文档，不是源码实现，也不是 HeTu 测试通过记录；所有验证为独立 SQLite 探针。**

## 0. 接管核对

- 分支 `r4/employee1-continuation`，接管时 HEAD = `c7e61637a47c7b021d69bc0e245503313c331cf6`（父 `5bd9ae4`）。未发现他人新推进，未做任何回退。
- 本轮仅新增本文件；不改 `src/**`、Migration 006、`package.json`/`tsconfig`、P0-B2、R3 基线；不合并 main、不 force push、不开 M1-C/Agent-MCP。

## 1. P0-A-61-A：`strftime('%s')` 返回 TEXT —— 改用 `unixepoch()`

### 1.1 原问题

v2.2.6 用 `strftime('%s', reserve_at)` 比较。**SQLite 的 `strftime()` 返回 TEXT**，不是 INTEGER。当 TEXT 与 INTEGER 常量比较时，依赖存储类型的隐式数值亲和（type affinity）转换，语义随操作数类型、表达式形式和 SQLite 版本漂移，不能当作可靠的数值比较。这正是设计缺陷。

### 1.2 独立 SQLite 探针（本机 3.51.3，`:memory:`）

| 表达式 | `typeof` 结果 |
|---|---|
| `strftime('%s','2026-12-01T10:00:00Z')` | **`text`** |
| `strftime('%s','2026-12-01T10:00:00Z') + 0` | `integer` |
| `CAST(strftime('%s', ...) AS INTEGER)` | `integer` |
| `unixepoch('2026-12-01T10:00:00Z')` | **`integer`**（值 `1796119200`） |

对照探针 1：在固定 `now_epoch` 下，一个已过期 4800 s 的 reservation：

| 比较写法 | 结果 | 语义 |
|---|---|---|
| v2.2.6：`strftime('%s',iso) > now-600` | `1`（误判仍有效） | 依赖 TEXT↔INTEGER 隐式亲和，**错误** |
| 修正：`unixepoch(iso) > now-600` | `0`（正确过期） | 显式 INTEGER，**正确** |
| 修正：`CAST(strftime('%s',iso) AS INTEGER) > now-600` | `0`（正确过期） | 显式 INTEGER，**正确** |

结论：**直接 `strftime('%s')` 参与比较不可靠；必须用 `unixepoch(x)`（返回 INTEGER）或显式 `CAST(... AS INTEGER)`。**

### 1.3 选型：`unixepoch()`, 显式 `CAST` 仅作后备

- **首选 `unixepoch(value)`**：返回**原生 INTEGER**（探针 1），无亲和歧义；对无法解析的输入返回 `NULL`（探针 E），天然支持 fail-closed；语义即“自 1970-01-01 00:00:00 UTC 的整数秒”。
- **兼容性**：`unixepoch()` 自 SQLite 3.38（2022-02-22）加入。Node ≥22 内置 `node:sqlite` 携带的 SQLite 版足够新（本机 3.51.3）——但为稳妥，给出**显式 `CAST(strftime('%s', x) AS INTEGER)`** 作为在更老 SQLite（<3.38）的下限（3.38 之前 `strftime('%s')` 已可用，`CAST ... AS INTEGER` 亦可用）。见 §6 兼容性表。
- 本文档以下所有租约判定统一用 `unixepoch()`；若实施确定当前环境支持 `unixepoch`，则 `CAST` 分支不启用，但 SQL 注释注明。

### 1.4 不可解析值与 NULL

`unixepoch('not-a-date')` → `NULL`；`unixepoch(NULL)` → `NULL`。因此 `unixepoch()` 天然把“非法/NULL”变成 `NULL`，再配合显式 `CASE` 才能 fail-closed（不得把 `NULL > ...` 当作真或假直接使用）。

---

## 2. P0-A-61-B：未来时间戳必须排除（`elapsed >= 0`）

### 2.1 原问题

v2.2.6 只检查 `reserve_at > now - lease`，未检查 `elapsed >= 0`。一个**未来**时间戳（`reserve_at` 在“现在”之后）也满足“晚于 `now - lease`”，会被误判为有效。

### 2.2 统一数学语义（唯一口径）

设：
```
now_seconds      = unixepoch('now')                      -- 当前数据库 UTC 整数秒
reserve_seconds  = unixepoch(reserve_at)                 -- Reservation UTC 整数秒
elapsed_seconds  = now_seconds - reserve_seconds
```

| 状态 | 条件 |
|---|---|
| **有效（VALID）** | `reserve_seconds IS NOT NULL` AND `elapsed_seconds >= 0` AND `elapsed_seconds < RESERVE_LEASE_SECONDS` |
| **过期（EXPIRED）** | `reserve_seconds IS NOT NULL` AND `elapsed_seconds >= RESERVE_LEASE_SECONDS` |
| **未来（FUTURE）** | `reserve_seconds IS NOT NULL` AND `elapsed_seconds < 0` |
| **异常（ANOMALOUS）** | `reserve_seconds IS NULL`（不可解析或 NULL） |

- **未来时间戳既不能提交 ACTIVE，也不能被 Sweeper 直接当过期删除**——归 `ANOMALOUS`，走 `R-QUARANTINE`（§5）。
- 边界：`elapsed == RESERVE_LEASE_SECONDS` 视为过期（`>=`）。有效用 `>`（即 `elapsed < lease`）。全库唯一符号，见 §4 矩阵。

### 2.3 探针（固定夹具，不用 sleep）

以 `now_epoch=1200` 模拟数据库“当前秒”，构造各 reserve 的 epoch：

| 场景 | `elapsed` | 判定 `state`（0 有效 / 1 过期 / -2 未来） | 预期 |
|---|---|---|---|
| 9 分钟前 | `540` | `0` | 有效，可提交 |
| 恰好 10 分钟 | `600` | `1` | 过期，拒绝 |
| 11 分钟前 | `660` | `1` | 过期，拒绝 |
| **未来**（`reserve = now + 1200`） | `-1200` | `-2` | 异常，拒绝 |
| 非法文本 `'not-a-date'` | 不可解析 | `-999` | 异常，拒绝 |
| `NULL` | 不可解析 | `-999` | 异常，拒绝 |

探针 SQL：
```sql
SELECT
  :now_epoch - unixepoch(:reserve) AS elapsed,
  CASE WHEN unixepoch(:reserve) IS NULL THEN -999
       WHEN (:now_epoch - unixepoch(:reserve)) < 0 THEN -2
       WHEN (:now_epoch - unixepoch(:reserve)) >= 600 THEN 1
       ELSE 0 END AS state;
```

---

## 3. 修正后的核心 SQL（commitGeneration）

`commitGeneration` 必须**同时**校验：owner、blob_ref、generation、kind、state='WRITING'、reserve_token 完全匹配、content_hash 匹配、时间可解析、非未来、未过期。任一不满足，不得置 ACTIVE。

```sql
UPDATE blob_objects
   SET state='ACTIVE', reserve_token=NULL, reserve_at=NULL, deleted_at=NULL
 WHERE owner_key=:ok AND blob_ref=:ref AND gen=:g AND kind=:kind
   AND state='WRITING'
   AND reserve_token=:tok
   AND content_hash=:hash
   AND reserve_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z'
   AND unixepoch(reserve_at) IS NOT NULL
   AND unixepoch(reserve_at) <= unixepoch('now')            -- 非未来
   AND unixepoch('now') - unixepoch(reserve_at) < :lease;   -- 未过期
```

其中 `:lease = RESERVE_LEASE_SECONDS`（绑定参数，§4）。`unixepoch(reserve_at) <= unixepoch('now')` 等价 `elapsed >= 0`（非未来）；`unixepoch('now') - unixepoch(reserve_at) < :lease` 等价 `elapsed < lease`（未过期）。

---

## 4. 统一租约常量 + 全路径一致性矩阵

### 4.1 常量（单一来源）

```
RESERVE_LEASE_SECONDS = 600    // P0-A Reservation 租约（10 分钟）
CLEANUP_LEASE_SECONDS = 300    // 既有 cleanup task 租约（5 分钟）
```

- 两个常量只定义在一处（如 `src/storage/lifecycle-lease.ts`），业务含义不同，**不合并**。
- **所有 SQL 均通过绑定参数**（`:lease = %d`）传租约时长，**不得**在各 SQL 硬编码 600/300。

### 4.2 一致性矩阵（epoch 整数秒 + `unixepoch()` + 未来排除）

| # | 路径 | 时间字段 | 有效条件 | 过期/接管条件 | 未来/非法 |
|---|---|---|---|---|---|
| 1 | `reserveGeneration` 判定他人 WRITING 可否接管 | `reserve_at` | `VALID` → `IN_PROGRESS` | `EXPIRED` → 带旧 token 比对接管（方案 A，v2.2.5 §2） | ANOMALOUS → quarantine |
| 2 | Reservation 创建 | — | 写入 `reserve_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')` | — | — |
| 3 | Reservation 续期 | 无（固定租约，无同 token 续租） | — | 任何不换 token 原地改 `reserve_at` 即违规 | 由 §3 文本精确匹配检测 |
| 4 | Reservation 接管 | 旧行 `reserve_at` | — | `EXPIRED` 才允许；同事务旧代→DELETING + 新建 gen+1 | quarantine |
| 5 | Sweeper 候选筛选（事务外） | `reserve_at` | 排除 VALID | 仅取 EXPIRED | 未来/非法 → quarantine，不进正常回收 |
| 6 | Sweeper 事务内二次检查 | `reserve_at`（重读） | — | 须 state/token/`reserve_at` 文本精确一致 + 重算 EXPIRED | 其它 → 放弃 |
| 7 | `commitGeneration` | `reserve_at` | VALID 且 token/content/状态全匹配 | 否则 `changes===0` → LOST_OWNERSHIP | 未来/非法 → 不 ACTIVE |
| 8 | WRITING 过期清扫 | `reserve_at` | VALID → 延后 | EXPIRED → 置 DELETING/DELETED（带 token） | quarantine |
| 9 | Legacy temp 清理判过期 | `reserve_at` | VALID → 跳过 | EXPIRED 且年龄达标 → 撤销写权再清 tmp | quarantine |
| 10 | Cleanup task 认领/超时 | `claimed_at` | `elapsed < 300` 持有 | `elapsed >= 300` 可被接管 | 时间不可解析 → 不接管（fail-closed） |

**候选筛选（#5）与事务内二次检查（#6）使用同一数值规则**：都用 `unixepoch()` 整数差 + `elapsed >= 0`（非未来）+ `>= lease`（过期），并在 #6 追加“token + 文本精确一致”防续期/接管漂移，杜绝“候选段过期、二次段未过期”的不一致。

---

## 5. R-QUARANTINE 异常处置（优先复用现有运维机制，不加 Migration 表/列）

### 5.1 目标

异常 Reservation（未来/非法/NULL/不可解析）必须：
- **不被提交为 ACTIVE**（commitGeneration 的 `unixepoch IS NOT NULL AND <= now` 已挡）；
- **不被自动删除**（Sweeper 只回收 EXPIRED，不放行未来/非法）；
- 被发现、记录、告警、人工复核、恢复。

### 5.2 处置流程（**不改 Migration 006 schema**）

| 环节 | 载体（复用现有能力） | 动作 |
|---|---|---|
| **发现** | Sweeper 候选查询中新增分支：`unixepoch(reserve_at) IS NULL` 或 `unixepoch(reserve_at) > unixepoch('now')` → 单独标记 | 不并入正常“过期”候选 |
| **记录 / 告警** | 结构化日志（统一字段：`owner_key`、`blob_ref`、`gen`、`reason`：「future」/「unparseable」）+ 运维告警（若平台已有健康/告警通道） | 每条异常行一条可追溯日志，含原始 `reserve_at` 字符串 |
| **人工复核 / 恢复** | 运维工具 `reconcile` 的子模式（当前无该子模式，属**运维侧新增逻辑**，非 DDL） | 运维决定：a) 若 `reserve_at` 是时区/格式写错 → 修复文本后按原 token 重试；b) 若确属残留 → 由带新 token 的接管流程清理，避免误删；c) 无法判定 → 保持 WRITING + 隔离，不自动处置 |
| **看门狗（防静默）** | 每次 reconcile 报告异常计数并在超标时告警 | 异常行累积不无限增长 |

**双保险**：
- **不 ACTIVE**：`commitGeneration` 的条件已保证（§3），异常行无法置 ACTIVE。
- **不自动删**：Sweeper 只对 `EXPIRED` 调 `DELETING` 分支；异常行因 `unixepoch IS NULL` 或 `<0` 不满足 `EXPIRED`，永不进入自动回收。

> 本轮**不新增** 006 表/列：异常行不被自动处置，其“隔离”仅靠条件不命中自然实现，外加日志。若未来需要长久保留审计，可另行评估诊断表，但不属本轮范围。

---

## 6. 兼容性与迁移影响

| 项 | 结论 |
|---|---|
| `unixepoch()` | SQLite ≥3.38 可用；本机 3.51.3 可用。Node ≥22 内置版本够新。若实施环境 <3.38，用 `CAST(strftime('%s', x) AS INTEGER)` 等价替代（返回值均为 INTEGER）。 |
| `strftime('%s')` + `CAST AS INTEGER` | 全版本可用，作为下限后备；语义与 `unixepoch` 一致（探针 E 验证对空格/偏移解析结果一致）。 |
| 时区 | 全部 `unixepoch('now')`/UTC；不依赖本地时区（本机 Asia/Shanghai 下探针与 UTC 一致）。 |
| Migration 006 要求 | 仅沿用 v2.2.6 §6.1：`reserve_at TEXT` + GLOB CHECK + WRITING 非空；**不新增**诊断表/列（§5）。 |
| 旧数据 | `reserve_at` 是 006 新增列，005 库无此列，既有行 `NULL` 且非 WRITING，无需回填。旧 `claimed_at` 空格格式在 `unixepoch` 下语义正确。 |
| 旧 Writer | 必须停机停旧 `writeAtomic` writer（不写 `reserve_at`），一次停机切换。 |
| 平台/版本 | 仅文本 + 整数运算，无跨平台差异；无文件系统时间戳依赖。 |

---

## 7. 独立 SQLite 验证（非 HeTu 测试）

以下全部运行于独立 `:memory:` 库，SQLite 3.51.3，固定 `now_epoch` 参数（**不使用 `sleep`**）：

| 验证点 | 结果 |
|---|---|
| `typeof(strftime('%s',x))` | `text` |
| `typeof(strftime('%s',x)+0)` / `typeof(CAST(... AS INTEGER))` | `integer` |
| `typeof(unixepoch(x))` | `integer`（值正确） |
| 9 分钟（elapsed=540） | `state=0` 有效 |
| 恰好 10 分钟（elapsed=600） | `state=1` 过期 |
| 11 分钟（elapsed=660） | `state=1` 过期 |
| 未来（elapsed=-1200） | `state=-2` 异常 |
| 非法文本 / NULL | `unixepoch` → `NULL`，`state=-999` 异常 |
| v2.2.6 原式（未来/过期误判） | `strftime...>now-600` 对已过期 4800s 返回 `1`（误判有效）|
| 修正式（unixepoch + 非未来） | 对同样情形返回过期拒绝 / 未来拒绝 |
| 端到端全文 UPDATE（见下方表） | 有效→ACTIVE；600/660/未来/非法/NULL→均 0 行 |
| `unixepoch` 对空格/偏移文本 | 等价解析（与 UTC 一致）|
| `typeof(unixepoch('now'))` | `integer` |
| 端到端：真实 `blob_objects` 行 + §3 完整 UPDATE | 见下表 |

**端到端验证（真实表 + §3 完整 UPDATE 语句，本机 3.51.3）**

把每种 `reserve_at` 写入真实的 `blob_objects` 行，再执行 §3 的完整 `UPDATE … WHERE`，看 `changes` 与行状态：

| 写入的 `reserve_at` | 实际 elapsed | `changes` | 行状态 | 结论 |
|---|---|---|---|---|
| 540 s 前（`…T..:..:..Z`） | ≈540 | **1** | `ACTIVE` | 有效，正确提交 |
| 恰好 600 s 前 | ≈600 | **0** | `WRITING` | 边界即过期，拒绝提交 |
| 660 s 前 | ≈660 | **0** | `WRITING` | 过期，拒绝提交 |
| 未来 +1200 s | ≈−1200 | **0** | `WRITING` | 未来，拒绝提交 |
| `'not-a-date'` | 不可解析 | **0** | `WRITING` | 非法，拒绝提交 |
| `NULL` | 不可解析 | **0** | `WRITING` | 空值，拒绝提交 |

这既证明**未来/非法/过期都无法被提交为 ACTIVE**，也证明**有效行确实能提交**（避免“全拒绝”的假绿）。

---

## 8. 测试设计要点（实施门禁）

- **纯 SQL**：边界 540/600/660、未来、非法、NULL，用固定 epoch 参数化。
- **单元**：`usable/elapsed/valid/expired/future/anomalous` 判定辅助函数；GLOB + `unixepoch` 组合。
- **并发集成**：Sweeper 二次检查 × commitGeneration（两条连接 BEGIN IMMEDIATE），验证只有 token+状态+时间全匹配的一方成功；候选查询与事务内二次检查用同一数值规则断言结果一致。
- **反例**：故意保留 v2.2.6 的 `strftime` 表达式，断言对未来/过期戳引导失败（红）。
- 上述为设计；正式 HeTu 双平台测试在实施批准后执行。

---

## 9. 自检

| 项 | 要求 | 章节 | 结论 |
|---|---|---|---|
| 61-A | 消除 TEXT/INT 类型歧义；首选方案与版本兼容 | §1 | ✅ `unixepoch()`（含 `CAST` 后备）|
| 61-A | 实测返回类型/比较行为/非法处理 | §1.2、§7 | ✅ |
| 61-B | 未来时间戳排除 | §2 | ✅ `elapsed >= 0` |
| commit | owner/ref/gen/kind/state/token/hash/可解析/非未来/未过期 全校验 | §3 | ✅ |
| Sweeper | 候选与二次检查同规则 | §4.2 #5/#6 | ✅ |
| 常量 | 单一来源 + 绑定参数，不硬编码 | §4.1 | ✅ |
| R-QUARANTINE | 不加 Migration 表/列；发现/记录/告警/复核/恢复 + 双保险 | §5 | ✅ |
| 兼容 | unixepoch 版本、时区、迁移、旧数据/旧 Writer | §6 | ✅ |

### 新增登记的风险（不自行扩大范围）

1. **`unixepoch()` 的 SQLite 版本门槛（3.38）**：Node ≥22 内置够新，但若有更老 SQLite 部署需 `CAST` 后备。已给等价表达式，不属重构。
2. **`strftime` vs `unixepoch` 对小数秒的处理**：`unixepoch('%s')` 会截断小数秒。GLOB 契约已拒小数秒（v2.2.6），故无歧义，但实现测试应含“小数秒文本被 GLOB 拒”用例。
3. **时钟回拨**：`elapsed<0` 可能由时钟回拨而非“未来戳”造成；两者按 §5 同入 `ANOMALOUS`/quarantine（不误删、不误提交），方向安全。
4. **R-QUARANTINE 无持久化状态**：隔离依赖“条件不命中”+日志；若需跨重启持久审计应另评估诊断表（非本轮）。

---

## 停止条件

本轮仅提交本文。提交后立即停止，等待架构复审；不自行宣布 P0-A 最终通过，不开始 Migration 006 / 源码开发。
