# 河图 HeTu：Host Adapter 与 Scheduler 能力契约 v1.0

> 状态：M5 首版架构建议稿，待独立架构审查；不代表任何具体宿主已完成能力验证，也不构成 Schema/API/生产代码实施授权。
> 本轮仓库核对：当前 PR #7 分支的 src/** 尚无 M5 Host Adapter、Agent Directory 或 Scheduler 实现；现有测试也没有真实宿主 Adapter 端到端用例。故本文件定义目标契约和验收方式，不将 DSH 或其他宿主的未核实能力写成既成事实。

## 1. 目标与边界

本契约解决两个连续但不同的问题：

1. **宿主能做什么？** 河图必须知道当前 Host/Adapter 能否启动 Agent、查询执行状态、接收事件、提供隔离工作区，以及是否真实支持暂停、恢复或取消。
2. **当前任务应该怎样安排？** Scheduler 根据用户要求、任务约束、Agent 能力、宿主能力、可用状态和资源预算提出计划；确定性规则负责验证计划；获授权的协调服务决定是否提交和派发。

| 模块 | 负责什么 | 不负责什么 |
|---|---|---|
| HeTu Coordinator | 任务状态、执行模式、调度流程、授权校验、计划提交和结果整合 | 不运行 Agent 模型或接管宿主 Runtime |
| Host Adapter | 将已授权的结构化命令转成宿主操作；采集、认证并回报宿主事实 | 不决定任务目标、Agent 选择、批准成果或扩大权限 |
| Host Runtime | 实际启动和运行 Agent、管理会话/模型调用及宿主资源 | 不成为 HeTu 项目记忆和 Task 状态的第二权威 |
| Agent | 执行分配的 Task，提交进度、检查点和成果 | 不自行创造授权、改派其他 Agent 或伪造宿主状态 |
| Scheduler Model Provider | 基于有限输入提出结构化候选计划 | 不直接写库、分配权限、调用 Adapter 或批准高风险操作 |
| Deterministic Plan Validator | 使用确定性规则验证计划、安全边界、权限和能力 | 不依赖模型自我证明规则通过 |
| Authorization Service | 按 TASK-AUTHORIZATION-CONTRACT 验证主体、Grant、审批和资源范围 | 不把模型输出视为授权 |

**Adapter 不是 Agent Runtime；Scheduler 不是权限系统；模型计划不是已执行任务。**

## 2. 声明、验证、可用、授权必须分开

系统至少区分四个不同事实：

- **Declared（声明）**：Adapter/Host/Agent 声称具备某项能力。
- **Verified（验证）**：通过版本检查、探测、测试或可追溯运行证据证明能力在特定环境下受支持。
- **Available（当前可用）**：能力当前没有被离线、故障、资源耗尽、维护或配置状态阻断。
- **Authorized（获准）**：当前主体、项目、Task、命令和状态允许使用该能力。

四者不能互相替代。宿主声明支持 Cancel，不代表当前宿主版本真的支持；能力通过验证，不代表现在处于健康状态；宿主健康，也不代表当前 Agent 获得取消权限。

### 2.1 统一能力状态

| 状态 | 含义 | 调度器处理 |
|---|---|---|
| SUPPORTED | 已验证该能力在当前 Adapter/Host 版本组合中受支持 | 可进入候选，仍需检查当前健康状态和授权 |
| UNSUPPORTED | 已确认不支持 | 不得安排依赖该能力的动作 |
| UNKNOWN | 尚未探测、证据过期或结果不明确 | 不可作为硬性能力满足；要求核验或人工选择 |
| DEGRADED | 曾受支持但当前运行异常、部分失效或受限 | 按已验证降级规则处理，否则排除 |

每项能力至少记录：capability key、协议版本、Adapter build/version、Host 产品/版本、状态、限制说明、证据来源、首次发现时间、最近验证时间、过期策略、测试/运行证据引用，以及适用的 Host/Agent Instance。

**Adapter 自述只能产生 Declared，不可单独把能力升级为 Verified。** 会产生外部副作用的核心能力必须有可复现验证证据。

## 3. Host Adapter 身份与生命周期

