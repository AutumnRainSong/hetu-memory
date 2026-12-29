[1 下载与启动](../README.md)　 · 　**2 控制中心**　 · 　[3 交接任务](ADVANCED.md)　 · 　[技术参考](ARCHITECTURE.md)

# 连接与管理多个 Agent

[添加 Agent](#添加-agent) · [用量设置](#上下文预算) · [导出与导入](#导出与导入) · [事件接入](#自动接续) · [升级](#升级河图) · [排障](#找不到记录时) · [换电脑](#换电脑进阶)

只想接入现有项目，直接看[添加 Agent](#添加-agent)。同时维护多个项目，请先[为每个项目单独建库](#单独建一个项目)，避免不同项目的记录混在一起。

## 控制中心

**Windows 桌面用户请先看 [25 页操作说明书](HeTu-Guide.pdf)**。安装向导会显示安装目录，可点 **浏览** 更换。安装后从开始菜单打开，或完整解压免安装包双击 **HeTu.exe**。右上角「说明书」可离线阅读。双击系统托盘图标可恢复窗口，右键可退出。

以下截图和操作对应 Linux 与源码运行时的本机浏览器工作台。工作台地址含授权信息，请勿转发。旧版用户请先退出旧版并完整备份。两个版本默认使用同一份本机数据。

![工作台](images/overview.png)

### 先选工作目录

第一次使用时点 **打开项目文件夹**，选择平时编辑文件的目录。已打开其他项目时，点右上角的项目名，按名称或路径查找，也能打开其他文件夹。新项目会自动建库，同名不同路径分开管理。关联目录不会自动扫描工作文件。

![第一次打开河图](images/welcome.png)

进入 **项目管理 → 本机项目**，看当前项目下的三行信息。

| 界面名称 | 含义 |
| --- | --- |
| 工作文件夹 | 平时编辑代码或文档的地方。完整复制或云同步可能带走共享记忆，请确认同步范围。 |
| 项目记忆库 | 新项目位于工作文件夹内的 `.hetu`，包含共享记录、任务、附件和经授权留存的加密原文。连接信息和密钥留在本机用户目录。 |
| Agent 私有笔记 | 为每个通过工作台添加的 MCP 身份单独加密。默认在用户目录的 `.hetu/private`，实际路径可在项目管理查看。普通“写一条记忆”是项目共享操作。 |

![本机项目与记忆位置](images/projects.png)

已移动工作目录时，先打开原记忆库，再点 **重新关联**。原路径仍存在时会拒绝更换。不同工作树默认分开。旧项目或另存的记忆库可以在「找回旧版项目」打开。

## 记录和找回约定

在 **工作台** 选择 **写一条记忆**，输入希望大家遵守的约定，点 **保存到项目**。收起编辑框会在当前页面保留输入，刷新、切换项目或退出前请先保存。进入 **记忆中心** 搜索关键词，点 **清空** 恢复列表。每条记录都能看到来源和入库时间。在 Windows 的记录下方可直接点 **纠正** 或 **删除**。浏览器工作台先展开 **管理记录**。需要安排后续工作时，点 **以此创建任务**。

![按来源和时间查看记忆](images/memory.png)

## 并行协作

在 **工作动态** 查看当前登记、潜在依赖影响及待确认的项目决定。让 Agent 调用 `report_work` 登记文件、提供的接口与依赖。需要交接时用 **任务看板**。这里仅展示河图中创建或登记的工作。

![工作动态](images/collaboration.png)

## 添加 Agent

**Windows 桌面版**　点 **Agent 管理 → 添加 Agent**，确认当前项目后输入备注或留空。确认后可点 **配置客户端与协作说明**，也可点 **继续连接，复制配置** 手动复制 JSON。需要逐项填写时点 **分项配置**。使用 Codex 时，点该助手旁的 **复制 Codex 配置**，把整段 TOML 粘贴到客户端的 config.toml 文件。同名配置只留一份，保留其他服务。保存后重启客户端，点 **检查连接 → 复制验证指令**，让助手读取当前项目。配置中含连接信息，不要粘贴进聊天。


### 自动配置本机客户端

1. 核对当前工作文件夹。请在 **Agent 管理 → 添加 Agent** 分别创建助手。先关闭需要配置的客户端，再点助手旁的 **配置客户端与协作说明**。浏览器工作台先展开该助手的配置区域。
2. 选取目标。Codex 使用用户目录的 `.codex/config.toml`，Claude Code 使用 `.claude.json`，Cursor 使用 `.cursor/mcp.json`。这里显示的是文件是否存在。客户端使用自定义配置目录时，请改用手动方式。
3. 预览里查看是增加还是移除，核对完整文件路径、程序和工作目录。确认后才会写入。有同名冲突、文件被修改或预览超过两分钟时，先检查文件再重新预览。原文件备份在用户目录的 `.hetu/client-backups`，可能含其他服务凭据，请妥善保管。要回退整个文件，请先关客户端，保留当前文件副本，再用操作提示中对应的备份还原。
4. 自动配置写入当前用户的客户端设置，河图只接受从此项目目录或子目录启动的连接。客户端若固定从其他目录启动，请使用项目专用的手动设置。打开项目并重启客户端，按下方步骤验证最近读取时间。不要让不同项目共用同一个助手配置。
5. 如需提醒助手何时读取或保存记忆，再选 **AGENTS.md** 或 **CLAUDE.md**。先阅读预览，再决定是否把提示加入项目。它会随代码共享，不含连接授权。客户端是否遵循提示取决于它对项目说明的支持。
6. 停用前，先在原助手旁选同一文件。预览显示移除时再确认，核对其他服务仍在，最后断开助手。手动改过的配置请自行核对。只移除配置不会撤销身份，只断开身份不会修改客户端文件。

### 记忆分类、置顶与读取情况

打开 **记忆中心**，在普通项目记录上点 **分类与置顶**。浏览器端展开 **管理记录**。选择分类，按需勾选置顶，点保存。可将接口规则标为开发约定，把本周进展标为阶段进度。分类不会自动采纳一条提案，也不会把私人笔记变成共享记录。

每个项目最多置顶三条。任务目标、已采纳决定和上游变化优先，然后才带入置顶和普通历史。权限、上下文预算和去重仍生效。未置顶的阶段进度超过 14 天后在默认历史列表靠后，仍能搜索。纠正或移除旧记录后，原分类、置顶与计数不再沿用。

卡片显示最近七个 UTC 日内，通过 `sync_context`、`recall`、`recall_full` 实际返回共享记录的次数和最近读取助手。计数不包含私有笔记、未返回的候选或被去重的内容。只读、争用或中断时可能漏计。助手收到记录不保证采纳了内容。

**运行诊断 → 导出脱敏诊断包** 会保存一份 JSON，包含构建号、本地库版本、系统平台和最近日志的分类计数。它不包含路径、助手名、记忆正文、密钥或原始日志。Windows 请选择新文件名。

### 手动配置与验证读取

已经打开正确的项目，可直接添加 Agent。如果不知道项目在哪，展开 **从 Agent 获取项目目录**，复制目录请求指令，交给能执行本机命令的 Agent。确认路径无误后点 **确认目录，继续连接**。这一步只传递工作目录，请求 10 分钟有效。执行命令后未显示在线属于正常现象。

1. 在 **Agent 管理** 核对项目名和路径，点 **添加 Agent**。备注可以填写“开发助手”或留空，身份自动分配。确认读写范围后点 **允许并生成配置**。
2. 点 **复制配置**，在本机客户端的 MCP 设置中合并 `mcpServers`，保留已有服务。仅支持逐项填写时，展开配置说明查看程序路径和参数。请勿把配置发给模型、群聊或放入 Git。
3. 保存设置，重启客户端。离开页面后可在原连接旁点 **继续连接**，无需重复添加。河图会在此页检查连接，点 **检查连接** 也可立即刷新。
4. 出现「MCP 通道在线」说明客户端已连接。点 **验证读取 → 复制验证指令**，把指令发到该项目的 Agent 对话。检查最近读取时间和客户端返回的项目。读取成功时，新项目也可能没有任何记忆。
5. 如需自动接续，在 **接续设置、原文与断开连接** 查看选项。主动调用工具的客户端需自行调用，自动恢复取决于宿主事件。详见[会话接续](CONTINUITY.md)。

![等待客户端接入](images/setup.png)

![接入步骤与活动](images/agents.png)

MCP 进程每 10 秒复核授权和续报，30 秒未续报不再显示在线。事件通道只显示最近 90 秒的活动。

### 移除 Agent

先在看板改派或结束未结任务，展开 **接续设置、原文与断开连接**，点 **断开连接**，删除客户端中的旧配置。断开后可以重新连接。要永久停用时，展开 **身份注销与数据清理**，点击 **注销身份**，输入完整标识，例如 `dev-mcp-writer`。同一项目不能复用注销的标识。公共记录保留原作者。默认 MCP 是项目基础身份，不在可注销列表。

在 **Agent 管理** 注销身份，关闭对应私有库，再点 **清除本机私有库**，按提示确认。这里只清除该身份在这台设备的私有笔记，不能远程清除其他设备或旧备份。

## 上下文预算

打开 **记忆与性能**。先用默认的 **50 均衡**。如果 Agent 总在重复上一轮的内容，向左拖。如果换了人，或者刚压缩过长对话，向右拖。选好后点 **保存设置**。自动接续从下一次事件起生效，已打开的 MCP 客户端和其他工作台需要重启。

![滑杆停在均衡，下面显示每次能读多少条、跳过了多少重复记忆和本机用量](images/budget.png)

| 滑杆位置 | 自动接续，最多 | 主动搜索，最多 | 适合什么时候用 |
| --- | --- | --- | --- |
| 0 极致节省 | 不附加历史 | 1 条 × 160 字符 | 已经知道要改什么。需要背景时请 Agent 主动查 |
| 25 精简 | 1 条 × 240 字符 | 2 条 × 300 字符 | 反复改同一处。其他线索可能看不到 |
| 50 均衡 | 3 条 × 400 字符 | 4 条 × 600 字符 | 日常开发。保留几条相关决定 |
| 75 完整 | 3 条 × 600 字符 | 8 条 × 4096 字符 | 排查跨模块问题。短期去重 |
| 100 极致召回 | 8 条 × 1800 字符 | 8 条 × 4096 字符 | 新人接手，或对话压缩后补背景。用量较高，也可能读到过时的决定 |

卡片是快捷位置，滑杆每次可调 1 格。例如选 **37**，自动接续最多带入 2 条，每条 317 字符，主动搜索最多 3 条，每条 444 字符。滑杆只调这两条读取路径。任务目标、检查点、写入与验收流程照常。

**跳过对话里已有的记忆** 默认开启。比如 Agent 刚回复“订单保留 total”，同一会话紧接着问起这个字段，自动接续会短期跳过刚保存的回复。均衡模式保留 3 分钟，精简模式保留 10 分钟。换会话会重新查。75 及以上保留 90 秒。已读的高相关条目占用本轮名额，避免用不相关的旧记录填满窗口。任务目标、检查点和决定发生变化时重新发送。只有客户端明确指出哪些记录仍在提示词里，MCP 主动搜索才会跳过它们。[查看接入示例](ADVANCED.md#让客户端复用已有提示词)

**单次记忆上限** 填 0 使用 4096 Token 的默认上限。想进一步控制用量，可以填 `1024`，范围为 128 到 32768。河图用本地分词器 `o200k_base` 计算单次历史片段或搜索结果，记忆召回会将作者、时间、转义及 MCP 响应包装一起计入。开启后会增加计算时间，尤其是每次单独启动的事件进程。上限太小时可能返回空结果。缺少关键细节时，直接对 Agent 说“请用 recall_full 再查一次 total”。它最多展开 8 条，每条 4096 字符，仍会遵守单次预算。若结果有截断标记，缩小查询范围或临时提高上限。

**本机最近用量** 统计当天 UTC 日志末尾最多 50 次输出，显示字符数、跳过的重复条数和 Token 计量。短输出在 UTF-8 字节数不超过预算时可直接通过，单列保守上界。超过字节阈值时会按 o200k_base 实际分词，精确值与上界分开显示。只统计河图提供的记忆，不含工具定义、用户原话、协作建议和模型回答。服务商的实际计费与缓存命中请在客户端或账单中查看。

**Int8 预筛选** 默认关闭。如果已经配置了向量模型和索引，连续查同一项目时可以勾选试用。只用默认关键词搜索时，保持关闭即可。这个选项影响本地查找速度，不会直接减少提示词。

[`sync_context` 和定向记录](ADVANCED.md#同步协作记忆) 供 MCP 客户端主动调用。滑杆调到 0 时，会话事件不附加历史，主动同步仍可读取目标、检查点、已采纳的决定和最多一条普通或定向记录。定向记录不会随会话事件自动附加。需要限制单次返回量时可同时设置 Token 上限。

## 导出与导入

在 **项目管理 → 导出给他人** 核对业务代码目录，如 `D:\work\shop`。保持数据目录和代码目录相互独立。导出前先保存代码，结束运行中的任务并暂停其他写入。

| 选择 | 交给对方的文件 | 对原项目的影响 |
| --- | --- | --- |
| 干净源码 | `source.zip`，只包含预览中选中的源码和文档 | 继续使用 |
| 协作副本 | 加密包 `project.pm` 和回执 `receipt.json`，包含选中源码、项目共享记录和任务 | 原库继续使用，两个副本独立，不自动同步 |
| 正式移交 | 同上，需再次输入 `移交 shop` | 成功后原库永久只读，操作前先备份 |

### 个人记忆备份

换机时先暂停写入、结束运行中的任务。到 **项目管理 → 备份与恢复** 选一个独立目录。授权后，分别保存 `.hetubak` 与控制目录 `transfer-keys` 里的配套密钥。仅供本人使用。含当前项目数据库、附件和已留存的原文，最多 64 MiB、10000 个文件。业务文件和另行配置的外部私有笔记库需单独备份。旧备份可能包含后来撤回的数据，请核实日期。

在另一台设备点 **从个人备份恢复**，依次选本人可信备份和密钥。备份时仅复制数据库实际引用并校验通过的附件。清理尚未完成时，在「运行诊断」查看并重试。密钥必须是配套的 32 字节二进制 .key 文件。恢复会检查数据库结构、项目归属和附件清单，创建独立库，生成新签名身份。核对内容、关联目录并重新连接 Agent。工作登记、原文留存授权和目录观察授权不会自动启用。不要使用接手人发来的个人备份，协作请用下方的共享流程。

### 发送端

1. 选 **协作副本**，点 **预览文件**。下面是一个网店项目，清单中保留了 3 个文件，隐藏的环境配置已排除。
2. 取消勾选不想交付的文件。浏览器工作台需要重新点 **预览文件**，Windows 桌面在点击 **确认导出** 时会再次核对。检查清单后确认。预览后如果源码又有改动，需要重新确认。
3. 查看导出按钮下方的结果。可分别复制输出目录和密钥路径。干净源码无需密钥，解压后打开文件夹即可。只交付所需文件，请勿直接发送整个河图数据目录。

![导出项目，选择协作副本后检查纳入的三个文件和已排除清单](images/export.png)

如果导出提示尚有未完成的操作，先让正在执行任务的 Agent 保存进度并提交。已分配但尚未接手的任务也可能阻止导出，请核对看板和日志后再试。

源码筛选最多遍历 5000 个条目、累计 24 MiB 候选文件，每个文件最多 1 MiB。仅接受部分 UTF-8 文本，跳过隐藏项、链接、常见密钥和依赖目录。图片等资源可能缺失，写在普通文件中的敏感信息也可能漏检。交付前检查 ZIP 和实际构建结果。加密包还包含共享历史，即使源码已筛选，也应单独核对共享记录。

### 接收端

将 `project.pm` 和 `receipt.json` 放在同一个文件夹。请发送方通过另一条可信渠道单独交付 `transfer-keys` 中对应的 `.key` 文件。先确认收到的是最新回执，避免恢复已删除的记录。

打开新电脑的默认项目，进入 **项目管理 → 接收项目**。截图使用 Linux 路径，Windows 可以按下表填写。

![导入表单，依次填写回执文件、单独收到的密钥文件和目标目录](images/import.png)

| 输入项 | Windows 示例 | 注意 |
| --- | --- | --- |
| 回执路径 | `D:\inbox\receipt.json` | 这里选择回执，程序会从同目录读取加密包 |
| 传输密钥文件 | `D:\keys\shop.key` | 填文件路径，勿粘贴密钥本身 |
| 新数据目录 | `D:\hetu-data\shop-copy` | 父目录须存在，可留空自动创建，手动指定时目标目录须尚未创建 |

Windows 桌面点 **选择回执和传输密钥**，依次选择回执与配套密钥，确认后进入新项目。浏览器工作台填好路径，点 **校验并导入**，再点 **进入已导入项目**。若提示不匹配，先核对同一次导出的三份文件，勿删除原库或修改密钥。检查 `source.zip` 后将它解压到独立工作目录，重新连接 Agent。旧连接授权和外部私有库不会随包导入。需要历史删除校验、增量包或合并时，请看[进阶移交](#换电脑进阶)。

## 启动菜单

Windows 完整包使用托盘入口。源码和 Linux 的命令行保留原菜单供高级操作。源码可用 `npm run hetu -- --recent` 跳过菜单。原生选择窗口仅在 Windows 完整包中提供。浏览器中可从文件管理器复制路径并粘贴到输入框。切换项目成功后，原浏览器服务会停止，共用该服务的其他标签页需要重新打开。命令行菜单第 2 项会在输入目录后检查路径，自动生成项目标识。

## 单独建一个项目

选择工作文件夹后自动生成项目和身份。用户目录下 `.hetu/projects` 保存连接、签名密钥和项目位置。工作文件夹中的 `.hetu/.gitignore` 默认忽略库内文件，仍须避免强制提交和网盘同步。请勿手动修改映射。清理项目时，`git clean -fdx` 会把记忆库一并删除。请先备份到工作区以外的目录，运行 `git clean -ndx -e .hetu/` 仅预览，并在实际清理时排除 `.hetu/`。

菜单第 4 项每个新工作目录都会分配独立身份。重复连接同一目录会沿用现有配置。旧连接如有身份冲突，先检查未完成的任务，再断开旧连接，按目录分别添加和授权。

## 自动接续

新接入使用 **Agent 管理** 的通用 MCP 配置。[通用事件接口](CONTINUITY.md#让宿主自动提供上下文)支持会话开始、压缩前后与进度写入。旧客户端专用适配仍可通过命令行菜单第 4 项管理。请先关闭对应客户端，连接前核对将被修改的目录与共享内容。

### 会保存什么

内置会话事件在每轮结束后最多保存助手最后一条回复的 1800 个字符。长回复保留开头和结尾，并标出中间的省略。单独的「收到」「好的」等简短确认会跳过。助手没有返回正文，或检测到部分常见凭据特征时会跳过。过滤可能漏掉敏感内容，也可能跳过普通技术讨论。含机密的项目建议只手动记录。

新会话取最近的记录，提问时用问题开头的最多 512 个字符在本机检索。默认最多带入 3 条，每条最多 400 个字符。助手可能将这些内容发送给它所使用的模型服务。默认不留存提问原文。启用原文留存后，受支持的事件会保存原文片段，助手也可能在回复中复述。记录可能过时，重要决定请核对原文。

### 其他支持 MCP 的客户端

进入 **Agent 管理**，点击 **添加 Agent → 允许并生成配置**。当客户端需要逐项填写时，选择 **stdio**，复制生成的服务名、程序路径 `command` 和每一项参数 `args`。使用 JSON 设置时，将生成的条目加入已有的 `mcpServers`。重启后让助手调用 `sync_context`。若还需验证写入，可用 `remember` 保存一条真实决定，再用 `recall` 核对。

## 让两个助手接着做同一件事

两位助手都连接同一个项目。使用 MCP 时，按[通用交接示例](ADVANCED.md#通用-mcp-交接)操作。使用自动接续时，客户端需要允许运行项目事件并提供会话编号。

[下一步 · 用一笔退款订单走完分配、交接和验收 →](ADVANCED.md#从一条决定开始)

事件接入时，按卡片提示复制整行命令。每个会话一次接手一项任务。

## 本地决策建议

把「先定字段，再分别实现前后端」保存为记忆，点击「以此创建任务」。开启工作方式建议后，待开始的任务卡可能显示「分工协作」。在「查看交接信息」里可以看到是否经过神经网络复核。

河图先用本地分类器判断。出现分工、比较方案等线索，或初判明确建议多人处理时，再由随包提供的小型神经网络复核。例如「先备份再升级」只有先后顺序，通常一位助手即可。判断不明确时，河图建议先单独完成。

Windows 和 Linux 安装包已带齐模型，启动后可离线使用。源码用户在项目根目录运行一次 `npm run model:install`，下载并校验模型后重启。跳过安装也可使用轻量建议。对话中有明确结论时，河图也会把建议提供给已连接的助手。仅使用 MCP 时可让助手调用 `advise`。它只会返回协作建议，助手是否在线、实际交给谁由你确认。[查看模型的输入和限制](ARCHITECTURE.md#协作决策如何配合)

| 想怎样做 | 在目标开头指定方式的例子 |
| --- | --- |
| 一位助手完成 | `[单独] 修复订单导出格式` |
| 分头负责不同工作 | `[分工] 你写接口，另一位助手写页面` |
| 各自给方案再选 | `[独立] 分别提出退款设计，比较后选一个` |
| 先选方案再分工 | `[混合] 先选缓存方案，再拆分实施` |

不加前缀时由模型判断，线索不足时建议单独完成。前缀只指定建议方式，不会改变权限。进入 **记忆与性能**，选择数据目录，将第一项设为 `n` 可以关闭建议。第二项设为 `n` 可以停止自动保存回复和接手任务。手动保存和已有记忆的自动召回仍可用。停止自动共享请用 **4** 断开。另行导入的 MCP 也需在客户端移除。修改后重启工作台和 MCP 客户端。

### 什么时候需要 BGE

任务里出现「并行」「评分」时，你可能只想做一个带这些功能的程序。比如「实现文件分片并行上传」，BGE 可以帮助判断这里的并行描述的是上传方式。打开待开始卡片的「查看交接信息」，看到「BGE 已复核」或「BGE 调整了建议」说明本次用了语义模型。指定前缀的任务会直接采纳你的指令。

兼容命令行菜单 **6** 先问是否显示协作建议，然后问是否自动保存。开启建议时还会问是否启用 BGE。三个选项分别对应以下常用组合。

| 想要的效果 | 协作建议 | 自动保存 | BGE |
| --- | --- | --- | --- |
| 自动记录并按需复核 | y | y | y |
| 保留建议，减少内存和等待 | y | y | n |
| 只手动保存，仍想看建议 | y | n | y |
| 只保留自动记录 | n | y | 跳过 |

首次使用 BGE 需要加载模型。本机项目的多个连接可以共享工作台的推理服务。工作台不在线时，相关请求回退到轻量判断。内存紧张或更在意响应速度时选轻量模式。遇到「未安装 BGE」先确认你打开的是新版目录，「BGE 未完成」可先继续工作，重启后再试。模型缺失、输入太长或推理超时时自动使用轻量结果。

## 升级河图

打开安装目录中的 `package.json`，查看 `version` 字段。本次仍为 `1.1.2`。在 **工作台左下角** 核对构建号 **20261229.1**。旧版也有召回滑杆。下载后可以用发布页的 `SHA256SUMS` 核对安装包。

1. 记下原项目数据目录。先断开原来的事件连接，退出工作台、后台进程和 Agent，备份整个数据目录。
2. 下载[发布页](https://github.com/AutumnRainSong/hetu-memory/releases/tag/v1.1.2)中按系统命名的压缩包，完整解压到新的程序目录。不要覆盖数据目录。
3. 原默认库会保留。自定义项目请在 **项目管理 → 找回旧版项目** 选择含 memory.sqlite 的目录。核对最近的任务和记录，再重新连接 Agent。原 MCP 配置指向旧程序时，请在新工作台断开旧连接，重新生成并导入配置。

旧数据库 019 和 020 升级前会在数据目录创建数据库快照。若空间不足或完整性检查失败请先保留旧目录，参阅[升级与恢复](CONTINUITY.md#升级与恢复)。

需要源码时，下载 **HeTu-source.zip** 并自行安装 Node.js 和依赖。GitHub 自动生成的 **Source code** 仍对应首次发布的标签。想直接启动，请下载上方对应系统的安装包。

## 找不到记录时

- 工作台打不开时，重新启动，复制完整网址。重启后旧地址会失效。
- 看到空项目时，先核对窗口中的数据目录。工作台默认列出最近 100 条，较早的记录用关键词搜索。卡片显示前 320 个字符。
- 助手没有接续时，检查是否从绑定目录启动。子目录、其他项目或不支持这些事件的客户端不会自动接续。检查客户端是否允许项目里的 hooks 运行。
- 备份前先关闭工作台并暂停助手，复制整个河图数据目录。请妥善保管其中的签名密钥和 `dashboard.env.json`，不要把整个目录发给他人。

### 用日志反馈问题

打开 **运行诊断**，按错误码、事件或追踪号筛选，展开详情查看脱敏字段。复制筛选结果前再核对内容。只显示最近日志中的最多 100 条记录。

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

共享项目包不含助手私有笔记和旧连接授权。旧包可能仍含后来删除的资料。换设备前应核对已知副本并处置旧包，河图无法自动删除别处的文件。图形界面接收项目只校验当前包，无法核对你在其他设备上保存的删除基线。

如果项目曾删除过记录，导入前将 `HETU_FLOOR_PACKAGE` 指向已确认的最新完整包，例如 `D:\handoff\latest.pm`，并将 `HETU_FLOOR_HASH` 设为那份包回执中的 `digest`。河图会拒绝缺少该包已知删除记录的导入。仍有其他设备的删除记录没汇总时，先不要导入。

基线与待导入包必须来自同一项目、同一移交历史，并使用同一把传输密钥。请单独保存可信基线和对应摘要，勿用发送方临时提供的文件替换。新版会核对记录身份和内容指纹，拒绝被撤回内容的可见副本。旧版只保存编号的 `.df` 无法核对内容。请使用上次确认过的完整包作为基线，或在已设置 `HETU_PACKAGE`、`HETU_PACKAGE_HASH` 和 `HETU_TRANSFER_KEY` 后执行 `npm run portable -- floor 新文件.df`，保存返回的摘要。使用 `HETU_FLOOR_DIR` 时须在独立目录中按摘要的 64 位十六进制部分命名每个 `.df`，保留各次已确认的约束。缺少可信原包时请先找回原包。内容指纹无法识别改写后的句子。

源码归档支持常规 ZIP32 的存储和 Deflate 格式，包括河图导出和常规 Git 归档。路径必须相对且唯一，不含链接。导入只做结构与完整性检查，不能保证源码可信，请在执行前自行审阅。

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
