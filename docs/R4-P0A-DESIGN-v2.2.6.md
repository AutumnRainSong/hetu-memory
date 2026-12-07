# 河图 HeTu · P0-A v2.2.6：Reservation 时间格式与 Lease 判断语义统一

基线：`docs/R4-P0A-DESIGN-v2.2.5.md`（提交 `5bd9ae4`，父 `d59bb73`）。本轮**只**处理 P0-A-61；P0-A-56～60 的结论原样保留，不作任何修订。本文给的是设计与验收判据，**不是源码实现，也不是 HeTu 测试通过记录**。

## 0. 问题与结论

v2.2.5 中租约判断写成 `reserve_at > datetime('now','-10 minutes')`。`datetime()` 产出 `YYYY-MM-DD HH:MM:SS`（空格分隔），而 Migration 005 的既有时间列用 `strftime('%Y-%m-%dT%H:%M:%SZ','now')`（`T` + `Z`）。跨格式的文本比较不可靠。

本机 SQLite 3.51.3 实测（`/tmp` 独立内存库，非 HeTu 源码测试）复现了该误判：

| 探测 | 输出 | 含义 |
|---|---|---|
| `'2026-12-01T09:00:00Z' > '2026-12-01 10:00:00'` | `1` | `T`(0x54) 小于空格(0x20)…按字节序 `T` 更大；09:00 竟然“大于”同日 10:00 |
| `'2026-12-01T09:00:00Z' < datetime('now','-5 minutes')` | `0` | 文本序判定：**未过期** |
| 同一时刻的 epoch 判定 `>= 300` | `1` | 语义判定：**已过期** |
| `strftime('%s','2026-12-01T10:00:00Z')` vs `strftime('%s','2026-12-01 10:00:00')` | `1796119200` / `1796119200` | 两种格式**语义相同**，只有文本序不同 |

结论：**存一个规范形式，比较一律走 epoch 整数秒**。P0-A-61 由此闭环。

## 1. P0-A-61-01：`reserve_at` 的唯一存储契约

### 1.1 字段定义（Migration 006 必须照此落地）

```sql
reserve_at TEXT
  CHECK (reserve_at IS NULL OR (
    reserve_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z'
  ))
```

| 项 | 规定 |
|---|---|
| SQLite 类型 / 实际存储类型 | 声明 `TEXT`，实际存**文本**；不存 INTEGER、不存 REAL、不存 `julianday` 数值 |
| 时区 | **UTC**。不含本地时区语义，不含 `+08:00` 一类偏移 |
| 规范格式 | 恰好 `YYYY-MM-DDTHH:MM:SSZ`：大写 `T`、大写 `Z`、月日时分秒各两位、补零 |
| 精度 | **整数秒**。不得写入小数秒（`.250Z`）；毫秒必须被截断 |
| 写入方 | **一律由数据库自身取时**：`strftime('%Y-%m-%dT%H:%M:%SZ','now')`。禁止应用层用 Node 时钟写入该列 |
| 比较方 | `strftime('%s', reserve_at)` 与 `strftime('%s','now')` 的**整数秒差** |
| 合法值域 | 上述 GLOB 形式且 `strftime('%s', value) IS NOT NULL`；其余（NULL、空格格式、带偏移、小数秒、乱码）一律视为**不可用** |

写入示例（唯一允许的形式）：

```sql
UPDATE blob_objects
   SET reserve_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')
 WHERE owner_key=:ok AND blob_ref=:ref AND gen=:g AND state='WRITING' AND reserve_token=:tok;
```

若某处确实需要在应用层构造（例如测试夹具），必须产出与上表逐字符一致的字符串：取整到秒的 UTC 时刻，`toISOString()` 的 `YYYY-MM-DDTHH:mm:ss.sssZ` 去掉 `.sss`。**但生产写入路径只允许数据库取时**，以消除 Node 时钟与 SQLite 时钟的偏差。

### 1.2 为什么不用 `julianday()`

评审建议了 `julianday()`。本设计改选 `strftime('%s')`，理由是可验证的：

- `julianday()` 返回**浮点天**（约 2.46e6 量级），与租约常量 `10.0/1440.0` 都比较；两侧各带一次二进制浮点舍入，边界处可能翻转，且比较的“单位”不是业务想要的自然单位。
- `strftime('%s')` 返回**整数秒**，租约常量就是整数 `600`；边界判定 `600 >= 600` 是精确整数比较，无单位换算、无浮点。
- 两者对 ISO UTC、空格格式、带偏移文本的解析结果一致（见 §0 表末行与 §5 探测 F），所以改选不损失兼容性，只提高边界确定性。

