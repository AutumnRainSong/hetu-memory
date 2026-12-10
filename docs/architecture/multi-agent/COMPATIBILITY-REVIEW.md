# 河图 HeTu：M5 与现有里程碑兼容性初审 v1.0

> 审查性质：基于仓库文档与代码快照的设计兼容性初审，不是代码安全审计，也不代表 M5 已实现。
> 核对基线：设计分支快照 `39ef45521d27f177cd897cc90877a4132a7c4280`；`main` 快照 `d1f0d6ae8ce2284e3052f3522ba332edc9d8deb8`。M1-C v3.2.3 文档在该设计分支，属设计稿，不等于已经合并或实现。
> 当前用户决策：D-01 河图负责任务协作规划与管理，宿主负责实际 Agent Runtime；D-02 完整 M5 必须纳入首版发布范围；D-03 项目接续优先、顺序执行默认、并行是受控特殊模式。

## 1. 总体结论

**结论：M5 与现有 HeTu 记忆架构方向兼容，但不是现有功能的简单扩展。它需要作为新的任务协调领域建设，并通过稳定接口复用 M1-C/M2/M3/M4 的能力。**

现有代码提供了可复用的记忆存储、权限上下文、节点/修订、Blob 生命周期和维护面隔离基础；但在本次核对的代码快照中，没有发现完整的 Task、Execution、Subtask、Agent Capability Registry、Host Adapter、Scheduler Model Provider 或 Token Cost Meter。

这意味着：

1. M5 必须纳入首版，并且应交付真实可用的协作闭环；日常优先交付项目接续和未完成任务交接，并行是受控特殊能力；
2. M5 不应把任务对象伪装成 Memory Node，也不应把 Task 状态复用为 Proposal 或记忆生命周期状态；
3. M5 不应将任务编排代码塞进 StorageProvider 或 M3 Digest Worker；
4. M5 必须补齐跨模块身份、权限、事件、删除与 Token 质量计量契约；
5. 在这些契约完成前，不应启动 M5 数据库迁移或业务代码实现。

## 2. 已确认的代码/文档事实

| 编号 | 核对事实 | 来源 | 对 M5 的含义 |
|---|---|---|---|
| F-01 | `StorageProvider` 公开业务面提供 `get/put/query/graphTraverse/vectorSearch`，并强制传入 `AuthContext` | `src/storage/spi.ts` | M5 不能把 Task API 直接混入记忆 Storage SPI；应建立独立 Coordination/Task Service 契约 |
| F-02 | `AuthContext` 包含 `ownerId/agentId/projectIds/canReadGlobal/maxSensitivity/capabilities`；当前写能力主要是 memory 命名空间 | `src/auth/context.ts` | 现有身份和项目成员资格可复用为授权输入，但任务创建、分配、派发、裁决等能力需要单独定义权限动作，不能默认等价于 `memory:write` |
| F-03 | 存储层的节点和边是记忆领域对象；Edge 类型为 cooccur/annotation/link/supersedes | `src/storage/types.ts` | 不建议把任务依赖、Execution 归属、Subtask 关系硬塞进 Memory Edge；应在任务领域维护明确关系，再以稳定 ID 关联记忆贡献 |
| F-04 | Outbox 当前 `kind` 为 `digest/index/gc`，插入路径还会校验实体属于本次记忆写入范围 | `src/storage/types.ts`、`src/storage/sqlite-provider.ts` | 不能直接把现有 Outbox 当作通用 Task Queue；应定义任务事件契约，并评估复用底层幂等投递原语或采用独立 Task Event/Outbox |
| F-05 | `createStorage()` 将业务 `service` 与 `maintenance` 运行时隔离；维护 API 不对普通业务暴露 | `src/storage/factory.ts`、`src/storage/maintenance.ts` | M5 需保持类似的边界纪律；任务协调服务不能持有或暴露裸 SQLite/Blob 维护能力 |
| F-06 | `graphTraverse` 和 `vectorSearch` 当前为 `UNIMPLEMENTED` stub，代码注释将其归入 M4 | `src/storage/sqlite-provider.ts`、M1-C 设计文档 | M5 的记忆检索能力依赖 M4 最终交付；M5 开发期可以定义接口，但发布前必须验证真实检索链路可用 |
| F-07 | M1-C v3.2.3 定义 Remember/Persist/Recall、权限执行链、MCP 接入，并明确不含 M2 supersede 与 M4 向量能力 | `docs/development/M1-C-IMPLEMENTATION-PLAN.md` | M5 不得把任务状态或任务调度混入 M1-C PersistPort；M1-C 先提供可信持久化/鉴权基础 |
| F-08 | 第一版计划定义 M2 为记忆生命周期、M3 为 RAW/Outbox/Digest/背压、M4 为洛书/Proposal/讨论裁决/Embedding/HNSW | `docs/development/第一版研发计划.md` | M5 必须分别调用这些领域能力，不能重复实现其核心状态机或工作队列语义 |
| F-09 | 主规格已区分 `owner_id` 工作空间边界、`agent_id` 人格归属、`provenance.agent_id` 贡献来源、`project_id` 项目边界 | `docs/agent-memory-module-design.md`、`src/auth/context.ts` | M5 的 Task/Execution 必须在这些安全边界内，并额外区分 Agent 安装实例和一次执行实例 |
| F-10 | README 当前把 Agent 启动与运行归给 DSH/Claude Code 等宿主框架 | `README.md` | D-01 是有意扩展河图的协作规划职责，但不等于接管宿主 Runtime；必须有真实 Adapter 作为桥梁 |

