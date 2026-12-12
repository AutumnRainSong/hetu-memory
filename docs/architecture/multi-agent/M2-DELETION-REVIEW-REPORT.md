# 河图 HeTu：M2 数据删除整改审查报告 v1.0

> 依据独立架构红队审查《M2-DATA-DELETION-INDEPENDENT-REVIEW》（4 P0 + 5 P1，C-22..C-27）与 `M2-DATA-DELETION-FIX-BASELINE.md`。
> 状态：设计修订结论 + 已确认决策；不实施代码、不合并 PR。

## 1. 基线核实
- 当前远端 main = `d1f0d6a`（任务书 base 一致）。
- 审查时 PR #7 源分支 = `docs/m5-coordination-and-handoff-baseline` @ `972217e`（文档 only，无 src/tests/migration）。
- 独立审查结论 = PASS WITH REQUIRED CHANGES，C-22..C-27 独立确认。
- 最新实现基线 = `r4/employee1-continuation`（M1-C，`blob_cleanup_tasks` 新一代清理机制）。

## 2. 关键分支差异（防止重复改已改代码）
独立审查的 4 P0 针对 R3 基线 `d319fed`；最新 M1-C 分支已闭环 P0-A/C/D 及 P0-B 核心。详见 `M2-DATA-DELETION-FIX-BASELINE.md` §0。**本节是本次审查最重要的纠正结论**：不得把 R3 旧缺陷重新认定为 M1-C 现状。

## 3. 结论映射
| 项 | 结论 | 位置 |
|---|---|---|
| P0-A 两阶段 | 已闭环（M1-C）；推广到 M3/M4/M5/Host | baseline §2.1 |
| P0-B 重试状态机 | 核心已闭环；补 retry_wait/dead_letter | baseline §2.1 |
| P0-C 错误分类 | 已闭环（M1-C） | baseline §2.2 |
| P0-D 共享并发 | 已闭环（M1-C）；D-08 项目隔离待实现 | baseline §2.3 |
| P1-A Forget 入口 | 需补 forget SPI + TOMBSTONE | baseline §3.1 |
| P1-B 隐私审计 | reason 枚举 + HMAC 指纹 | baseline §3.2 |
| P1-C 防复活 | MARKER_CONFLICT 接入所有写入口 | baseline §3.3 |
| P1-D 离线派生合并 | 删除事件优先 + 幂等 + 冲突隔离 | baseline §3.4 |
| P1-E Minimize/Revive 恢复 | 归档永保留 + staging 隔离 | baseline §3.5 |

## 4. 已确认决策（DECISIONS.md）

- D-07 Minimize 归档默认永久保留，不自动删除。
- D-08 禁止跨项目物理共享主区和归档 Blob，包括同一 Owner 下的不同项目。同项目仅在引用登记、并发回收和恢复保护验证通过后允许去重。
- D-09 只报告已验证的删除结果。按设备、备份、Host 和第三方服务分别展示状态，离线或无法核实的副本标为 UNCONFIRMED，不得以本机完成推断全局完成。
- D-10 Agent 只能申请 SOURCE_AND_DESCENDANTS 删除。须展示项目、来源与派生影响范围，由具备该项目管理权限的用户明确批准。执行前复核权限和批准范围，未批准、权限失效或范围变化时拒绝执行。

## 5. 编码前置完成度
- 设计冻结 10 条验收条件见 baseline §8。
- 本轮只完成设计修订 + 实施拆解；编码实施与 M3 Source Event 协议落地另行签发。

## 6. 未解决 / 依赖
- M3 Source Event 身份协议未建立前，SOURCE_AND_DESCENDANTS 不能宣称完整可用。
- Host Adapter 真实删除回执依赖 M5 宿主接入。
- 离线备份/第三方模型服务为客观不可控边界，仅能如实报告 UNCONFIRMED。