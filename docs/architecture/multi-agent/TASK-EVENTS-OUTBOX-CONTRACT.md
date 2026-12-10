# 河图任务事件与 M3 Outbox 集成契约 v1.0

> 状态：首版架构建议稿，待独立架构审查；不构成 Schema/API 冻结或代码实施授权。
> 核对范围：PR #7 当前设计分支中的 M1 Storage SPI、SQLite Outbox 表/写入路径、迁移 001、模块依赖文档、M3 设计说明和第一版研发计划。
> 核心结论：M5 需要自己的任务事件账本和宿主命令投递机制；不能直接把当前记忆 Outbox 表扩展成通用任务队列。可靠投递算法可以在后续抽象后复用，但业务数据、权限语义和状态机必须隔离。

## 1. 本契约要解决什么

河图必须可靠记录项目中的任务事实，并将需要执行的动作安全地交给宿主。例如：

- Task 创建、目标变化、状态变化；
- Agent 被分配、接受、拒绝或撤销任务；
- Execution 请求启动、宿主确认、实际开始、提交、中断、失败、接管；
- 检查点保存、交接、成果提交和验收；
- 用户发出暂停/取消请求，以及宿主是否真正确认；
- 关键事件触发项目接续摘要、正式记忆沉淀或成本统计更新。

核心问题不是“把消息放进一个队列”这么简单，而是确保：

1. 任务状态变化和对应历史事件不会一边成功、一边丢失；
2. 程序崩溃、断网或重复回调后，能继续处理而不重复造成外部副作用；
3. Agent A 的迟到事件不能覆盖 Agent B 已接续后的有效状态；
4. 多个独立 Lane 并行时，各自的状态和恢复互不误伤；
5. 记忆处理仍服从 M1-C/M2/M3/M4 的职责，Task Event 不混入用户 Session RAW；
6. 项目迁移后可以保留真实事件历史，但不会把旧设备未完成的宿主命令在新设备上盲目重放。

## 2. 仓库事实与现有限制

### 2.1 当前 M1 Outbox 的真实语义

当前代码中：

- Storage 类型的 OutboxEntry 只允许 digest、index、gc 三种 kind；
- 初始迁移 001 的 outbox 表也通过 CHECK 限制这三种 kind；
- 唯一键为 (kind, entity_id, seq)；
- 当前记忆写入在 putWithRevision 事务中同时写入节点、边和 Outbox 项；
- insertOutbox 会验证 entity_id 必须是本次授权写入的记忆节点、项目或 owner，不能任意挂到其他实体；
- 当前表包含 created_at 和 consumed_at，但没有通用任务队列需要的 claim lease、attempt_count、next_attempt_at、delivery status 等字段。

对应源码：
- src/storage/types.ts：OutboxEntry 类型
- src/storage/migrations/001_init.ts：outbox 表结构
- src/storage/sqlite-provider.ts：putWithRevision 与 insertOutbox

### 2.2 M3 的设计职责

M3 现有设计重点是 RAW、Session Digest、Watermark、背压和记忆后台故障恢复：

- RAW 保存用户会话的原始事件；
- Session Digest 负责对会话 RAW 做确定性覆盖和水位推进；
- Digest 成功前对应 RAW 不允许 GC；
- Digest 连续失败时退避并报警，不能伪造摘要或删除未安全归档 RAW；
- Outbox 为 Digest/Index/GC 等记忆后台任务提供可靠处理基础。

第一版研发计划当前仍将 M3 标记为待实现阶段。不能因为 M1-B 已有 outbox 表，就假设完整 M3 Worker、领取租约、重试和恢复能力已经存在。

### 2.3 直接扩展现有 Outbox 的问题

把 Task Event 直接插入当前记忆 Outbox 会产生至少五类冲突：

1. kind 的数据库白名单只有 digest/index/gc，任务事件不是其中任何一种；
2. entity_id 受到记忆写入范围限制，Task ID、Execution ID 不等同于 Memory Node/Project Memory 写入对象；
3. memory:write 不能自动代表 task:dispatch、execution:cancel 或 host:command 等任务权限；
4. Session Digest、Index、GC 的消费语义不同于宿主命令的发送、确认、重试和未知结果处理；
5. 任务事件必须长期支持顺序、并行 Lane、执行权 Fence 和跨设备合并，而记忆 Outbox 的现有唯一键及字段并未表达这些关系。

因此，**不能仅将 kind 增加 task 或 execution，就宣称完成了任务事件集成。**

## 3. 领域边界与推荐结构

建议采用四类记录，分别承担不同职责：

| 记录 | 作用 | 是否为权威事实 |
|---|---|---|
| Task Event Journal | 追加保存已接受的任务领域事实 | **是，任务历史的权威来源** |
| Host Command Outbox | 可靠发送启动、取消、状态查询等宿主命令 | 否，是待交付动作的持久化记录 |
| Host Event Inbox | 接收、去重和核验宿主回调 | 是，外部回调的接收审计；只有验证通过的事件才能改变任务状态 |
| Consumer Checkpoint/Receipt | 记录摘要、看板、Token 统计、记忆投影等消费者处理到哪里 | 否，可从权威事件重建 |

推荐逻辑流程：

1. M5 Coordination Service 接收一个任务命令。
2. 在同一数据库事务中校验权限、Task Revision、Lane/Fence 和状态转换。
3. 原子保存 Task/Execution 当前状态、Task Event Journal 事件，以及需要发给宿主时的 Host Command Outbox 项。
4. 事务提交后，Dispatcher 才能向 Host Adapter 发出命令。
5. Host Adapter 将命令交给 DSH 等宿主，并返回确认或回调。
6. 回调先进入 Host Event Inbox，验证去重和来源后再更新 Execution，并原子追加新的 Task Event。
7. 项目接续摘要、任务看板、Token 统计和记忆投影等消费者读取 Task Event Journal，按自己的幂等规则处理。