## 3. 兼容性风险与处理建议

### C-01：M5 与当前产品边界文档存在范围差异

- **事实**：现有 README/主规格强调记忆协同，不负责 Agent 调度与运行；用户现在已确认完整 M5 纳入首版，并由河图负责任务协作规划与调度管理。
- **风险**：如果只更新 M5 新文档、不修正权威文档中明确冲突的产品边界，研发人员会误以为 M5 仍在 P2，或误以为河图完全不负责任务调度管理。
- **已完成的最小同步**：本 PR 已更新 README 的产品边界与 M5 入口、主规格 ADR/路线图、第一版研发计划的 M5 首版门槛；M5 详细契约仍在设计收敛中。
- **剩余工作**：六项跨模块契约完成后，再统一清理重复/过期 Markdown、更新模块依赖图、组织职责、README 全量项目介绍与研发路线；历史审计/验证证据保留。
- **状态**：产品范围冲突已部分消除；模块级契约与全仓文档整洁度待后续完成。

### C-02：Task/Execution 不能复用 Memory Node 状态机

- **事实**：记忆节点有 `CURRENT/SUPERSEDED` 与 `FULL/MINIMIZED/STUB/TOMBSTONE` 等语义；M2 管理记忆的替代、精简、遗忘与物理清除。
- **风险**：若把 Task 当作 Memory Node，任务的 WAITING/BLOCKED/INTERRUPTED/COMPLETED 会与记忆内容状态发生语义污染；还可能导致用户删除记忆时误删任务状态或反过来留下内容残留。
- **建议**：Task、Execution、Subtask 建立独立数据模型和状态机；Contribution/Evidence/Proposal/Decision 通过稳定 ID 关联。对任务描述和执行日志中的敏感内容另定内容归档/删除映射。
- **状态**：M5 数据建模阻断项。

### C-03：身份模型需要区分 Agent、安装实例和一次执行

- **事实**：现有 `AuthContext.agentId` 标识当前逻辑 Agent，但还不代表具体安装副本或一次运行。
- **风险**：同一个逻辑 Agent 可能在不同机器、工作区或 DSH 安装实例中运行；如果仅凭 `agentId` 关联运行事件，容易出现误归属、错误接续或状态覆盖。
- **建议**：M5 至少区分 `agent_id`（逻辑身份）、`agent_instance_id`/host installation（安装实例）和 `execution_id`（一次任务执行）；宿主侧再记录 `host_execution_id` 与 Adapter 请求 ID。授权主体仍以服务端验证的 Agent/项目关系为准。
- **状态**：M5 身份与事件契约阻断项。

### C-04：现有 AuthContext 不足以表达完整任务协作权限

- **事实**：现有 capabilities 以 memory 操作为核心。
- **风险**：有权写记忆不代表有权创建任务、分配其他 Agent、调整负责人、终止执行、批准普通项目决策或触发宿主执行。
- **建议**：建立独立、最小权限的任务动作授权矩阵，例如 task:create/read/assign/update/cancel/dispatch/accept 与 decision:approve；名称仅为设计示例，必须通过既有 owner/project/Agent 成员规则和用户授权校验。重大决策仍由用户确认。不能把小模型输出当作授权凭证。
- **状态**：M5 权限设计阻断项。

### C-05：M3 Outbox 不是可直接复用的通用任务队列

- **事实**：现有 Outbox 类型、实体绑定和 Worker 语义服务于记忆 Digest/Index/GC。
- **风险**：直接扩展 `kind` 或复用现有表可能把任务状态、执行派发、Session Digest、索引和 GC 混成一个状态机；也可能因实体校验规则而不支持 Task ID。
- **建议**：先画清三种对象：任务业务状态、任务执行事件/派发消息、记忆后台事件。评估独立 `task_events`/`task_outbox` 与复用通用底层可靠投递原语的组合；不让 M3 Digest Worker 负责并行判断或 Agent 选择。
- **状态**：M3/M5 接口契约阻断项。

### C-06：M4 Proposal/Decision 必须复用，但不能吞并 Task 状态

