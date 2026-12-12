# 河图 HeTu：跨模块内容删除、派生数据传播与防复活契约 v1.1

> 状态：M2/M3/M4/M5 跨模块**正式设计基线**（经独立架构红队审查 + 员工整改收敛）。本文件冻结产品语义与可靠性不变量；**整改矩阵、状态机、跨模块依赖、已确认决策见 `M2-DATA-DELETION-FIX-BASELINE.md`**。仍不授权修改生产代码、数据库迁移或 M1-C/M2 冻结文件。
> 目标：让用户发起 Forget/Purge 后，河图能够准确识别内容的来源、所有受管副本和派生物，阻止继续读取/派发/重建，可靠清理本地数据，并在跨设备、备份、宿主和外部模型服务边界上如实报告删除状态。
> 修订记录（v1.1）：
>   - 独立架构红队审查确认 4 P0 + 5 P1（C-22..C-27），PASS WITH REQUIRED CHANGES。
>   - **代码基线差异**：本版 §2 的「代码事实」原针对 R3 基线 `d319fed`。最新实现基线 `r4/employee1-continuation`（M1-C）已通过 `blob_cleanup_tasks`（pending/claimed/failed/done + 租约 + claim_token 围栏）闭环 §2.1/§2.3/§2.4 的主区/归档两阶段、错误分类与共享引用原子认领；§2.2 的「failed 不重试」已由 `WHERE status IN ('pending','failed')` 修复，仅残 `retry_wait`/`dead_letter` 显式状态。详见 `M2-DATA-DELETION-FIX-BASELINE.md` §0。
> 本轮代码基线：PR #7 文档分支 `972217e`（其内容基线 `d319fed`）。拉取最新代码时以 `r4/employee1-continuation` 为准，不把 R3 旧缺陷误作 M1-C 现状。

## 1. 核心结论

河图的删除不能只理解成“把 nodes 表的一行删掉”或“删除一个 Blob 文件”。

同一段内容可能经过以下路径：

原始会话/用户输入 → RAW → Session Digest → Memory Node → 摘要/图谱/Embedding/索引 → Task/Checkpoint/Handoff/Deliverable → Host Adapter/Agent 会话 → 导出包/备份。

其中任何一个副本仍能被检索、重新导入、重新摘要、重新派发或重新生成，都可能让已删除内容复活。

本契约建议建立五项系统不变量：

1. **先失效，再清理。** 删除请求一旦被权威服务接受，就立即阻断新增读取、检索、摘要、派发、导出和派生写入；物理清理可以异步，但不能继续暴露内容。
2. **从来源追踪所有派生物。** 每份可携带内容都必须能追溯来源和派生关系；来源不明的副本不能被默认为安全。
3. **删除意图先持久提交，外部副作用后执行。** 数据库事务中不得在提交前物理删除文件或调用远程宿主；清理失败必须留有可重试任务。
4. **删除墓碑优先于导入、重放、缓存和重建。** 旧事件、旧备份、旧导出包不能覆盖更新的有效删除状态。
5. **只承诺实际可控制的范围。** 本地受管副本清理、在线设备传播、宿主清理和第三方服务保留是不同结果；不能把“本机数据库已删”描述成“所有地方永久消失”。

## 2. 当前代码基线核对：已发现的阻断性差异

本节是本轮从 PR #7 分支实际读取代码所得，不以历史 QA 报告替代当前代码证据。

### 2.1 P0：Purge 文件删除发生在数据库事务提交之前

当前 `withTx()` 的流程是 `BEGIN IMMEDIATE → await fn() → COMMIT`。当前 `purge()` 在这个 `fn()` 内插入 Purge Ledger 和 `purge_blob_marks`，删除节点后直接调用 `BlobStore.remove()`，最后才从 `withTx()` 返回并提交。

这与主规格要求的“Ledger 提交点先行 → 后续物理清理”不一致。进程若在文件删除成功后、SQLite COMMIT 之前崩溃，SQLite 事务可能回滚 Ledger、marks 和节点删除，但物理 Blob 已经消失，留下仍然存在的节点引用一个已被删除的文件，且没有已提交墓碑用于恢复。

证据：
- [withTx 的提交顺序](../../../src/storage/sqlite-provider.ts)；
- [purge 在事务回调内执行文件删除](../../../src/storage/sqlite-provider.ts)；
- [主规格 v1.5 §3.3 两阶段 Purge](../../agent-memory-module-design.md)。

**要求：** 第一阶段数据库事务必须先提交删除意图、删除墓碑、资源冻结和清理任务；文件/索引/宿主清理只能在该提交之后由可恢复 Worker 执行。

### 2.2 P0：失败状态没有进入下一轮 reconcile 重试集合

当前 `purge()` 在 Blob 删除抛错时把 mark 设为 `failed`。但当前 `reconcile()` 的查询条件是 `WHERE status='pending'`，不会再领取 `failed` 项。

因此，一旦某项 mark 真正进入 `failed`，后续 reconcile 就不会自动重试它。当前实现的注释和历史 QA 对“失败保留、reconcile 补偿”的描述没有被实际状态转换闭环支持。

证据：[purge 与 reconcile 的状态写入/领取条件](../../../src/storage/sqlite-provider.ts)。

**要求：** 所有未完成状态（包括失败、租约超时和进程崩溃遗留）必须有可恢复领取路径；重试次数、下次重试时间、最后错误和最终人工处置状态均可观察，不能因一次失败被永久跳过。

### 2.3 P0：BlobStore 将多数真实文件系统错误误判为“已删除”

当前 `BlobStore.remove()` 除 `BlobPathError` 外，会吞掉其他异常并当作文件不存在处理。这样不仅会把 `ENOENT`（本来可以幂等视为已删除）视为成功，也可能把 `EACCES`、`EPERM`、`EBUSY` 或 I/O 错误误报为成功。

证据：[BlobStore.remove](../../../src/storage/blob-store.ts)。

**要求：** 只允许明确的 `ENOENT` 作为幂等成功；其余错误必须传播给清理 Worker 并保留可重试状态。不能把权限拒绝、磁盘错误或文件锁冲突伪装成删除成功。