至少区分：

- adapter_id：Adapter 类型/逻辑注册身份；
- adapter_instance_id：某台设备或某个安装实例；
- host_type、host_instance_id：宿主产品类型和宿主运行实例；
- agent_id：逻辑 Agent；
- agent_instance_id：Agent 在当前宿主/设备中的安装或运行实例；
- execution_id：河图记录的一次任务执行；
- host_execution_id：宿主侧可查询的一次实际执行标识；
- protocol_version：双方协商的 Adapter 协议版本。

同一个逻辑 Agent 可以跨设备/宿主存在多个实例；不能仅凭 agent_id 就把它们视为同一个活跃进程。命令和回调必须绑定正确的 Host/Adapter/Agent Instance。

建议 Adapter Instance 生命周期：UNREGISTERED → REGISTERED → NEGOTIATING → READY；运行异常为 DEGRADED/UNAVAILABLE；用户撤销为 REVOKED。READY 不代表任意命令都能执行；每次派发仍要检查单条命令的能力、健康、授权和执行上下文。

注册流程至少完成可信身份认证、协议版本协商、capability descriptor 获取、必要安全/功能探测、Host/Adapter 版本登记、健康检查、凭证轮换和撤销。心跳只表示连接/进程健康，不代表 Agent 正在运行，也不能代替 Execution 状态。D-06 默认心跳 30 秒继续沿用，但 GUI 必须展示配置值、宿主能力和最终生效值。

## 4. 能力目录：Host 能力与 Agent 能力分开

Scheduler 必须选择可执行的 **Agent + Host Instance + Workspace** 组合，而不是只挑选一个 Agent 名称。

### 4.1 Host Adapter 能力类别

| 类别 | 能力示例 | 首版重要性 |
|---|---|---|
| Adapter 基础 | adapter.protocol.negotiate、adapter.health、adapter.authenticated_events | 必需 |
| 执行启动 | execution.start、execution.idempotency | 完整首版核心必需 |
| 执行查询 | execution.status.query 或等价的可靠状态重建能力 | 完整首版核心必需 |
| 事件回传 | execution.events.push 或 execution.events.poll | 至少一种可验证路径必需 |
| 工作区 | workspace.attach、workspace.isolated_path、可选 workspace.snapshot | 隔离接管与并行必需；由 HeTu Workspace Manager/Host 能力共同实现 |
| 检查点 | execution.checkpoint.read/write | 首版检查点闭环必需；可由 HeTu 协议实现，不强制依赖宿主专有 API |
| 取消 | execution.cancel | 可选；不支持时必须明确显示 |
| 暂停/恢复 | execution.pause、execution.resume | 可选；不得虚报 |
| 日志/产物 | execution.logs.read、execution.artifacts.read | 按最小范围授权，可选 |
| 资源观察 | host.capacity.read、agent.availability.read | 推荐；不足时允许人工/保守模式 |

### 4.2 首版 Adapter 最小兼容条件

真实 Host Adapter 若要被认定为 M5 首版兼容，至少要证明：

1. Adapter Instance 身份可信，支持注册、撤销和健康状态；
2. 能接收并执行带幂等键的 StartExecution 命令；
3. 能区分 Adapter 已接收、宿主已接受、Agent 真正启动、执行进入终态；
4. 对未知投递结果具备安全核查方式：可查询 Host Execution，或提供经验证的持久事件/命令结果恢复机制；
5. 能通过至少一种可靠路径回传宿主状态，并在 Adapter/网络重启后支持去重与恢复；
6. 能让 HeTu 为 Execution 提供明确工作区位置/引用，并在要求隔离时使用不同可写工作区；
7. 能报告不支持/未知的操作，而不是模拟成功。

若 Host 不支持可靠状态核查、幂等启动或事件恢复，Adapter 可以作为受限/实验连接器，但不能宣称具备无人值守自动恢复能力。未知结果必须停在 NEEDS_RECONCILIATION，不能盲目重发 StartExecution。