- **事实**：M4 负责记忆 Proposal、讨论/裁决和检索；M5 负责完整任务执行工作流。
- **风险**：重复实现两套提案/决策状态，或用 Proposal 队列状态表示 Task 生命周期。
- **建议**：Task 保存任务状态与执行关系；Contribution 可引用 Proposal；Decision 是经授权确认的正式结论。Task 完成不自动意味着 Proposal 已批准，Proposal 批准也不自动意味着整个 Task 已验收。
- **状态**：M4/M5 领域映射阻断项。

### C-07：M2 Forget/Purge 与 M5 历史留存必须闭环

- **事实**：M2 的 Forget/Purge 具有明确防复活要求；M5 又要求保留执行过程、评分、证据和历史。
- **风险**：Task 摘要、Adapter 日志、Token 统计、提示缓存、向量索引或备份可能残留已删除内容；相反，过度级联删除也可能破坏不含被删内容的任务状态审计。
- **建议**：区分内容正文、脱敏后的状态元数据、引用关系和操作审计。明确删除请求针对哪些对象、派生摘要如何失效、缓存如何过期/清除、外部宿主日志的删除责任；M5 不得构成复活通道。
- **状态**：首版安全发布阻断项。

### C-08：宿主 Adapter 是完整 M5 的必要交付，不可只做 Mock

- **事实**：D-01 确认宿主负责真正运行 Agent；M5 必须实际组织协作。
- **风险**：若仅保存调度计划或通过人工复制任务文本，不能证明端到端自动协作有效。
- **建议**：首版至少完成一个真实宿主 Adapter。建议优先验证 DSH：任务投递、宿主确认、状态回传、提交/失败/中断、重复请求幂等、权限校验和接续。暂停/恢复/终止仅在宿主 API 真实支持时声明支持。
- **状态**：首版发布阻断项；具体宿主 API 待核实。

### C-09：小模型调度需要可观测、可降级和可验证

- **事实**：当前 Storage SPI 不提供调度模型能力；M5 需要加入内部小模型。
- **风险**：小模型误判任务、错误分工、选中无权限 Agent、生成循环依赖，或模型不可用时阻断任务。
- **建议**：定义 `SchedulerModelProvider` 之类的可替换接口；模型输出只作为计划建议，必须经确定性校验器验证。自动调度可以关闭，用户明确指定的模式优先。小模型超时/异常/低置信度时回退手动流程。候选模型通过准确率、延迟、Token、成本和失败率基准测试选择。
- **状态**：M5 调度验收阻断项。

### C-10：Token 节省必须与质量度量一起验收

- **事实**：主规格已有 ContextAssembler/候选预算/检索和缓存目标，但当前代码快照尚未发现完整的任务级 Token/费用账本。
- **风险**：只统计压缩比例，遗漏缓存 Token、本地模型资源成本，或因为摘要压缩导致安全证据丢失。
- **建议**：建立任务/Agent/阶段级 Usage 记录；区分输入、输出、缓存读写 Token、费用（可得时）、延迟和本地资源消耗。对代表性任务做优化前后 A/B，测事实召回、风险召回和验收结果。提示缓存只降重复处理成本，不等于缩短上下文。
- **状态**：M5 发布质量门禁。

## 4. 推荐的 M5 领域边界

```text
HeTu Core
  ├─ Memory Domain (M1-C / M2 / M3 / M4)
  │    ├─ Memory Node / Revision / Blob lifecycle
  │    ├─ AuthContext / Scope / Sensitivity
  │    ├─ RAW / Outbox / Digest / Backpressure
  │    └─ Proposal / Decision / Recall / Luoshu
  │
  └─ Coordination Domain (M5)
       ├─ Task / Execution / Subtask / Dependency
       ├─ Agent Directory / Capability / Availability
       ├─ Scheduler Model Provider + Rule Validator
       ├─ Host Adapter (dispatch + execution events)
       ├─ Review / Score / Dispute / Acceptance
       ├─ Task Event Ledger / Delivery Outbox (契约待定)
       └─ Token Usage / Cost / Quality Budget

Cross-domain links: stable IDs + permission-checked service APIs
Not allowed: one shared status machine for Task, Proposal, Memory Revision, and Blob lifecycle.
```

建议 M5 先作为独立 Coordination Service/Domain 建立，不直接扩展 `StorageProvider` 成一个包含所有任务操作的巨型接口。它可以复用底层 SQLite 数据库与迁移设施，但应通过自身 Repository/Service 契约读写任务表，并使用可信授权上下文；跨域写入通过明确的应用服务协调，不允许模块私自直连彼此内部表。

## 5. 依赖图与建议实施顺序

### 5.1 逻辑依赖

