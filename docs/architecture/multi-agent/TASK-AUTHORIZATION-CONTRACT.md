# 河图 HeTu：M5 任务动作权限与授权边界契约 v1.0

> 状态：首版安全架构建议稿，待独立架构审查；不是用户已确认的产品决策，不构成 AuthContext、数据库 Schema、API 或代码实现冻结。
> 适用范围：M5 Task、TaskRequest、Assignment、Execution、Task Event、Host Command、成果验收、项目导入导出与设备接回。
> 上游依据：D-01 至 D-06、M1-C 当前 AuthContext、TASK-HANDOFF、EXECUTION-RECOVERY、TASK-EVENTS-OUTBOX 与便携项目记忆契约。
> 核心原则：**身份不等于权限；项目成员不等于任务管理员；能写记忆不等于能调度 Agent；模型建议不等于授权；Host Adapter 不得持有项目级通用权限。**

## 1. 本契约要解决什么

河图不能只判断“这个 Agent 是否属于当前项目”，还必须逐个判断：

- 谁可以创建任务、查看任务或把任务分配给其他 Agent；
- 谁可以接受任务、启动执行、提交检查点和交付成果；
- 谁可以批准成果、取消执行、撤销执行权或强制接管；
- 谁可以导入、导出项目以及把已交付设备重新接回；
- 哪些动作必须由用户本人确认，哪些可以在用户预先授权的范围内自动完成；
- Host Adapter 收到命令后，凭什么相信这条命令确实得到授权。

本契约建议将 M5 权限独立为任务协调领域的授权机制，并通过可信身份服务确认调用者身份。它不取代 M1-C 的记忆权限，也不让 M5 重做 M1-C 的身份验证。

## 2. 现有 M1-C 权限边界：必须保留，不应混用

当前分支的 `src/auth/context.ts` 定义：

- `ownerId` 是工作空间边界，不是 Agent ID，也不能直接当成某个项目的项目所有者；
- `agentId` 是 Agent 的逻辑身份/人格归属；
- `projectIds` 是经过可信成员关系验证后，该 Agent 可访问的项目范围；
- `capabilities` 当前只表达记忆操作能力，例如 `memory:write`、`memory:supersede`、`memory:minimize`、`memory:revive`、`memory:purge`；
- 存储层要求调用方提供由可信服务验证构造的 AuthContext，缺失或不完整时失败关闭。

因此，以下推导一律禁止：

1. 拥有 `memory:write` 不代表拥有 `task:create`、`task:assign`、`task:dispatch` 或 `task:cancel`。
2. 出现在 `projectIds` 中只说明项目范围成员资格，不代表具有项目管理、任务分配、审批、导出或接管权限。
3. 拥有 Agent 身份不代表该 Agent 的所有安装实例、设备或宿主进程都自动拥有同等权限。
4. 项目所有者、工作空间所有者、Task 创建者、Task 负责人是不同概念，不能仅凭同一个 ID 字段互相替代。
5. M5 不得修改或绕过 M1-C 的敏感级、可见性、私有记忆和存储层授权过滤。

M5 可以复用 M1-C 已验证的身份和项目成员查询结果，但必须另行检查任务动作授权。具体如何在服务层承接，须结合 M1-C 最新冻结设计另行审查。

## 3. 授权判断模型

每次受保护操作都必须同时通过以下判断：

| 层次 | 要回答的问题 | 失败时 |
|---|---|---|
| 身份认证 Authentication | 调用者究竟是谁？Token/Adapter 身份是否可信、有效、未撤销？ | 拒绝，不能靠请求参数自报身份 |
| 资源范围 Scope | 调用者是否属于该工作空间/项目，并且该资源确实属于此项目？ | 拒绝，不得跨项目或跨工作空间 |
| 动作授权 Authorization | 这个主体是否被明确授予当前动作，且授权条件仍然有效？ | 拒绝并记录原因 |
| 状态与执行权校验 State/Fence | Task 状态、Assignment、Execution、Revision、Lane/Fence 是否允许当前动作？ | 拒绝或进入核查，不得强行改写 |
| 审批门禁 Approval | 该动作是否需要用户或独立审批者事先确认？确认是否针对当前资源和动作？ | 保持待批准，不得先执行后补批 |