### 3.1 不需要给每个内部消费者复制一份事件消息

Task Event Journal 已经是可重放的事实日志。内部消费者优先按自己的消费游标读取，不必给每个内部投影重复复制一份完整事件 payload。

只有真正需要触发外部副作用的动作，才进入对应的持久化 Outbox。例如：

- 启动一个宿主 Execution；
- 请求宿主取消/暂停；
- 请求宿主查询真实运行状态；
- 请求 M4/M1-C 进行一次正式记忆投影或 Proposal/Decision 操作。

这样避免出现“事件账本一份、内部广播队列又一份、消息数据库再一份”的多套重复真相。

## 4. Task Event Journal：任务事实的唯一历史

### 4.1 事件是什么

事件表示已经发生并被河图接受的事实，不是未来打算做的动作。

例如：
- TaskCreated：Task 已创建；
- TaskRevisionChanged：任务目标/范围/验收定义发生实质变化；
- AssignmentAccepted：Agent 已接受分配；
- ExecutionRequested：河图已持久化启动请求；
- HostCommandAccepted：宿主已确认收到启动命令；
- ExecutionStarted：宿主已确认实际开始执行；
- CheckpointCommitted：一个检查点已可靠保存；
- DeliverableSubmitted：成果已经提交；
- ExecutionInterrupted：宿主确认执行意外中断；
- ExecutionUnknown：当前状态无法确认；
- ExecutionHandedOff：正常交接已经完成；
- AcceptanceRecorded：成果验收结果已经记录；
- TaskCompleted：Task 的全部验收条件已满足。

不能用 ExecutionRequested 冒充 ExecutionStarted，不能用 Agent 的文字自述冒充宿主确认，也不能用任务停止冒充验收通过。

### 4.2 事件分类

| 类别 | 典型事件 | 必须持久化 |
|---|---|---|
| Task 定义 | Created、RevisionChanged、Scope/AcceptanceChanged | 是 |
| Task 状态 | Ready、Waiting、Blocked、Completed、Failed、Cancelled | 是 |
| Assignment | Proposed、Accepted、Declined、Revoked、Expired | 是 |
| Execution 生命周期 | Requested、HostAccepted、Started、Submitted、Succeeded、Interrupted、Failed、Unknown、HandedOff、Cancelled | 是 |
| 执行权 | FenceGranted、FenceRevoked、TakeoverAuthorized | 是 |
| 检查点/成果 | CheckpointCommitted、DeliverableSubmitted、AcceptanceRecorded | 是 |
| 依赖与分工 | DependencyAdded/Removed、SubtaskCreated、AssignmentChanged | 是 |
| 重要异常 | HostStateUncertain、StaleCallbackRejected、RecoveryEscalated | 是 |
| 心跳/普通遥测 | 30 秒心跳、Token 流式片段、普通控制台输出 | 不逐条写入事件账本 |

关键事实必须持久化，但不代表每个网络包、每次模型 token 或每次心跳都要生成一条永久事件。

### 4.3 事件内容应保持轻量

Task Event 只保存完成状态核验所需的结构化字段和稳定引用：

- Task/Execution/Assignment/Checkpoint/Deliverable ID；
- 状态变化前后值、原因类别和必要的数值；
- Task Revision、Lane ID、Execution ID、Fence；
- Agent、Agent Instance、Host Adapter、设备来源；
- 关联事件、命令和证据引用；
- 时间、事件类型和 Schema 版本。

不得把完整 Prompt、Agent 私有推理、整段聊天历史、长篇日志、完整候选方案或整个代码 diff 塞进事件 payload。正文与大型附件通过 M2 管理的记忆/Blob 对象保存，Task Event 只引用其稳定 ID 和必要摘要。

## 5. 事件身份、顺序与版本字段

以下概念必须分开，不得互相替代：

| 字段/概念 | 用途 | 是否为项目全局版本 |
|---|---|---|
| Project ID | 项目稳定身份 | 否，创建后不变 |
| Task Revision | 任务目标、范围、关键约束、验收标准的定义版本 | 否，仅 Task 定义实质变化时增加 |
| Task Stream ID | 某一条任务事件因果分支/写入流身份 | 否 |
| Task Stream Sequence | 同一 Task Stream 内单调递增的事件序号 | 否，只在该流内有效 |
| Lane ID / Lane Sequence | 某个执行通道及其自身事件顺序 | 否 |
| Execution Fence | 同一 Lane 的执行权版本 | 否，只在该 Lane 接管时增长 |
| Event ID | 单条事件的全局唯一身份 | 否，不用于判断事件先后 |
| Local Journal Offset | 本地数据库扫描事件用的位置游标 | 否，不随项目导出，不是项目版本 |

### 5.1 Task Stream 与设备迁移

- 一个 Task 可以拥有一条或多条事件 Stream。
- 正常单设备顺序工作时，一个 Task 的有效写入通常只有一个当前 Stream。
- 项目从 A 正式交接到 B 时，B 可以基于 A 最后一个已确认事件建立新的 Task Stream，并将父事件 ID 指向 A 的最后事件。
- A 转为 HANDOFF_READ_ONLY 后不应再生成新的权威事件。
- 如果两台设备意外离线分叉，各自 Stream 的事件都保留，不能因 Stream Sequence 相同而互相覆盖。
- 合并后按因果关系重建状态；互斥且没有先后关系的状态进入显式冲突处理。
- 不设 Project 全局递增版本号，也不通过每次任务进度变化增加 Project ID/Project Revision。

### 5.2 建议事件信封字段

具体列名留待 Schema 阶段冻结，语义至少包括：

