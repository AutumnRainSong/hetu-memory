[1 下载与启动](../README.md)　 · 　[2 控制中心](SETUP.md)　 · 　[3 交接任务](ADVANCED.md)　 · 　**技术参考**

# 河图的架构与技术栈

[整体架构](#整体架构) · [控制中心](#本机控制中心) · [数据流](#从一次提问到下一次接手) · [技术栈](#技术栈) · [性能](#检索与多-agent-性能) · [决策模型](#协作决策如何配合) · [存储](#数据写到哪里) · [源码](#源码入口与可选能力)

河图以一个本机项目目录为数据边界。浏览器、助手事件和 MCP 工具可以在不同进程里访问同一份数据。工作台关闭后，已连接的助手仍能读写。另一个会话要看到新记录，需要重新检索或触发下一次召回。

## 整体架构

```mermaid
flowchart TB
  User["用户"] --> Web["本机浏览器工作台"]
  Web --> Board["项目记忆与任务看板"]
  Web --> Control["控制中心"]
  subgraph Admin["本机管理"]
    Control --> Id["Agent 绑定与活动监测"]
    Control --> Config["模型与上下文预算"]
    Control --> Transfer["项目管理与移交"]
    Control --> Check["日志与自检"]
  end
  Agent["多个 Agent"] --> MCP["MCP stdio"]
  Agent --> Hooks["可选会话事件"]
  Id -.-> MCP
  Id -.-> Hooks
  MCP --> Auth["身份、项目与授权校验"]
  Hooks --> Auth
  Board --> Auth
  Auth --> Memory["写入与召回"]
  Auth --> Task["任务、检查点与验收"]
  Config -.-> Memory
  Config -.-> Advice["本地协作建议"]
  Advice -.-> Board
  Task --> Store[("SQLite 与正文文件")]
  Memory --> Store
  Transfer <--> Store
  Transfer --> Zip["干净源码 ZIP"]
  Transfer <--> Pack["加密包与回执"]
  Check --> Logs["本机日志"]
  Check --> Store
```

控制中心负责连接、配置、项目移交和运行检查。Agent 只能通过各自的接入方式调用已授权的项目功能。源码来自你选择的工作目录，项目记忆和任务来自河图数据目录。离线导入不会启动源码，也不会恢复旧连接。

## 从一次提问到下一次接手

1. **启动**。启动器根据数据目录读取项目设置，签发本机授权。浏览器用启动链接中的随机令牌访问工作台。控制中心管理连接。事件接入会写入客户端配置，MCP 客户端则根据各自的配置启动独立进程。
2. **开始会话**。MCP Agent 可用 `my_tasks` 查待办，用 `recall` 搜索共享记忆。自动连接核对客户端、工作目录和本机连接记录。新会话收到最近的项目记录。提问时，河图用问题开头最多 512 个字符检索，默认最多返回 3 条，每条最多 400 个字符。
3. **判断协作方式**。普通提问可附带本地模型建议。接手和提交有专门的命令处理流程，需要对应的会话身份。模型输出没有执行权限。
4. **保存进度**。通用 MCP 连接通过 `save_progress` 主动写入检查点。事件接入的助手结束一轮回复后，符合条件的前 1800 个字符写成一条共享记忆。正在执行任务的会话随后更新检查点，引用这条记忆的修订号。如果中途被改派，已保存的普通记忆仍可能存在，要以看板上的检查点为准。
5. **换人**。新会话读取目标和最近进度。每次改派会更新任务修订号和执行标识，旧会话不能覆盖新负责人的进度。提交后由用户核对实际成果。

```mermaid
stateDiagram-v2
  state "待开始" as Ready
  state "进行中" as Active
  state "待验收" as Pending
  state "已完成" as Done
  state "已取消" as Cancelled
  [*] --> Ready: 从项目记忆建卡
  Ready --> Active: 分配后在新会话接手
  Active --> Active: 保存最新进度
  Active --> Ready: 改派并保留检查点
  Active --> Pending: 当前会话提交
  Pending --> Done: 用户验收
  Ready --> Cancelled: 取消
  Active --> Cancelled: 取消
  Pending --> Cancelled: 取消
```

## 本机控制中心

启动器将管理入口限定在本机项目工作台。`src/host/panel.ts` 处理项目、连接、预算和只读检查。`connections.ts` 管理身份和绑定，`context-policy.ts` 管理本地 MCP 续报与会话去重。去重记录只保存会话和片段的摘要、时间与预算设置。`source-package.ts` 筛选源码并生成 ZIP，`exchange.ts` 复用加密移交和接收校验。

外部宿主使用 `openPrivateMemory` 时，只有原安装目录和原始 32 字节密钥才能定位私有库。可信启动器可通过 `HETU_PRIVATE_INSTALLATION` 和 `HETU_PRIVATE_KEY_FILE` 传入目录和密钥文件路径。浏览器不接受密钥正文或指定待删数据库。注销后先验证身份停用、成员关系已移除、文件归属路径和表结构，再清空并删除绑定的本机文件。已注销标识留作防止重用的记录。该流程不保证物理介质擦除。

## 技术栈

| 层次 | 实现 | 在项目中的作用 |
| --- | --- | --- |
| 运行环境 | Node.js 24、TypeScript、ES 模块 | 安装包内置 Node。源码启动使用 Node 的 TypeScript 转换功能 |
| 工作台 | Node HTTP、HTML、CSS、原生 JavaScript | 服务仅在本机监听，浏览器通过请求读取快照和提交操作 |
| 助手接入 | 项目 hooks、MCP stdio、JSON-RPC | hooks 随会话事件触发，MCP 由客户端按需调用 |
| 身份与授权 | Node Crypto、Ed25519、SQLite 成员表 | 核对签名、用途、项目、有效期、成员状态和撤销记录 |
| 持久化 | Node 内置 SQLite、WAL、文件系统、SHA-256 | 保存修订、任务与引用，校验正文完整性 |
| 检索 | 中英文分词、倒排索引、BM25 排序 | 支持关键词查找，空查询按最近写入排序 |
| 记忆输出 | 可选本地 gpt-tokenizer、o200k_base | 按序列化后的结果限制单次用量 |
| 决策 | Softmax、MLP、BGE-small-zh-v1.5、线性支持向量机和 ONNX Runtime | 推理使用本机 CPU，权重随安装包分发 |
| 数据校验 | JSON Schema、Ajv、ajv-formats | 校验洛书交换格式，再核对引用等语义约束 |
| 工程验证 | TypeScript、ESLint、Vitest、GitHub Actions | Windows 和 Linux 分别检查源码与安装包 |

## 提示词复用与向量预筛选

`budget.ts` 在五个预设之间按整数刻度计算上限。旧项目只存 `contextMode` 时继续使用原来的档位。保存滑杆后，优先使用 `contextLevel`。下图中的两条路径都先按当前身份读取可见版本，去重不能扩大读取范围。

```mermaid
flowchart TD
  Request["记忆请求"] --> Kind{"触发方式"}
  Kind -->|会话事件| Auto{"需要历史？"}
  Auto -->|关闭或仅致谢| None["不附加历史"]
  Auto -->|需要| Read["读取可见版本并核对正文"]
  Kind -->|主动查询| Read
  Read --> Route{"输出方式"}
  Route -->|自动接续| Session["按连接和会话跳过已发片段"]
  Route -->|recall| Known["去除客户端明确标出的版本"]
  Session --> Fit["截取相关段落并检查可选上限"]
  Known --> Fit
  Fit --> Append["返回本轮需要的文字"]
  Route -->|recall_full| Full["返回较长摘录"]
```

自动接续只通过事件的 `additionalContext` 返回本轮内容。连接活动文件最多记住 8 个会话，每个最多 32 个摘要键。换会话、档位变化、预算变化、超时或收到 `SessionStart` 时重新判断。新修订和同一修订中的不同命中片段可以再次出现。按 Token 上限裁过的片段不会被记成完整发送。没有会话编号时不做跨轮推断。客户端若在同一会话内悄悄删除历史，短期内可能需要主动查一次。

本地计量针对序列化后的记忆输出，包含必要的格式开销。日志只记数量和长度。一次均衡模式的合成对照中，首次查 4 条长记录，两种实现都返回约 1460 Token。再次查询同样的片段，传入 4 个已知版本编号，参数与返回值合计约 110 Token。未传编号时结果不变。新增可选参数也会增加工具定义长度。这个例子不代表整段对话或账单节省比例。

向量预筛选仅用于已配置向量模型和索引的 HNSW 查询。每次重建可见集合，先按原规则过滤权限。首次读取后，按连接缓存最多 2048 条 Int8 编码，编码总量最多 4 MiB。用量化近似内积加上残差范数与查询范数的乘积估计上界。只有上界严格低于当前入选分数并留出浮点余量时才跳过原向量读取。其余候选仍用 Float32 算分和排序。SQLite 写入后按连接变更计数和数据版本使缓存失效，外层事务内绕过缓存。不改数据库格式，也不量化协作建议模型。

在同一 Linux 环境中运行下节的脚本 3 轮，每轮使用同一个库交替测试两种路径。360 次对照的前 8 条结果、顺序和分数全部一致。三轮查询耗时中位数分别从 9.93、9.19、9.35 ms 变为 9.30、9.03、8.93 ms。部分轮次的 P99 上升。频繁写入或只查一次的项目难以摊薄建缓存的开销，因此默认关闭。

## 检索与多 Agent 性能

工作台搜索和自动接续默认使用关键词。写入成功后，关键词索引和记忆版本在同一次事务里生效。启用向量检索时，后台进程再为可见的正文生成向量。新写入的记忆可能先通过关键词搜到，稍后才进入向量检索。

v1.1.2 在一次查询中先筛选当前身份能读到的版本，只对匹配的词计算文档频率。没有匹配时跳过文档长度统计。向量查找只读取授权和排序需要的字段，返回内容前仍会复核可见性。控制中心每次刷新统一检查本机连接，每个心跳文件只读一次。通道状态不参与授权，也不能代替任务提交或验收。

下表列出[同一台 Linux 运行器的对比结果](https://github.com/AutumnRainSong/hetu-memory/actions/runs/50512363811)。P95 表示约 95% 的操作在该时间内完成。

| 操作 | v1.1.1 P95 | v1.1.2 P95 |
| --- | ---: | ---: |
| 关键词搜索 | 30.31 ms | 13.25 ms |
| 向量检索，取前 8 条 | 15.06 ms | 9.60 ms |
| 混合检索，含无关键词匹配的查询 | 44.48 ms | 23.97 ms |
| 读取 32 份连接配置并判断在线状态 | 4.50 ms | 0.69 ms |
| 保存记忆 | 16.10 ms | 18.33 ms |
| 为单条记忆写入向量索引 | 14.34 ms | 12.58 ms |

在源码根目录执行 `node --experimental-transform-types scripts/benchmark-local.mjs`。对比旧版时，将同一脚本复制到旧版源码的 `scripts` 目录中运行。脚本使用临时项目，结束后清理数据。

本次使用 Node.js 24、1,000 条合成记忆、64 维向量和 120 组查询。连接样本含一条活跃通道和过期的心跳文件。两版的关键词结果校验值相同，向量前 8 条与穷举结果的平均重合率均为 96.77%。该指标衡量近似检索的准确度，无法衡量真实对话的语义质量。保存耗时受磁盘和系统负载影响，本轮写入 P95 上升。测试不包含外部模型生成、网络或浏览器渲染时间。

## 协作决策如何配合

模型针对“任务适合怎样组织”做四选一。输出分别为单独完成、分工协作、独立选优、先选优再分工。看板待开始的任务、助手提问和 MCP 的 `advise` 共用同一个入口。

```mermaid
flowchart TD
  Input["读取目标开头，最多 2048 个字符"] --> Forced{"明确指定方式？"}
  Forced -->|是| User["采用用户指定方式"]
  Forced -->|否| Fast["Softmax 初判"]
  Fast --> Check{"出现协作线索，或初判倾向多人？"}
  Check -->|否| Solo["单独完成或保守回退"]
  Check -->|是| MLP["MLP 独立复核"]
  MLP --> Known{"复核可用且结论明确？"}
  Known -->|是| Mode["采用复核建议"]
  Known -->|否| Solo
  Mode --> Gate{"需要语义复核？"}
  Gate -->|否| Result["返回建议和模型标识"]
  Gate -->|是| BGE["BGE 向量与四分类判断"]
  BGE -->|证据充分时调整，否则沿用| Result
  User --> Result
  Solo --> Gate
```

- **明确指令**。开头的 `[单独]`、`[分工]`、`[独立]`、`[混合]` 直接指定结果。部分明确的禁止并行用语也会优先处理。希望固定方式时，使用前缀最可靠。
- **初判**。每个进程首次需要时，用 81 条内置样例拟合稀疏线性模型。特征包括中文字符片段、英文单词和协作提示。后续调用复用权重。
- **复核**。第二个模型使用 20 个二值特征，识别故障描述、角色分配、备选方案、先后依赖等组合。隐藏层有 12 个 tanh 单元，输出层有 4 个类别，共 304 个参数。训练用 175 条人工编写的样例。运行时读取 `src/coordination/reviewer.json`，不需要 Python、GPU、模型密钥或网络。
- **取舍**。复核前两名分差低于 0.20 时回退。两级一致时要求复核首选得分至少 0.55，分歧时至少 0.65。没有协作线索时不会根据复核升级为多人模式。这些分数用于排序，不能当作实际正确率。复核权重缺失或结构异常时，需要复核的请求回退到单独完成。
- **边界**。决策只根据输入文本。它看不到助手是否在线、文件是否冲突或两项工作能否同时合并。“把文本拆成几句”可能误触发分工，含蓄的选优要求也可能被漏掉。看板由使用者分配，每张卡同时只有一位负责人。

在看板展开「查看交接信息」可以看到判断路径。MCP 返回的 `reviewed` 表示实际完成复核，`source` 区分用户指定、模型判断和保守回退。助手会话和 MCP 的 `advisor.predict` 日志记录模型标识、判断来源和结果，不记录原始提问。工作台刷新时直接显示建议，避免逐卡重复写日志。

### 为什么增加 BGE

轻量模型能识别「分工」等表述，遇到「实现并行上传」时容易把功能描述当作分工要求。发布包为这类短任务增加 [BAAI/bge-small-zh-v1.5](https://huggingface.co/BAAI/bge-small-zh-v1.5) 的 [8 位 ONNX 量化版](https://huggingface.co/Xenova/bge-small-zh-v1.5/tree/75c43b069aac4d136ba6bc1122f995fedcfd2781)。BGE 将文本编码为 512 维向量。对首个词元的向量做单位化后，由河图的线性支持向量机在四种方式之间选择。该分类器用 262 条中英文示例训练，运行时不会用项目记录训练。

工作台、会话事件和 MCP 通过 `src/coordination/semantic.ts` 调用同一策略。调度库原有的同步函数继续使用轻量模型。用户指定的方式、已有明确角色分配的任务和普通短问答会跳过语义复核。只有经过 MLP 复核且满足条件的文本才进入 BGE，输入限制为 512 个 UTF-16 代码单元和 128 个词元，超出时沿用轻量判断。

BGE 分类首选与次选相差不到 0.5 时沿用轻量建议。差距足够大时，可以把误判为多人任务的目标调回单独完成。调整为先选优再分工还需已有多人建议与先后顺序线索。单人改为独立选优时需同时有候选或评分线索，分差至少为 1。分差是分类器的决策值，不能解释为正确率。

每个进程按需启动一个 CPU 工作线程，按输入摘要缓存至多 256 个结果，同时等待的请求上限为 16。加载或执行超过 2 秒时停止该线程，本进程后续沿用轻量判断。MCP 的 `semantic` 字段和助手日志中的 `checked` 表示经过复核，`adjusted` 表示建议有调整，`missing` 或 `skipped` 表示沿用轻量结果。无此字段时未进入语义复核路径。

模型来自 MIT 许可的 BGE，分词使用 Hugging Face Tokenizers，推理使用 ONNX Runtime CPU。下载地址与 SHA-256 固定在 `models/bge/assets.json`，许可和第三方声明随安装包提供。运行时只读取本地资源。源码安装使用 `npm run model:install`，需能访问 npm、Hugging Face 与 GitHub。

## 数据写到哪里

| 数据目录中的内容 | 用途 |
| --- | --- |
| `project.json` | 工作空间、项目、助手标识以及项目开关 |
| `memory.sqlite` 及运行中的辅助文件 | 记忆版本、检索词、任务状态、成员和处理记录 |
| `blobs/` | 记忆正文与归档内容 |
| `project-signing-key.pem`、`public.pem` | 本机授权的签名密钥与验证公钥 |
| `binding-*.json` | 由菜单 4 管理的本机连接记录 |
| `dashboard.env.json`、`*.mcp.json` | 工作台授权与本机工具启动配置 |
| `logs/` | 按 UTC 日期分卷的 JSONL 日志，保留最近 14 个自然日 |

写入时先在数据库登记正文写入权，再写文件并校验，最后在事务中复查授权、提交修订及其引用。读取时核对当前版本和可见范围。正文丢失或哈希不符时，看板单独标记异常项。备份时要停止各写入进程，连同数据库、正文和配置一起复制。

同一数据目录内，已接入的助手可以看到授权范围内的共享记忆。签名控制河图内的操作权限，能读取整个数据目录的系统用户也能读到密钥和文件。运行日志使用摘要标记助手和记录，原始项目内容保存在本机数据库与文件中。

## 源码入口与可选能力

| 想了解的部分 | 从这些文件开始 |
| --- | --- |
| 启动、建库和连接 | `scripts/hetu.mjs`、`scripts/connect.mjs`、`src/host/local-project.ts` |
| 工作台和助手 | `src/host/dashboard.ts`、`view.ts`、`hook.ts`、`stdio.ts`、`runtime.ts` |
| 决策与复核 | `src/coordination/advisor.ts`、`intent.ts`、`reviewer.ts`、`semantic.ts`、`models/bge/inference.mjs` |
| 任务、调度和选优 | `src/coordination/tasks.ts`、`planner.ts`、`election.ts`、`adapter.ts` |
| 写入、版本与清理 | `src/storage/sqlite-provider.ts`、`persist.ts`、`blob-store.ts`、`blob-lifecycle.ts` |
| 查找和向量融合 | `src/host/recall.ts`、`embedding.ts`、`src/storage/fusion.ts`、`hnsw.ts` |
| 摘要、索引和换机 | `src/host/worker.ts`、`portable.ts`、`src/storage/session.ts`、`portable.ts` |

普通启动使用本机关键词检索。自动接续只走本地文本查询。向量索引、融合检索、摘要和清理有各自的配置或进程，需要单独配置对应授权。在控制中心可以导出和导入项目，进阶移交可使用命令行。调度、选举和私有记忆模块供进一步集成，默认工作台提供手动分配、改派、进度与验收。更多协议见[协作设计](https://github.com/AutumnRainSong/hetu-memory/tree/main/docs/architecture/multi-agent)。

### 复现版本对比

在源码根目录安装 BGE 后执行 `node --experimental-transform-types scripts/verify-advisor.mjs`。在 PowerShell 中可先执行 `$env:HETU_SEMANTIC = '0'` 再运行同一脚本，对照轻量模式。结束后用 `Remove-Item Env:HETU_SEMANTIC` 清除临时设置。

| 人工编写的中英文样例 | 轻量模式符合预期 | 加入 BGE 后符合预期 | 单人任务误建议多人 |
| --- | --- | --- | --- |
| 原有 40 题 | 36 | 38 | 1 次降至 0 次 |
| 策略定稿后另写的 54 题 | 33 | 42 | 12 次降至 3 次 |

这里比较的是任务组织建议。样例没有覆盖真实项目的全部表达，特别是隐含的选优、复杂的先后依赖，仍可能判错。第二组在一次 Linux CPU 运行中有 33 条进入 BGE。首次加载和复核约 0.54 秒，后续 32 条复核的第 95 百分位约 5.5 毫秒，进程驻留内存约 213 MB。短生命周期的助手事件可能重复支付加载成本。

### 修改模型的开发者

在源码根目录运行 `npm install` 和 `npm run verify`。用 `npm run model:install` 准备语义模型与独立的推理依赖。在尚未生成 HeTu 目录的工作区执行 `npm run bundle` 打包。

如需重训，使用装有 scikit-learn 1.8.0 的 Python 环境运行 `python scripts/train-advisor.py` 重建 MLP。重训 BGE 上层分类器还需 NumPy、tokenizers 0.22.2 和 onnxruntime 1.32.0，执行 `python scripts/train-bge.py`。该脚本保持 BGE 权重固定，重建 `head.json` 并更新其校验值。修改后重新运行上述对照脚本和全量验证。

---

[返回首页](../README.md)　 · 　[连接助手](SETUP.md)　 · 　[交接任务](ADVANCED.md)