**默认拒绝（deny by default）**：没有明确授权、授权来源不明、资源范围不明、策略版本不兼容、授权已撤销、状态不允许或授权服务不可用时，一律拒绝有副作用的操作。不得用“模型判断成功”“Agent 说用户同意了”或“历史上做过类似操作”代替授权。

### 3.1 授权来源优先级

授权只允许来自以下可信来源：

1. 已认证用户的明确操作或配置；
2. 可信项目成员/角色服务中的有效授权；
3. 用户或项目授权者创建的、范围明确的委托 Grant；
4. 已获授权的任务流程产生的、受限且可验证的执行 Grant；
5. 系统内部服务凭已验证的 Grant 执行被委托的技术动作。

Agent 自然语言输出、模型分数、Scheduler 建议、Task 描述、普通文件内容、宿主回调 payload 和导入包中的自述角色都不是授权来源。

## 4. 主体身份与权限角色

以下是建议的主体分类和角色预设。角色名称是给 GUI/权限管理使用的语义模板，不应直接作为无范围的超级权限；最终仍需拆成动作能力并绑定资源范围。

| 主体/角色 | 身份来源 | 默认权限边界 | 明确禁止 |
|---|---|---|---|
| 已认证用户 / 工作空间所有者 | 用户登录身份与服务端验证的工作空间关系 | 管理其工作空间内项目；项目级高风险操作仍须满足对应项目归属/策略 | 不能越过 M2 删除规则或跨越工作空间边界 |
| 项目所有者 / 项目管理员 | 可信项目成员关系与显式角色授予 | 管理项目成员、项目策略、任务分配；可以按授权管理项目导入导出 | 不因项目管理身份自动获得其他 Agent 的私有记忆 |
| 项目协调 Agent Coordinator | 用户/项目所有者显式委托，且限定项目/任务/动作 | 可在委托范围内创建任务、提出分工、分配允许的 Agent、组织进度 | 不得自我提升、扩大委托范围、批准重大决策或强制接管未授权任务 |
| 执行 Agent Executor | 有效 Assignment + Agent 身份 + 当前 Execution/Fence | 读取被分配任务所需信息、接受任务、更新进度、提交检查点与成果 | 不得分配他人、改写其他 Execution、批准自己的成果或撤销其他 Agent 执行权 |
| 只读 Agent Viewer | 项目成员和只读 Grant | 读取被授权的 Task 摘要及获准引用 | 不得产生任务或宿主副作用；对关联记忆仍受 M1-C 过滤 |
| 指定审核 Agent Reviewer | 独立审核委托，绑定待审成果/Task | 对指定交付物给出验收意见；可按授权提出通过/拒绝建议 | 默认不得审核自己的提交；不能替代 M4 重大决策批准 |
| Scheduler / 模型 | 模型推理输出，不作为可信主体 | 只能提出执行模式、Agent 候选、子任务、优先级和恢复建议 | 无权直接授予自己或他人权限、批准、派发或接管 |
| HeTu 内部服务 / Worker | 独立服务身份与最小服务凭据 | 执行已授权流程的状态投影、事件消费和命令投递 | 不得以“系统内部”身份绕过用户授权与状态检查 |
| Host Adapter 安装实例 | 经注册、认证的 Adapter/Host 实例身份 | 接收发给本实例的最小化命令；回传经过认证的宿主事实 | 不得浏览项目全量数据、分配 Agent、审批成果、改变 Task 权限 |

### 4.1 逻辑 Agent 与运行实例必须分开

至少区分：