| 字段 | 含义 |
|---|---|
| event_id | 全局唯一、不可变事件 ID |
| project_id / task_id | 项目和任务身份 |
| task_revision | 事件所依据的任务定义版本 |
| task_stream_id / stream_seq | 所属分支和分支内顺序 |
| lane_id / lane_seq | 相关执行通道及通道内顺序，可为空 |
| execution_id / fence | 相关执行尝试与执行权版本，可为空 |
| event_type / schema_version | 事件类型和 payload 格式版本 |
| actor_type / actor_id | user、agent、system、host_adapter 等来源身份 |
| agent_instance_id / device_id | 具体接入实例与写入设备 |
| causation_id / correlation_id / parent_event_ids | 事件因果、任务链路和父事件关系 |
| occurred_at / recorded_at | 来源发生时间与河图持久化时间 |
| payload_ref / payload_hash | 结构化轻量内容引用及校验 |
| local_journal_offset | 本机消费者扫描位置，不随迁移包作为权威字段 |

事件顺序依赖 Stream Sequence、Lane Sequence 和因果引用，不依赖不同设备的墙上时钟。Event ID 唯一性也不能代替业务顺序。

## 6. 原子提交：任务状态与事件不能分家

### 6.1 强制原子性

一次被河图接受的 Task 状态变化必须在同一个权威数据库事务中完成：

1. 校验 AuthContext 和任务动作权限；
2. 校验 Task 当前状态、Task Revision 和预期状态序号；
3. 如涉及执行通道，校验 Lane ID、Execution ID 与当前 Fence；
4. 校验状态转换是否合法；
5. 写入 Task/Execution/Assignment 当前状态投影；
6. 追加 Task Event Journal 事件；
7. 如果需要外部宿主动作，写入对应 Host Command Outbox；
8. 提交事务。

其中任何一步失败，整个事务回滚。不能出现“任务已经显示启动成功，但启动事件没有保存”或“事件已经保存，但任务状态没改变”的半套结果。

### 6.2 幂等与并发

- 每个用户请求、Adapter 命令和 Host 回调都必须有稳定的 idempotency key。
- 同一 key + 相同规范化 payload：返回第一次的结果，不重复执行副作用。
- 同一 key + 不同 payload：返回 IDEMPOTENCY_CONFLICT，不允许复用 key 偷换请求。
- Event ID 必须唯一；同一个 Stream Sequence 只能对应一个事件。
- 同一 Task 的状态变化通过事务/CAS 排序，写入者必须基于最新 Task 状态处理。
- 两个并行 Lane 的事件可以按事务提交顺序追加到同一任务流，但各自 Fence 独立；Lane A 接管不改变 Lane B 的 Fence。
- 普通顺序 Lane 仍最多一个有效写入者。

### 6.3 Task Revision 不等于事件序号

普通进度、Execution 交接、检查点保存和事件增加不会改变 Task Revision。只有任务目标、范围、强制约束或验收标准实质变化才增加 Task Revision。

因此，Task Revision 用于判断“Agent 是否仍在按同一任务定义工作”；Stream Sequence 用于判断“这条任务历史排在该 Stream 的哪个位置”。

## 7. Host Command Outbox：宿主命令可靠投递

### 7.1 什么时候进入 Outbox

任何需要调用外部宿主并可能产生运行副作用的操作，都必须先在任务事务中形成持久化命令，再由后台 Dispatcher 发送。

例如：
- StartExecution；
- RequestCancel；
- RequestPause/Resume（仅宿主能力真实支持时）；
- QueryExecutionStatus；
- RequestHostCheckpoint（仅宿主支持时）。

发送网络请求之前，不能先把 Execution 改成已启动或已取消。

### 7.2 命令记录

每条命令至少应有：

- command_id：唯一命令 ID；
- command_type：命令类型；
- project_id/task_id/lane_id/execution_id；
- task_revision/fence；
- command_sequence：同一 Lane 内的命令顺序；
- idempotency_key：交给 Adapter/宿主去重的稳定键；
- payload_ref：必要参数引用，不重复存储完整 Task 或 Prompt；
- status、attempt_count、next_attempt_at；
- claim_owner、claim_lease_until；
- last_error_category、last_error_summary；
- created_at、last_attempt_at、acknowledged_at。

### 7.3 建议命令状态

| 状态 | 含义 |
|---|---|
| PENDING | 已持久化，等待发送 |
| CLAIMED | 已被某个 Dispatcher 领取 |
| DISPATCHING | 正在调用 Adapter |
| ACKNOWLEDGED | Adapter/宿主已确认收到命令；不代表 Agent 已开始 |
| RETRY_WAIT | 明确可重试的暂时错误，等待退避结束 |
| OUTCOME_UNKNOWN | 请求可能已被宿主执行，但河图没有收到可信确认 |
| NEEDS_RECONCILIATION | 需要先查询宿主真实状态，不能盲目重发 |
| STALLED | 自动投递尝试达到上限，命令仍保留并等待人工/恢复流程 |
| FAILED_PERMANENT | 宿主明确拒绝或能力不支持，不能自动重试 |
| CANCELLED | 命令尚未产生外部副作用且被安全撤销 |

ACKNOWLEDGED 只是命令送达确认；宿主是否实际启动 Execution，必须由后续 Host Event 或状态查询确认。

### 7.4 至少一次投递，而不是虚构 Exactly Once

河图无法在任意宿主内部替宿主保证真正的“外部副作用只执行一次”。实际采用：

- Outbox 至少一次投递；
- 稳定 command_id/idempotency_key；
- Adapter/宿主尽可能按该键去重；
- 发送超时后先查询宿主状态或按同一幂等键重试；
- 若宿主既不支持幂等键，也无法查询状态，则转 OUTCOME_UNKNOWN/NEEDS_RECONCILIATION，由授权流程核实，不自动再启动第二个 Agent。