**取消、暂停、恢复不是首版通用必需能力。** 只有真实 Host 支持、版本/环境通过验证并且动作已授权时才可开放。没有 cancel 能力时，GUI 应说明“河图可以记录取消请求，但无法保证宿主进程停止”。

### 4.3 Agent 能力画像

Agent 能力与 Host 能力不能混成一个字段。画像建议包含任务能力、工具能力、运行能力（模型/上下文规模/模态/并发上限）、环境能力（OS/文件/工具链/资源）和历史表现（已验收任务完成率、返工率、时延和资源消耗）。

每个能力声明记录来源、验证方式、更新时间和置信等级。模型自称“擅长某领域”只能作为低可信线索；历史成功率必须按任务类型和样本量解释，不能把少量样本包装成确定事实。

Agent 可执行能力 = Agent 已验证能力 ∩ Host 当前已验证能力 ∩ Workspace/工具实际能力。只有该交集满足 Task 硬性要求，组合才有资格进入调度候选。

## 5. Adapter 命令协议

### 5.1 统一命令信封

Host Command 至少绑定 command_id、idempotency_key、command_type、schema_version、project_id、task_id、task_revision、assignment_id、execution_id、lane_id、fence、目标 adapter_instance_id/host_instance_id/agent_instance_id、有限期单命令授权引用、Workspace Handle、授权过滤后的 Task Instruction/验收条件/Context Manifest、发起原因与关联 Task Event。

命令不得附带 Agent 私有记忆、其他项目内容、完整数据库、通用 Host Token、用户密码或 Adapter 长期密钥。Workspace 使用句柄/隔离标识，而不是可跨设备误用的本机绝对路径。

### 5.2 有限命令类型

首版建议只定义 START_EXECUTION、QUERY_EXECUTION、REQUEST_CANCEL、REQUEST_PAUSE、REQUEST_RESUME、QUERY_CAPABILITIES、HEALTH_CHECK。控制类命令只有对应 capability 显示 SUPPORTED 且动作授权通过时才可调用。不得提供“任意 Shell 命令/任意 HTTP URL”作为通用 Adapter 接口。

### 5.3 派发响应不是执行事实

| 结果 | 含义 | HeTu 处理 |
|---|---|---|
| REJECTED | Adapter/Host 明确拒绝，且能证明未执行 | 记录拒绝原因 |
| ACCEPTED | Host 已接受请求/进入队列，不表示 Agent 已启动 | 等待 Started 事件或状态查询 |
| OUTCOME_UNKNOWN | 超时/断连导致无法确定外部副作用 | 进入核查；禁止盲目重发 |
| STARTED | 由可验证 Host 事件/查询确认 | 更新 Execution 实际运行状态 |
| TERMINAL | 可验证 Host 事实表明执行已结束 | 再按当前 Fence 和状态机映射终态 |

不要把 HTTP 200、Adapter 函数返回成功或命令写入 Outbox 解释成 Agent 已成功启动。

### 5.4 幂等与未知结果

- 同一 idempotency_key 对同一命令重复提交，不得创建多个 Host Execution。
- 同一 key 配合不同 payload/hash 必须拒绝并报警。
- Adapter 应持久保存命令接收/转发/结果关联；仅内存 Map 不足以证明重启后幂等。
- 如果外部 Host 不支持幂等键，Adapter 必须通过状态查询或持久事件重建证明原命令结果。
- 若无法确定命令是否已触发副作用，保留 UNKNOWN 并进入人工/授权核查；不得把“重发可能成功”当作恢复策略。
- Outbox 负责可靠投递命令，不得绕过 Grant、Task Revision、Fence 或当前宿主能力版本。

## 6. 状态回传与可信事实

Host Event 至少包含 host_event_id、host_event_seq、schema_version、Adapter/Host/Agent Instance 身份、command_id/host_execution_id/execution_id、事件类型、Host 观察时间、Adapter 接收时间、关联 Task Revision/Lane/Fence、最小结构化状态和来源认证/完整性信息。

事件处理必须依次完成来源认证、Inbox 幂等持久化、重复/冲突识别、序号缺口核验、当前 Task Revision/Execution/Lane/Fence 校验，最后才允许映射为 Execution 状态。回调来源真实，不代表回调的所有字段都可以更新 HeTu 状态。