### 2.4 P0：内容寻址 Blob 删除没有先检查其他有效引用

当前主区 Blob 路径由 `BlobStore.mainRefFor(content_hash)` 生成，同一 Hash 对应同一个相对路径。当前 `purge()` 只收集被删除逻辑 Node 的各 revision 引用，然后直接移除这些 Blob；代码中没有先确认其他 Node/受管对象是否仍引用同一个主区 Blob，也没有展示全局引用计数保护。

因此，当多个有效对象共用同一内容寻址 Blob 时，删除其中一个对象可能连带删除仍被其他有效对象使用的文件。

证据：
- [mainRefFor 由 Hash 生成路径](../../../src/storage/blob-store.ts)；
- [purge 只读取目标 node_id 的 revisions 并删除相应引用](../../../src/storage/sqlite-provider.ts)；
- [主规格要求 GC 引用计数兜底](../../agent-memory-module-design.md)。

**要求：** 物理 Blob 删除前必须证明该物理对象已无任何合法存储引用；或采用按授权/保留域隔离的 Blob 命名空间。引用检查、释放和新增引用必须具备并发一致性，不能依靠非事务性“先查再删”。

### 2.5 P1：现有 Purge 失败测试没有真正模拟文件删除失败

当前 R3 测试把一个不存在的 Blob 路径插入 pending mark。当前 `BlobStore.remove()` 对缺失文件会忽略异常并当作成功，所以这不是对 `unlink` 权限拒绝、文件占用或 I/O 故障的真实失败注入，也没有验证一个进入 `failed` 的 mark 能否在下一次 reconcile 成功重试。

“Ledger 与 marks 先行持久化”的测试是在 `purge()` 正常返回后读取数据库，并没有在文件删除前后注入崩溃验证事务提交顺序。

证据：[R3-01 测试片段](../../../tests/e2e/r3-security.spec.ts)。

**要求：** 增加真实/注入式 unlink 失败、进程崩溃窗口、重启后重复对账和 `retry_wait → leased → succeeded`（及 `dead_letter`）的端到端测试。历史 R3 报告不能替代这些新测试。

### 2.6 P1：Forget 的正式业务入口尚未出现在当前 Storage SPI

当前 `ContentState` 已包含 `TOMBSTONE`，主规格也定义 Forget → TOMBSTONE；但当前 `StorageTx` 暴露 `minimize`、`revive`、`purge`，没有正式 `forget` 操作。

这说明当前代码快照还不能证明 M2 Forget 已实现闭环。它应作为首版 M2 实施与验收范围，而不是默认已有功能。

证据：[当前 Storage SPI](../../../src/storage/spi.ts)、[内容状态定义](../../../src/storage/types.ts)。

### 2.7 P1：当前 Purge Ledger 不是完整的跨设备删除事件模型

当前 Ledger 主要字段为本地自增 `purge_seq`、`node_id`、`content_hash`、`operator`、时间和 `reason_category`。它没有独立全局删除事件 ID、明确资源授权范围/Project lineage、来源设备/因果引用或派生清理进度。

本地 SQLite 自增序号不能直接作为多设备合并的全局先后依据；也不能单独表达来自 A、B 两台设备的并发删除事件。

证据：[Migration 001 Purge Ledger](../../../src/storage/migrations/001_init.ts)、[跨设备记忆契约](PORTABLE-PROJECT-MEMORY-CONTRACT.md)。

**要求：** 本地 Ledger 可以保留本地序号，但跨设备传播必须有稳定删除事件身份、内容指纹、资源范围和因果元数据；合并按事件身份/载荷哈希去重，不能简单取最大本地自增序号。

### 2.8 P1：Outbox 允许项目/工作空间实体范围，Purge 仅按 Node ID 清理

当前 `insertOutbox()` 允许 `entity_id` 为 Node ID、Project ID 或 Owner ID；当前 `purge()` 删除 Outbox 时只删除 `entity_id=node_id` 的条目。项目级/工作空间级 Outbox 的 payload 如果引用目标 Node、Hash 或派生对象，就必须有引用级失效和消费端删除校验，不能因为其 entity_id 不是 Node ID 而遗留可重建的内容副本。

证据：[insertOutbox 授权实体范围](../../../src/storage/sqlite-provider.ts)、[purge 的 Outbox 清理条件](../../../src/storage/sqlite-provider.ts)。

### 2.9 P1：RAW 精确删除需要 M3 提供可追溯来源范围

当前基础 `raw_events` 表包含 session_id、role、text、bytes、ingested_at，未在该表本身保存 owner/project 作用域或稳定来源事件 ID；M3 设计另有 Session、Watermark 和 Digest 机制。

M2 若要只删除某条来源事实、同时保留同一 Session 的其他内容，必须由 M3 提供稳定、可校验的 Session/Event→Project/Owner 关系和 Digest 来源范围。不能仅凭模糊文本搜索或整个 session_id 推断删除范围。

证据：[Migration 001 RAW 表](../../../src/storage/migrations/001_init.ts)、[主规格 Session Digest 流程](../../agent-memory-module-design.md)。

## 3. Forget、Purge 与 Minimize 的产品语义

三种操作必须保持清晰区分：

| 操作 | 对用户的含义 | 原文是否保留 | 普通检索/新上下文 | 能否恢复 |
|---|---|---|---|---|
| Minimize | 从日常检索面移走原文，保留受控归档与摘要 | 在受控归档保留（默认永久，不自动删，D-07） | 只允许摘要与获准引用出现 | 经授权 **Revive**（从归档恢复原文） |
| Forget | 不再使用/不再显示这条记忆 | 受控存储中暂时保留，以满足可恢复语义 | 立即完全不可见；不得进入新摘要/提示/派发 | 经独立授权 **Unforget**（依据 Forget 前状态 + CAS 恢复） |
| Purge | 永久删除所要求范围内的内容及其受管派生副本 | 不保留正文或可还原副本 | 不可见、不可检索、不可重建、不可重放 | **不可恢复**；只保留最小删除墓碑 |