不允许通过“本地只发送一次”来假装 exactly-once，因为进程可能在宿主执行成功后、河图记录确认前崩溃。

### 7.5 命令顺序

- 同一 Lane 的有副作用命令按 command_sequence 顺序执行。
- 前一条启动/取消等命令仍处于 OUTCOME_UNKNOWN 时，不发送会造成冲突的下一条同类命令，先做宿主状态核验。
- 不同 Lane 的命令互不阻塞。
- 一个 Agent 的启动确认异常不能阻止其他独立候选或其他子任务的命令继续派发。
- 任务结束、交接或 Fence 变化时，尚未发送且已经过期的旧命令必须重新校验；不能把旧 Fence 命令发给宿主。

### 7.6 自动重试策略（投递级，与执行级重试分离）

以下是首版建议默认值，需通过 Adapter 实测后校准：

- 对明确可恢复的网络错误、临时 5xx、限流：最多自动尝试 8 次；
- 默认退避序列：1 秒、5 秒、15 秒、60 秒、5 分钟、15 分钟、30 分钟、30 分钟；
- 宿主提供 Retry-After 时优先遵守，但不能早于其要求重试；
- 达到 8 次后标记 STALLED、报警并保留命令，不删除、不伪装成功；
- 连接恢复后先做状态核查，再决定是否恢复发送；
- 权限错误、参数错误、宿主不支持、用户取消等永久错误不自动重试；
- 结果未知时不走普通退避重发，必须先执行状态核查/去重。

这 8 次属于“命令投递级重试”；前一契约中的最多 2 次属于“Execution 级自动恢复重试”。二者不能相加变成无限创建新 Execution 的循环。

## 8. Host Event Inbox：宿主回调接收与确认

### 8.1 收到宿主回调的固定步骤

1. 验证回调来源、Adapter 身份、签名/令牌和作用范围；
2. 解析 project/task/lane/execution/host_execution 关联；
3. 用 (adapter_id, host_instance_id, host_event_id) 做幂等去重；
4. 先把原始回调的必要结构化信息持久化到 Inbox；
5. 持久化成功后，才向支持重试的宿主确认“已接收”；
6. 在独立处理事务中校验当前 Task Revision、Fence、Execution 和状态转换；
7. 验证通过后，原子更新 Execution/Task 投影、追加 Task Event、标记 Inbox 已应用；
8. 若进程在应用前崩溃，恢复扫描可以重新处理 Inbox；若应用后、回调确认前崩溃，重复回调由唯一键去重。

若宿主通过轮询接口而不是 webhook 返回状态，也必须使用同一套来源验证、事件去重和状态核验语义。

### 8.2 迟到、重复和乱序回调

- 重复 host_event_id：直接返回已处理结果，不再次改变任务状态。
- Host Event Sequence 小于等于该 Execution 已接受的最高序号：只记接收审计，不覆盖最新状态。
- Host Event Sequence 出现缺口：暂存后续事件，查询宿主当前状态或等待缺失事件；不能凭一个高序号状态快照推断所有中间事实。
- 旧 Fence/旧 Execution 的回调：持久化为 stale/rejected receipt，可审计，但不改变当前 Task、成果或有效执行状态。
- 不满足状态转换矩阵的回调：进入隔离/核验，不直接覆盖当前状态。
- 不能用回调到达时间决定哪个事件更新；网络晚到不是事实发生晚。

### 8.3 Host Adapter 必须报告真实能力

Adapter 能力至少逐项声明：
- 是否支持稳定请求 ID/幂等键；
- 是否能查询执行实例的当前状态；
- 是否能回传唯一 host_event_id 和单调序号；
- 是否提供独立进程/执行实例 ID；
- 是否支持取消、暂停、恢复、检查点；
- 是否支持独立工作区/worktree；
- 能否区分请求超时、限流、上下文溢出、认证错误和进程退出。

不支持的能力必须报告为不可用；不能用“Adapter 已发送请求”冒充“Agent 已启动/已停止”。

## 9. 内部事件消费者与幂等处理

内部消费者包括：
- Project Handoff Snapshot / Task Handoff Package 投影；
- Task Board / 当前状态视图；
- Token/费用/耗时统计；
- M5 监督与停滞检测；
- M4 Proposal/Decision 或 M1-C 项目记忆投影；
- 审计与通知服务。

规则：

1. 每个消费者有自己的 consumer_id 和处理游标/receipt。
2. 消费者先处理事件，再提交消费进度；本地数据库内可以在一个事务中更新投影和游标。
3. 消费者涉及外部服务时，必须使用自己的稳定幂等键或独立投递命令；不允许先推进游标再发外部请求。
4. 重复消费必须安全；消费者重启后可以从最后已确认位置继续。
5. 一个消费者失败不应阻塞其他无依赖消费者。
6. 投影可丢弃重建，Task Event Journal 不可因为投影重建而被删除。
7. 消费游标不是项目权威历史的一部分；项目迁移时可以重建，不强制原样搬运。

### 9.1 记忆投影与 M4/M1-C 的边界

Task 完成、成果被采纳或正式决策形成后，可以触发记忆投影：

- Task Event 只记录该事实和稳定引用；
- 正式成果正文通过 M1-C 可信写入入口保存为项目记忆；
- 需要 Proposal/Decision 流程时调用 M4；
- 由 M1 Storage 写入产生的 digest/index/gc Outbox 仍按原有记忆 Outbox 处理；
- M5 不直接 INSERT Memory Node、M4 Proposal 表或 M3 Outbox 表。

记忆投影是独立消费者，失败时记录 MEMORY_PROJECTION_PENDING 并重试。Task 已通过任务验收，不代表记忆投影已完成；二者状态分开。是否将“正式记忆投影完成”设为首版发布门槛，应在 M5 端到端验收中明确。

