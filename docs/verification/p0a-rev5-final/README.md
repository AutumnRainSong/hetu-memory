# P0-A v2.4.0 rev6 正式 DDL 验证

独立验证材料，复现 `docs/R4-P0A-DESIGN-v2.4.0.md` §6.1 的正式 DDL 与全文 SQL。

## 运行

```bash
node docs/verification/p0a-rev5-final/verify-ddl.mjs
```

要求：Node ≥ 22（内置 `node:sqlite`），SQLite ≥ 3.38（`unixepoch()`）。本机实测：Node 24.15.0 / SQLite 3.51.3 / Windows。

## 文档与脚本同源

- `schema.sql` 与正文 `Migration 006 blob_objects / blob_refs / blob_cleanup_tasks 正式 DDL` 逐字一致。
- `verify-ddl.mjs` 复现正文第五节正式 DDL，并按正文 SQL 逐条执行；未改动正式版。
- `run-output.txt` 为 `node verify-ddl.mjs` 的原始输出（`23 OK / 0 FAIL`）。

## 覆盖矩阵

| 编号 | 验证 | 结果 |
|---|---|---|
| V01 | Reservation DDL（合法通过 / 非法 CHECK 拒绝） | OK（含 WRITING 无 token / ACTIVE 带 token / gen 负数 拒绝）|
| V02 | Takeover 清旧 token+reserve_at、建新 gen、每步 changes===1 | OK |
| V03 | 接管后旧 Writer Commit 影响行 = 0（未能提交）| OK |
| V04 | registerBlobRef 外层事务内执行（不嵌套 BEGIN；嵌套被拒）| OK |
| V05 | Migration 字段回填（类型/默认/约束，见 schema.sql）| OK（schema 建表即证）|
| V06 | sqlite_sequence：空表/非空表/其它 AUTOINCREMENT 表 | OK（新插 seq>历史，其它表不变）|
| V07 | claimed_at 异常 claimed→failed；pending/done 保留 | OK |
| V08 | Cleanup 原子认领 + RETURNING 全身份；竞争者仅一个拿 | OK |
| V09 | Cleanup 当前代对象 DELETED（fencing）；旧代不入新对象 | OK（见正文 §4.2 superseded）|
| V10 | Scanner kind 冲突 fail-closed（非静默幂等）| OK |
| V11 | Migration 中途失败 rollback（应用层事务标记）| OK |
| V12 | Down Migration 阻断（WRITING/gen>0）| OK |

## 边界与 UNVERIFIED

- **Linux / 断电 / OS 崩溃 / 叶子 symlink 安全句柄（Linux/Windows 实盘）**：UNVERIFIED —— 实施门禁验证。
- 所有实验用独立 `:memory:` 临时库；**结果是独立 SQLite 探针，不是 HeTu 源码测试**。