恢复入口统一：**Minimize→Revive**、**Forget→Unforget**、**Purge→不可恢复**。Forget 与 Minimize 不得共享同一个含义不明确的恢复入口。

Forget 不是“等缓存 TTL 到期后才隐藏”；必须在请求被接受后立即禁止新读取与新派生。Purge 也不是只删除节点行：它要清理该内容在所请求范围内的全部受管副本。

### 3.0 Minimize 归档永久保留（用户已确认 · DECISIONS D-07）

Minimize 的含义是将原始内容移入受控归档区，使其退出普通记忆检索范围，但仍保留授权恢复能力。归档原文**默认永久保留、不自动删除**：

- 不因时间经过、系统重启或启动对账而删除归档原文。
- 不得以垃圾回收、空间优化或孤儿文件清理等机制绕过用户授权删除归档。
- 归档容量接近上限时可提醒用户；达到上限时可拒绝新的 Minimize 操作；**不得通过删除历史归档自动腾出空间**。
- 无法确认状态的归档必须隔离并报告，不得直接物理删除。
- Minimize 产生的可恢复归档只能通过明确授权的 Purge 永久清除。
- **UI 操作说明与状态提示**（归档列表、操作确认、状态说明）必须展示：「已精简，原文已归档，可恢复。归档内容默认不会自动过期或自动删除，只有经过授权的永久删除操作才会清除原文。」；禁用「临时归档」「自动清理」等误导描述。
- **与 RAW 边界**：上述仅针对 Minimize 归档；M3 RAW/Digest 的保留、压缩与 GC 独立定义，不与 Minimize 保留规则混用。

### 3.1 删除请求范围

为避免“删一个摘要却误删整段对话”或“删除按钮看似成功但原始内容仍可重新提炼”，每次删除请求应明确其目标范围：

- **OBJECT_AND_DESCENDANTS**：目标逻辑记忆及其所有 revision、内容副本、摘要、索引、缓存和派生物。上游原始会话内容仍按 M3 自身保留政策管理，但必须写入“禁止从这些来源自动重建该对象/派生物”的 suppression marker。
- **SOURCE_AND_DESCENDANTS**：指定原始来源事件/附件及其全部下游派生内容；适用于用户要求连源材料一起永久删除的场景。Agent 只能申请 SOURCE_AND_DESCENDANTS 删除。须展示项目、来源与派生影响范围，由具备该项目管理权限的用户明确批准。执行前复核权限和批准范围，未批准、权限失效或范围变化时拒绝执行。
- **PROJECT_SCOPE**：针对项目明确范围内的全部正式项目记忆和派生内容；必须经过独立项目级授权与确认。

不能从一次 Node Purge 擅自推断用户要求删除整段 Session；也不能在用户选择“永久删除来源内容”时只删下游 Node。UI 必须用用户可理解的语言描述影响范围，并显示关联来源数量/外部副本限制。

## 4. 内容身份与派生来源：删除闭环的基础

### 4.1 逻辑内容身份与物理 Blob 身份分离

必须区分：

- **Content Object ID**：用户意义上的内容对象身份；
- **Node ID / Revision ID**：记忆逻辑身份与具体版本；
- **Blob Hash / Blob Ref**：物理字节对象身份/存储定位；
- **Source Event ID**：原始 RAW/附件/外部来源的稳定身份；
- **Artifact ID**：摘要、Embedding、Checkpoint、Handoff、Deliverable 等派生对象身份；
- **Deletion Event ID**：删除请求/传播事件的稳定身份。

不能把 Blob Hash 当成唯一的业务删除身份。相同字节可能被多个合法对象引用；反过来，同一来源内容也可能在摘要、重写、Embedding 或日志中变成不同 Hash。

### 4.2 作用域化删除指纹

删除指纹应至少绑定数据所有者和资源作用域。建议的逻辑范围：

- project 层：Owner/Workspace + Project ID + 内容身份/来源身份；
- agent_persona/private_annotation：Owner/Workspace + Agent ID + 内容身份；
- user_identity：Owner/Workspace + 内容身份；
- global：明确的工作空间/全局数据所有者范围。

不能因为两个不同项目出现相同 SHA-256 内容，就自动把一个项目的 Purge 扩大成跨项目删除；也不能因为 Node ID 改变就让同一项目中已经删除的内容重新进入。

现有主规格以 content_hash 防止换 ID 复活，这一目标应保留，但需要审查它的作用域、共享 Blob 语义和隐私风险。SHA-256 对低熵文本并非不可猜测；不能把普通 Hash 描述成绝对不可逆匿名标识。具体是否采用 scoped fingerprint/HMAC，由安全审查确定。

### 4.3 派生关系必须可追踪

每个受管派生对象应有最小 Derivation Manifest：

- artifact_id / artifact_type / artifact_version；
- source object/event IDs + source revision/hash；
- transformation/provider/model/prompt-template version（只存版本标识，不保存私有推理）；
- owner/project/agent scope；
- creation time、retention class、storage locations；
- 是否可重建、重建输入集合、是否含多个来源。

派生关系必须支持反向查询：给定源内容，能够找到全部直接和间接后代。

如果聚合摘要来自多个源，而其中一个源被 Purge，不能尝试用简单文本替换或让 LLM 自行“忘掉那句话”。应使整个摘要失效，在剩余合法来源上重新生成并验证；无法可靠重建时，删除或隔离整个摘要。

来源关系缺失/损坏的副本标记为 UNKNOWN_LINEAGE。删除请求涉及它时，先隔离阻断读取和派发，再补证据；不能默认为没有副本。

## 5. 受管副本清单：首版必须覆盖