## 10. 与 M3 Outbox 的正式集成边界

### 10.1 保持两个业务域

| 能力 | 归属 | 数据内容 | 主要消费者 |
|---|---|---|---|
| 记忆 Outbox | M1/M3 | digest/index/gc 等记忆后台工作 | Digest/Index/GC Workers |
| Task Event Journal | M5 | Task/Assignment/Execution/Checkpoint/Acceptance 等项目任务事实 | M5 内部消费者、接续包和审计 |
| Host Command Outbox | M5 | 需要发给宿主的启动/取消/查询等命令 | Host Adapter Dispatcher |
| Host Event Inbox | M5 | 宿主对命令的确认和执行状态回调 | M5 状态核验器 |

### 10.2 允许复用什么

未来可以在代码层复用经过抽象验证的通用能力，例如：
- 原子领取与租约；
- 有界并发 Worker；
- 退避重试与 Retry-After；
- 幂等处理；
- 失败分类、STALLED/死信告警；
- 指标与可观测性。

但必须让任务命令使用自己的类型、权限校验、表/命名空间、状态机、幂等键和消费协议。复用的是通用执行算法，不是把 Task 记录伪装成 Memory Outbox 记录。

### 10.3 禁止事项

- 不把 Task Event 写入 M3 Session RAW；
- 不让 Session Digest 自动总结 Task Event 并将其写成用户语义记忆；
- 不让 Digest Worker 负责 Task 调度、Agent 选择或 Execution 状态转换；
- 不让 M5 直接消费或修改 M3 的内部数据库表；
- 不为了 M5 随意扩展当前 Memory Outbox 的 kind 白名单或放宽 entity_id 授权校验；
- 不把 M3 的 Digest watermark 当成 Task Event 的顺序号；
- 不把任务完成、宿主命令发送、记忆投影完成合并成一个状态。

## 11. 事件恢复、崩溃与失败场景

| 故障时点 | 预期结果 | 恢复方式 |
|---|---|---|
| 任务事务提交前进程崩溃 | 状态、事件、命令均未提交 | 调用方用同一幂等键重试 |
| 状态更新成功但事件插入失败 | 不允许出现 | 同一事务整体回滚 |
| 事件保存成功但命令未保存 | 不允许出现 | 状态+事件+命令同事务 |
| 事务已提交，Dispatcher 尚未发送就崩溃 | 命令仍为 PENDING/可过期领取状态 | 重启扫描后领取 |
| 宿主已执行，河图发送确认前崩溃 | 命令结果可能未知 | 同一幂等键去重或查询宿主，不盲目新启动 |
| Host 回调写入 Inbox 后、状态应用前崩溃 | Inbox 仍可重放 | 恢复 Worker 重新应用 |
| 状态已应用但回调确认丢失 | 回调可能再次送达 | host_event_id 唯一键去重 |
| 同一 Host Event 重复 10 次 | 只应用一次 | 幂等键与事务约束 |
| Host Event 乱序/缺序号 | 不覆盖较新的状态 | 暂存、核验、按序处理 |
| 一个 Lane 的命令投递卡住 | 该 Lane 进入核验/暂停 | 其他独立 Lane 继续 |
| M5 内部消费者失败 | Task Event Journal 不丢失 | 依消费者游标重试 |
| M4/M1-C 记忆投影失败 | Task 事实仍可追溯，投影状态为 Pending | 幂等重试或人工恢复 |
| 磁盘满/DB busy/事务失败 | 不向 Agent/宿主谎报状态已改变 | 失败关闭，恢复后从持久化记录继续 |
| 项目从 A 迁移到 B | 事件历史继续保留 | 新设备重建本地投影和消费者游标 |
| 导入含未确认宿主命令 | 不自动重新发送 | 标为 NEEDS_RECONCILIATION，先查询宿主 |

## 12. 多 Agent 并行与状态顺序

- Task Event Journal 可以记录同一 Task 下多个独立 Lane 的事件。
- 一个 Lane 的命令顺序、Fence 和 Host Event Sequence 独立维护。
- 同一 Task 的事件提交可以有统一的 Stream Sequence，但这只代表该 Stream 中的数据库接受顺序，不代表所有 Agent 的真实执行时间顺序。
- 不同 Lane 的事件通过 lane_id、execution_id、causation_id、parent_event_ids 关联。
- Agent A 的单次 API 请求超时只更新请求/健康记录；不直接创建 ExecutionFailed 事件。
- 一个 Agent 被确认退出时，产生对应 ExecutionInterrupted/Failed 事实；不自动令整个 Task Failed。
- 一个子 Task 阻塞，仅影响依赖它的子任务。
- 独立候选的提交、评分和选举按选举契约管理；一个候选 Lane 的事件故障不得清空其他候选。
- 进入方案整合时，旧候选 Lane 转只读；整合者在新的 Lane 中提交正式成果。
- 所有重要事件必须通过当前 Task Revision 和 Lane Fence 校验；仅有正确 Event ID 不代表有权修改当前状态。

## 13. 项目迁移与跨设备事件处理

项目记忆迁移契约已确定完整项目包携带正式项目记忆和任务连续性。事件与 Outbox 按以下规则区分：

### 13.1 必须随完整项目包迁移

- 已接受的 Task Event Journal 事件及其源 Stream ID/Sequence；
- Task/Assignment/Execution 的当前投影和状态来源；
- Host Event Inbox 中对状态核验有必要的已处理/未解决接收记录；
- 任务检查点、正式成果和证据引用；
- 未解决异常、执行状态 UNKNOWN、最后一次可信 Host 状态和 host_execution_id；
- 对未完成命令的 command_id、idempotency_key、命令类型和最后确认状态摘要。

