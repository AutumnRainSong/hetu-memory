[1 下载与启动](../README.md)　 · 　**2 控制中心**　 · 　[3 交接任务](ADVANCED.md)　 · 　[技术参考](ARCHITECTURE.md)

# 连接与管理多个 Agent

[添加 Agent](#添加-agent) · [用量设置](#上下文预算) · [导出与导入](#导出与导入) · [事件接入](#自动接续) · [升级](#升级河图) · [排障](#找不到记录时) · [换电脑](#换电脑进阶)

只想接入现有项目，直接看[添加 Agent](#添加-agent)。同时维护多个项目，请先[为每个项目单独建库](#单独建一个项目)，避免不同项目的记录混在一起。

第一次用，启动后按回车。河图会在你的用户目录下创建 `.hetu/projects/my-project`，以后打开默认项目会继续使用这里的数据。Windows 可以在文件资源管理器地址栏输入 `%USERPROFILE%\.hetu\projects\my-project`。

## 控制中心

打开默认项目，点击顶部 **控制中心**。先在 **运行概览** 核对项目名称和数据目录，再添加连接。工作台链接能更改本机配置和导出数据，请勿转发。

![控制中心左侧为管理页面，右侧显示示例项目 shop 的任务完成比例、数据目录和磁盘余量](images/overview.png)

要换项目，点 **打开其他项目**。新建时填写尚不存在的目录，如 `D:\hetu-data\shop`，项目标识填 `shop`。新工作台在后台运行，用完点 **停止后台**。

找不到控制中心时，请确认使用本次安装包，启动时选 **1** 打开默认项目。演示、手动授权或缺少本地任务管理授权的工作台不会显示此入口。

## 并行协作

点 **控制中心 → 并行协作** 查看已上报的工作范围、依赖、重叠和待确认方案。页面可见时每 3 秒刷新。连接在线但没有工作范围时，请先让助手按[并行开发示例](ADVANCED.md#并行开发)调用 `report_work`。多人提出不同做法时，先对照实际代码再选择采纳。候选变动会使之前的确认失效。

![登记工作和复核方案](images/collaboration.png)

## 添加 Agent

默认使用河图优先模式。只配置了 MCP 时，客户端仍需主动调用。连接下方显示最近的读写和恢复时间。接入事件、切换模式或留存原文前，请先阅读[操作示例与隐私说明](CONTINUITY.md)。

在 **控制中心 → Agent 管理** 选择接入方式。

| 你的客户端支持什么 | 怎么选 | 连接后的行为 |
| --- | --- | --- |
| 可以添加本地 MCP 工具 | 通用 MCP · 标准输入输出 | Agent 主动调用工具读写记忆、查询待办和交接 |
| 出现在自动接续列表中，允许项目事件 | [自动接续](#自动接续) | 在会话开始、提问和回复结束时触发相应操作 |
| 只能聊天，不支持上述两种方式 | 使用浏览器工作台手动记录 | 若要自动交互，需要客户端提供适配 |

以一个开发 Agent 和一个复核 Agent 为例。

1. 选 **通用 MCP**，名称填 `writer`，点 **添加连接**。将页面生成的配置合并到开发客户端的 MCP 设置中，保留原有服务。不要把配置发给其他人或提交到 Git。
2. 重启客户端，请它调用 `introspect`，确认项目和身份。示例项目的基础标识是 `dev`，因此开发身份显示为 `dev-mcp-writer`。
3. 用 `reviewer` 再添加一个连接，把这份配置交给复核客户端。不同 Agent 各用自己的配置，即使运行在同一款客户端中也一样。

![Agent 管理页，两个独立 MCP 通道已在线，正在填写第三个名称 planner](images/agents.png)

图中 `planner` 只是准备新增的第三个身份。两条独立连接显示在线后，就可以[分配第一项任务](ADVANCED.md#通用-mcp-交接)。河图不改变客户端原有的文件、网络或命令权限。

**如何判断是否连上了？** 本机 MCP 进程完成初始化后，每 10 秒复核授权并续报。进程消失或 30 秒未续报，面板下次刷新时不再显示在线。页面可见时每 10 秒刷新。通道在线仅表示本机工具服务在运行，不能证明远端模型可用。事件接入仅显示最近一次回调，90 秒后标为未知。`Stop` 代表一轮回复结束。

### 移除 Agent

先在看板改派或结束未结任务，再点 **断开连接**，删除客户端中的旧配置。断开后可以重新连接。要永久停用时，展开 **身份注销与数据清理**，点击 **注销身份**，输入完整标识，例如 `dev-mcp-writer`。同一项目不能复用注销的标识。公共记录保留原作者。默认 MCP 是项目基础身份，不在可注销列表。

只有安装私有库的宿主才能确认清理。若启动器提供了原安装目录和密钥文件，先关闭私有库，在已注销身份旁点 **清除本机私有库**，按提示再次确认。未提供绑定时，页面明确显示无法核实。其他设备、旧备份、客户端对话和磁盘残留不在清理范围内。请勿为了清理临时生成新密钥。

## 上下文预算

打开 **控制中心 → 模型与 Token**。先用默认的 **50 均衡**。如果 Agent 总在重复上一轮的内容，向左拖。如果换了人，或者刚压缩过长对话，向右拖。选好后点 **保存设置**。自动接续从下一次事件起生效，已打开的 MCP 客户端和其他工作台需要重启。

![滑杆停在均衡，下面显示每次能读多少条、跳过了多少重复记忆和本机用量](images/budget.png)

| 滑杆位置 | 自动接续，最多 | 主动搜索，最多 | 适合什么时候用 |
| --- | --- | --- | --- |
| 0 极致节省 | 不附加历史 | 1 条 × 160 字符 | 已经知道要改什么。需要背景时请 Agent 主动查 |
| 25 精简 | 1 条 × 240 字符 | 2 条 × 300 字符 | 反复改同一处。其他线索可能看不到 |
| 50 均衡 | 3 条 × 400 字符 | 4 条 × 600 字符 | 日常开发。保留几条相关决定 |
| 75 完整 | 3 条 × 600 字符 | 8 条 × 4096 字符 | 排查跨模块问题。允许重复提醒 |
| 100 极致召回 | 8 条 × 1800 字符 | 8 条 × 4096 字符 | 新人接手，或对话压缩后补背景。用量较高，也可能读到过时的决定 |

卡片是快捷位置，滑杆每次可调 1 格。例如选 **37**，自动接续最多带入 2 条，每条 317 字符，主动搜索最多 3 条，每条 444 字符。滑杆只调这两条读取路径。任务目标、检查点、写入与验收流程照常。

**跳过对话里已有的记忆** 默认开启。比如 Agent 刚回复“订单保留 total”，同一会话紧接着问起这个字段，自动接续会短期跳过刚保存的回复。均衡模式保留 3 分钟，精简模式保留 10 分钟。换会话会重新查。75 及以上允许自动重复提醒。只有客户端明确指出哪些记录仍在提示词里，MCP 主动搜索才会跳过它们。[查看接入示例](ADVANCED.md#让客户端复用已有提示词)

**单次记忆上限** 默认填 `0`，只按上表限制正文。想进一步控制用量，可以填 `1024`，范围为 128 到 32768。河图用本地分词器 `o200k_base` 计算单次历史片段或搜索结果，连同作者、时间和格式一起计入。开启后会增加计算时间，尤其是每次单独启动的事件进程。上限太小时可能返回空结果。缺少关键细节时，直接对 Agent 说“请用 recall_full 再查一次 total”。它最多展开 8 条，每条 4096 字符，跳过上述限制。

**本机最近用量** 统计当天 UTC 日志末尾最多 50 次输出，显示字符数、跳过的重复条数和有计量的部分。只统计河图提供的记忆，不含工具定义、用户原话、协作建议和模型回答。服务商的实际计费与缓存命中请在客户端或账单中查看。

**Int8 预筛选** 默认关闭。如果已经配置了向量模型和索引，连续查同一项目时可以勾选试用。只用默认关键词搜索时，保持关闭即可。这个选项影响本地查找速度，不会直接减少提示词。

[`sync_context` 和定向记录](ADVANCED.md#同步协作记忆) 供 MCP 客户端主动调用。滑杆调到 0 时，会话事件不附加历史，主动同步仍可读取目标、检查点、已采纳的决定和最多一条普通或定向记录。定向记录不会随会话事件自动附加。需要限制单次返回量时可同时设置 Token 上限。

## 导出与导入

在 **控制中心 → 项目与移交** 填业务代码目录，如 `D:\work\shop`。保持数据目录和代码目录相互独立。导出前先保存代码，结束运行中的任务并暂停其他写入。

| 选择 | 交给对方的文件 | 对原项目的影响 |
| --- | --- | --- |
| 干净源码 | `source.zip`，只包含预览中选中的源码和文档 | 继续使用 |
| 协作副本 | 加密包 `project.pm` 和回执 `receipt.json`，包含选中源码、项目共享记录和任务 | 原库继续使用，两个副本独立，不自动同步 |
| 正式移交 | 同上，需再次输入 `移交 shop` | 成功后原库永久只读，操作前先备份 |

### 发送端

1. 选 **协作副本**，点 **预览文件**。下面是一个网店项目，清单中保留了 3 个文件，隐藏的环境配置已排除。
2. 取消勾选不想交付的文件，再点 **预览文件**。检查清单后点 **确认导出**。预览后如果源码又有改动，需要重新确认。
3. 根据页面顶部的提示找到输出目录。只交付所需文件，请勿直接发送整个河图数据目录。

![导出项目，选择协作副本后检查纳入的三个文件和已排除清单](images/export.png)

如果导出提示尚有未完成的操作，先让正在执行任务的 Agent 保存进度并提交。已分配但尚未接手的任务也可能阻止导出，请核对看板和日志后再试。

源码筛选最多遍历 5000 个条目、累计 24 MiB 候选文件，每个文件最多 1 MiB。仅接受部分 UTF-8 文本，跳过隐藏项、链接、常见密钥和依赖目录。图片等资源可能缺失，写在普通文件中的敏感信息也可能漏检。交付前检查 ZIP 和实际构建结果。加密包还包含共享历史，即使源码已筛选，也应单独核对共享记录。

### 接收端

将 `project.pm` 和 `receipt.json` 放在同一个文件夹。请发送方通过另一条可信渠道单独交付 `transfer-keys` 中对应的 `.key` 文件。先确认收到的是最新回执，避免恢复已删除的记录。

打开新电脑的默认项目，进入 **控制中心 → 项目与移交 → 导入为独立项目**。截图使用 Linux 路径，Windows 可以按下表填写。

![导入表单，依次填写回执文件、单独收到的密钥文件和目标目录](images/import.png)

| 输入项 | Windows 示例 | 注意 |
| --- | --- | --- |
| 回执路径 | `D:\inbox\receipt.json` | 这里选择回执，程序会从同目录读取加密包 |
| 传输密钥文件 | `D:\keys\shop.key` | 填文件路径，勿粘贴密钥本身 |
| 新数据目录 | `D:\hetu-data\shop-copy` | 父目录须存在，目标目录须尚未创建 |

点 **校验并导入**，看到导入记录数后，用页面上方 **打开已有项目** 打开新目录。检查 `source.zip` 后将它解压到独立工作目录，重新连接 Agent。旧连接授权和外部私有库不会随包导入。需要历史删除校验、增量包或合并时，请看[进阶移交](#换电脑进阶)。

## 启动菜单

| 选项 | 适合什么时候用 |
| --- | --- |
| 1 默认项目 | 直接保存和查找记录。工作台运行时保持窗口开启，按 Ctrl+C 退出。 |
| 2 新建或打开项目 | 想把不同工作的记忆分开。新建时填一个尚不存在的目录，打开时填上次的目录。 |
| 3 临时演示 | 看示例数据。退出后不保留本次修改。 |
| 4 连接或断开助手 | 在指定工作目录配置支持事件接入的客户端。 |
| 5 后台工作台 | 复制完整网址后可关闭终端。退出时在页面点「停止后台」。单次后台最多运行 24 小时，电脑重启后需重新打开。 |
| 6 调整项目设置 | 设置协作建议、自动保存和 BGE 语义复核。安装包默认都开启。 |

工作台链接仅供这台电脑使用。授权到期或丢失链接时重新启动，用新地址访问。自动接续不依赖工作台是否打开。

## 单独建一个项目

假设你在开发网店。代码放在 `D:\work\shop`，河图数据另存到 `D:\hetu-data\shop`。启动选 **2**，按下表填写。方括号里的值直接按回车就能采用。

| 设置 | 默认值 | 网店示例与含义 |
| --- | --- | --- |
| 项目目录 | 默认项目目录 | `D:\hetu-data\shop` 存放数据库、附件、密钥和日志。不要放进代码仓库。 |
| 工作空间标识 | `personal` | `shop-team` 标记数据归属。填团队名不会自动邀请同事。 |
| 项目标识 | `my-project` | `shop` 是工作台上显示的项目名称。 |
| 助手标识 | `my-agent` | `dev` 用于标明记录来自谁。独立 MCP 连接可显示为 `dev-mcp-writer` 和 `dev-mcp-reviewer`。工作台手写的记录显示 `dashboard-operator`。 |
| 允许创建待办 | `y` | 填 `n` 隐藏「以此创建任务」。 |
| 允许写入记忆 | `y` | 填 `n` 时工作台和助手仍可查找，不能保存新记忆。待办权限单独控制。 |

三个标识都用小写英文字母开头，之后可用小写字母、数字和短横线。已有目录会沿用原设置。请勿通过修改标识来切换项目。

## 自动接续

![网店项目的连接示例，数据目录存放河图记忆，工作目录存放代码](images/folders.svg)

关闭客户端后，在 **控制中心 → Agent 管理** 选择该客户端的自动接续选项。工作目录填实际打开代码的文件夹，比如 `D:\work\shop`。只连接信任的目录。点击 **添加连接**，再从该目录重启客户端。

请 Agent 总结退款接口的进度，回工作台查看回复摘录及作者。再开一个会话询问「退款接口还有什么没做？」。同一客户端在同一目录只能配置一个事件连接。

<details>
<summary>使用启动菜单配置事件接入，或查看会改动哪些文件</summary>

启动河图选 **4**，默认项目按回车，自定义项目填写数据目录。填写工作目录后，按客户端选择 `claude` 或 `codex`。输入 **1** 连接，输入 **2** 断开。

连接会修改工作目录下对应的 `.claude/settings.local.json` 或 `.codex/hooks.json`，已有设置会先备份到用户目录的 `.hetu/backups`。不要把私人配置提交到 Git。移动河图前先断开连接，移动后重新连接并重启客户端。

</details>

### 会保存什么

内置会话事件在每轮结束后最多保存助手最后一条回复的 1800 个字符。长回复保留开头和结尾，并标出中间的省略。单独的「收到」「好的」等简短确认会跳过。助手没有返回正文，或检测到部分常见凭据特征时会跳过。过滤可能漏掉敏感内容，也可能跳过普通技术讨论。含机密的项目建议只手动记录。

新会话取最近的记录，提问时用问题开头的最多 512 个字符在本机检索。默认最多带入 3 条，每条最多 400 个字符。助手可能将这些内容发送给它所使用的模型服务。河图不直接保存你的提问，但助手可能在回复中复述。记录可能过时，重要决定请核对原文。

### 其他支持 MCP 的客户端

要分配任务，请在[控制中心](#控制中心)使用独立 MCP 身份。只要存取记忆，也可在启动窗口找到默认助手配置文件，例如 `my-agent.mcp.json`。在客户端添加本地工具，选择 **stdio**。把文件里的 `command` 作为程序路径，`args` 逐项填入参数。支持 JSON 的客户端可把 `mcpServers` 下的 `hetu` 合并到原有配置中。重新连接后，让助手用 `remember` 保存决定、用 `recall` 检索。仅配置 MCP 时，助手需要主动调用工具。连接过期时重连即可。

## 让两个助手接着做同一件事

两位助手都连接同一个项目。使用 MCP 时，按[通用交接示例](ADVANCED.md#通用-mcp-交接)操作。使用自动接续时，客户端需要允许运行项目事件并提供会话编号。

[下一步 · 用一笔退款订单走完分配、交接和验收 →](ADVANCED.md#从一条决定开始)

事件接入时，按卡片提示复制整行命令。每个会话一次接手一项任务。

## 本地决策建议

把「先定字段，再分别实现前后端」保存为记忆，点击「以此创建任务」。待开始的任务卡会显示「分工协作」。在「查看交接信息」里可以看到是否经过神经网络复核。

河图先用本地分类器判断。出现分工、比较方案等线索，或初判明确建议多人处理时，再由随包提供的小型神经网络复核。例如「先备份再升级」只有先后顺序，通常一位助手即可。判断不明确时，河图建议先单独完成。

Windows 和 Linux 安装包已带齐模型，启动后可离线使用。源码用户在项目根目录运行一次 `npm run model:install`，下载并校验模型后重启。跳过安装也可使用轻量建议。对话中有明确结论时，河图也会把建议提供给已连接的助手。仅使用 MCP 时可让助手调用 `advise`。它只会返回协作建议，助手是否在线、实际交给谁由你确认。[查看模型的输入和限制](ARCHITECTURE.md#协作决策如何配合)

| 想怎样做 | 在目标开头指定方式的例子 |
| --- | --- |
| 一位助手完成 | `[单独] 修复订单导出格式` |
| 分头负责不同工作 | `[分工] 你写接口，另一位助手写页面` |
| 各自给方案再选 | `[独立] 分别提出退款设计，比较后选一个` |
| 先选方案再分工 | `[混合] 先选缓存方案，再拆分实施` |

不加前缀时由模型判断，线索不足时建议单独完成。前缀只指定建议方式，不会改变权限。打开菜单 **6**，选择数据目录，将第一项设为 `n` 可以关闭建议。第二项设为 `n` 可以停止自动保存回复和接手任务。手动保存和已有记忆的自动召回仍可用。停止自动共享请用 **4** 断开。另行导入的 MCP 也需在客户端移除。修改后重启工作台和 MCP 客户端。

### 什么时候需要 BGE

任务里出现「并行」「评分」时，你可能只想做一个带这些功能的程序。比如「实现文件分片并行上传」，BGE 可以帮助判断这里的并行描述的是上传方式。打开待开始卡片的「查看交接信息」，看到「BGE 已复核」或「BGE 调整了建议」说明本次用了语义模型。指定前缀的任务会直接采纳你的指令。

菜单 **6** 先问是否显示协作建议，然后问是否自动保存。开启建议时还会问是否启用 BGE。三个选项分别对应以下常用组合。

| 想要的效果 | 协作建议 | 自动保存 | BGE |
| --- | --- | --- | --- |
| 自动记录并按需复核 | y | y | y |
| 保留建议，减少内存和等待 | y | y | n |
| 只手动保存，仍想看建议 | y | n | y |
| 只保留自动记录 | n | y | 跳过 |

首次使用 BGE 需要加载模型。本机项目的多个连接可以共享工作台的推理服务。工作台不在线时，相关请求回退到轻量判断。内存紧张或更在意响应速度时选轻量模式。遇到「未安装 BGE」先确认你打开的是新版目录，「BGE 未完成」可先继续工作，重启后再试。模型缺失、输入太长或推理超时时自动使用轻量结果。

## 升级河图

打开安装目录中的 `package.json`，查看 `version` 字段。本次仍为 `1.1.2`。在 **控制中心 → 运行概览** 核对构建号 **20261222.1** 和库版本 **21**。旧版也有召回滑杆。下载后可以用发布页的 `SHA256SUMS` 核对安装包。

1. 记下原项目数据目录。先断开原来的事件连接，退出工作台、后台进程和 Agent，备份整个数据目录。
2. 下载[发布页](https://github.com/AutumnRainSong/hetu-memory/releases/tag/v1.1.2)中按系统命名的压缩包，完整解压到新的程序目录。不要覆盖数据目录。
3. 默认项目按回车打开，自定义项目选择 **2**，填写原数据目录。核对最近的任务和记录，再重新连接 Agent。原 MCP 配置指向旧程序时，请在新工作台断开旧连接，重新生成并导入配置。

旧数据库 019 和 020 升级前会在数据目录创建数据库快照。若空间不足或完整性检查失败请先保留旧目录，参阅[升级与恢复](CONTINUITY.md#升级与恢复)。

需要源码时，下载 **HeTu-source.zip** 并自行安装 Node.js 和依赖。GitHub 自动生成的 **Source code** 仍对应首次发布的标签。想直接启动，请下载上方对应系统的安装包。

## 找不到记录时

- 工作台打不开时，重新启动，复制完整网址。重启后旧地址会失效。
- 看到空项目时，先核对窗口中的数据目录。工作台默认列出最近 100 条，较早的记录用关键词搜索。卡片显示前 320 个字符。
- 助手没有接续时，检查是否从绑定目录启动。子目录、其他项目或不支持这些事件的客户端不会自动接续。检查客户端是否允许项目里的 hooks 运行。
- 备份前先关闭工作台并暂停助手，复制整个河图数据目录。请妥善保管其中的签名密钥和 `dashboard.env.json`，不要把整个目录发给他人。

### 用日志反馈问题

打开数据目录下的 `logs`，例如 `D:\hetu-data\shop\logs`。启动阶段尚未选项目时，日志在用户目录的 `.hetu/logs`。文件按 UTC 日期命名，例如 `hetu-2026-12-14.jsonl`。北京时间减 8 小时就是 UTC。每个文件达到约 5 MB 后分卷，运行时清理超过 14 个自然日的旧日志。

按出错时刻或页面提示的追踪号 `trace` 查找。相同 `run` 属于同一个进程。`event` 表示操作，例如 `dashboard.remember` 是手动保存，`hook.<客户端>.Stop` 是回复结束，`hook.<客户端>.SessionStart` 是新会话。`status` 表示结果，`skipped` 表示跳过，`error` 表示失败。`advisor.predict` 记录模型版本、判断来源和建议方式。`task.claim`、`task.checkpoint`、`task.submit` 和 `task.accept` 依次对应接手、进度、提交和验收。同一个任务可用相同的 `ref` 对照。出现 `HETU_LOG_UNAVAILABLE` 时检查磁盘空间和目录写入权限。

反馈时请说明系统、发生时间、刚才做了什么、实际看到什么，附上核对过的几行相关日志即可。运行日志默认不收集对话正文、搜索词或访问令牌。不要附完整网址、数据库、密钥、客户端配置或项目原文。

## 换电脑（进阶）

以下命令需要在已安装依赖的河图源码目录执行。只在本机使用可以跳过。

<details>
<summary>换电脑时移交项目</summary>

移交面向一份单项目库，适合旧电脑交给新电脑接着用。两台电脑各有本地数据库，日常写入不会自动同步。下面的路径是示例。发送端先关闭看板、Agent 和后台写入程序，并备份数据库与附件。

1. **准备包内容和传输密钥**。准备已检查的项目源码 ZIP，例如 `D:\handoff\source.zip`。如果要导出当前河图源码，可在 Git 工作目录执行 `node scripts/export-source.mjs D:\handoff\source.zip`。用 `npm.cmd run portable -- keygen D:\handoff\transfer.key` 生成传输密钥。包与密钥分开交给接收方。
2. **从旧电脑交付**。从项目目录的 `dashboard.env.json` 取出 `HETU_DB`、`HETU_BLOBS`、`HETU_OWNER` 和 `HETU_PROJECT`，在发送终端用 `$env:HETU_DB = '完整数据库路径'` 的写法逐一设置。将 `HETU_TRANSFER_KEY` 指向密钥文件，`HETU_DEVICE` 填旧电脑标识，例如 `laptop-a`，`HETU_SOURCE_ZIP` 指向 ZIP，`HETU_SOURCE_HASH` 填 `sha256:` 加该 ZIP 的小写 SHA-256。PowerShell 可用 `'sha256:' + (Get-FileHash -LiteralPath $env:HETU_SOURCE_ZIP -Algorithm SHA256).Hash.ToLowerInvariant()` 得出。准备好停止旧库写入时，设置 `$env:HETU_HANDOFF = 'HANDOFF_READ_ONLY'` 并执行 `npm.cmd run portable -- handoff D:\handoff\project.pm`。这会将旧库设为只读。若提示 `HANDOFF_COMMITTED_USE_RECOVER`，保留原路径和临时文件，用 `npm.cmd run portable -- recover D:\handoff\project.pm` 完成输出。
3. **在新电脑接收**。设置 `$env:HETU_OWNER = 'shop-team'` 和 `$env:HETU_PROJECT = 'shop'`，两处换成旧项目的原值，`HETU_TRANSFER_KEY` 指向新电脑收到的密钥，`HETU_PACKAGE` 指向收到的 `project.pm`。用可信渠道取得发送回执，将其中的 `digest` 和 `origin` 填到 `HETU_PACKAGE_HASH` 和 `HETU_ORIGIN`。首次发送如无 `parent`，运行 `$env:HETU_PARENT = 'initial'`。之后按上次确认接收的包 ID 核对。执行 `npm.cmd run portable -- receive D:\hetu-data\shop-copy`，目标目录须尚未存在。打开下方「为移交收到的数据库生成本机配置」，用新目录和原来的工作空间、项目标识生成连接文件。

共享项目包不含助手私有笔记和旧连接授权。旧包可能仍含后来删除的资料。换设备前应核对已知副本并处置旧包，河图无法自动删除别处的文件。如果项目曾删除过记录，导入前将 `HETU_FLOOR_PACKAGE` 指向已确认的最新完整包，例如 `D:\handoff\latest.pm`，并将 `HETU_FLOOR_HASH` 设为那份包回执中的 `digest`。河图会拒绝缺少该包已知删除记录的导入。仍有其他设备的删除记录没汇总时，先不要导入。

如果两台电脑都曾离线修改，先保留完整基包和两端交付包。支持的合并范围、增量包限制和删除记录规则见[项目移交设计](https://github.com/AutumnRainSong/hetu-memory/blob/main/docs/architecture/multi-agent/PORTABLE-PROJECT-MEMORY-CONTRACT.md)和[删除传播设计](https://github.com/AutumnRainSong/hetu-memory/blob/main/docs/architecture/multi-agent/DATA-DELETION-PROPAGATION-CONTRACT.md)。合并命令接受 `HETU_BASE_PACKAGE`、`HETU_LEFT_PACKAGE`、`HETU_RIGHT_PACKAGE` 以及各自匹配的 `_HASH`。发生任务历史冲突时保留原包并人工处理。

</details>


<details>
<summary>为移交收到的数据库生成本机配置</summary>

接收工具会在新目录生成 `memory.sqlite` 和 `blobs`。在河图源码目录打开 PowerShell，把以下四个值换成新设备上的目录、原项目的两个标识以及新助手的标识。

```powershell
$env:HETU_SETUP_DIR = 'D:\hetu-data\shop-copy'
$env:HETU_SETUP_OWNER = 'shop-team'
$env:HETU_SETUP_PROJECT = 'shop'
$env:HETU_SETUP_AGENT = 'agent-review'
```

运行下面一整段命令，生成看板与助手的授权。两份授权有效期均为一天。示例给看板开通查看和创建待办的权限，给助手开通查找和记录权限。只读时分别改成 `['read']` 和 `[]`。

```powershell
@'
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const dir = process.env.HETU_SETUP_DIR;
const owner = process.env.HETU_SETUP_OWNER;
const project = process.env.HETU_SETUP_PROJECT;
const agent = process.env.HETU_SETUP_AGENT;
if (![owner, project, agent].every(value => /^[a-z][a-z0-9-]*$/.test(value ?? ''))
    || agent === 'dashboard-operator') {
  throw Error('Choose lowercase IDs. dashboard-operator is reserved for the dashboard.');
}
const dbPath = path.join(dir, 'memory.sqlite');
const privatePath = path.join(dir, 'project-signing-key.pem');
const publicPath = path.join(dir, 'public.pem');

if (!fs.existsSync(privatePath)) {
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(privatePath, privateKey.export({ type: 'pkcs8', format: 'pem' }),
    { flag: 'wx', mode: 0o600 });
}
const key = crypto.createPrivateKey(fs.readFileSync(privatePath));
const publicPem = crypto.createPublicKey(key).export({ type: 'spki', format: 'pem' });
if (!fs.existsSync(publicPath)) fs.writeFileSync(publicPath, publicPem, { flag: 'wx' });
if (fs.readFileSync(publicPath, 'utf8') !== publicPem) throw Error('Public key mismatch');

const db = new DatabaseSync(dbPath);
const identities = ['dashboard-operator', agent];
try {
  db.exec('BEGIN');
  for (const id of identities) {
    db.prepare('INSERT INTO agent_state (agent_id, owner_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(id, owner);
    const row = db.prepare('SELECT owner_id, disabled FROM agent_state WHERE agent_id = ?').get(id);
    if (row.owner_id !== owner || row.disabled) throw Error('Identity unavailable: ' + id);
    db.prepare('INSERT INTO agent_membership (agent_id, project_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(id, project);
  }
  db.exec('COMMIT');
} finally { db.close(); }

fs.mkdirSync(path.join(dir, 'blobs'), { recursive: true });
const shared = {
  HETU_DB: dbPath,
  HETU_BLOBS: path.join(dir, 'blobs'),
  HETU_PROJECT: project,
  HETU_OWNER: owner,
  HETU_PUBLIC_KEY: publicPath
};
function grant(aud, id, capabilities, extra = {}) {
  const payload = Buffer.from(JSON.stringify({
    aud, exp: Math.floor(Date.now() / 1000) + 86400, jti: crypto.randomUUID(),
    authContext: { ownerId: owner, agentId: id, projectIds: [project],
      capabilities, maxSensitivity: 'normal', canReadGlobal: false },
    ...extra
  })).toString('base64url');
  return payload + '.' + crypto.sign(null, Buffer.from(payload), key).toString('base64url');
}
const dashboard = { ...shared, HETU_GRANT: grant('hetu-dashboard',
  'dashboard-operator', [], { tasks: ['read', 'create'] }) };
const mcp = { mcpServers: { hetu: {
  command: process.execPath,
  args: ['--experimental-transform-types', path.resolve('src/host/stdio.ts')],
  env: { ...shared, HETU_GRANT: grant('hetu-stdio', agent, ['memory:write']) }
} } };
for (const [name, data] of [['dashboard.env.json', dashboard], [agent + '.mcp.json', mcp]]) {
  fs.writeFileSync(path.join(dir, name), JSON.stringify(data, null, 2), { mode: 0o600 });
}
'@ | node --input-type=commonjs
```

启动看板时传入生成的文件路径，例如 `npm.cmd run hetu -- "D:\hetu-data\shop-copy\dashboard.env.json"`。按上面的连接步骤导入生成的助手配置。

</details>

---

[← 下载与启动](../README.md)　 · 　[下一步 · 交接任务 →](ADVANCED.md)