Host Event 不得创建用户审批、修改 Grant、增加 Adapter 能力等级或直接批准 Proposal/Decision。Task 是否完成、成果是否通过、M4 Decision 是否批准，仍由各自权威流程确认。

## 7. UI 必须如实展示宿主能力

对每项操作，GUI 必须展示宿主支持状态、当前健康/可用状态、当前用户是否有权执行。

| 操作 | 支持时的语义 | 不支持/未知时 |
|---|---|---|
| Start | 请求宿主启动 Agent；随后等待实际 Started 事实 | 不得模拟运行 |
| Query Status | 查询指定 Host Execution 的真实状态 | UNKNOWN，不猜测进程仍活/已停 |
| Cancel | 请求宿主终止指定执行；等待确认停止 | 明确显示“不能保证终止” |
| Pause/Resume | 请求宿主暂停/恢复；等待 Host 确认 | 不显示为已暂停/已恢复 |
| Checkpoint | 获取/保存明确版本的检查点和内容指纹 | 无检查点证据时不得宣称可恢复 |

Host 能力变化时，应立即影响新派发和操作入口。对已运行 Execution，能力降级不能伪造它已停止；应保留状态、进入查询/核查，并在 UI 明确提示能力变化。

## 8. Scheduler 结构：模型建议 + 确定性验证 + 授权提交

Scheduler 不应是“模型直接挑 Agent、然后调用 Host”的黑盒。建议拆为：

1. **Input Assembler**：按权限收集本次计划必需的任务、项目、Agent/Host 能力和资源信息；
2. **Scheduler Model Provider**：提出结构化候选计划；
3. **Plan Schema Validator**：验证结构、ID、枚举、引用和版本；
4. **Deterministic Plan Validator**：检查用户要求、权限、能力、依赖、Lane、工作区、预算和安全规则；
5. **Approval/Authorization Gate**：判断是否已有适用的用户预授权或需要用户确认；
6. **Plan Committer**：经授权后原子保存计划版本、Assignment、Execution Request/Task Event/Host Command；
7. **Dispatcher**：只发送 Outbox 中已通过全部门禁的命令。

任何一步失败都不得由模型自行跳过后续门禁。

### 8.1 调度输入

Input Assembler 仅提供本轮任务必需且有权读取的数据：Task 目标/范围/硬约束/验收条件/风险等级、Task Revision/依赖/状态/Lane、用户本轮明确指定的模式/Agent/宿主/限制、项目/全局配置和自动化授权边界、候选 Agent 的成员资格/能力/可用状态/负载、Host 能力快照/协议兼容性/健康状态/工作区支持、资源/Token/时间预算，以及经过权限过滤的项目接续摘要和任务相关证据。

不得把其他 Agent 私有记忆、无关项目内容、宿主秘密、未授权对话或整个项目数据库作为调度上下文。模型需要额外事实时，应通过受权限保护的检索请求按需补充。

### 8.2 结构化 Plan Proposal

模型输出必须是受 Schema 约束的计划对象，至少包含 plan_id、plan_version、based_on_task_revision、建议执行模式、Assignment/子任务/依赖/Lane 候选关系、每个 Agent + Host Instance + Workspace 组合、满足/不满足的能力清单及证据引用、选择理由/风险/资源与 Token 估算/不确定项、需要用户确认的事项和手动回退方案、Scheduler Provider/模型版本与生成时间。

模型输出不能直接修改 Task 状态、Assignment、Grant、Task Revision、Fence 或 Host Command。缺字段、非法引用、循环依赖或未知 Agent ID 的计划必须拒绝。

### 8.3 用户意图与执行模式优先级

沿用 D-03：

1. 用户本次明确指定的执行模式/Agent/宿主/限制；
2. 用户已保存的项目级策略；
3. 用户已保存的全局默认策略；
4. Scheduler 模型的建议。

任何层级都不能覆盖权限、M2/M4 约束、Host 实际能力、资源安全和数据隔离等强制门禁。