代价：`strftime('%s')` 对**小数秒**会截断（`.250Z` 仍得同一秒）。因此小数秒被 GLOB 契约直接**拒收**，而不是靠截断容忍——保留小数秒会让“同一秒内”的先后不可分辨。

### 1.3 空值、非法值、旧格式、异常值的总策略

统一规则：

```
usable(t)      := t GLOB '<规范形式>' AND strftime('%s', t) IS NOT NULL
elapsed(t)     := strftime('%s','now') - strftime('%s', t)
expired(t)     := usable(t) AND elapsed(t) >= 600
valid(t)       := usable(t) AND elapsed(t) >= 0 AND elapsed(t) < 600
anomalous(t)   := NOT usable(t) OR elapsed(t) < 0
```

- **fail-closed**：`anomalous` 既不 `valid` 也不 `expired`。它**不能**用于提交 ACTIVE（`valid` 不成立），也**不能**被自动按“已过期”回收（`expired` 不成立）。处置见 §4 的 `R-QUARANTINE`。
- 不能依赖“比较返回 NULL 就当过期”。SQLite 中 `NULL >= 600` 得到 NULL（探测 E1/E2），在 `WHERE` 里等同于不匹配，在 `CASE` 里落入 `ELSE`。所有判定必须显式写 `CASE`/`AND usable(...)`，不允许把裸比较当判据。
- 旧格式（空格分隔）在 epoch 比较下**语义正确**（探测 A、F 已证实），但仍不满足 GLOB 契约 → 归 `anomalous`。这是**故意收严**：允许它继续存在会让“文本形式”随写入者漂移，调试与审计失去单一口径。006 不回填历史（`reserve_at` 是新增列，见 §6.2）。

## 2. P0-A-61-02：全部 Lease 判断路径的统一

### 2.1 单一常量

```
RESERVE_LEASE_SECONDS = 600        // P0-A 的 Reservation 租约（10 分钟）
CLEANUP_LEASE_SECONDS = 300        // 既有 cleanup task 租约（5 分钟），与本轮无关但同法统一比较
```

- 上述数值**只允许出现在一处**（`src/storage/lifecycle-lease.ts` 之类的单一常量模块），SQL 里用绑定参数或由该常量派生的字面量。
- **禁止**应用层另存毫秒常量（如 `RESERVE_LEASE_MS = 600_000`）再换算；禁止一处用 10 分钟、另一处用 9 分钟。
- 两个租约是**不同概念**，本轮不合并数值，只统一“如何比较”。

### 2.2 Lease 时间判断一致性矩阵

| # | 路径 | 时间字段 | 比较方式 | 有效条件 | 过期条件 |
|---|---|---|---|---|---|
| 1 | `reserveGeneration` 判定他人 WRITING 是否可接管 | `reserve_at` | epoch | `valid(reserve_at)` → 返回 `IN_PROGRESS` | `expired` → 允许带旧 token 比对接管（v2.2.5 §2 方案 A） |
| 2 | Reservation 创建 | `reserve_at` | — | 写入即 `strftime('%Y-%m-%dT%H:%M:%SZ','now')` | — |
| 3 | Reservation 续期 | **不存在**（固定租约，无同 token 续租 API） | — | — | 任何原地改写 `reserve_at` 且不换 token 即**协议违规**，由 §3 精确匹配检测 |
| 4 | Reservation 接管 | 旧行 `reserve_at` | epoch | — | 必须 `expired`；接管事务同时把旧代置 DELETING 并新建 gen+1（不原地续命） |
| 5 | Sweeper 候选筛选（事务外） | `reserve_at` | epoch + GLOB | 排除 `valid` | 仅取 `expired`；`anomalous` 走 `R-QUARANTINE`，不进正常回收 |
| 6 | Sweeper 事务内二次检查 | `reserve_at`（重读） | epoch + **文本精确一致** | — | 三者须同时成立：`state='WRITING'`、`reserve_token` 与候选完全一致、`reserve_at` 文本与候选完全一致，且重算仍 `expired` |
| 7 | `commitGeneration` | `reserve_at` | epoch | `valid(reserve_at)` 且 token/内容/状态全匹配 | 否则 `changes===0` → `LOST_OWNERSHIP`，不得 ACTIVE |
| 8 | WRITING 过期清扫（§4 的 sweep 分支） | `reserve_at` | epoch | 未过期则延后复查 | 过期才允许置 DELETING/DELETED；且须 token 条件 |
| 9 | Legacy temp 清理中的 Reservation 判过期 | `reserve_at` | epoch（与 #5/#6 同一表达式） | 未过期 → 跳过 | 过期且年龄达标 → 先撤销写权再清 tmp |
| 10 | callback/Cleanup task 认领（既有 300s） | `claimed_at` | epoch | `elapsed < 300` 视为持有 | `elapsed >= 300` 可被他人认领 |