### 13.2 不得原样作为可执行队列迁移

- Dispatcher 的 claim_owner、lease_until 和本机 Worker 锁；
- 旧设备的本地重试定时器和正在执行的网络请求；
- 只对旧设备有效的进程句柄、绝对路径和本机 Adapter 配置；
- 不可信的凭据、密钥和宿主认证信息。

### 13.3 导入后的处理

- 已完成/已确认的历史事件作为只读历史导入；
- 完成事件去重和因果关系校验；
- 内部消费者投影和游标由目标设备重建；
- 命令 PENDING/CLAIMED/DISPATCHING 若来源于旧设备，导入后统一标记 NEEDS_RECONCILIATION，不得直接重新发送；
- Execution 若当时为 RUNNING/UNKNOWN，目标设备必须查询宿主或执行授权接管核验；不能仅凭导入包声称旧 Agent 仍在运行或已经停止；
- 若无法访问原宿主，按执行异常恢复契约处理，必要时使用独立工作区接管；
- A→B→A 往返时，Event ID 相同且内容哈希相同的事件去重；同 Event ID 不同载荷隔离；不同 Stream 的事件按因果关系合并。

## 14. 数据安全、权限和 M2 删除

- TaskEvent 的读取和写入使用 M5 任务权限；记忆读写继续使用 M1-C AuthContext，不以 memory:write 代替 task:dispatch 或 task:assign。
- 一个 Agent 有权读取 Task，不代表它有权发出宿主命令、撤销他人 Fence 或批准成果。
- Host Adapter 只接收完成此次动作所必需的最少字段，不能获得整库历史或超出权限范围的项目记忆。
- Event payload 不保存完整 Prompt、私有推理和不必要敏感正文。
- 成果、证据、附件和摘要正文属于 M2 管理的内容对象；事件只保留稳定引用和必要的非敏感状态字段。
- Forget/Purge 后，所有消费者必须重新鉴权；相关摘要、索引、缓存和记忆投影按 M2 处理。
- 事件日志不得成为已删除内容的隐藏副本。若事件中确有不可避免的敏感字段，必须在 Schema 阶段给出可审计的脱敏/清理映射，不得用“事件不可变”绕过用户删除承诺。
- 删除后保留的操作审计只允许保留最小、非内容性元数据，并以 M2 的正式规则为准。

## 15. 保留、性能与资源效率

### 15.1 不把每个活动细节永久写入事件日志

| 信息 | 建议处理 |
|---|---|
| Task/Assignment/Execution 状态变化 | 每次都持久化事件 |
| 交接/检查点/成果/验收 | 必须持久化 |
| 30 秒心跳 | 更新执行健康/租约记录，不逐条产生 Task Event |
| Token 流式增量 | 聚合到请求/阶段统计，不逐 token 持久化 |
| 普通进度文本 | 由 Agent 汇总；重要变化时写结构化进度事件 |
| 10 分钟轻量检查点 | 依执行恢复契约保存，不调用大模型生成长文本 |
| 宿主原始日志 | 默认不完整复制到 Task Event；按需采集、脱敏、限期保留 |

建议普通进度事件同一 Execution 默认至少间隔 60 秒再写入，重大阶段变化、阻塞、风险和成果事件不受此限制。实际阈值可按宿主能力配置。

### 15.2 事件大小与消费者背压

- Event payload 使用有版本的结构化对象，首版建议常规事件不超过 16 KiB；大型正文必须放到 M2 管理的 Blob/成果对象。
- 一个消费者积压不能反向阻塞 Task 状态写入；消费者应独立限流、追赶和告警。
- 对记忆投影、统计和通知等非关键消费者，允许延迟处理；对宿主命令发送、执行权撤销和重大安全状态，必须维持可靠处理。
- 按 Task、Lane、消费者记录事件数量、积压量、最老未处理事件年龄、重试次数、STALLED 数量、处理延迟和失败分类。
- 不以无限增加轮询频率解决积压；使用有界批量、退避和唤醒机制。

### 15.3 保留原则

- Task Event Journal 的有效业务历史随完整项目记忆迁移，不能按普通 Outbox 的短期投递状态 TTL 清理。
- Host Command Outbox 的成功投递记录可在事件和审计已有必要事实后按保留策略压缩；未确认、STALLED 和 OUTCOME_UNKNOWN 项不能自动删除。
- Host Event Inbox 的重复回调原文只需保留核验所需最小字段/哈希；不保存无必要的完整宿主日志。
- 内部消费者 Receipt/Checkpoint 可重建，清理时不能删除源事件。
- 任何自动清理均须先满足 M2 和项目迁移契约；不允许因队列积压而自动丢弃任务事件。

## 16. Schema 版本与升级

- 每个 Task Event 必须包含 event schema version。
- 原始事件保持不可变；字段变化通过显式 upcaster/兼容映射提供读取视图，不原位改写旧事件。
- 目标设备遇到不认识的关键事件类型或不支持的 schema version 时，隔离相关 Task Stream，并阻止该 Stream 自动重放/状态重建；不能静默跳过后继续运行。
- 不认识的非关键扩展字段可按 Schema 兼容规则忽略，但必须保留原始载荷供后续升级。
- 完整项目包导入前必须检查最低/最高兼容版本和所需 upcaster；升级失败时回滚 staging，不得生成半套权威任务状态。
- 命令 Schema 也必须版本化；旧版命令不能在新 Adapter 上未经转换直接执行。

## 17. 首版默认值与 GUI 观测要求

此前执行恢复契约的心跳、租约、执行级重试和检查点参数继续生效，本契约不另设一套重复参数。