| 数据位置 | 可能包含的内容 | Forget | Purge |
|---|---|---|---|
| Memory Node/Revision | 正文、标题、stub_summary、provenance/source_refs | TOMBSTONE；普通读取完全隐藏 | 删除正文/摘要及所有 revision；保留最小墓碑 |
| Main Blob / Archive Blob | 原文、MINIMIZED 归档 | 不允许普通 recall/上下文取回；保留可恢复副本 | 安全清理；检查所有剩余引用 |
| Edges / Sensitivity Overlay | 关系和可见性元数据 | 不允许从隐藏节点建立新的召回路径 | 清理受影响关系/覆盖层；保留必要非内容审计 |
| M1 Outbox / Worker payload | Index/GC/Digest 任务引用或潜在正文 | 停止对 Forget 对象执行新增投影 | 撤销/过滤待处理工作；消费端再次校验删除墓碑 |
| RAW Events / Session Digest | 原始会话文本、片段索引和摘要 | 按选定范围停止提炼和普通读取 | SOURCE_AND_DESCENDANTS 时精确清理来源事件；Digest 及其后代同步处理 |
| M4 Embedding / HNSW / FTS / Graph Projection | 向量、词项、关系和检索结果 | 立即从可查询面移除 | 删除相关索引/缓存条目；不可从旧投影重建 |
| M5 Task / Task Event | 任务事实、状态、命令引用、提交记录 | 内容正文不可继续进入交接/调度 | Event 结构化审计可保留；正文/敏感 payload 按来源链删除或 redaction |
| M5 Checkpoint / Handoff Snapshot | 文件指纹、摘要、风险、上下文片段 | 失效并重新生成安全视图 | 删除正文/附件/派生摘要；保留无内容状态元数据 |
| Deliverable / Proposal / Election Candidate | 交付物、候选方案、评审理由和证据 | 退出可见/检索/再次选举范围 | 清理内容与派生副本；最小结果审计按 M2 保留规则处理 |
| Scheduler Context / Prompt Cache | 送入模型的上下文、计划缓存、检索缓存 | 立即失效；不得再次读取 | 删除缓存与本地 prompt 副本；记录失效回执 |
| Host Command / Adapter Buffer | 命令体、Context Manifest、传输缓冲 | 未发送命令直接撤销；已发送的需核查 | Outbox 不保存正文；临时缓冲清理；已发给宿主的内容走外部清理流程 |
| Host Session / Agent Runtime / Artifacts | 宿主会话上下文、日志、终端输出、文件产物 | 阻止继续使用/注入 | 请求宿主删除/清空对应内容；确认结果或标记外部未确认 |
| Token/Cost/Telemetry | 计量、耗时、供应商和模型版本 | 只保留不含正文的聚合值 | 不保存 Prompt/Completion 原文；必要审计只保留最小汇总 |
| Export / Backup / Snapshot | 项目完整包、增量包、备份副本 | 导出前排除 Forget 内容 | 删除在线受管包/备份或传播墓碑；离线旧包不能被远程撤销，导入必须先检查新墓碑 |
| Agent Private Memory | Agent 独立人格/私有笔记 | 继续服从 Agent 私有层权限 | 若有明确 source lineage 指向被删项目内容，清理该派生副本；不得借此清空无关私有记忆 |

首版必须有一份可查询的 Replica Inventory/Deletion Coverage 表，列出每类存储由哪个模块负责、是否本地/外部、是否支持删除、如何确认、失败后谁负责重试。不能只在文档里写“全部派生数据”。

## 6. RAW、Digest 与防止自动重建

M3 仍然拥有 RAW/Session Digest 的数据语义，M2 拥有删除语义。二者必须通过来源引用与删除事件协作，不能让 M5 直接删除 M3 内部表。

规则：

1. 每个 RAW Event 必须有稳定 Source Event ID、Session ID、Owner/Project scope 和来源序列；现有表字段不足部分由 M3 设计补齐。
2. Digest 必须记录本次使用的 Source Event ID 集合或严格水位范围，以及生成的所有 Artifact ID。
3. 删除请求被接受后，M3 Digest Worker 在读取 RAW、提交摘要和更新 watermark 前都必须检查删除墓碑/抑制标记。
4. SOURCE_AND_DESCENDANTS 清理时，精准删除命中的 RAW Event；如果 Digest 同时包含合法未删事件，整份旧 Digest 先失效，再从剩余来源重建。
5. OBJECT_AND_DESCENDANTS 若保留源 RAW，必须持久化 derivation suppression marker，避免同一来源被下一轮 Digest/重放再次生成被删记忆。
6. 已进入执行队列的 Digest/Index/Embedding Worker，即使早于删除事件入队，也必须在最终提交前重新检查删除版本；过期任务只能记为 CANCELLED_BY_DELETION。
7. RAW 配额 TTL/GC 不等同于 Forget/Purge。不能以“RAW 已过期”证明所有 Digest/摘要/向量副本已删除。

## 7. M5 数据映射与权威边界

M5 不创建第二套 Purge Ledger，也不直接操作 M1/M2/M3/M4 内部表。

- **Task Event Journal**：事件正文必须是最小结构化事实，长内容只保存 M2 管理的内容引用。已删除正文对应的历史事件转为 REDACTED/TOMBSTONED 投影；保留 event_id、状态迁移、时间、actor 和删除引用等不含正文的最小审计字段。
- **Host Command Outbox**：持久记录只保存命令类型、幂等键、目标实例、授权/执行引用和 content manifest ref；不持久化完整 Prompt/Completion。派发时解析内容引用前再次检查 M2 状态。
- **Host Event Inbox**：回调 payload 不得成为任意文本日志仓库；正文/附件要单独登记为 M2 内容对象，才能被可靠删除。
- **Checkpoint/Handoff**：每份摘要、上下文片段和交付物有明确源引用；来源被删除时使派生视图失效，不允许只靠缓存继续交接。
- **Proposal/Election**：落选候选和评价理由按临时内容处理；赢家通过验证后，触发 M2 Purge 清理落选正文及其摘要、向量、日志、缓存和临时导出。不能仅删除候选主记录。
- **Scheduler/Token Meter**：仅保留模型/供应商/版本、Token 数、费用、耗时、调用阶段、质量结果等聚合指标；不得为了排障默认保留完整 Prompt/Completion。
- **私有 Agent 记忆**：不与项目记忆混存。若某个私有派生对象确实复制了项目受控内容，必须有 source lineage 并按删除事件处理；没有依据时不能因一个项目删除请求清空整个 Agent persona。