- `agent_id`：逻辑 Agent 身份；
- `agent_instance_id`：某一次安装/运行实例；
- `host_adapter_id` / `host_instance_id`：宿主适配器及宿主安装实例；
- `execution_id`：一次具体执行；
- `grant_id`：某个明确授权记录；
- `project_id`、`task_id`、`lane_id`：资源范围。

同一个逻辑 Agent 在两台设备上运行，不代表两个实例可以互相冒充。授权需要绑定足够的主体与资源字段，至少保证旧实例、旧设备或旧 Execution 不能借用新执行者的权限。

## 5. 任务动作授权矩阵（首版建议）

下表是默认授权建议。项目可以在不违反安全底线的前提下缩小范围；放宽高风险权限必须由有权用户明确配置，并留下可审计记录。

| 动作 | 默认允许的主体 | 必须满足的条件 | 默认禁止 |
|---|---|---|---|
| 创建 Task / 关联 TaskRequest | 用户、项目管理员；获委托的 Coordinator | 项目范围明确；任务目标/来源可追溯 | 普通 Executor/Viewer 自动创建并派发他人任务 |
| 读取 Task | 项目成员；或被授予该 Task 的 Agent | 项目成员资格、Task 范围、内容敏感级及关联记忆读取均通过校验 | 仅凭知道 task_id 就读取；跨项目 IDOR |
| 规划/拆分 Subtask | 用户、获委托 Coordinator；Scheduler 仅提案 | 依赖、任务边界、资源冲突和权限由确定性规则核验 | Scheduler 自己创建有效 Assignment 或越权改变 Task 范围 |
| 分配/改派 Agent | 项目所有者/管理员；明确获得 task:assign 委托的 Coordinator | 目标 Agent 是项目有效成员；能力/可用性合格；Assignment 与当前 Task Revision 匹配 | Executor 给自己或其他 Agent 任意加权；模型自行改派 |
| 接受 Assignment | 被分配的 Agent 本身 | 通过该 Agent 的可信身份认证；Assignment 未过期/撤销；身份与目标 Agent 匹配 | 其他 Agent 或 Host Adapter 代替目标 Agent 接受 |
| 派发 Host Command | HeTu Dispatcher/协调服务 | 上游 Task/Assignment 已获授权；必要审批已完成；命令绑定 Agent、Host、Execution、Fence 和幂等键 | Agent/模型直接调用 Host Adapter 绕过 Dispatcher；无有效 Grant 的命令 |
| 进度/检查点/成果提交 | 当前 Execution 对应的 Agent | Assignment 有效；Execution 仍有效；Task Revision、Lane/Fence 匹配 | 已撤销/过期/旧 Fence 执行者写入；其他 Agent 代交冒名成果 |
| 验收/拒绝交付物 | 用户、明确指定 Reviewer；有限低风险场景的获委托审核流程 | 审核者与提交者适当隔离；验收标准已冻结；意见有证据 | 默认由提交者自我批准；模型单独批准重大成果 |
| 取消请求 | 用户、项目管理员；当前 Executor 可提出请求 | 请求必须记录原因；请求本身不等于宿主已经停止 | Executor 将“请求取消”伪装成“已取消” |
| 发送宿主取消命令 | Dispatcher/协调服务 | 存在有效的取消批准/策略；宿主确实支持取消；命令有幂等与回执 | 模型或 Adapter 自行决定取消；把已发送当作已停止 |
| 强制接管 UNKNOWN Execution | 默认用户/项目所有者；管理员或自动恢复仅在用户预授权的精确策略范围内 | 完成执行状态核查；授权撤销旧 Fence；新 Execution 使用隔离工作区；记录接管原因 | Agent 自行接管；只因租约过期就接管；新旧 Agent 共用可写目录 |
| 撤销 Fence | 作为已授权的接管/取消/改派事务的一部分，由协调服务执行 | 同一事务验证操作者 Grant、Task Revision、Lane 当前 Fence 和接管条件 | Agent 自行撤销自己的旧 Fence 或他人的 Fence |
| 批准正式 Decision | M4 的授权审批主体，通常是用户或明确委托的决策批准者 | 通过 M4 Decision 服务；重大决策遵守用户批准要求 | M5 Scheduler/平均分/普通 Reviewer 直接写成正式 Decision |
| 干净项目导出 | 用户、项目所有者或明确委托的导出者 | 仅导出允许交付的项目文件；过滤私密本机数据和凭据 | Agent 以任务执行权限导出整个工作空间 |
| 完整项目记忆导出 | 用户/项目所有者，或明确获得完整导出权限的管理员 | 对项目全部待导出数据做权限、敏感级与 M2 状态检查；不含 Agent 私有记忆和凭据 | 因为有 Task read 就获得完整记忆包导出权 |
| 项目导入 | 用户/项目所有者或明确委托的项目管理员 | 校验 Project ID、origin fingerprint、包完整性、M2 删除标记和兼容性 | Agent/Adapter 通过回调或普通任务写入导入整个项目 |
| 设备 RECLAIM / 恢复写权限 | 用户/项目所有者 | 用户明确操作；校验来源设备 HANDOFF_READ_ONLY 状态与事件分叉 | Agent 自行解除只读；导入包自称“已获许可” |
| 修改项目运行策略 | 用户/项目所有者；显式委托的管理员 | 新值通过安全不变量检查；记录策略版本与生效范围 | Scheduler/Executor 修改全局策略；关闭强制权限、Fence、关键检查点和隔离接管 |