本契约新增的首版建议项：
- 单个普通进度事件最小写入间隔：60 秒；关键事件立即写入；
- Task Event 常规 payload 建议上限：16 KiB；
- 宿主命令投递自动尝试：最多 8 次，按 1s/5s/15s/60s/5m/15m/30m/30m 退避；到达上限为 STALLED，不删除；
- 命令结果 UNKNOWN 时必须先状态核查，不按普通重试处理；
- 每 Lane 命令有序；独立 Lane 之间不互相阻塞。

GUI/监控界面至少显示：
- Task Event 总数、最近事件和源 Stream；
- 每个 Lane 当前 Fence、Execution 和最新状态事件；
- 每条 Host Command 的状态、尝试次数、下次尝试时间和最后错误分类；
- Host Event Inbox 重复/迟到/拒绝/缺序号数量；
- 各消费者积压量、最老未处理时间和处理失败情况；
- 记忆投影是否 Pending/Completed/Failed；
- 导入项目的未解决命令、未知 Execution 和需要人工核查的事项。

这里的 8 次命令投递重试和 60 秒进度事件间隔是本轮新提出的默认建议，不是用户此前已经确认的全局运行参数；需在 Adapter 实测后复核。

## 18. 首版验收场景

| ID | 场景 | 必须通过的结果 |
|---|---|---|
| EVT-01 | 创建 Task 并启动 Execution | Task 状态、Task Event 和 Host Command Outbox 原子提交 |
| EVT-02 | 故意让事件写入失败 | 整个 Task 状态事务回滚，无半套状态 |
| EVT-03 | 事务提交前进程崩溃 | 状态/事件/命令都未提交；同一幂等请求可安全重试 |
| EVT-04 | 事务提交后、Dispatcher 发送前崩溃 | 命令重启后仍可被领取，不丢失 |
| EVT-05 | 宿主执行成功但确认响应丢失 | 识别 OUTCOME_UNKNOWN；查询/去重，不重复启动第二个 Agent |
| EVT-06 | 同一 command_id 重复投递 | Adapter/宿主去重或返回原 host_execution_id，不创建重复执行 |
| EVT-07 | 宿主不支持幂等键且无法查询状态 | 阻止自动重发，升级 NEEDS_RECONCILIATION |
| EVT-08 | Host 回调重复 10 次 | 只应用一次，回调可幂等确认 |
| EVT-09 | Host 回调先存 Inbox、后处理前崩溃 | 重启后从 Inbox 恢复并且只应用一次 |
| EVT-10 | 先收到 Host Sequence 12、后收到 11 | 不用晚到的 11 覆盖最新状态，按序核验 |
| EVT-11 | 收到旧 Fence 的 Agent A 回调 | 仅保存拒绝/迟到审计，不改变 Agent B 的有效状态 |
| EVT-12 | Lane A 命令长期 STALLED | Lane B 和其他独立子任务继续 |
| EVT-13 | M5 内部消费者处理同一事件两次 | 投影/统计不重复累加，消费游标与副作用一致 |
| EVT-14 | M4/M1-C 记忆投影失败 | Task 事实仍可追溯，Memory Projection 单独 Pending 并可重试 |
| EVT-15 | Session Digest 正常处理用户 RAW | 不读取 Task Event Journal，不把 Task Event 当作用户会话 RAW |
| EVT-16 | Task 完成触发正式记忆投影 | 使用 M1-C/M4 入口，不直接写内部表；M1 自己产生记忆 Outbox 项 |
| EVT-17 | 两个 Agent 在不同 Lane 并行提交事件 | Fence 独立；状态事件均保留；不建立 Project 全局锁 |
| EVT-18 | A 导出完整项目、B 导入 | 事件历史完整，旧设备 claim lease 不被复用 |
| EVT-19 | 项目包含有 PENDING/CLAIMED/DISPATCHING 命令 | 导入标记 NEEDS_RECONCILIATION，不自动发送旧命令 |
| EVT-20 | 项目导入时包含 UNKNOWN Execution | 目标设备查询宿主或走授权隔离接管，不假定其已停止 |
| EVT-21 | 同 Event ID 相同 payload hash 重复导入 | 去重，不重复应用状态 |
| EVT-22 | 同 Event ID 不同 payload hash | 隔离冲突，不静默选取一份 |
| EVT-23 | 双设备离线分叉产生不同 Stream | 两边事件均保留；互斥状态需显式解决 |
| EVT-24 | Task Event payload 携带大段 Prompt/日志 | Schema/写入层拒绝或要求转为 M2 管理的内容引用 |
| EVT-25 | 消费者持续失败 | 积压可观测，不阻断不依赖该消费者的 Task 执行，也不删除源事件 |
| EVT-26 | 未知关键 Event Schema 导入 | 隔离受影响 Stream，阻止自动重放，给出兼容性错误 |
| EVT-27 | 命令连续 8 次暂时发送失败 | 进入 STALLED 并报警，命令和事件均保留 |
| EVT-28 | 普通心跳持续每 30 秒上报 | 不产生每次心跳的永久 Task Event；执行健康状态可观察 |
| EVT-29 | Task Revision 更新后仍有旧 Revision 命令待发 | 发送前复核，旧命令撤销或转核验，不执行过期任务定义 |
| EVT-30 | Forget/Purge 删除成果正文 | Task Event 不包含正文副本；消费者、摘要、缓存和索引不能复活内容 |

## 19. 与其他契约的关系