删除工作由 M2 权威服务编排；M1-C 提供可信身份/资源授权，M3/M4/M5/Host Adapter 通过正式接口接收删除事件并回报处理结果。

## 8. 删除状态机与用户可见结果

Forget/Purge 的业务状态不能与一个数据库布尔值混为一谈。

### 8.1 Forget 状态

`REQUESTED → INTENT_COMMITTED → RECALL_BLOCKED → DERIVATIVES_INVALIDATED → FORGET_APPLIED`

- `INTENT_COMMITTED` 后立即阻断新读取、检索、Embedding/摘要生成和 Host 新派发；
- 受控原文可以保留，以支持 M2 Revive；不能向普通 Agent 或 Scheduler 可见；
- 索引/缓存/交接摘要应从可用面撤下；失败项目继续重试；
- 所有关联在线设备收到 tombstone/suppression 事件；
- 只有上述可见性/派生视图门禁完成，才能显示 Forget 已生效。

### 8.2 Purge 状态

建议按请求与副本结果记录：

`REQUESTED → INTENT_COMMITTED → SOURCE_FROZEN → INTERNAL_CLEANUP_PENDING → INTERNAL_CLEANUP_COMPLETE → EXTERNAL_CLEANUP_PENDING / EXTERNAL_UNCONFIRMED → FINALIZED_WITH_SCOPE`

含义：

- **INTENT_COMMITTED**：删除意图、永久墓碑、受影响副本清单和清理任务已持久提交；从此禁止恢复/重建。
- **SOURCE_FROZEN**：停止新增读取、派发、导出、索引和派生写入；排队任务被取消或失效。
- **INTERNAL_CLEANUP_COMPLETE**：当前 HeTu 受管存储、Blob、RAW（按选择范围）、索引、缓存、M5 内容副本和在线可控本机产物均已清理/隔离，并通过验证。
- **EXTERNAL_CLEANUP_PENDING**：正在请求远程 Host/Adapter/可控服务删除。
- **EXTERNAL_UNCONFIRMED**：外部宿主/供应商不支持删除、未在线、无回执或无法证明；必须明确列出范围。
- **FINALIZED_WITH_SCOPE**：该请求声明的“可控制范围”已完成，剩余不可控副本和离线备份限制已对用户明确告知。

GUI 至少区分“删除请求已接受”“本机受管副本已清理”“在线设备同步完成”“外部宿主已确认”“仍有无法确认的副本”。不能把 `FINALIZED_WITH_SCOPE` 简化成没有限制的“全球彻底删除”。

## 9. 两阶段持久化与清理 Worker

### 9.1 Phase A：提交删除意图（仅数据库事务）

在一个短事务中完成：

1. 校验调用者身份、作用域、`memory:forget`/`memory:purge` 或更高层的删除授权、目标 CAS 和目标版本；
2. 构造并冻结本次删除对象集合/源引用集合/派生闭包版本；
3. 写入不可变 Deletion Event / Purge Marker；
4. 将目标内容标为不可读取、不可 Revive（Purge）或 TOMBSTONE（Forget）；
5. 写入所有内部副本清理任务和跨模块删除 Outbox 事件；
6. 使相关新命令、待处理派生任务、索引重建任务、导出任务失去资格；
7. 提交事务。

**Phase A 绝不调用 BlobStore.unlink、远程 Host API 或其他非事务副作用。** 这是删除承诺的持久提交点。

### 9.2 Phase B：异步执行清理

Worker 逐项领取 Cleanup Job：

- 每个 job 有稳定 job_id/idempotency_key、target replica、删除版本、attempt_count、next_attempt_at、lease/claim、last_error、completed_at；
- Worker 领取后再次核验 Deletion Event/版本，避免已被取消或过期的清理任务执行错误范围；
- 本机文件删除、索引删除、缓存失效和远程调用各自报告结果；
- 清理任务至少一次投递，所有操作必须幂等；不能依赖 Exactly Once；
- 崩溃恢复后从持久 Job/Receipt 继续；已删除文件的 `ENOENT` 视为成功，其余系统错误保留失败状态并重试；
- 超过自动重试上限后进入可观测 DEAD_LETTER/NEEDS_OPERATOR，但不能删除任务或伪报成功；
- 大型删除按可控批次执行，避免长时间持有全局 SQLite 写锁。

### 9.3 删除期间并发写入

- 删除意图提交后，任何新 Put/Revive/Import/Restore/Digest/Embedding/Proposal/Handoff 写入都必须在权威事务内检查 Deletion Event；
- 老 Worker 即使在删除前开始计算，最终提交时也必须验证源版本与删除水位；命中墓碑就丢弃结果；
- Delete 与新版本写入并发时由权威事务决定顺序；删除提交后旧内容不得以更晚的缓存时间戳复活；
- 用户明确创建一条新的、内容相似但有新来源的新记忆，应走显式新来源/授权流程，不得把旧删除对象自动复活。

## 10. Blob 与附件引用安全

1. Blob Hash 是物理字节去重键，不等于业务对象/删除范围。
2. 每个 Blob 必须能列出所有仍有效的逻辑引用、作用域和派生对象引用。
3. 释放某个引用时，只减少该引用；只有引用计数为零且没有未完成 Restore/Revive/Export/Worker lease 时才能物理删除。
4. 引用计数的增加、减少和最后引用删除必须并发安全；“先 SELECT count，再 unlink”如果不受事务/锁保护，不足以保证安全。
5. 内容相同但属于不同数据所有者/项目的对象不能因一个项目 Purge 而被错误损坏；应采用作用域隔离的物理命名或可靠引用管理。
6. Purge 的主区与归档区都要检查；Minimize 产生的 orphan archive、Revive 中断产生的 main Blob、失败导入的 staging Blob 也需要可追踪 GC。
7. 清理完成后验证目标引用不可达、目标 Blob 不再被任何有效内容对象引用；不能仅以 unlink API 无异常为成功。

## 11. Embedding、检索索引与缓存