### 5.1 角色权限不是静态超级角色

建议提供 Owner/Admin/Coordinator/Executor/Reviewer/Viewer 等 GUI 预设，但保存和执行时必须展开为具体权限、作用范围和限制条件。不能让一个 `role=admin` 字符串绕过项目关系、Task 状态、Fence 或 M2/M4 服务边界。

尤其需要区分：

- **项目管理员**可以管理项目任务，不因此拥有工作空间内所有项目的权限；
- **Coordinator Agent**可以组织任务，不因此可以审批重大决定；
- **Executor Agent**只能对当前获分配的 Task/Execution 执行允许动作；
- **Reviewer Agent**只对指定成果进行审核，不因此有权派发或接管执行；
- **系统 Worker**可以完成获授权命令的投递，不因此拥有产生该命令的业务决定权。

## 6. 高风险操作与用户确认门禁

首版建议将以下动作列为高风险动作：

1. 强制接管状态未知、可能仍在运行的 Execution；
2. 撤销其他执行者的有效执行权或改变负责人；
3. 向宿主发送终止/取消命令；
4. 批准不可逆、对外发布、删除数据、修改安全边界或重大架构决策；
5. 完整项目记忆导出、跨来源项目导入、设备 RECLAIM；
6. 修改项目授权成员、角色、委托范围或运行安全策略。

默认规则：

- 高风险动作由用户本人确认；项目管理员只有在用户明确委托了对应动作和范围时才可执行。
- 为支持真正自动化，用户可以预先配置范围严格、期限明确、可撤销的自动恢复策略；这属于用户事先授权，不是模型临时自我批准。
- 对未知状态执行接管时，必须按 EXECUTION-RECOVERY 契约核查宿主；撤销旧 Fence 后给新执行者创建隔离工作区。授权成功不代表旧进程已停止。
- “取消请求已记录”“取消命令已发送”“宿主确认停止”“Execution 已进入终态”必须分别记录，不能合并为一个成功状态。
- 用户确认必须绑定具体项目、Task/Execution、动作、对象和有效期限；不能把一次确认泛化为未来所有任务的永久授权。
- 用户可以随时撤销委托。撤销后不允许创建新的副作用；已发出的命令进入核查/取消流程，不能谎称其尚未执行。

## 7. Task Grant / 委托授权建议

M5 不应只在 Agent 名册上保存一个永久的“可执行”布尔值。建议使用可追溯的 Grant 概念表达委托。

