<h1 align="center">河图记忆 · HeTu Memory</h1>

<p align="center">多个 Agent 共用一份本地项目记忆。换个会话，接着做。</p>

<p align="center">
  <a href="#快速开始">快速开始</a>　·　
  <a href="docs/CONTINUITY.md">接续与复核</a>　·　
  <a href="docs/HeTu-Guide.pdf">操作说明书</a>　·　
  <a href="docs/ADVANCED.md">任务交接</a>　·　
  <a href="docs/ARCHITECTURE.md">架构与技术栈</a>
</p>

开发 Agent 改好了订单导出，复核 Agent 要接着查两笔退款。打开河图，你能看到当初为什么保留旧字段、谁做到了哪一步，还有什么需要验收。换人时，把任务卡改派给下一个 Agent，它接手后就能读到原始目标和最近的进度。

[![Windows 工作台，当前目录、在线连接和最近项目记忆](docs/images/windows.jpg)](docs/HeTu-Guide.pdf)

**v1.1.2 · 构建 20261230.1**　[查看兼容性及升级说明](docs/ENDPOINT.md)。请在工作台左下角核对构建号。　Windows 在独立桌面窗口运行。记笔记、查找决定和建任务都可以离线完成，无需账号或模型密钥。多个助手可通过 MCP stdio 分别接入。支持项目事件的客户端还可以自动接续。

## 快速开始

本次升级会把本地记忆库更新到 022。旧版用户请先备份，避免新旧程序同时写入。上一构建已收到 Windows 10 LTSC 17763 真机反馈。本构建仍需复测真机、真实助手客户端和连续 24 小时运行。

本次更新修复了空白个人空间从 021 升级后无法启动的问题。Windows 安装向导可在条件允许时为你新建同盘专用目录。记忆中心支持按分类、置顶和关键词组合查找。配置多个客户端时，可先统一预览，再确认写入。需要独立私有记忆的助手请分别添加。