日常默认是顺序接续；多 Agent 并行属于特殊模式。多个 Agent 同时提交相同 Task Request 不等于要求并行。用户明确指定并行时，Scheduler 不能静默降成单 Agent；若安全条件不满足，应报告阻断原因并请求用户处理。

**打开“自动调度”不等于给模型无限授权。** 它只允许在用户预先设定的项目/任务范围、动作 Grant、风险门槛、预算和并行上限内自动执行。超出任何一项边界，进入 APPROVAL_REQUIRED，不得先派发后补批。

## 9. Deterministic Plan Validator：硬门槛先于评分

计划必须先满足全部硬性条件，才可以比较候选 Agent 或计划质量：

1. 当前用户意图和执行模式没有被覆盖或降级；
2. Task Revision、状态、依赖和验收目标仍有效；
3. 所有 Agent 都是当前项目有效成员，且目标 Agent Instance 可验证；
4. 需要的 task action Grant/审批有效，允许创建 Assignment/Execution/Dispatch；
5. Agent、Host 和 Workspace 能力交集满足任务硬性要求；
6. Host Adapter 协议兼容且当前健康；未知关键能力不得当成支持；
7. Lane、Fence、并发上限和工作区隔离符合规则；
8. 依赖图无环；子任务范围、输入/输出和验收边界明确；
9. 时间、Token、费用、并发及宿主资源不超过用户配置预算；
10. 无 M2 Forget/Purge、M4 Decision 或其他领域安全冲突；
11. 计划不存在越权导出、跨项目读取、任意命令或不可审计的副作用。

只有通过硬门槛的候选，才可以进入质量/成本排序。评分权重、性能模型和不同任务类型的排序参数必须用代表性任务集校准；本契约不冻结新的数值权重，也不允许分数抵消硬门槛失败。

## 10. 计划状态与版本新鲜度

建议计划状态：PROPOSED → VALIDATING → REJECTED / APPROVAL_REQUIRED / APPROVED → COMMITTED → DISPATCHING → ACTIVE / PARTIAL → COMPLETED / ABORTED。任何输入版本、成员、能力、资源或策略变化都可使旧计划变为 STALE。

计划提交前后都必须检查版本新鲜度。能力快照、授权、Task Revision、成员资格或资源状态变化时，旧 Plan 标记 STALE；重新规划前不派发新命令。

若计划只改变排序/解释，不改变任务范围或硬约束，可生成新 Plan Version；若改变 Task 目标、范围、验收条件或硬约束，按既有契约提升 Task Revision 并重新审批。不得为了避免版本更新而暗中改任务内容。

## 11. 候选 Agent 选择与资源控制

候选选择遵循“先过滤，后排序”：

- **硬过滤**：项目成员资格、Grant、必需能力、Host 健康、工作区隔离、可用状态、并发限制和安全策略；
- **软排序**：已验证任务相关表现、预计时延、Token/费用、负载、连续性和用户偏好；
- **人工指定**：用户指定的 Agent 不可被 Scheduler 静默换掉；若不满足硬条件，明确阻断并说明缺少什么。

没有足够样本的 Agent 能力/成功率标注为低置信/未知；不允许只用模型自评作为能力证据；对新 Agent 优先小范围、可逆试运行；负载、配额或 Host 状态过期时重新查询；不允许模型为了提高评分而无端增加子任务/并行 Agent，制造额外 Token 和协调开销。

## 12. 失败、降级和有限重规划

| 故障 | 处理 |
|---|---|
| Scheduler 模型不可用、超时或输出结构非法 | 不创建有效 Assignment/Host Command；提供手动计划路径 |
| Adapter UNAVAILABLE/REVOKED | 不向该实例派发新命令；保留 Task，选择经授权的其他 Host 或等待 |
| 关键 capability UNKNOWN/DEGRADED | 不满足硬要求；请求核验，不猜测能力 |
| Plan 在校验后变 STALE | 丢弃旧计划的派发资格，基于最新事实重新验证 |
| Agent 不可用/负载超限 | 只有用户允许替代且候选通过全部规则时才改派；否则等待 |
| 部分子任务派发成功 | 保留每个 Lane 独立事实；不能把全计划标记为全部启动或全部失败 |
| Host 命令 OUTCOME_UNKNOWN | 按执行恢复契约核查；禁止盲目重发 |
| 自动化 Grant 缺失或过期 | APPROVAL_REQUIRED；不能让 Scheduler 自行生成 Grant |
| 达到预算/并行上限 | 停止新的派发，保留已有执行并请求用户决策 |
| 多次规划仍无合格计划 | 进入 BLOCKED/NEEDS_USER，不进入无限循环或反复争论 |