每个 Grant 至少应包含：

- 唯一 grant_id；
- 授权发起者（用户/项目所有者/被允许继续委托的角色）；
- 被授权主体：逻辑 Agent、Agent 实例、服务或 Adapter；
- 授权动作集合；
- 资源范围：Workspace / Project / Task / Assignment / Execution / Lane；
- 可选约束：仅指定 Host、仅指定命令类型、仅可提交成果、不得批准、不得转授权；
- 生效时间、过期时间、撤销状态；
- 授权依据和必要的用户确认记录；
- 授权策略版本/撤销版本；
- 创建、使用、续期和撤销的审计引用。

Grant 采用最小权限原则：

1. 一次授权只覆盖完成被委托事项所需的动作与资源。
2. 默认禁止通配符、跨项目授权和无限期授权。
3. 被委托者不能授予高于自身权限的权限；默认禁止二次转授权。
4. Assignment/Execution Grant 应绑定 Task Revision、Execution 和 Lane/Fence，换人或接管后不能被新旧实例随意共用。
5. Grant 过期或撤销后，不能启动新的副作用；对已派发但结果未知的命令必须先核查。
6. 从完整项目包导入历史授权记录，不等于恢复旧 Token、Grant 秘钥、租约或 Adapter 运行凭证。目标设备必须重新验证主体关系并重新建立本地可用授权。

具体表名、字段、签发方式和短期凭证格式均待实现阶段基于真实身份服务审查，不在本契约中冻结。

## 8. Host Adapter：只授予单条命令的最小权限

Host Adapter 是宿主边界，不是项目管理员，也不是 Agent 授权代理。

建议每条 Host Command 使用单独、短期、可撤销且范围受限的执行凭证/命令授权，其约束至少包括：

- 指定 Adapter ID 和 Host Instance ID；
- 指定 command_id 和 idempotency_key；
- 指定 Project / Task / Assignment / Execution / Lane；
- 指定唯一允许的命令类型（例如 StartExecution、RequestCancel；不允许一个凭证同时拥有所有命令）；
- 指定目标 Agent Instance、允许携带的数据范围和有效期限；
- 绑定发出命令时验证过的 Task Revision、Fence、授权策略版本；
- 回调必须证明来自已注册的 Adapter/Host 实例，并带有可去重的 Host Event ID/序号。

Adapter 只能做以下事：

1. 验证发给自己的命令凭证和命令范围；
2. 将已授权命令转发给宿主；
3. 返回宿主确认、状态、执行结果或明确的“不支持/未知”；
4. 对回调进行来源认证和传输层完整性保护。

Adapter 绝不能：

- 自己创建 Task、分配 Agent 或提高 Agent 权限；
- 以自身身份读取完整项目记忆或 Agent 私有记忆；
- 把模型输出解释成用户批准；
- 把“请求已接收”伪装成“Agent 已启动/已停止”；
- 在回调中直接声明 Task 已验收或 Decision 已批准；
- 用旧命令凭证操作新的 Task、Execution、Fence 或另一台 Host。

回调首先作为外部事实写入 Host Event Inbox；之后由 HeTu 按当前 Task/Execution 状态、事件来源、序号、Revision、Lane/Fence 和允许的状态迁移再次校验。回调凭证不是业务权限凭证。

## 9. 授权校验与 Task Event / Outbox 的事务边界

授权不能只在 UI 或模型提示词里检查，也不能只在事务之前检查一次。

建议的写操作流程：

1. 服务端从可信 Token/服务凭证中确定主体，忽略请求体中自报的 owner_id、agent_id、role 或权限字段。
2. 检查工作空间和项目成员范围。
3. 检查当前 Grant、动作、资源范围、期限、撤销状态与策略版本。
4. 在权威事务内重新验证会影响写入的 Grant 版本/撤销状态、Task Revision、Assignment、Execution、Lane/Fence 与当前状态。
5. 同一事务写入 Task 状态变化、Task Event Journal 事实和对应 Host Command Outbox 命令（如有）。
6. 事务提交后才允许 Dispatcher 向 Host Adapter 发送命令。
7. 收到 Host 回调时，先认证来源并幂等写入 Inbox；应用状态变化时再验证事件与当前执行权。