第一次使用请下载 **[Windows 安装版](https://github.com/AutumnRainSong/hetu-memory/releases/download/v1.1.2-20261230.1/HeTu-Setup-x64.exe)** 和 [25 页操作说明书](https://github.com/AutumnRainSong/hetu-memory/releases/download/v1.1.2-20261230.1/HeTu-Guide.pdf)。说明书也能在桌面窗口右上角离线打开。旧版用户请先退出程序、暂停助手写入，备份原项目库、工作文件与外部私有库。[查看升级与恢复](docs/CONTINUITY.md#升级与恢复)

| 系统 | 下载 | 启动 |
| --- | --- | --- |
| Windows x64 安装版 | [HeTu-Setup-x64.exe](https://github.com/AutumnRainSong/hetu-memory/releases/download/v1.1.2-20261230.1/HeTu-Setup-x64.exe) | 安装到当前用户，从开始菜单打开 |
| Windows x64 免安装版 | [HeTu-windows-x64.zip](https://github.com/AutumnRainSong/hetu-memory/releases/download/v1.1.2-20261230.1/HeTu-windows-x64.zip) | 完整解压后双击 `HeTu.exe` |
| Linux x64 | [HeTu-linux-x64.tar.gz](https://github.com/AutumnRainSong/hetu-memory/releases/download/v1.1.2-20261230.1/HeTu-linux-x64.tar.gz) | 解压，在 HeTu 文件夹执行 `sh start.sh`，使用本机浏览器，保留终端 |

运行包自带 Node.js 和离线中文语义模型。**Windows 程序尚未签名。** 下载正式版后，在所在目录打开 PowerShell，执行 `Get-FileHash .\HeTu-Setup-x64.exe -Algorithm SHA256`，免安装版改用 `HeTu-windows-x64.zip`。与[该次发布的 SHA256SUMS](https://github.com/AutumnRainSong/hetu-memory/releases/tag/v1.1.2-20261230.1) 逐字核对。预览版按对应构建的摘要核对。摘要只能核对文件是否一致，不能证明发布者身份。来源不明或校验失败请勿运行。开发者请查看[从源码启动](#从源码启动)，或使用与运行包同一提交的 [HeTu-source.zip](https://github.com/AutumnRainSong/hetu-memory/releases/download/v1.1.2-20261230.1/HeTu-source.zip)。

1. 打开河图，点 **打开项目文件夹**，选择日常工作的目录。新项目把共享记忆和附件保存在工作文件夹的 `.hetu` 内，连接、密钥和独立私有笔记留在用户目录。旧项目继续使用原库，可在 **项目管理 → 迁移到工作区** 校验后切换，保留只读备份。
2. 在 **工作台** 核对目录，点 **写一条记忆**，输入「订单导出保留 total，新增 amount。下一步核对跨月退款。」点 **保存到项目**，在记忆中心找到刚写的内容。项目记忆库的实际位置可在 **项目管理** 查看。
3. 关闭 Windows 窗口会收起到托盘。单击托盘图标返回，右键选择 **退出河图** 可关闭本机服务。

## 连接多个 Agent

在 **Agent 管理** 为每个助手分别点 **添加 Agent**，备注可留空。已关联工作目录的项目提供 **配置客户端与协作说明**。关闭客户端，选中相应文件，核对预览后再确认。也可手动复制到客户端的 MCP 设置里，保留已有服务。请在该项目目录重启客户端。配置包含授权，请勿发给模型。

回到河图，点 **检查连接**。显示在线后点 **复制验证指令**，把这条指令发到助手对话里，再问「订单导出要保留哪个字段？」核对最近读取时间和回答。只执行 `--offer` 会发送目录，还需要确认项目并配置连接。详见[操作说明书第 8 至 10 页](docs/HeTu-Guide.pdf)。

在 **任务看板** 选择要分配的卡片，点对应助手的分配按钮。接着在它的对话框中输入下面这句话。

> 用河图查询分给我的任务，接手订单导出，先复述要求。做完后保存进度，写清改了哪些文件、还差什么。

准备交班时，先保存代码。把卡片改派给复核助手，请它接手并继续。最后由你检查实际文件并验收。河图交接任务记录，代码仍由工作目录或 Git 管理。

在 **记忆与性能** 拖动滑杆。日常用默认的 **50 均衡**，只想按需查资料就调到 **0**，换人接手时可临时调到 **100**。已有的任务目标和进度不受影响。

**同一项目的普通记录默认共享。** 不同工作请分别建库。接入的客户端可能把召回内容发送给它使用的模型服务。

**接续示例**　在支持 MCP 的助手中输入「调用 `sync_context`，看一下最新要求和交接进度，再核对手里的文件」。读取不会领取任务。还可以[只给复核者留一条记录、订阅变化或补读离线期间的新增记忆](docs/ADVANCED.md#同步协作记忆)。

## 两个 Agent 同时工作

让后端登记自己提供的接口，让复核者在接手任务后登记所依赖的接口。两人都写 `GET /orders`，河图就能把他们联系起来。候选方案由你选择。已经采纳的接口约定再次变化时，复核者可以照常保存进度，正式提交前要读完新决定并确认影响。

Windows 按钮位置参见[操作说明书](docs/HeTu-Guide.pdf)。下表的补充资料包含 Linux 和源码工作台示例。

| 你想做什么 | 操作指南 |
| --- | --- |
| 选择兼容、优先或独占模式，接入会话事件 | [接入和恢复](docs/CONTINUITY.md#选择接入方式) |
| 纠正旧记录，查看或移除原始片段 | [原文与共享记忆](docs/CONTINUITY.md#纠错与删除) |
| 多人同时开发，查看接口依赖、范围重叠和待确认方案 | [并行开发示例](docs/ADVANCED.md#并行开发) |
| 添加连接、判断是否在线、移除 Agent | [Agent 管理](docs/SETUP.md#添加-agent) |
| 调节召回量、减少提示词重复 | [0 到 100 的滑杆和 Token 上限](docs/SETUP.md#上下文预算) |
| 复制项目或换电脑 | [导出、移交和导入](docs/SETUP.md#导出与导入) |
| 接手没成功、任务进度没更新 | [接续中断时如何恢复](docs/ADVANCED.md#接续中断时如何恢复) |

## 河图如何工作

```mermaid
flowchart TB
  T["Windows 原生桌面"] --> U["本机工作台"]
  U --> W["记忆中心与任务看板"]
  U --> C["项目与 Agent 管理"]
  C -->|仅供本人| B["个人加密备份"]
  C -->|连接与用量设置| A["多 Agent 接入 · MCP 或会话事件"]
  C -->|仅导出代码| Z["干净源码 ZIP"]
  C -->|导出与导入| P["加密项目包与回执"]
  A <-->|检索、接手、保存进度| S["本机项目服务"]
  W <-->|记录、分配、验收| S
  S <--> M["本地复核与语义提示"]
  S --> V["决定版本与依赖检查"]
  V -->|通知变化| A
  S <--> D[("SQLite 与正文文件")]
  D <-->|共享记录与任务| P
  S --> L["运行日志"]
  C -->|查看状态与日志| L
```

河图用 TypeScript 编写，在 Node.js 上运行。本地模型可提示可能相关的业务，也可以提供分工建议。河图只记录经过确认的决定，不自行调度 Agent 或修改你的 Git 工作区。[查看架构、数据流和模型实现](docs/ARCHITECTURE.md)

## 从源码启动

下载 [v1.1.2 更新版源码](https://github.com/AutumnRainSong/hetu-memory/releases/download/v1.1.2-20261230.1/HeTu-source.zip)，安装 Node.js 24 LTS，在项目根目录依次运行这两条命令。

```sh
npm install
npm run hetu
```

以后只需运行 `npm run hetu`。源码默认使用轻量模式，需要 BGE 语义复核时联网执行一次 `npm run model:install`，然后重启。Windows PowerShell 拦截脚本时可改用 `npm.cmd install` 和 `npm.cmd run hetu`。

---

[下一步 · 设置项目和连接 Agent →](docs/SETUP.md)