- TASK-HANDOFF-CONTRACT.md：定义 Task/TaskRequest/Assignment/Execution 身份和交接关系。
- EXECUTION-RECOVERY-CONTRACT.md：定义 Task Revision、Lane/Fence、心跳、租约、异常核查和执行级恢复；本契约负责把其状态变化可靠记成事件并安全派发宿主命令。
- SOLUTION-ELECTION-CONTRACT.md：定义候选提交、评分、投票和胜出验收；选举事件沿用 Task Event Journal，不另建一套持久化历史。
- PORTABLE-PROJECT-MEMORY-CONTRACT.md：定义事件历史跨设备携带、因果合并，以及导入时旧命令不能盲目重放。
- M1-C：提供任务权限和项目记忆的可信读写入口；任务动作授权不能从 memory:write 推导。
- M2：管理正式记忆内容、附件和衍生摘要的生命周期；Task Event 不得成为删除残留副本。
- M3：管理用户 RAW/Session Digest 和记忆后台 Outbox；可以提供经过抽象验证的可靠 Worker 技术，但不拥有 M5 Task Event 的业务语义。
- M4：处理正式 Proposal/Decision；M5 记录任务事实并调用 M4，不复制 M4 状态机。
- Host Adapter：对外命令和回调的唯一可信边界；河图不能虚报宿主能力。

**本契约只冻结任务事件/命令的产品语义、可靠性不变量和首版验收要求。具体表结构、索引、事务边界、API、错误码、Worker 和 M3 共用代码的抽象方式，必须在六项跨模块契约完成后，结合最新代码基线另行设计和审查。未经用户明确授权，不得开始生产代码或数据库迁移。**

## 13. 与 M5 任务动作授权的集成

Task Event Journal 和 Host Command Outbox 只能记录、保存已获授权的业务动作，不能成为授权来源。事件被成功写入不代表动作本身有权执行。

1. 创建 Task 状态变更、对应 Task Event 和 Host Command 的事务，必须在权威服务边界完成身份、项目范围、动作 Grant、必要审批、Task Revision、Lane/Fence 和状态校验。
2. 授权检查不能只发生在 UI、模型提示词或事务开始之前；可能影响写入的 Grant 撤销版本、成员资格、当前 Assignment 和 Fence 必须在权威事务内重新验证。
3. 事务失败或授权失败时，Task 状态、Task Event 和 Host Command 一起回滚；不得留下可被 Dispatcher 领取的未授权命令。
4. Dispatcher 只能消费已经由合法业务流程写入的命令；不得根据 Scheduler 自由文本、Agent 输出或回调 payload 临时创造授权。
5. Host Adapter 的凭证仅允许执行该条已授权命令，不提供项目级读取/分配/审批能力；Host Event Inbox 的来源认证与业务授权是两项不同检查。
6. 回调可以证明宿主报告了某个事实，但不能证明用户批准、Task 验收或 M4 Decision 已通过；这些必须回到相应权威服务验证。
7. 授权撤销后，尚未派发的命令应阻止领取；已派发或结果未知的命令进入核查/取消流程，不能伪装成未执行。

完整主体、动作矩阵、Grant、用户确认和验收规则见 [TASK-AUTHORIZATION-CONTRACT.md](TASK-AUTHORIZATION-CONTRACT.md)。本节为跨契约边界，不冻结具体授权凭证或数据库字段。


## 15. Host Adapter 能力与命令语义的交叉约束

- Host Command Outbox 负责保存已授权命令，不负责证明宿主具备对应能力。
- Dispatcher 领取命令前必须确认目标 Adapter/Host Instance 处于允许状态、协议兼容、所需 capability 已验证且当前可用；能力未知/降级或版本快照变化时，命令不得直接派发。
- Adapter 对 START_EXECUTION 返回 ACCEPTED 只表示宿主接收，不代表 Agent 已运行；真实 Started 事实必须由可认证 Host Event 或查询结果确认。
- 发送前再次核验命令 Grant、Task Revision、Assignment、Execution、Lane/Fence 和 capability snapshot；提交后出现能力漂移或结果未知时进入核查，不盲目重发。
- Host 不支持 CANCEL/PAUSE/RESUME 时，不能创建伪成功状态。用户取消请求与宿主确认停止必须分开记录。
- 完整能力状态和 Scheduler/Dispatcher 门禁见 [HOST-ADAPTER-SCHEDULER-CONTRACT.md](HOST-ADAPTER-SCHEDULER-CONTRACT.md)。

本节不修改本契约既有的状态/事件/命令原子性要求，也不把 Adapter 能力目录当作授权表。


## 16. M2 删除事件与 Task Event / Outbox 的交叉规则

Task Event Journal 记录任务事实，不是 M2 删除账本；两者必须通过稳定引用协作，但不能共用状态机。

1. Task Event 的正文、Prompt、日志和附件不得直接存入不可变事件 payload；使用 M2 管理的 Content Object/Blob 引用。
2. M2 Deletion Event 提交后，Dispatcher、Task Event Consumer、Digest/Index/Embedding Worker 和 Handoff/Checkpoint 投影必须在最终提交前重新检查删除版本。
3. 已排队的 Host Command 若其 Context Manifest 引用被 Purge 内容且尚未发送，必须取消/失效；已发送命令进入外部核查/删除流程。
4. Event Journal 可保留不含正文的历史状态事实，例如“某项成果已提交/被删除”；若历史 payload 含正文，应转为 REDACTED/TOMBSTONED 投影并删除对应 M2 内容对象。
5. Outbox payload 不得成为已删正文副本；项目/Owner 级 Outbox 即使 entity_id 不等于被删 Node，也必须按资源引用/删除版本在消费端过滤。
6. Purge Event 与普通 Task Event 的身份、权限和数据保留政策分离；M5 不得自行清除 M2 Ledger 或标记 M2 Purge 完成。
7. Worker 的成功回执只证明该消费者负责的副本已处理；M2 汇总所有副本回执后才能更新整体删除状态。

详细删除范围、状态机和验收见 [DATA-DELETION-PROPAGATION-CONTRACT.md](DATA-DELETION-PROPAGATION-CONTRACT.md)。