- 以稳定 Content Object/Revision/Artifact ID 关联 FTS、HNSW、Embedding、Graph Projection 和缓存条目；
- Forget：先从线上查询候选集过滤，再异步物理删除索引和缓存；过滤层必须读取最新删除版本，不等待向量索引后台更新；
- Purge：从 FTS/HNSW/向量数据库/图谱投影中删除；如索引不可用，标记清理待完成并阻止恢复；
- 任意索引重建任务必须从删除墓碑过滤源数据；不能从旧导出、Task Event、RAW 或缓存重新生成；
- 缓存键除了 revision/content identity 还需能验证删除版本/失效 generation；TTL 是兜底，不是唯一删除手段；
- 缓存不可访问但未物理清除时，用户界面应明确标记清理待确认，不能把它算作已完成。

## 12. Task/Event/Checkpoint/Proposal 的内容红线

- Task Event Journal 默认只存状态、actor、因果引用、ID、版本和内容引用，不存长 Prompt、对话全文、私有推理或原始日志。
- Handoff/Checkpoint/Digest 摘要属于派生内容，必须附来源清单及版本；旧摘要在来源删除后立即失效。
- Deliverable、Proposal、Candidate、Review Evidence 若包含内容正文，必须作为 M2 管理的 Content Object/Blob 保存；Task 表只保留引用和状态。
- 审计记录保留最小非内容字段（谁、何时、对哪个对象执行了什么操作、结果和错误类别）；不把被删除正文复制进审计理由。
- 对多来源合成的交付物，删除一个来源后必须重新生成并通过验证，或整体隔离/删除；不得保留无法证明已移除受删来源的旧混合内容。
- Task 已完成与其引用内容仍然可读是两件事。用户删除正文后，Task 的“完成”状态可以保留，但正文和摘要必须失效/清除。

## 13. Host Adapter、Agent Runtime 与外部模型服务

Agent 执行必须把任务相关内容传给 Host/Runtime，这会形成 HeTu 之外的内容副本。因此：

1. Host Command Outbox 只存 Content Manifest/受管内容引用和授权范围，不长期持久化完整 Prompt/Completion。
2. Dispatcher 在派发时解析内容引用，检查最新删除版本后，才把最小必需内容发送到 Host。
3. Adapter 本地缓冲、会话映射、日志和临时附件必须有可追踪的 Execution/Content refs 和明确保留期限。
4. Host Adapter 应暴露可验证的 `execution.context.delete` / `execution.artifacts.delete` 等能力；是否支持必须经过实测。
5. Purge 若涉及已派发内容，向 Host/Adapter 发起删除请求，并等待明确回执；不能把请求已发送当作已删除。
6. Host/模型供应商若不支持远程删除或受其自身保留策略约束，状态必须显示 EXTERNAL_UNCONFIRMED，并告知具体供应商/Host 范围。
7. 已发送给第三方模型服务的内容，河图不能凭本机删除就保证第三方日志/备份已消失；产品必须如实说明服务商保留政策和可用删除路径。
8. Adapter 不得把内容重新写进通用日志、遥测或错误报告；调试默认记录 ID/错误类别，不记录正文。

本契约不要求河图自建 Agent Runtime；删除请求仍由 M2 权威服务发起，Adapter 负责其受控宿主范围内的执行与确认。

## 14. 导出、导入、增量合并与离线备份

- 完整包必须携带已接受的删除事件/墓碑、作用域化删除指纹、因果引用和必要的清理状态；不携带已删除正文。
- 导入顺序必须是：验证来源/格式 → 读取目标与包内删除账本 → 合并删除墓碑 → 过滤内容/Blob/事件 → 导入剩余合法对象 → 重建索引。
- 导入方先应用删除事件再导入内容；旧事件/Blob 命中有效删除范围时拒绝导入，不能“先恢复再后台删”。
- 同一 Deletion Event ID + 相同 payload hash 幂等去重；同 ID 不同 hash 隔离冲突。
- 多设备删除事件按集合/因果关系合并，不按本地 purge_seq 最大值或设备时间戳决定。
- A→B→A 离线分叉时，任何一边较新的有效删除墓碑优先于较旧内容；两边都要保留可追溯删除审计。
- 已导出的完整包、外置硬盘备份、用户手动复制文件或长期离线设备不能被源设备远程召回/擦除；这是客观边界，不得声称可以远程删除离线媒体。
- 若用户导入一个在 Purge 之前创建、又从未接收新墓碑的完整离线包，系统无法凭空知道后来发生了删除。UI 必须提示其删除状态可能过期；安全敏感项目可要求在线校验最新删除水位或明确拒绝离线恢复。
- Deletion Marker 压缩/脱敏只能在旧备份/增量包/离线设备风险窗口结束后执行；若仍允许无限期导入任意旧包，就不能丢弃仍用于防复活的指纹。marker 的最小化与防复活强度需一起评估。

## 15. Purge Ledger 与隐私最小化

跨设备 Deletion Event 建议至少包含：

- 全局稳定 `deletion_event_id`；
- owner/project/layer/agent 的作用域标识；
- 目标逻辑对象 ID、来源事件/内容对象引用；
- 作用范围（OBJECT_AND_DESCENDANTS / SOURCE_AND_DESCENDANTS / PROJECT_SCOPE）；
- Forget/Purge 类型、原因类别枚举；
- scoped content fingerprint（具体 Hash/HMAC 机制待安全审查）；
- source device/stream/sequence/causation refs；
- 创建者/授权引用（按导出策略脱敏）；
- 创建时间、策略版本、兼容 Schema；
- 清理进度/各 replica receipt 的引用。

原则：

- 不保存正文、摘要、Embedding、Prompt 或完整私有推理；
- reason_category 必须受控枚举，禁止把自由文本或删除内容本身写进 Ledger；
- content_hash 可能通过字典攻击暴露低熵文本，不可简单宣称它“不可逆”；必须评估作用域、HMAC/密钥管理和导出可验证性；
- 为兼容当前本地 purge_seq，可以保留本地流水号，但不能把它当作跨设备唯一事件 ID；
- 审计清理完成后，仍可保留最小墓碑阻止旧数据复活；墓碑 compact 需有明确的备份保留/导入期限依据。

## 16. 权限与模块责任