- **M1-C 是基础依赖**：可信身份、项目成员关系、Recall/Persist 和统一权限执行链必须先可用。
- **M2 是内容生命周期依赖**：M5 产生并沉淀的记忆内容、摘要和证据必须遵守 Forget/Purge。
- **M3 是可靠事件能力依赖**：M5 需要可靠保存任务状态事件与派发结果，但要先确定是否复用通用投递原语，不应直接复用 Digest 业务状态机。
- **M4 是共识与检索依赖**：正式 Proposal/Decision、洛书交换和检索能力由 M4 提供，M5 只建立关联和组织流程。
- **M5 可以分阶段并行开发**：在跨域契约冻结后，Task 数据基础、Adapter、调度模型、评分/Token Meter 可按依赖拆分并行；最终必须整体集成验收。

### 5.2 推荐工程顺序

1. **跨域 ADR 冻结**：身份、数据模型、状态机、事件、权限、删除、API/Adapter、Token 计量。
2. **M5 项目连续性闭环**：Project Handoff Snapshot、Task Handoff Package、顺序任务接续、未完成任务交接、检查点、单一有效执行者、旧 Execution fencing。
3. **M5 手动任务闭环**：Task/Execution/Subtask、幂等、任务去重、手动指定模式/负责人、提交验收。
4. **宿主 Adapter**：先打通一个真实宿主的投递、确认、回传、失败和中断接续。
5. **自动调度小模型**：并行判断、Agent 推荐、拆分建议、监督和规则校验；有手动降级。
6. **评分/争议/记忆联动**：平均分、证据、有限复核、未决、Proposal/Decision 关联、项目快照。
7. **Token 成本与质量闭环**：按需检索、摘要、通信裁剪、缓存、压缩、预算、A/B 评测。
8. **M1-C/M2/M3/M4/M5 全链路毕业考**。

该顺序不要求所有 M2/M3/M4 工作结束后才开始 M5；但跨模块接口必须先稳定，且最终发布门槛必须全部通过。

## 6. 首版 M5 关键验收门禁

1. 项目接续：Agent 完成 Task A 后，其他 Agent 可依据项目快照接手已就绪的 Task B；未完成 Task 的交接保持 Task ID 不变并创建新的 Execution。
2. 普通顺序 Task 同一时刻最多一个有效执行者；旧执行者恢复后不能回写覆盖；显式独立并行才允许多个有效 Execution。
3. 同一 Task 可拥有多条历史 Execution；相似但不同任务不会被错误合并。
4. Task、Execution、Subtask 的身份、状态、并发更新、幂等和恢复均正确。
5. 用户强制执行模式优先；用户关闭自动调度仍可以手动指定多 Agent。
6. 小模型自动调度可真实生成任务计划，规则校验阻止无权限/不可用 Agent 和循环依赖。
7. 至少一个真实宿主 Adapter 完成端到端任务投递与状态回传；不以 Mock-only 通过。
8. 宿主事件重复、迟到、乱序、丢失或连接中断时，不误报完成，不重复执行危险操作。
9. 多 Agent 独立评分、理由/证据、平均分、重大风险门禁、有限复核、未决和用户裁决可审计。
10. 记忆贡献、Proposal、Decision、项目当前状态之间建立稳定引用；不重复实现 M4 的记忆治理。
11. Forget/Purge 后，任务关联副本、摘要、索引、缓存和 Adapter 可控日志不会使已删除内容复活。
12. Token 成本、延迟和质量报告完整；压缩不得降低关键事实/风险/权限证据召回至验收门槛以下。
13. 小模型、宿主或缓存供应商不可用时，具备可观察的手动/降级路径，基础记忆能力不被阻断。

## 7. 本轮未做与限制

- 未修改 GitHub 仓库文件、代码、分支、PR 或迁移。
- 未运行本地测试，也未核实 DSH Adapter 的实际 API；这些需要后续对真实宿主做接口盘点和联调。
- 本文基于已读取的源码/设计文档快照；若员工分支在此之后有更新，正式实施前需按最新 HEAD 重核关键事实。
- 本文不把建议的表名、接口名或权限动作示例视为最终 Schema；需在 M5 ADR 中定稿。

## 8. 参考文件