逐项结论：**10 条路径全部改为 epoch 整数秒比较，共用同一 `usable/elapsed/expired/valid` 定义与同一常量。** 不再出现任何以文本序或与 `datetime()` 直接比较的租约判断。

### 2.3 顺带发现的既有不一致（属 P0-A-61 同类问题，附证据）

`src/storage/migrations/005_blob_objects.ts` 的默认值是 ISO（`strftime('%Y-%m-%dT%H:%M:%SZ','now')`），而 `src/storage/blob-lifecycle.ts` 在 272、313、334–347 行用 `datetime('now')`（空格格式）写入/更新 `claimed_at`、`updated_at`、`deleted_at`。二者在同一批表内并存：默认 ISO、显式写入空格。

- **当前是否已出错**：没有。这些路径都是以空格格式写、以空格格式比（`claimed_at < datetime('now','-5 minutes')`），同格式自洽，所以既有测试绿。
- **风险**：任何一处改成 ISO 写入、或比较方换成 `datetime()` 之外的形式，就会立刻复现 §0 的误判。
- **本轮处置**：不改代码（冻结边界）；在 §2.2 第 10 行把比较方式统一为 epoch（对两种格式都语义正确），并要求 006/后续把写入侧显式改为 `strftime('%Y-%m-%dT%H:%M:%SZ','now')`。**这属于 P0-A-61 的“其他路径”，不是扩大范围。**

## 3. P0-A-61-03：租约边界语义

| 情形 | 判定 | SQL |
|---|---|---|
| `elapsed < 600` | **仍有效** | `strftime('%s', reserve_at) > strftime('%s','now') - 600` |
| `elapsed = 600` | **已过期**（恰好达到即过期） | `strftime('%s', reserve_at) <= strftime('%s','now') - 600` |
| `elapsed > 600` | 已过期 | 同上 |

符号纪律：**过期一律用 `<=`（等价 `elapsed >= 600`），有效一律用 `>`（等价 `elapsed < 600`）。** 全库不得出现 `reserve_at < ...`、`reserve_at > datetime(...)`、`elapsed > 600` 这类变体。边界严格性由 T3 直接钉住（探测 C：`599→0`、`600→1`、`601→1`）。

`commitGeneration` 的完整守卫（v2.2.5 §2.2 的 SQL 据此改写）：

```sql
UPDATE blob_objects
   SET state='ACTIVE', reserve_token=NULL, reserve_at=NULL, deleted_at=NULL
 WHERE owner_key=:ok AND blob_ref=:ref AND gen=:g AND kind=:kind
   AND state='WRITING' AND reserve_token=:tok AND content_hash=:hash
   AND reserve_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z'
   AND strftime('%s', reserve_at) > strftime('%s','now') - 600;
```

“已过期 Reservation 不能凭旧 WrittenProof 或迟到请求把 Generation 提交为 ACTIVE”由三重复合条件保证：①`state='WRITING'`（被接管/回收后已非 WRITING）；②`reserve_token=:tok`（换 token 后不等）；③`strftime('%s', reserve_at) > now-600`（过期即 0 行）。WrittenProof 不含时间，**不参与**该判断，因此过期 Proof 无法延长写权。

## 4. P0-A-61-04：时间异常与并发场景