**安全不变量：**授权校验失败时，不得产生 Task 状态变化、Task Event、Host Command 或外部副作用；状态/事件/命令的原子性继续遵守 TASK-EVENTS-OUTBOX 契约。

不得在数据库事务中等待 Agent 模型响应或宿主网络调用。网络超时进入 UNKNOWN/RECONCILIATION，不能当作授权成功或执行失败。

### 9.1 授权撤销与并发

- 成员或 Grant 撤销应增加可验证的授权版本/撤销标记，使之后的写操作立即失效。
- 如果撤销与执行提交并发，必须由权威事务确定先后：撤销生效后提交的旧授权写入必须失败。
- 已发送到宿主的命令可能已经产生外部副作用；撤销授权不能倒推其从未发生。必须查询、取消或保留 UNKNOWN。
- 旧 Fence 的迟到回调即使来源可信，也只能进入审计/核查，不得覆盖新 Execution 的状态。
- 项目成员资格被移除后，不应继续因缓存中旧的 projectIds 或长期 Agent Token 获得新权限。

## 10. 记忆、决策、生命周期与跨设备边界

| 领域 | 唯一权威 | M5 必须遵守的边界 |
|---|---|---|
| M1-C 记忆身份与读写权限 | M1-C AuthContext/可信身份服务 | M5 不能由任务权限推出记忆读取权；关联记忆每次仍经 M1-C 检查 |
| M2 Minimize/Forget/Purge | M2 生命周期及删除账本 | Task Event、Grant 审计、摘要、缓存和导出不能使已删除正文复活；必要审计只保留最小非内容元数据 |
| M3 RAW/Session Digest/记忆 Outbox | M3 | 不允许 M3 的记忆写权限变成 M5 任务调度权限 |
| M4 Proposal/Discussion/Decision | M4 | M5 可以组织流程和引用 Decision；正式 Decision 的批准主体与状态仍由 M4 控制 |
| M5 Task/Assignment/Execution/Host Command | M5 | Task 动作权限只控制任务领域，不取代上述领域的权限 |

### 10.1 项目导入、导出和设备 RECLAIM

- 完整导出应由用户/项目所有者或明确委托的导出者发起，并逐项检查导出范围；Agent 私有记忆、私有推理、宿主凭据、本地令牌和可复用授权密钥不随包携带。
- 导入时只恢复历史事实、任务关联与可验证的授权配置来源，不恢复旧设备的活跃执行 Grant、Adapter Secret、Token、Dispatcher Lease 或本地锁。
- 待确认的 Host Command 导入后遵守 NEEDS_RECONCILIATION，不自动重放 StartExecution。
- 项目从 HANDOFF_READ_ONLY 恢复写入必须由用户/项目所有者显式 RECLAIM；不能由 Agent、Scheduler 或导入包自助解除。
- 跨设备权限重新校验失败时，项目可以以只读/隔离状态导入，但不能执行任务派发或改变正式状态。

## 11. 审计与拒绝结果

每次重要授权决定至少记录：

- authorization_decision_id；
- 主体类型、逻辑 ID、实例 ID；
- 授权发起者/委托链（如有）；
- action、资源类型与资源 ID、Project/Task/Execution/Lane；
- Grant ID、策略版本和关键约束摘要；
- allow/deny、稳定 reason_code、时间；
- 对应 Task Event、Host Command、Host Event 或用户确认的关联 ID（如有）。

审计不应保存完整提示词、私有推理、无关对话或已受 M2 删除约束的内容正文。需要证明删除执行时，优先保留最小非内容审计元数据；具体保留期限和 Purge 映射须接受 M2 审查。