自动重规划次数由用户配置或首版基准确定上限；每次重规划必须产生新计划版本和失败原因，不得反复生成等价计划消耗 Token。执行级自动重试仍遵守 D-06 默认最多 2 次，不与模型重规划或 Host 命令投递重试混为一谈。

## 13. 首个真实宿主 Adapter：DSH 验证顺序

当前文档/代码快照不足以证明 DSH 的具体接口及能力。本节是后续真实宿主盘点清单，不声称 DSH 已具备任何一项能力。

实施前必须在用户当前实际 DSH 安装与目标运行模式中逐项核验：

1. **启动入口**：由什么受支持的本地 API/CLI/协议创建 Agent 执行？参数、输入和工作目录如何传递？
2. **执行身份**：怎样区分逻辑 Agent、Agent Instance、Host Instance 与一次 Execution？是否返回稳定 Host Execution ID？
3. **任务上下文**：怎样安全传递 Task Instruction、验收条件和授权过滤后的 Context Manifest？是否会意外加载其他会话/私有记忆？
4. **状态查询**：是否能查询运行中/等待/完成/失败/中断状态？宿主重启后能否恢复查询？
5. **事件回传**：是否有 callback、事件流或轮询接口？是否具备事件 ID/序号、重放和来源认证？
6. **幂等**：重复 Start 请求是否会复用已有执行，还是会启动第二个进程？Adapter 如何跨重启保存命令结果？
7. **工作区**：能否指定/绑定独立工作区？未知旧执行仍可能运行时，能否使用另一隔离目录？
8. **停止控制**：暂停/继续/取消分别由什么真实接口支持？命令发送后如何确认状态变化？
9. **安全凭证**：怎样认证 Adapter 和 Host？凭证保存、轮换和撤销方式是什么？
10. **版本/部署差异**：Windows/Linux、本地/远程、不同 DSH 版本是否有能力差异？如何进行版本兼容探测？

验证结果必须形成逐项矩阵：能力键、实测结果、环境/版本、复现步骤、证据、限制、是否进入首版支持集。无法验证的能力标记 UNKNOWN；不能从 UI 有某个按钮或 Agent 能手工完成推断存在受支持的 API。

## 14. 首版实现与验收出口

首版至少要求一个真实宿主 Adapter 通过完整端到端链路：

用户任务/模式 → 授权与计划 → 能力验证 → Assignment/Execution → Task Event + Host Command 原子提交 → 真实 Host 启动 Agent → Host Event/状态查询 → Execution 状态更新 → 检查点/成果提交 → 用户/授权 Reviewer 验收 → 项目状态更新。

通过条件：不能只使用 Mock 或人工复制任务文本；启动确认、真实运行、终态和未知结果语义区分正确；重复/迟到/乱序回调和 Adapter 重启不造成重复执行或错误完成；必需能力缺失/状态未知时安全降级；Scheduler 输出经确定性门禁后才可提交；用户明确执行模式优先、日常顺序接续默认、特殊并行遵循隔离 Lane；取消/暂停/恢复只在真实支持时开放；所有授权、Task 状态、事件和命令均可追溯；提供真实宿主环境、Adapter/Host 版本、能力清单和独立 QA 证据。

## 15. 不在本契约中冻结的内容