| # | 场景 | 判定 | 处置 |
|---|---|---|---|
| 1 | 合法 ISO UTC（`...T10:00:00Z`） | 正常 | 按 epoch 判定 |
| 2 | SQLite 可解析但带空格（`... 10:00:00`） | `anomalous`（不合 GLOB） | epoch 语义其实正确（§0），但按契约拒用 → `R-QUARANTINE`；不改写、不回填、不据此提交 |
| 3 | 带非 UTC 偏移（`+08:00`） | `anomalous` | 解析虽被 SQLite 折算成 UTC（探测 F），但契约只接受 `Z` → 隔离；禁止静默换算 |
| 4 | 本地时间且无时区标记 | `anomalous` | **绝不静默当 UTC**；隔离 |
| 5 | 空值 `NULL` | `anomalous` | 不有效、不过期；隔离 |
| 6 | 格式非法（乱码） | `anomalous` | 隔离 |
| 7 | **时钟回拨**（`elapsed < 0`） | `anomalous` | 隔离；**不得**因负差而判为“更久有效” |
| 8 | **时钟前跳**（`elapsed` 暴涨） | `expired` | 按过期处理（方向安全：不提交、可接管；旧代回收不碰新代文件） |
| 9 | 刚创建即被 Sweeper 扫到 | `valid` | 候选筛选已排除 `valid`，不会被误回收 |
| 10 | 刚过期时 Sweeper 与 commit 并发 | 竞态 | 两者都要在各自写事务内重验 token+状态+epoch；`BEGIN IMMEDIATE` 串行化，先提交者定局：commit 成功则 `state='ACTIVE'` 使 Sweeper 的 `state='WRITING'` 条件失效；Sweeper 成功则 `state` 离开 `WRITING` 使 commit `changes===0` |
| 11 | 候选查询后被续期/接管 | 竞态 | 无续期 API；接管即新 gen 新 token。事务内“token + reserve_at 文本精确一致 + 重算仍过期”三重校验必须全部通过，否则放弃本轮 |
| 12 | 旧 Writer 过期后迟到提交 | `expired` | `changes===0`；迟到文件只会落到自己的旧 gen 路径（v2.2.5 §1 的 no-replace 与 gen 不相交），由扫描器回收 |

`R-QUARANTINE`（fail-closed 的落点，非本轮实现）：把 `anomalous` 的 WRITING 行**标记**（例如记录到诊断表或 `state` 保持不变 + 上报），**既不自动回收、也不 promote**，交由运维/reconcile 显式处置。理由是：这类行的“到底有没有效”不可判定，任何自动化默认都是猜；猜错一边丢数据、猜错另一边永久泄漏。

## 5. 测试设计

### 5.1 分类

| 类型 | 用例 | 手段 |
|---|---|---|
| **纯 SQL** | T1–T3、T4–T6、T7–T8、T9（SQL 层）、T14 | 直接用 `DatabaseSync(':memory:')` 建最小表，跑 §3 表达式 |
| **应用层单元** | T4/T5/T6/T7/T8 的构造侧（`usable/elapsed` 辅助函数）、T13 | 单测纯函数与夹具构造，断言异常值被判 `anomalous` |
| **并发集成** | T10–T12、T13（跨连接） | 两条独立连接 + 真实 SQLite WAL + 真实 `blob_objects` 表；用屏障控制先后，不用 sleep |

### 5.2 用例与断言

| 用例 | 时间状态 | 预期 |
|---|---|---|
| T1 | 创建后 9 分钟（`elapsed=540`） | `valid`；commit 可成功 |
| T2 | 创建后 11 分钟（`elapsed=660`） | `expired`；commit `changes===0` |
| T3 | **恰好** `elapsed=600` | `expired`（边界含等号）；断言 `>` 版本为 `valid` 是**错误实现**，必须红 |
| T4 | `...T10:00:00Z` | `usable`；epoch 解析非 NULL |
| T5 | `... 10:00:00`（空格） | `anomalous`（不合 GLOB）；同时断言 epoch 语义与 T4 一致（证明“收严”不是靠解析失败） |
| T6 | `+08:00` | `anomalous`；不得被当作有效 |
| T7 | 无时区标记本地时间 | `anomalous`；断言**未**被静默转成 UTC |
| T8 | `NULL` / 乱码 | `anomalous`；`usable=0`；commit 与 sweep 两侧都不匹配 |
| T9 | 过期 Reservation + 完好 WrittenProof | commit `changes===0`；对象仍 `WRITING` |
| T10 | 有效 Reservation 被 Sweeper 扫 | 候选为空；行状态、文件、引用全不变 |
| T11 | 候选查询后 token/`reserve_at` 变化 | 二次检查失败 → 放弃；断言未发生任何写 |
| T12 | Sweeper 与 commit 并发 | 恰一方成功；对象终态与胜者一致；败者 `lostOwnership` |
| T13 | 旧 token 迟到提交（新 token 已接管） | `changes===0`；新 Reservation 与 gen+1 不受影响 |
| T14 | 时钟回拨（`elapsed<0`）、前跳（暴涨） | 回拨→`anomalous` 隔离；前跳→`expired`；两者都不得 ACTIVE |

关键反断言（防止“看起来绿”）：T3 必须**同时**包含一个故意用 `>` 的实现并证明它会红；T5/T6/T7 必须证明 `anomalous` 是由 GLOB 判出来的，而不是因为 `strftime` 解析失败（用 §0 探测已证实空格/偏移都能解析，故只有 GLOB 能拒）。

## 6. 兼容性与迁移影响

### 6.1 对 Migration 006 的要求