建议统一使用稳定错误类别，例如：

- AUTHENTICATION_REQUIRED / AUTHENTICATION_INVALID；
- PERMISSION_DENIED；
- RESOURCE_SCOPE_DENIED；
- GRANT_EXPIRED / GRANT_REVOKED；
- APPROVAL_REQUIRED；
- STALE_TASK_REVISION / STALE_EXECUTION_FENCE；
- ADAPTER_NOT_TRUSTED / COMMAND_SCOPE_MISMATCH；
- STATE_TRANSITION_NOT_ALLOWED。

错误信息可以帮助合法调用者定位问题，但不得向无权主体泄露项目成员、其他 Agent 私有数据或资源是否存在等敏感信息。

## 12. 典型越权与故障场景

| 场景 | 必须结果 |
|---|---|
| Agent 只有 memory:write，却请求分配其他 Agent | 拒绝；不得生成 Assignment 或 Host Command |
| Agent 在 projectIds 中，但不是项目 Coordinator/管理员 | 只能按已有 Task 权限读取/执行；不能管理成员或分配任务 |
| Scheduler 给出“立即启动 Agent2”的高置信建议 | 先按确定性授权规则检查；没有有效 Grant 就不派发 |
| Executor 将 task_id 改成另一个项目的 ID | 项目范围检查失败；不泄露目标 Task 是否存在 |
| Agent A 的旧实例在 Agent B 接手后继续提交 | 旧 Fence 拒绝；不覆盖新状态 |
| Adapter 收到伪造/过期/其他 Host 的命令 | 拒绝并审计；不连接宿主 |
| Host 回调声称“用户已经批准” | 只作为回调数据；不能生成用户审批记录 |
| Task 交付者试图批准自己的重大成果 | 拒绝自审；交给授权用户/独立 Reviewer |
| 用户撤销 Grant 时命令正处于 DISPATCHING | 转入结果核查；不得假定命令未执行 |
| 旧设备导入后仍持有旧 Adapter 凭证 | 导入包不恢复凭证；必须在目标设备重新认证/授权 |
| 成员服务或授权数据库不可用 | 有副作用动作失败关闭；只允许明确安全的只读降级 |
| 审计写入失败 | 高风险授权操作不得无审计继续；不能静默跳过审计 |

## 13. 首版安全底线与待审查项

### 13.1 不可被 GUI 配置关闭的底线

- 工作空间隔离、项目资源范围检查和服务端身份认证；
- deny-by-default 和服务端动作授权；
- 任务动作权限与 M1-C memory capabilities 分离；
- Task Revision、Lane/Fence、Assignment 和 Execution 状态校验；
- Host Adapter 单命令最小授权与来源认证；
- M4 Decision 审批边界；
- M2 Forget/Purge 的删除优先规则；
- UNKNOWN 接管前核查、撤销旧 Fence 和工作区隔离；
- 导入不恢复活跃凭证、不盲目重放旧命令；
- 关键授权事件的可追溯审计。

### 13.2 本轮建议，尚待独立审查

1. 角色预设采用 Owner/Admin/Coordinator/Executor/Reviewer/Viewer，但实现时必须展开为 capability + resource scope，而不是单纯 RBAC 角色字符串。
2. 项目管理员是否可默认强制接管、完整导出或批准项目级决策，首版建议均为默认不允许，必须由用户单独委托。
3. 为支持自动化，可由用户预先配置精确的自动恢复 Grant；不得让 Scheduler 临时生成或扩大 Grant。
4. 高风险操作默认用户确认；对低风险、可逆且有明确验收标准的日常 Task 操作，可通过项目策略委托给 Coordinator/Reviewer。
5. 授权记录、审计期限、跨设备撤销版本、密钥轮换和 Adapter 凭证格式，需要与 M1-C/M2/真实 DSH Adapter 一起完成细节审查。

### 13.3 明确不在本契约中冻结