- [README.md @39ef455](https://github.com/AutumnRainSong/hetu-memory/blob/39ef45521d27f177cd897cc90877a4132a7c4280/README.md)
- [主架构规格 v1.5 @39ef455](https://github.com/AutumnRainSong/hetu-memory/blob/39ef45521d27f177cd897cc90877a4132a7c4280/docs/agent-memory-module-design.md)
- [M1-C 实施设计 v3.2.3 @39ef455](https://github.com/AutumnRainSong/hetu-memory/blob/39ef45521d27f177cd897cc90877a4132a7c4280/docs/development/M1-C-IMPLEMENTATION-PLAN.md)
- [Storage SPI @39ef455](https://github.com/AutumnRainSong/hetu-memory/blob/39ef45521d27f177cd897cc90877a4132a7c4280/src/storage/spi.ts)
- [Storage Types @39ef455](https://github.com/AutumnRainSong/hetu-memory/blob/39ef45521d27f177cd897cc90877a4132a7c4280/src/storage/types.ts)
- [Auth Context @39ef455](https://github.com/AutumnRainSong/hetu-memory/blob/39ef45521d27f177cd897cc90877a4132a7c4280/src/auth/context.ts)
- [Storage Factory @39ef455](https://github.com/AutumnRainSong/hetu-memory/blob/39ef45521d27f177cd897cc90877a4132a7c4280/src/storage/factory.ts)


## 9. D-03 对兼容性结论的补充（2026-12-09）

用户已进一步明确：**项目接续是河图最核心、最常见的 M5 使用方式；多个 Agent 同时并行执行同一项目任务属于极端/特殊情况。** 因此，对 M5 的兼容性审查和实施排序作如下补充：

1. 日常场景是 Agent1 完成当前 Task 并更新项目状态，Agent2 读取接续包后开始下一项已就绪 Task；这与 Agent2 接手 Agent1 尚未完成的同一个 Task 是两种不同流程。
2. 未完成任务接手必须保持 Task 身份，创建新的 Execution 并关联上一条记录；已完成 Task 不因下一个 Agent 接手而重开。
3. 默认顺序 Task 同一时刻只有一个有效执行者。需要通过服务端可验证的执行权版本/fencing 防止前一 Agent 迟到回写覆盖接手者。
4. 多 Agent 并行只由用户明确要求，或自动调度判断有明确收益且规则检查通过时启动。多个 Agent 同时提交相同 Task Request 本身不等于要求并行。
5. 协作并行优先通过多个有边界的子 Task 实现，每个子 Task 默认仍只有一个有效执行者；独立并行则使用隔离工作车道和独立成果。
6. Project Handoff Snapshot/Task Handoff Package 是从 Task、正式决策和成果等权威来源派生的视图，必须有新鲜度、来源和权限检查，不得形成第二套可独立修改的真相。

因此，M5 工程优先级调整为：**项目当前状态和接续包 → 顺序任务接续 → 未完成任务交接与执行权保护 → 子任务协作 → 真实宿主 Adapter → 受控独立并行 → 评分/争议/整合与 Token 优化**。完整并行能力仍然是 M5 首版发布的必需部分，只是不再被误当成日常默认流程。

## 10. D-04/D-05/D-06 契约对兼容性审查的新增要求（2026-12-10）

> 本节是基于此前已核对代码快照的新增设计影响分析，不宣称已核查当前生产代码实现。三份新契约需要在实现前由独立架构审查者结合最新 HEAD 复核。

### C-11：项目记忆可携带与 M2 删除传播

- **设计要求**：完整项目包必须自包含并可离线恢复；干净项目包不带河图记忆；记忆事件增量合并遵循 Event ID、内容哈希和因果关系；M2 Forget/Purge 删除约束必须在旧包导入、缓存/索引重建和跨设备回流时保持有效。
- **兼容性关注**：现有 M2 删除/账本设计是否能表达跨设备删除传播和旧包拒绝复活；Blob/附件/索引/摘要是否均有可定位的派生来源；项目包导入是否能使用现有可信权限服务而非绕过它。
- **必须验证**：旧完整包导入不能复活已删除内容；相同 Event ID 不同载荷必须隔离；缺附件/格式不兼容/导入中断不得造成半套正式状态；原始记忆事件与可重建索引明确分离。
- **状态**：M2/M4/M5 跨模块阻断项，尚未证明现有 M2 设计已完整覆盖多设备删除传播。

### C-12：项目身份、事件因果和双设备分叉

- **设计要求**：同一项目跨设备保持稳定 Project ID；独立创建项目使用安全随机 ID；同 ID 异源通过不可变 origin fingerprint 隔离；源码三方差异与记忆事件并集合并分别处理。
- **兼容性关注**：当前 project_id 是否存在本地生成/迁移/目录绑定假设；现有记忆事件是否具有可跨设备稳定的 ID、来源设备序列和因果引用；是否有可靠的共同基线与快照清单。
- **必须验证**：A→B→A 往返、重复导入、双设备离线分叉、时钟偏差、相同 Event ID 不同内容、同 ID 异源、文件删除/修改冲突；完整包必须可在原设备离线时恢复，并能定位交接包引用的 Git commit/branch、恢复未提交工作树，不泄露 Git 凭据或自动执行未审查 hooks。
- **状态**：项目身份与 Portable Package 需要专门的 schema/事件设计；不能仅靠复制 SQLite 文件宣称实现可携带记忆。

### C-13：多 Agent 选举与 M2 候选清理

- **设计要求**：候选方案在选举期间保留于隔离临时区；最终胜出方案通过验收后，正式项目记忆只保存胜出方案及最小聚合选举审计；落选正文按 M2 清理。
- **兼容性关注**：M4 Proposal/Decision 是否可表达暂定赢家、验收失败回退、最终采用和最小审计；M2 是否支持临时数据保留期和到期清理；选举临时数据是否被摘要、索引、备份或 Token 日志引用。
- **必须验证**：暂定赢家失败时能回退到次优候选；验收成功后落选正文及所有受管派生副本完成清理；最小审计不含已删除的内容正文；重大决策仍由授权用户批准。
- **状态**：M2/M4/M5 领域映射阻断项；不能让选举自己另建一套删除与决策状态机。

### C-14：Execution Lane、Task Revision 与宿主状态恢复

- **设计要求**：Task Revision 只随任务定义实质变化；Execution Fence 按 Lane 单调递增；API 请求超时、Execution 状态和 Task 状态分离；UNKNOWN 强制接管必须隔离工作区。
- **兼容性关注**：现有事件/持久化能力能否原子校验 Task Revision + Lane + Fence；Host Adapter 能否独立报告进程状态/心跳；现有工作区生命周期是否支持隔离 worktree；多实例/多设备 Agent 身份是否能够正确区分。
- **必须验证**：一个 Lane 接管不影响其他并行 Lane；API 超时但宿主活着时不启动第二个执行者；旧 Fence 不能写入；旧进程可能存活时新工作区隔离；执行级重试不和宿主内部请求重试叠加。
- **状态**：M3/M5/Host Adapter 联合阻断项；河图 Fence 无法单独阻止旧 Agent 直接写共享磁盘。

### C-15：运行参数 GUI 与生效能力

- **设计要求**：心跳 30 秒、租约 90 秒、核查最长 60 秒、至少核查两次且间隔约 15 秒、执行级重试最多 2 次（等待 5/15 秒）、轻量检查点每 10 分钟；均须 GUI 可配置并显示最终生效值。
- **兼容性关注**：不同宿主的状态查询粒度、心跳能力、取消/暂停能力可能不同；配置优先级与安全约束必须由确定性规则验证。
- **必须验证**：租约至少覆盖三个心跳周期；核查窗口覆盖配置的次数/间隔；宿主不支持的能力显示为不可用而非假成功；普通配置不能关闭 fencing、关键检查点、权限和工作区隔离。
- **状态**：M5 GUI/Adapter 设计阻断项；尚未验证真实 DSH Adapter 能力。

### C-16：Task Event Journal 与当前记忆 Outbox 的领域边界

- **已核对事实**：当前 OutboxEntry 只允许 digest/index/gc；迁移 001 的 outbox.kind 有相同 CHECK；主键为 (kind, entity_id, seq)；insertOutbox 仅允许本次写入节点、项目或 owner 的 entity_id；当前表只有 created_at/consumed_at，没有通用 claim lease、attempt_count、next_attempt_at 或 delivery status。src/storage 目录当前也没有可直接供 M5 调用的通用 Outbox Worker。
- **M3 设计事实**：M3 主要处理用户 RAW、Session Digest、Watermark、记忆 Outbox、背压和恢复；第一版研发计划当前仍将 M3 标为待实现。
- **设计要求**：M5 应拥有独立 Task Event Journal、Host Command Outbox 和 Host Event Inbox；Task 状态、事件、待发命令必须按本契约原子提交。内部投影通过消费者游标/Receipt 幂等处理。
- **兼容性关注**：M3 的可靠 Worker 技术是否能抽象成通用领取/退避/幂等执行器；若能复用，只复用算法和基础设施，不共享记忆 Outbox 表、kind、entity_id 权限或 Digest 状态机。
- **必须验证**：状态/事件/命令原子性、Host 命令重复和未知结果、Inbox 崩溃恢复、乱序回调、旧 Fence 拒绝、独立 Lane 不互相阻塞、跨设备未确认命令核验、M2 删除防复活。
- **状态**：M3/M5 事件与投递契约阻断项；不能只为当前 Outbox 增加 task kind 结束设计。

### 新增总体结论

D-04 至 D-06 和任务事件契约扩大了 M5 的可验收范围，但没有改变 M1-C/M2/M3/M4 的职责边界。当前不能据此推断项目已经拥有跨设备项目记忆同步、Schulze 选举实现、宿主级隔离接管或通用任务事件 Worker；以上能力都需要独立设计、实现和验收。

## C-17：M5 任务动作权限必须与 M1-C AuthContext 分离

- **已核对事实**：当前分支 src/auth/context.ts 的 AuthContext 将 ownerId 定义为工作空间边界、agentId 定义为 Agent 逻辑身份、projectIds 定义为可信验证后的项目范围；capabilities 当前仅包括 memory:write/supersede/minimize/revive/purge 等记忆动作。
- **风险**：若 M5 将 projectIds 或 memory:write 直接当作任务管理权限，Agent 可能在没有明确授权时分配其他 Agent、派发宿主命令、批准成果或强制接管；也可能把工作空间所有者、项目所有者和 Task 创建者混为一谈。
- **建议**：M5 增设独立任务动作授权层，按主体身份、资源范围、动作 Grant、Task 状态/Revision/Fence 和必要审批逐层验证；复用可信身份，不复用记忆 capabilities 作为任务权限。
- **必须验证**：缺失身份失败关闭；projectIds 不自动赋予 assign/dispatch/takeover；Agent 私有记忆不因项目成员资格开放；成员/Grant 撤销与任务提交并发时旧权限不能继续写入。
- **状态**：M1-C/M5 跨领域安全阻断项；M1-C AuthContext 当前定义不应在本轮未经授权修改。

## C-18：Host Adapter 凭证必须是单命令最小权限

- **风险**：若 Adapter 持有项目级通用 Token、可以读取完整记忆或自行决定取消/接管，则宿主插件或 Adapter 凭证泄露可能扩大成项目级控制权。
- **建议**：Dispatcher 仅向经过认证的 Adapter 实例发放绑定 command_id、idempotency_key、Host Instance、Task/Execution/Lane/Fence、命令类型和短期有效期的最小命令授权；回调先进入 Inbox，再按当前状态/Fence 校验，不允许回调声明用户批准。
- **必须验证**：过期/撤销/换 Host/换 Execution 的命令凭证失败；回调重放去重；Adapter 不能自行分配、批准、导出或强制接管；未知投递结果先核查、不盲目重发。
- **状态**：M5 Host Adapter 首版安全阻断项，具体签发/签名/轮换方式待真实宿主接口核验。


## C-19：当前仓库尚无 M5 Host Adapter / Scheduler 实现

- **已核对事实**：PR #7 当前分支递归文件树中的 src/** 只有 auth、errors、storage 模块；未发现 Host Adapter、Agent Directory、Scheduler Provider、Dispatcher 实现。当前测试树存在记忆权限 E2E，但没有真实宿主 Adapter 端到端用例。
- **风险**：如果文档把未来接口写成当前能力，可能导致误判真实宿主已经可启动、查询、停止或恢复 Agent；仅用 Mock 测试也无法证明 D-01 的宿主协作链路。
- **建议**：先冻结宿主无关的能力与命令契约，再实测一个真实宿主（建议优先盘点 DSH）。每项能力记录 Host/Adapter 版本、运行环境、实测证据和限制。
- **必须验证**：真实 StartExecution、幂等键、结果未知后的核查、真实状态回传、工作区隔离、Adapter 重启恢复和事件去重；不支持的 Cancel/Pause/Resume 明确显示 UNKNOWN/UNSUPPORTED。
- **状态**：M5 首版端到端发布阻断项；本轮仅有设计契约，尚未做真实 DSH 联调。

## C-20：Adapter 能力声明与运行可用性不能混为一谈

- **风险**：静态 capability list 不能反映版本变化、权限不足、当前 Host 不健康、环境缺少工具或状态查询不可靠；Scheduler 可能因此派发不可执行任务。
- **建议**：每项能力采用 SUPPORTED/UNSUPPORTED/UNKNOWN/DEGRADED 状态，并附 Adapter/Host 版本、验证证据、更新时间、实例范围和当前健康状态。Adapter 自报只算声明，不足以证明可用。
- **必须验证**：未验证/过期/降级能力不能通过硬门槛；能力漂移使旧 Plan STALE；Host 状态未知时不能自动派发依赖它的命令。

## C-21：Scheduler 模型计划必须经过确定性验证和授权提交

- **风险**：模型直接创建 Assignment、切换执行模式或调用 Host Adapter，可能覆盖用户指令、越权派发、生成循环依赖或超出并行/预算约束。
- **建议**：模型只输出结构化 Plan Proposal；独立 Schema Validator、Deterministic Plan Validator、Authorization/Approval Gate 通过后，由 Plan Committer 原子保存计划、事件与命令。自动调度必须受用户预授权的资源/风险/预算边界约束。
- **必须验证**：用户显式模式不被覆盖；无 Grant 不派发；计划过期不执行；模型失败回退手动；硬门槛失败不能被候选分数抵消；并行 Lane 必须隔离。
- **状态**：M5 首版调度安全发布阻断项。


## C-22：Purge 外部文件副作用早于数据库事务提交

- **已核对事实**：当前 `withTx()` 在 `fn()` 返回后才执行 COMMIT；当前 `purge()` 在 `withTx` 的异步回调内插入 Ledger/marks、删除节点并执行 `BlobStore.remove()`。
- **风险**：文件删除成功后、SQLite COMMIT 前进程崩溃，会回滚 Ledger/marks/节点删除，但物理 Blob 已经消失，形成“内容行仍在、文件已删、无持久墓碑”的不一致。
- **建议**：Phase A 在单个短事务中提交删除意图、墓碑、资源冻结和 Cleanup Job；Phase B 事务提交后再由幂等 Worker 删除文件/索引/外部副本。
- **必须验证**：在 intent 写入、事务提交、首个 Blob 删除、部分副本删除和状态回执各窗口注入进程崩溃；重启后都能恢复且不出现无墓碑的物理删除。
- **状态**：M2 Purge P0 阻断项；历史 R3-01 测试没有证明“文件删除前 Ledger 已独立提交”。

## C-23：Purge failed marks 当前不会被下一轮 reconcile 领取

- **已核对事实**：当前 purge 对删除异常写 `status='failed'`；当前 reconcile 查询仅选择 `status='pending'`。
- **风险**：一旦进入 failed，之后的对账不再重试，删除意图可能永久滞留。
- **建议**：所有非终态失败项均可重试，加入 next_attempt_at/lease/last_error 或等价可靠机制；超过自动重试上限进入可观察死信状态，不删除记录。
- **必须验证**：pending→failed→再次领取→done，以及 Worker 崩溃后租约恢复。
- **状态**：M2 Purge P0 阻断项。

## C-24：BlobStore 删除把非路径异常当作成功

- **已核对事实**：当前 BlobStore.remove 对 BlobPathError 以外异常统一吞掉；当前 R3 测试使用不存在路径，而缺失文件本身被设计为幂等成功。
- **风险**：EACCES/EPERM/EBUSY/磁盘 I/O 错误也可能被误报为已删除；测试没有真实验证 unlink 失败和重试。
- **建议**：仅 ENOENT 视为幂等成功；其余系统错误必须被上报并保留失败任务。
- **必须验证**：真实/注入式权限错误、占用错误、I/O 错误和二次重试成功。
- **状态**：M2 Purge P0 阻断项；需重审 R3-01 验收结论。

## C-25：内容寻址 Blob 物理删除缺少剩余引用保护

- **已核对事实**：主区 Blob 路径由 content_hash 决定；当前 purge 只收集目标 node_id revisions 的引用并删除文件，没有先核对其他仍有效记录是否引用相同 Blob。
- **风险**：共享 Blob 可能被一个 Node 的 Purge 连带删除，破坏其他合法内容对象。
- **建议**：明确逻辑内容身份/作用域与物理 Blob 身份的关系；采用作用域化存储或事务安全引用管理，只在引用归零后物理删除。
- **必须验证**：两个 Node/不同 Project 共享同 Hash、Purge 其中一个、另一个仍可读取；并发增减引用不发生误删。
- **状态**：M2 Blob 生命周期 P0 阻断项。

## C-26：Forget 语义与跨设备删除事件尚未形成可实现闭环

- **已核对事实**：当前 Storage SPI 尚无 forget 方法；当前 purge_ledger 使用本地自增 purge_seq，缺少稳定跨设备 Deletion Event ID、资源作用域和来源因果信息。RAW 表也需要 M3 提供稳定来源事件和 Session→Project/Owner 关联。
- **风险**：无法证明 Forget/TOMBSTONE 的正式写入、跨设备墓碑合并、精确 RAW 删除和旧包防复活。
- **建议**：M2 提供权威 Forget/Purge 服务与删除事件；M3 提供稳定 Source Event/Session scope；M4/M5 只管理派生引用与失效回执。
- **必须验证**：旧包导入、A→B→A、不同设备并发删除、RAW/Digest 重放、旧 Worker 提交和衍生摘要防复活。
- **状态**：M2/M3/M4/M5 跨模块首版阻断项。

## C-27：Purge Outbox/审计范围及删除指纹隐私需补齐

- **已核对事实**：当前 insertOutbox 允许 node/project/owner 级 entity_id；Purge 当前仅按 node_id 删除 Outbox 条目。现有 Ledger 的 reason_category 为文本字段，content_hash 为普通 SHA-256 标识。
- **风险**：项目/工作空间级 payload 可能仍引用已删对象；自由文本 reason 可能无意保存被删除正文；低熵内容的 SHA-256 可能被字典猜测，不能简单当作不可逆匿名标识。
- **建议**：Outbox payload 必须支持资源引用/删除版本核验；reason 使用受控类别；Ledger 指纹按明确资源作用域与隐私威胁模型设计。
- **必须验证**：删除后所有消费者不能从残留 Outbox 重建内容；审计无正文；跨项目相同内容不会引起越界级联。
- **状态**：M2/M3/M5 隐私与防复活阻断项。