| 模块 | 唯一职责 | 不允许 |
|---|---|---|
| M1-C | 可信身份、工作空间/项目/Agent 访问边界、记忆访问授权 | 被 M5 绕过；用模型自报身份决定删除对象 |
| M2 | Forget/Purge 状态机、删除事件、来源闭包、Blob/归档和派生内容清理、墓碑 | 仅删除 Node 表行；把其他模块副本视为“外部不关心” |
| M3 | RAW/Session/Digest 来源 ID、范围、水位、清理回执和 Worker 恢复 | 在删除后继续 Digest 被删除 RAW；将 Task Event 当作 Session RAW |
| M4 | Embedding/FTS/HNSW/Graph 投影失效与重建 | 从旧缓存/旧包重建已删除项目内容 |
| M5 | Task/Execution/Handoff/Deliverable/Election 的内容引用、失效通知、状态审计 | 自建第二套 Purge Ledger；直接改 M2 内部表；把任务完成状态当成内容保留授权 |
| Host Adapter | 受控会话/日志/附件的删除请求和回执 | 自称已删除但无确认；用运行日志保留已删正文 |
| Export/Backup | 携带删除标记、导入前校验和旧包风险提示 | 用旧快照覆盖更新墓碑 |

任务动作授权与内容删除授权不是一回事。M5 不能因为某 Agent 有 task:cancel 或 memory:write 就获得 memory:purge；高风险 Purge 必须通过 M1-C/M2 明确授权路径。内部 Cleanup Worker 只能在已提交 Deletion Event 的范围内执行最小清理任务。

## 17. 首版用户体验与准确承诺

建议用户操作至少提供易理解的两类动作：

- **忘记这条记忆**：立即从所有普通检索/Agent 上下文中隐藏，并停止自动派生；受控内容保留以供授权 Revive。
- **永久删除这项内容**：删除目标及其可追踪的受管派生副本；用户可选择是否连原始会话/源附件一起删除；显示本机、其他在线设备、Host/第三方服务和离线备份状态。

进度必须显示：
- 请求已接受/授权者；
- 影响的逻辑对象与受管副本数量；
- 本机数据库/Blob/索引/缓存清理进度；
- 其他设备墓碑传播状态；
- Host Adapter 删除请求及回执；
- 外部供应商/离线备份未确认项；
- 失败重试次数、最后错误、预计下一次重试和人工处理入口。

不能使用“100% 永久从所有地方消失”这类无法验证的绝对措辞。可明确承诺的是系统控制范围内已完成的具体副本清理与阻止复活机制。

## 18. 首版验收场景（DEL-01 至 DEL-44）

> 重新分级列于 `M2-DATA-DELETION-FIX-BASELINE.md` §7；未来集成测试按「当前 M2 / M1-C / M3 / M4 / M5 / Host / 真实环境」七类标注依赖，不得把尚未实现的模块测试写成当前已通过。

| ID | 场景 | 必须通过的结果 |
|---|---|---|
| DEL-01 | Forget 当前 FULL 记忆 | 立即 TOMBSTONE；普通 get/query/recall 不可见 |
| DEL-02 | Forget 后调度器/Agent 请求同一记忆 | 不进入新 Context/Prompt/Host Command |
| DEL-03 | Forget 后授权 Unforget | 仅按 M2 权限和状态规则恢复；无效旧摘要不复用 |
| DEL-04 | Purge 当前链尾 | 该逻辑记忆全部 revision 与主区/归档区内容进入清理 |
| DEL-05 | Purge 历史链中存在多个 Blob | 所有目标版本引用均被登记；无遗漏 |
| DEL-06 | 派生摘要来自多个来源，其中一项被 Purge | 摘要失效并从剩余合法源重建，或整体隔离/删除 |
| DEL-07 | 某副本无 Derivation Manifest | 标记 UNKNOWN_LINEAGE，阻断读取/导出并进入核查 |
| DEL-08 | 同一主区 Blob 被两个合法对象引用 | Purge 一个对象不破坏另一个有效对象 |
| DEL-09 | 同内容 Hash 出现在不同 Project/Owner | 同 Owner 不同项目的主区、归档均无物理共享，删除一方不影响另一方 |
| DEL-10 | 同一作用域内删除内容换 Node ID 再导入 | scoped deletion marker 阻止复活 |
| DEL-11 | Deletion Event 重复导入 | 相同 ID+Hash 幂等去重 |
| DEL-12 | 相同 Deletion Event ID、不同 payload hash | 冲突隔离，不静默覆盖 |
| DEL-13 | 两台设备离线产生不同删除事件 | 合并保留两边有效删除事件，不按时间戳覆盖 |
| DEL-14 | 导入旧完整包，其中内容已在目标端 Purge | 先合并墓碑，旧内容拒绝进入正式库/索引 |
| DEL-15 | 导入包含删除墓碑但不含正文 | 目标端恢复防复活约束，无内容重建 |
| DEL-16 | 用户导入从未同步新墓碑的旧离线包 | 明确警告删除状态可能过期；不得声称已验证最新删除 |
| DEL-17 | Task Event 有长文本 payload | 正文必须转 M2 内容对象；Event Journal 只保留引用/状态 |
| DEL-18 | Checkpoint/Handoff Snapshot 来源被删除 | 派生视图立即失效；不再提供给接续 Agent |
| DEL-19 | Deliverable/Proposal/Election Candidate 被 Purge | 主体、附件、摘要、Review Evidence 和相关缓存按来源闭包清理 |
| DEL-20 | Token Meter/Telemetry 记录调用 | 不保存 Prompt/Completion 正文；只保存必要聚合元数据 |
| DEL-21 | Scheduler Prompt/检索缓存命中已删除来源 | 删除版本/失效 generation 阻断缓存命中 |
| DEL-22 | Host Command 尚未派发时收到 Purge | 命令转 CANCELLED_BY_DELETION，不再派发 |
| DEL-23 | Host Command 已派发且上下文已发送 | 向 Adapter/Host 请求删除；未确认前状态为 EXTERNAL_CLEANUP_PENDING |
| DEL-24 | Host/Adapter 不支持内容删除 | 标记 EXTERNAL_UNCONFIRMED，不显示全范围 Purge Complete |
| DEL-25 | 第三方模型服务保留策略不可控 | 显示供应商边界与未确认副本，不宣称远程删除完成 |
| DEL-26 | SOURCE_AND_DESCENDANTS 删除 RAW Event | Agent 自批、无项目管理权限或批准范围变化均拒绝且无删除副作用；项目管理员明确批准后精确删除事件及所有 Digest/Node/索引/缓存后代；保留同 Session 无关事件 |
| DEL-27 | OBJECT_AND_DESCENDANTS 保留 RAW 源事件 | 写入 suppression marker，Digest/重放不能重建该对象 |
| DEL-28 | Digest Worker 在删除前入队、删除后提交 | 最终事务重新检查墓碑，拒绝写入新摘要 |
| DEL-29 | M1 Outbox 项目/Owner 级 payload 引用已删对象 | 消费端按删除版本过滤；不能遗留重建通道 |
| DEL-30 | Index/Embedding Worker 早于 Purge 开始计算 | 提交时检查删除版本；结果被丢弃且可观察 |
| DEL-31 | Purge 与 Put/Revive/Import 并发 | 权威事务明确先后；删除提交后旧内容写入失败 |
| DEL-32 | 文件删除成功后、Phase A 提交前模拟崩溃 | 设计不得出现物理文件已删但无持久墓碑/删除意图 |
| DEL-33 | Phase A 提交后、清理 Worker 启动前模拟崩溃 | 重启后从持久 Cleanup Job 继续，删除意图不丢 |
| DEL-34 | unlink 返回真实 EACCES/EPERM/EBUSY/I/O 错误 | 不得当作成功；保留失败状态和错误 |
| DEL-35 | Cleanup Job 第一次失败、第二次成功 | `retry_wait` 项到期重新领取并进入 `succeeded` |
| DEL-36 | Blob 文件本来就不存在（ENOENT） | 作为幂等成功；其他错误不可被吞掉 |
| DEL-37 | Cleanup Worker 清理途中崩溃 | 已完成项安全幂等；未完成项自动恢复 |
| DEL-38 | 同一 Purge 请求重复提交 | 返回同一删除请求状态；不产生新的不一致副作用 |
| DEL-39 | 删除审计/Reason 字段尝试写入正文 | Schema/服务层拒绝自由文本正文；审计仅保留受控类别 |
| DEL-40 | 用户查看 Purge 进度 | 明确区分本机受管完成、其他设备、Host/供应商及离线备份限制 |
| DEL-41 | Minimize 归档在重启、时间推移、普通 GC/对账后仍保留 | 归档原文未被删除；仍可授权 Revive（依赖 M1-C；Minimize 永久保留 D-07） |
| DEL-42 | 归档容量不足时请求新的 Minimize | 拒绝新 Minimize，**不删除已有归档**（依赖 M1-C） |
| DEL-43 | 无法确认归属的归档文件 | 进入隔离并报告，**不自动删除**（依赖 M1-C） |
| DEL-44 | Cleanup Job 达到最大重试次数 | 进入 `dead_letter`，人工可 re-enqueue 后重新进入 `pending`（依赖 M1-C 状态机补足） |