- 不冻结具体 SQL 表、索引、Token 格式、HTTP API、MCP 工具名称或 TypeScript 类型；
- 不授权修改现有 AuthContext 或 M1-C 冻结文件；
- 不授权生产代码、数据库迁移或测试代码实施；
- 不把上述角色预设和自动接管策略登记为用户已确认决策。

## 14. 与相关契约的关系

- [DESIGN-BASELINE.md](DESIGN-BASELINE.md)：M5 总体职责与产品工作方式。
- [EXECUTION-RECOVERY-CONTRACT.md](EXECUTION-RECOVERY-CONTRACT.md)：Execution 状态、Lease、Fence、核查与隔离接管。
- [TASK-EVENTS-OUTBOX-CONTRACT.md](TASK-EVENTS-OUTBOX-CONTRACT.md)：Task Event、Host Command、Inbox/Outbox 原子性和幂等回调。
- [PORTABLE-PROJECT-MEMORY-CONTRACT.md](PORTABLE-PROJECT-MEMORY-CONTRACT.md)：完整导出、导入、设备脱手和 RECLAIM。
- [SOLUTION-ELECTION-CONTRACT.md](SOLUTION-ELECTION-CONTRACT.md)：候选资格、评价、胜出验证和正式保留。
- [ACCEPTANCE-TESTS.md](ACCEPTANCE-TESTS.md)：AUTH-01 至 AUTH-34 首版权限验收场景。

**本契约出口：** 独立审查确认主体身份、授权来源、动作矩阵、Host Adapter 最小权限、事务重验、撤销、M2/M4 边界和跨设备行为无矛盾；之后才可另行授权进入 Schema/API/代码设计。


## 15. Host Adapter 与 Scheduler 的授权边界补充

- Scheduler Model Provider 不是授权主体，只能输出 Plan Proposal 和选择理由。
- Deterministic Plan Validator 可以判定计划违反规则，但不能创造用户 Grant 或审批事实。
- Plan Committer/Dispatcher 使用独立服务身份，只执行已经通过主体身份、资源范围、Grant、审批、Task 状态和能力验证的计划。
- Adapter 的单命令凭证只能在本契约授权的 command_type、Host Instance、Agent Instance、Execution、Lane/Fence 和有效期内使用。
- Host capability=SUPPORTED 不代表调用者有权使用该能力；Grant=ALLOW 也不代表宿主真的支持该能力。二者必须同时成立。
- 用户打开自动调度，只能触发用户预授权范围内的自动流程；超出范围进入 APPROVAL_REQUIRED。

能力状态、Host 命令和计划门禁见 [HOST-ADAPTER-SCHEDULER-CONTRACT.md](HOST-ADAPTER-SCHEDULER-CONTRACT.md)。


## 16. 删除操作的授权边界

M2 Forget/Purge 是内容生命周期动作，不得由普通任务执行权限或 Host Adapter 身份代替。

- `task:cancel`、`task:dispatch`、`memory:write` 不自动包含 `memory:forget` 或 `memory:purge`。
- Forget 和 Purge 应有独立能力与资源范围；SOURCE_AND_DESCENDANTS / PROJECT_SCOPE 等扩大范围删除必须更高审批等级。
- M5 Coordinator 只能提出删除请求；M2 权威服务负责验证操作人授权、计算删除闭包、写 Deletion Event 和触发清理。
- Cleanup Worker 只凭已提交 Deletion Event 的最小作用域执行，不具备创建新删除范围或自行扩大目标的权限。
- Host Adapter 的 execution.context.delete 等能力只能删除指定授权 Execution/Content Manifest，不得把其凭证用于任意项目/会话。
- 审计只记录操作者、对象 ID、范围、原因类别、状态和回执；不得将被删正文写进理由字段。

详细删除授权范围见 [DATA-DELETION-PROPAGATION-CONTRACT.md](DATA-DELETION-PROPAGATION-CONTRACT.md)。