1. `reserve_at TEXT`，带 §1.1 的 `CHECK(... GLOB ...)`；不得给默认值（创建时必须显式写入）。
2. 状态约束：`CHECK (state <> 'WRITING' OR reserve_at IS NOT NULL)` —— 保证 WRITING 行永远可判定；非 WRITING 行按 v2.2.5 §7 一律置 NULL。
3. 建议索引：`CREATE INDEX idx_blob_writing_reserve ON blob_objects(reserve_at) WHERE state='WRITING'`（供 Sweeper 候选筛选；因 `strftime()` 非索引友好，索引只用于把候选收窄到 `state='WRITING'`）。
4. 006 的 Down 仍按 v2.2.5 §6.3 拒绝路径处理；本项不新增回滚分支。

### 6.2 旧数据与旧 Writer

- `reserve_at` 是 006 **新增**列，005 库中不存在 → 迁移后所有既有行 `reserve_at IS NULL`。这些行都非 `WRITING`（v2.2.5 §6 的历史数据只有 `ACTIVE/DELETING/DELETED`），故不触发 §6.1 的状态约束，也无需回填。
- 若 006 应用后仍有旧 Writer 在跑：它写的是旧的 `writeAtomic` 协议，根本不写 `reserve_at`；一旦它与新协议并存就会违反 §1.1 的写入方约束。**必须停旧 Writer**（v2.2.5 §1 已要求，本轮重申）。这是一次**停机切换**，不是在线迁移。
- 旧数据里若有 `claimed_at` 使用空格格式，按 §2.2 第 10 行的 epoch 比较仍语义正确；不要求立即回填，但后续统一写入格式时应一并改。

### 6.3 平台与版本

- 依赖 `strftime('%s', ...)`、`GLOB`、`CHECK`、部分索引、`julianday` 的**对照**——这些在 SQLite 3.51.3 全部可用（本机实测）。`strftime('%s')` 与 `GLOB` 是长期稳定特性，不引入新依赖。
- 时区：全部走 `datetime('now')`/`strftime(...,'now')`，其语义是 **UTC**，与宿主机时区无关（本机 Asia/Shanghai 环境下探测值与 UTC 一致）。测试不得依赖本地时区。
- 无跨平台差异：仅文本与整数运算，不碰文件系统时间戳（不依赖 `stat.mtime` 精度）。

## 7. 自检

| 项 | 要求 | 章节 | 结论 |
|---|---|---|---|
| 61-01 | 字段类型/时区/格式/精度/写/比/异常 | §1.1、§1.3 | ✅ |
| 61-01 | 不用裸文本比较；说明选型依据 | §0、§1.2 | ✅（选 `strftime('%s')`，给出对 `julianday` 的取舍理由） |
| 61-02 | 逐项统一全部 Lease 路径 | §2.2 十行矩阵 | ✅ |
| 61-02 | 同一基准/精度/时长；禁止双常量 | §2.1 | ✅ |
| 61-02 | 候选与事务内不冲突 | §2.2 #5/#6、§4 #10/#11 | ✅ |
| 61-03 | 边界含等号；符号统一 | §3 | ✅（过期 `<=`，有效 `>`） |
| 61-03 | 过期不得凭旧 Proof 提交 | §3 三重复合条件 | ✅ |
| 61-04 | 12 类异常/并发 | §4 | ✅ |
| 61-04 | fail-closed 明确落点 | §4 `R-QUARANTINE` | ✅（不自动回收、不 promote） |
| 测试 | T1–T14 + 分类 + 反断言 | §5 | ✅ |
| 边界 | 不改源码/迁移/构建/基线 | 见下 | ✅ |

### 新发现的架构风险（不自行扩大范围，仅登记）

1. **既有写入格式并存**：005 默认 ISO 与 `blob-lifecycle.ts` 显式 `datetime('now')` 空格并存（§2.3，附行号证据）。当前自洽、不改即不出错，但它是与本轮同类的隐患，需在 006 或后续统一，请评审确认归属与优先级。
2. **`R-QUARANTINE` 尚无载体**：设计上要求把 `anomalous` 的 WRITING 行“标记并上报”，但 006 的 schema 未定义诊断表/列。需要评审决定是在 006 增列（增加迁移面）还是落盘到运维日志。

### 未执行

- 未运行任何 HeTu 源码测试、未修改 `src/**`、未创建/修改 Migration 006、未改 `package.json`/`tsconfig`、未触 P0-B2 与 R3 基线、未合并 main。
- 双平台并发集成测试（T10–T12）属实施后的门禁，本轮只有设计。