- 不冻结最终 TypeScript 类型、具体 HTTP/IPC/CLI 路径、SQL 表、签名算法或 Secret 管理实现；
- 不预先声明 DSH、Claude Code、Cursor 或其他宿主的支持能力；
- 不把某个 Host 的私有能力假设为跨宿主通用能力；
- 不冻结调度评分权重、模型型号、Token 节省比例或性能阈值；
- 不授权修改 src/**、数据库迁移、M1-C 冻结文件或实现真实 Adapter；
- 不把 Host Adapter 的认证视为 M5 任务授权；每条命令仍须遵守 TASK-AUTHORIZATION-CONTRACT。

## 16. 与其他契约的关系

- [DESIGN-BASELINE.md](DESIGN-BASELINE.md)：M5 产品目标、默认顺序接续与并行模式。
- [TASK-AUTHORIZATION-CONTRACT.md](TASK-AUTHORIZATION-CONTRACT.md)：主体身份、动作 Grant、审批和 Adapter 单命令权限。
- [TASK-EVENTS-OUTBOX-CONTRACT.md](TASK-EVENTS-OUTBOX-CONTRACT.md)：Host Command Outbox、Host Event Inbox、幂等与原子提交。
- [EXECUTION-RECOVERY-CONTRACT.md](EXECUTION-RECOVERY-CONTRACT.md)：Execution 状态、租约、核查、重试和 Fence。
- [TASK-HANDOFF-CONTRACT.md](TASK-HANDOFF-CONTRACT.md)：Task、Assignment、Execution 身份和交接。
- [PORTABLE-PROJECT-MEMORY-CONTRACT.md](PORTABLE-PROJECT-MEMORY-CONTRACT.md)：跨设备事件、命令核验和设备 RECLAIM。
- [ACCEPTANCE-TESTS.md](ACCEPTANCE-TESTS.md)：ADP-01 至 ADP-30、SCH-01 至 SCH-24 首版验收场景。

**契约出口：** 独立审查确认能力状态模型、真实宿主最小兼容条件、命令语义、回调可信链、Scheduler 确定性门禁和降级边界无矛盾；再进行真实 DSH 能力盘点。完成审查与盘点后，仍须另行取得用户授权，才可冻结 API/Schema 并进入生产实现。


## 17. Host/Adapter 的内容删除能力与外部副本回执

Host Adapter 不仅会接收 Start/Cancel 命令；Agent 执行时还可能在宿主会话、日志、终端输出、工具产物和模型上下文中形成项目内容副本。因此，Adapter 能否删除已发送内容必须作为独立能力登记，不能从 execution.cancel 推导。

建议增加独立 capability keys：

- `execution.context.delete`：删除指定 Host Execution/Session 中由 HeTu 提供的上下文内容；
- `execution.artifacts.delete`：删除指定 Execution 产生且由 Host 管理的附件/日志/产物；
- `execution.retention.query`：报告宿主可确认的保留范围、删除状态和无法删除的外部副本限制。

这些能力必须逐 Host/Adapter 版本实测；自述支持不等于已验证。每个删除请求绑定 Deletion Event ID、Execution/Host Instance、Content Manifest refs、命令授权和幂等键；回执说明已删除范围、失败对象和未确认对象。

规则：

1. 删除请求未发送的 StartExecution 命令，若上下文已失效，不得继续派发。
2. 已发送或正在执行的命令不能因为本机 Node 删除就假设宿主上下文消失；应通知 Host/Adapter，必要时先停止继续读取，再请求清理。
3. Adapter 只能删除其授权范围内的 Session/Artifact；不得利用删除凭证清理无关项目或其他 Agent 会话。
4. Host 回执必须区分请求已接收、删除已执行、仅部分删除、无法删除和结果未知。
5. 第三方模型供应商日志、保留政策或离线备份不受 Adapter 控制时，标记 EXTERNAL_UNCONFIRMED；不得回报全局 Purge 完成。
6. Adapter 日志本身不得记录 Prompt/Completion 正文；仅记录 Execution/Content IDs、状态与错误类别。
7. Host 不具备删除能力时，可以继续提供受限运行服务，但不得对用户承诺该宿主范围内的内容可被全量 Purge。

M2 的 Deletion Event/清理状态由 [DATA-DELETION-PROPAGATION-CONTRACT.md](DATA-DELETION-PROPAGATION-CONTRACT.md) 定义；本契约只定义宿主能力报告与执行边界。