**首版门槛：** DEL-01 至 **DEL-44** 全部通过（含 DEL-41/42/43 Minimize 归档永久保留三场景、DEL-44 dead_letter 恢复；三者不得只列测试表而遗漏于验收门槛）；同时与 AUTH、EVT、PM、ADP、SCH、SEL 测试交叉执行。测试必须包含真实文件系统故障/故障注入、进程崩溃窗口、重启恢复、跨设备旧包和真实 Host 回执；仅 Mock Worker happy path 不足以通过。

## 19. 本契约不冻结的内容与下一阶段

本契约不冻结最终 SQL Schema、Blob 命名布局、Hash/HMAC 算法、HTTP/MCP API、Worker 数量或重试时长。它冻结的是产品语义与可靠性不变量。

在代码实现前，必须先由独立架构审查确认：
1. 删除范围与 Forget/Purge/Minimize 语义；
2. 内容身份、source lineage、派生闭包和共享 Blob 规则；
3. Purge Ledger/Deletion Event 跨设备身份及隐私；
4. M1-C/M2/M3/M4/M5/Host 的副本所有权和清理职责；
5. Phase A/Phase B 崩溃恢复与并发写入门禁；
6. 外部 Host/LLM/离线备份可以承诺到什么程度；
7. 首版 DEL-01 至 DEL-44 的可复现测试计划。

完成独立审查后，另行形成 M2 数据模型/API/迁移实施任务书；不得直接从本文件跳到生产代码修改。

## 20. 与其他契约的关系

- [DESIGN-BASELINE.md](DESIGN-BASELINE.md)：M5 数据所有权与整体协作基线。
- [TASK-AUTHORIZATION-CONTRACT.md](TASK-AUTHORIZATION-CONTRACT.md)：删除授权、Coordinator/Worker 最小权限。
- [TASK-EVENTS-OUTBOX-CONTRACT.md](TASK-EVENTS-OUTBOX-CONTRACT.md)：删除事件、Outbox 清理任务、消费者最终提交前复核。
- [HOST-ADAPTER-SCHEDULER-CONTRACT.md](HOST-ADAPTER-SCHEDULER-CONTRACT.md)：Host Session/Artifact 删除能力与真实回执。
- [PORTABLE-PROJECT-MEMORY-CONTRACT.md](PORTABLE-PROJECT-MEMORY-CONTRACT.md)：删除墓碑跨设备传播、旧包导入和离线备份边界。
- [TASK-HANDOFF-CONTRACT.md](TASK-HANDOFF-CONTRACT.md)：Checkpoint/Handoff 派生内容失效。
- [SOLUTION-ELECTION-CONTRACT.md](SOLUTION-ELECTION-CONTRACT.md)：落选候选、评审材料和衍生副本按 M2 清理。

**出口：** 删除请求能被精确定义、立即失效、持久登记、全副本追踪、幂等清理、失败恢复、跨设备传播，并且只在可证明的控制范围内向用户报告完成。