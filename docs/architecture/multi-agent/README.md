# 河图多 Agent 协作架构文档

> 本目录是 M5 多 Agent 任务协调与协作机制的当前设计入口。当前属于设计收敛稿，不代表实现已经完成，也不构成代码修改授权。

## 当前产品决策

| 决策 | 当前结论 | 状态 |
|---|---|---|
| D-01：河图与宿主的职责 | 河图负责任务协作规划、调度管理和记忆治理；宿主负责 Agent 实际启动与运行，通过 Adapter 衔接 | 用户已确认 |
| D-02：M5 是否纳入首版 | 完整 M5 是首版发布必需范围；首版门槛为 M1-C + M2 + M3 + M4 + M5 及既有前置阶段 | 用户已确认 |
| D-03：默认执行方式 | 项目接续优先、顺序执行默认、多 Agent 并行作为受控特殊模式 | 用户已确认 |
| D-04：独立方案选举 | 统一多维评分、硬性门槛、两两偏好/Schulze；长期项目记忆只保留胜出方案 | 用户已确认方向 |
| D-05：项目记忆可携带 | 干净项目导出与完整记忆导出并存；跨设备文件差异更新、记忆事件增量合并 | 用户已确认方向 |
| D-06：异构 Agent 异常恢复 | 请求/执行/协调分层；默认参数可由 GUI 配置；未知状态授权隔离接管 | 用户已确认方向与默认参数 |

## 设计文件

| 文件 | 内容 | 状态 |
|---|---|---|
| [DESIGN-BASELINE.md](DESIGN-BASELINE.md) | 产品目标、四种执行模式、调度、评价、记忆治理、Token 成本控制 | 设计总基线，持续审查 |
| [TASK-HANDOFF-CONTRACT.md](TASK-HANDOFF-CONTRACT.md) | Project/Task/Request/Assignment/Execution 身份、项目接续、交接与受控并行 | 第一项契约 |
| [SOLUTION-ELECTION-CONTRACT.md](SOLUTION-ELECTION-CONTRACT.md) | 多 Agent 独立候选的资格筛选、评分、两两选举、胜出验证与落选内容清理 | 首版设计稿 |
| [PORTABLE-PROJECT-MEMORY-CONTRACT.md](PORTABLE-PROJECT-MEMORY-CONTRACT.md) | 干净/完整导出、项目身份、防冲突、A→B→A 增量合并、脱手设备 | 首版设计稿 |
| [EXECUTION-RECOVERY-CONTRACT.md](EXECUTION-RECOVERY-CONTRACT.md) | Task Revision、Lane/Fence、状态机、API 超时、异构 Agent 恢复、GUI 参数 | 首版设计稿 |
| [TASK-EVENTS-OUTBOX-CONTRACT.md](TASK-EVENTS-OUTBOX-CONTRACT.md) | Task Event Journal、Host Command Outbox、Host Event Inbox、M3 边界、原子性/幂等/重放 | 首版设计稿，待跨模块审查 |
| [ACCEPTANCE-TESTS.md](ACCEPTANCE-TESTS.md) | 任务接续、选举、便携记忆、异常恢复、权限和 Token 等验收场景 | 验收清单，待执行 |
| [COMPATIBILITY-REVIEW.md](COMPATIBILITY-REVIEW.md) | M1-C 至 M5 现有代码与职责边界的兼容性核对 | 初审，待新契约复核 |
| [RELEASE-SCOPE.md](RELEASE-SCOPE.md) | 首版发布门槛和 M5 内部实施优先级 | 范围建议稿 |
| [TASK-AUTHORIZATION-CONTRACT.md](TASK-AUTHORIZATION-CONTRACT.md) | M5 主体身份、任务动作授权、审批门禁与 Host Adapter 最小权限 | 首版安全建议稿，待独立审查 |
| [DATA-DELETION-PROPAGATION-CONTRACT.md](DATA-DELETION-PROPAGATION-CONTRACT.md) | M2 Forget/Purge、派生数据清理、Blob 安全、跨设备墓碑与防复活 | M2/M3/M4/M5 跨模块建议稿，待独立审查 |
| [HOST-ADAPTER-SCHEDULER-CONTRACT.md](HOST-ADAPTER-SCHEDULER-CONTRACT.md) | 宿主注册/能力验证、命令协议、状态回传与确定性调度验证 | 首版架构建议稿，待独立审查 |
| [DECISIONS.md](DECISIONS.md) | 用户确认的产品决策记录 | 持续维护 |

## 当前设计范围

- M5 必须进入首版发布范围，但具体 Schema、API、事件契约和实现顺序须经过七项 M5 核心契约及 M2/M3/M4/M5 删除联动契约审查。
- 已形成：七项 M5 核心契约，以及一项 M2/M3/M4/M5 跨模块内容删除与防复活契约。
- 后续仍需完成：Token/费用统计、统一全局兼容性审查及最终实施规格。
- 后续全仓 Markdown 清理与 README/项目描述重写，仍应在七项 M5 核心契约、M2 删除联动契约及剩余跨模块审查完成后统一执行。
- 在整体架构审查通过并获得明确实施授权之前，不得据此修改生产代码、数据库迁移或 M1-C 冻结设计。
- 本目录文档优先于旧文档中与 D-01 至 D-06 冲突的产品范围表述；旧实现审计、R4 验证和历史决策证据仍应保留。
