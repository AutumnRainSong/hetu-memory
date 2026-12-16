# 河图的架构与技术栈

河图以一个本机项目目录为数据边界。浏览器、助手事件和 MCP 工具可以在不同进程里访问同一份数据。工作台关闭后，已连接的助手仍能读写。另一个会话要看到新记录，需要重新检索或触发下一次召回。

[日常操作](SETUP.md) · [跨助手接手与排障](ADVANCED.md)

## 从一次提问到下一次接手

```mermaid
flowchart TD
  UI["浏览器工作台"] --> HTTP["本机 HTTP 服务"]
  Client["Claude Code / Codex"] --> Hook["会话事件"]
  Tool["MCP 客户端"] --> Stdio["标准输入输出"]
  HTTP --> Check["校验项目、身份、权限"]
  Hook --> Check
  Stdio --> Check
  Check --> Recall["记忆写入与召回"]
  Check --> Advice["协作建议"]
  Check --> Tasks["任务与检查点"]
  Advice --> Human["用户核对与分配"]
  Human --> Tasks
  Tasks -->|引用目标和进度| Recall
  Recall --> DB[("SQLite")]
  Recall --> Files["正文与归档文件"]
  Tasks --> DB
  Check --> Log["本机运行日志"]
```

1. **启动**。启动器根据数据目录读取项目设置，签发本机授权。浏览器用启动链接中的随机令牌访问工作台。菜单 4 写入客户端事件配置，MCP 则通过配置文件启动独立进程。
2. **开始会话**。自动连接核对客户端、工作目录和本机连接记录。新会话收到最近的项目记录。提问时，河图用问题开头最多 512 个字符检索，最多返回 3 条，每条最多 600 个字符。
3. **判断协作方式**。普通提问可附带本地模型建议。接手和提交有专门的命令处理流程，需要对应的会话身份。模型输出没有执行权限。
4. **保存回复**。助手结束一轮回复后，符合条件的前 1800 个字符写成一条共享记忆。正在执行任务的会话随后更新检查点，引用这条记忆的修订号。如果中途被改派，已保存的普通记忆仍可能存在，要以看板上的检查点为准。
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

## 技术栈

| 层次 | 实现 | 在项目中的作用 |
| --- | --- | --- |
| 运行环境 | Node.js 24、TypeScript、ES 模块 | 安装包内置 Node。源码启动使用 Node 的 TypeScript 转换功能 |
| 工作台 | Node HTTP、HTML、CSS、原生 JavaScript | 服务仅在本机监听，浏览器通过请求读取快照和提交操作 |
| 助手接入 | 项目 hooks、MCP stdio、JSON-RPC | hooks 随会话事件触发，MCP 由客户端按需调用 |
| 身份与授权 | Node Crypto、Ed25519、SQLite 成员表 | 核对签名、用途、项目、有效期、成员状态和撤销记录 |
| 持久化 | Node 内置 SQLite、WAL、文件系统、SHA-256 | 保存修订、任务与引用，校验正文完整性 |
| 检索 | 中英文分词、倒排索引、BM25 排序 | 支持关键词查找，空查询按最近写入排序 |
| 决策 | 线性 Softmax 分类器、小型多层感知机（MLP） | 推理使用本机 CPU，权重随安装包分发 |
| 数据校验 | JSON Schema、Ajv、ajv-formats | 校验洛书交换格式，再核对引用等语义约束 |
| 工程验证 | TypeScript、ESLint、Vitest、GitHub Actions | Windows 和 Linux 分别检查源码与安装包 |

## 两级决策如何配合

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
  Mode --> Result["返回建议和模型标识"]
  User --> Result
  Solo --> Result
```

- **明确指令**。开头的 `[单独]`、`[分工]`、`[独立]`、`[混合]` 直接指定结果。部分明确的禁止并行用语也会优先处理。希望固定方式时，使用前缀最可靠。
- **初判**。每个进程首次需要时，用 81 条内置样例拟合稀疏线性模型。特征包括中文字符片段、英文单词和协作提示。后续调用复用权重。
- **复核**。第二个模型使用 20 个二值特征，识别故障描述、角色分配、备选方案、先后依赖等组合。隐藏层有 12 个 tanh 单元，输出层有 4 个类别，共 304 个参数。训练用 175 条人工编写的样例。运行时读取 `src/coordination/reviewer.json`，不需要 Python、GPU、模型密钥或网络。
- **取舍**。复核前两名分差低于 0.20 时回退。两级一致时要求复核首选得分至少 0.55，分歧时至少 0.65。没有协作线索时不会根据复核升级为多人模式。这些分数用于排序，不能当作实际正确率。复核权重缺失或结构异常时，需要复核的请求回退到单独完成。
- **边界**。决策只根据输入文本。它看不到助手是否在线、文件是否冲突或两项工作能否同时合并。“把文本拆成几句”可能误触发分工，含蓄的选优要求也可能被漏掉。看板由使用者分配，每张卡同时只有一位负责人。

在看板展开「查看交接信息」可以看到判断路径。MCP 返回的 `reviewed` 表示实际完成复核，`source` 区分用户指定、模型判断和保守回退。助手会话和 MCP 的 `advisor.predict` 日志记录模型标识、判断来源和结果，不记录原始提问。工作台刷新时直接显示建议，避免逐卡重复写日志。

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
| 决策与复核 | `src/coordination/advisor.ts`、`intent.ts`、`reviewer.ts` |
| 任务、调度和选优 | `src/coordination/tasks.ts`、`planner.ts`、`election.ts`、`adapter.ts` |
| 写入、版本与清理 | `src/storage/sqlite-provider.ts`、`persist.ts`、`blob-store.ts`、`blob-lifecycle.ts` |
| 查找和向量融合 | `src/host/recall.ts`、`embedding.ts`、`src/storage/fusion.ts`、`hnsw.ts` |
| 摘要、索引和换机 | `src/host/worker.ts`、`portable.ts`、`src/storage/session.ts`、`portable.ts` |

普通启动使用本机关键词检索。自动接续只走本地文本查询。向量索引、融合检索、摘要和清理有各自的配置或进程，需要单独配置对应授权。项目移交通过命令行执行。调度、选举和私有记忆模块供进一步集成，默认工作台提供手动分配、改派、进度与验收。更多协议见[协作设计](https://github.com/AutumnRainSong/hetu-memory/tree/main/docs/architecture/multi-agent)。

### 复现版本对比

在源码根目录执行 `node --experimental-transform-types scripts/verify-advisor.mjs`。要对比旧版，在旧版的源码目录中执行同一命令，把脚本路径换成新版脚本的绝对路径。脚本从当前工作目录加载决策模块，逐项打印不一致的判断。

模型定稿后，用这组额外编写的 40 条中英文问题做对照，每类 10 条。v1.0.1 有 24 条符合预设分类，v1.1.0 有 36 条。其中单人任务误判成多人任务的数量从 5 条降到 1 条。这组样例只反映上述场景，真实项目的表达和任务分布会影响结果。

### 修改模型的开发者

在源码根目录运行 `npm install` 和 `npm run verify`。需要重训复核模型时，使用装有 scikit-learn 1.8.0 的 Python 环境执行 `python scripts/train-advisor.py`。脚本调用 Node 读取与运行时相同的特征定义，并覆盖仓库中的复核权重。修改后重新运行验证，检查模式分布、误分工和模型回退，再用 `npm run bundle` 在没有同名 HeTu 目录的干净工作区打包。
