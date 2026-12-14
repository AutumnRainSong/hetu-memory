# 河图 HeTu Memory

**换会话、换 Agent，项目也能接着做。**

河图是一个本地优先、面向多种 Agent 框架的项目记忆与任务协调系统。它把项目事实、决策、任务进度和原始证据关联起来，让获授权的 Agent 共享工作进展，同时保留各自的私人经验与判断。

> **开发测试版可下载，首版正在验收。** 首版须完成 M1-C 至 M5 的全部验收，包括完整的多 Agent 协作和至少一个真实宿主的端到端接入。
>
> [开发分支](https://github.com/AutumnRainSong/hetu-memory/tree/feat/m1c-m5-integration) · [集成验证记录](https://github.com/AutumnRainSong/hetu-memory/blob/93466fa2a1364b66e2dec6f5cedcaf6cd6a5e06f/docs/development/INTEGRATION-STATUS.md) · [首版范围](https://github.com/AutumnRainSong/hetu-memory/blob/93466fa2a1364b66e2dec6f5cedcaf6cd6a5e06f/docs/architecture/multi-agent/RELEASE-SCOPE.md) · [验收场景](https://github.com/AutumnRainSong/hetu-memory/blob/93466fa2a1364b66e2dec6f5cedcaf6cd6a5e06f/docs/architecture/multi-agent/ACCEPTANCE-TESTS.md)

## 下载与上手

上轮体验版为 `e6313df`。本轮[优化分支](https://github.com/AutumnRainSong/hetu-memory/tree/a42238c74c5855c0e91cc37b8a0b3d520757bfa2)正在进行专项验证，全项目统一验收版本待定。仓库公开，下载 ZIP 无需安装 Git。

1. [下载固定提交 ZIP](https://github.com/AutumnRainSong/hetu-memory/archive/e6313df9a7735378c1b586c8f72c48ccdfea5dc9.zip)，解压整个压缩包。
2. 安装 Node.js 22.24 或 24.24，在包含 `package.json` 的目录打开终端。Windows 执行 `npm.cmd ci` 和 `npm.cmd run demo`，Linux 执行 `npm ci` 和 `npm run demo`。首次安装依赖需要连接 npm 源。
3. 打开终端打印的完整本机网址。初始看板有 6 个任务。在项目记忆中搜索“跨会话”，选择一条记忆创建任务。按 **Ctrl+C** 结束演示。

- 下载、演示和常见问题见[测试版 README](https://github.com/AutumnRainSong/hetu-memory/blob/e6313df9a7735378c1b586c8f72c48ccdfea5dc9/README.md)。
- MCP 客户端配置和设备移交见[本地使用说明](https://github.com/AutumnRainSong/hetu-memory/blob/e6313df9a7735378c1b586c8f72c48ccdfea5dc9/LOCAL-GUIDE.md)。
- 测试步骤、通过条件和回传模板见[测试伙伴任务书](https://github.com/AutumnRainSong/hetu-memory/blob/e6313df9a7735378c1b586c8f72c48ccdfea5dc9/PARTNER-QA.md)。

## 框架设计

### 河图与宿主如何协作

```mermaid
flowchart TD
    User["用户、Agent 与本地看板"]
    Entry["访问入口 · MCP stdio / 本地看板"]
    Auth["权限检查 · 签名授权、项目成员与可见性"]
    subgraph Hetu["河图核心"]
        direction TB
        Memory["M1-C 至 M4 · 记忆读写、治理、摘要、检索与决策"]
        Tasks["M5 · 计划、依赖、选优、检查点与接管"]
    end
    Adapter["宿主适配器 · 任务请求与状态回执"]
    Host["宿主框架 · 启动并运行 Agent"]
    User --> Entry --> Auth
    Auth --> Memory
    Auth --> Tasks
    Tasks -->|"召回上下文、引用已验收成果"| Memory
    Tasks <-->|"授权命令与执行状态"| Adapter
    Adapter <-->|"请求与回执"| Host
```

M3 会话摘要使用记忆事件流，M5 任务状态和宿主回执使用独立日志。MCP 记忆工具和本地看板可按下载说明试用。真实宿主的自动调度与接管仍在专项验收中。

### 共享、私有和移交的数据边界

```mermaid
flowchart TD
    Accepted["获授权的写入与已验收成果"]
    Shared["项目共享记忆 · SQLite、正文与归档附件"]
    Search["检索与交接 · 摘要、索引、来源证据"]
    Portable["离线加密移交 · 全量包或增量包"]
    Private["Agent 私有记忆 · 本地独立保存"]
    Accepted --> Shared
    Shared -->|"按权限召回"| Search
    Shared -->|"经管理员确认移交"| Portable
    Private -.->|"引用可见项目记忆"| Shared
```

虚线表示私有笔记可引用获准访问的项目记忆。离线包的导出范围包括项目记忆和任务历史，私有记忆与授权凭据留在原设备。删除受记忆生命周期规则约束。导入旧副本时，可配置可信删除记录以拒绝过期包。

## 项目设计与协作方式

[查看当前优化进度与待验收项](#开发进度)

## 一次交接应该是什么样的

假设 Agent A 修复了一处缺陷，已通过本地测试，但还没验证 Windows 兼容性。你关掉会话，第二天改用 Agent B。按照河图的设计，B 接手时应该能直接回答三个问题。

1. **上次做到了哪里？** 先读项目摘要，看到已确认的决定、当前检查点和未完成的验证。
2. **为什么这样改？** 按需展开相关提交、测试结果和讨论记录，区分已确认的事实与个人推测。
3. **现在由谁继续？** 如果原任务尚未完成，B 从检查点接管。A 迟到的结果不能覆盖 B 的进度。如果原任务已经验收，B 领取下一项就绪任务。

日常默认由一个 Agent 顺序推进。接手时先读取必要信息，遇到疑问再追溯原文，减少重复传入整段聊天记录的开销。

## 记忆如何共享

| 记忆空间 | 保存什么 | 谁能使用 |
|---|---|---|
| 项目共享记忆 | 已确认的事实、决策、任务状态、交接记录和证据 | 满足项目成员、可见范围和敏感级别要求的参与者 |
| Agent 私有记忆 | 角色偏好、个人经验、对共享事实的注解和不同判断 | 所属 Agent，默认不随项目共享或导出 |

按首版设计，公共写入记录执行者、开始与结束事件及来源。修改产生新版本，摘要保留来源引用。个人建议经提案、讨论和裁决后才能成为正式决定。项目共识更新时，Agent 可以保留自己的不同判断。

## 多个 Agent 怎样协作

河图负责记忆治理、任务规划、分配和交接。宿主框架负责启动 Agent、运行模型和管理进程。双方通过受信任的适配器交换请求与回执，只有宿主确认后，河图才能报告动作已执行。

首版设计支持四种模式。在权限和可用性允许的范围内，优先采用用户本次指定的方式，其次采用项目或全局配置，最后参考内置小模型的建议。

| 模式 | 适用场景 | 如何收尾 |
|---|---|---|
| 单 Agent | 日常开发、跨会话接续 | 提交成果或留下检查点 |
| 独立并行 | 同一问题需要多个候选方案 | 独立提交、全员自评与互评、选优并验收 |
| 分工协作 | 多个子任务可以同时进行 | 负责人按依赖关系汇总成果并整体验收 |
| 混合执行 | 先比较路线，再分工落地 | 先选定可行方案，再拆分实施 |

独立选优先检查硬性条件，再按加权均分筛选最多三个候选，通过两两比较排序。复核有轮次和时间限制。没有合格方案时允许无赢家。**只有通过验收的胜出方案正文、必要证据和最小审计记录进入长期项目记忆。**

## 数据由用户掌控

- **精简与恢复**（Minimize / Revive）将原文移入受控归档，默认永久保留，不自动删除。获授权后可以恢复。
- **遗忘与取消遗忘**（Forget / Unforget）隐藏记忆并阻止继续使用，经独立授权可恢复到遗忘前的状态。
- **彻底清除**（Purge）要求有管理权限的用户明确批准影响范围。涉及多条来源的摘要先整体失效，再用剩余合法来源重建。无法核实的外部副本标为未确认。
- **跨设备移交**计划支持导出不含记忆的干净项目，或携带正式项目记忆、任务历史与证据的完整项目。完整项目包排除 Agent 私有记忆和凭据。

## 开发进度

下表记录[首版优化分支 a42238c](https://github.com/AutumnRainSong/hetu-memory/tree/a42238c74c5855c0e91cc37b8a0b3d520757bfa2)的能力范围。统一验收前，示例命中率、模拟宿主回执和进程中断结果仅用于定位问题。

| 阶段 | 当前能力 | 待验证或补齐 |
| --- | --- | --- |
| M1-C 写入与召回 | MCP 签名授权、成员复核、原子写入、BM25、存量库副本迁移演练 | 实际宿主授权、历史库与附件一致性、Windows 新增路径及真实断电恢复 |
| M2 记忆治理 | 版本与删除治理、加密删除记录、受管导入检查、副本清单和签名回执核验 | 各设备接收最新删除记录、外部系统实际处置及未确认副本跟踪 |
| M3 会话摘要 | 连续事件批处理、可追溯摘录、按项目告警、来源删除后重建 | 独立摘要质量评测、同库长时间运行与告警响应 |
| M4 检索与决策 | 本地向量、HNSW、RRF、提案裁决、洛书选定文本和内部关系恢复与合并 | 洛书多版本链、归档和派生关系的完整交换，独立语义盲测及规模化性能 |
| M5 任务接续与协作 | 检查点、调度建议、限并发派发、选举与验收、任务看板、私有笔记、离线移交 | 实际宿主调度和接管、复杂分叉冲突处理及跨设备验收 |

[查看优化分支专项操作说明](https://github.com/AutumnRainSong/hetu-memory/blob/a42238c74c5855c0e91cc37b8a0b3d520757bfa2/LOCAL-GUIDE.md#首版优化分支专项操作)

## 设计与开发文档

- [架构总览与设计基线](https://github.com/AutumnRainSong/hetu-memory/blob/93466fa2a1364b66e2dec6f5cedcaf6cd6a5e06f/docs/architecture/multi-agent/DESIGN-BASELINE.md) · [已确认的产品决策](https://github.com/AutumnRainSong/hetu-memory/blob/93466fa2a1364b66e2dec6f5cedcaf6cd6a5e06f/docs/architecture/multi-agent/DECISIONS.md)
- [任务交接](https://github.com/AutumnRainSong/hetu-memory/blob/93466fa2a1364b66e2dec6f5cedcaf6cd6a5e06f/docs/architecture/multi-agent/TASK-HANDOFF-CONTRACT.md) · [宿主与调度](https://github.com/AutumnRainSong/hetu-memory/blob/93466fa2a1364b66e2dec6f5cedcaf6cd6a5e06f/docs/architecture/multi-agent/HOST-ADAPTER-SCHEDULER-CONTRACT.md) · [方案选举](https://github.com/AutumnRainSong/hetu-memory/blob/93466fa2a1364b66e2dec6f5cedcaf6cd6a5e06f/docs/architecture/multi-agent/SOLUTION-ELECTION-CONTRACT.md)
- [删除传播](https://github.com/AutumnRainSong/hetu-memory/blob/93466fa2a1364b66e2dec6f5cedcaf6cd6a5e06f/docs/architecture/multi-agent/DATA-DELETION-PROPAGATION-CONTRACT.md) · [项目记忆迁移](https://github.com/AutumnRainSong/hetu-memory/blob/93466fa2a1364b66e2dec6f5cedcaf6cd6a5e06f/docs/architecture/multi-agent/PORTABLE-PROJECT-MEMORY-CONTRACT.md) · [洛书记忆交换格式](https://github.com/AutumnRainSong/hetu-memory/blob/93466fa2a1364b66e2dec6f5cedcaf6cd6a5e06f/hetu-luoshu-format.md)

## 十条设计纪律（实现时必须遵守）

1. 节点不可变：修改 = 新增 revision，不覆盖
2. sensitivity 是访问控制（检索前硬过滤），不是排序因子
3. 已遗忘的记忆不能经邻居边、备份或导入复活
4. 授权映射到意图，不映射到工具
5. 摘要不冒充独立事实来源
6. 系统永不静默改写已确认事实
7. 后台任务三层分离：数据完整性 ⟂ 记忆处理 ⟂ 记忆智能
8. 并发不变量在存储层（CAS、条件写），不在应用层队列
9. 数据正确性不依赖智能反思
10. 导入不改变数据的真实含义（Restore ≠ Merge）
