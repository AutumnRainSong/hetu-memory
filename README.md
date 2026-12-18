<h1 align="center">河图记忆 · HeTu Memory</h1>

<p align="center">多个 Agent 共用一份本地项目记忆。换个会话，接着做。</p>

**1 下载与启动**　 · 　[2 连接助手](docs/SETUP.md)　 · 　[3 交接任务](docs/ADVANCED.md)　 · 　[技术参考](docs/ARCHITECTURE.md)

今天由开发 Agent 改订单导出，明天让另一个 Agent 补退款用例。接手时，它能看到原来的要求和上次保存的进度。代码仍在你的工作目录里，改动由你核对。

只想记下项目决定和待办？打开浏览器就能用，无需注册或提供模型密钥。

![河图演示项目的任务看板，按待开始、进行中、待验收和已完成排列](docs/images/board.png)

<sub>旧版任务看板示例。源码版新增「控制中心」。</sub>

## 快速开始

想用图形控制中心和多 Agent 交接，请[从源码启动](#从源码启动)，进入工作台后点 **控制中心**。已发布的 v1.1.0 安装包仍使用旧工作台。

使用旧版可从 [GitHub Releases](https://github.com/AutumnRainSong/hetu-memory/releases/latest) 下载与你的电脑对应的文件，完整解压到一个固定位置。

| 系统 | 下载文件 | 如何启动 |
| --- | --- | --- |
| Windows x64 | [HeTu-windows-x64.zip](https://github.com/AutumnRainSong/hetu-memory/releases/download/v1.1.0/HeTu-windows-x64.zip) | 打开 HeTu 文件夹，双击 `Start.cmd` |
| Linux x64 | [HeTu-linux-x64.tar.gz](https://github.com/AutumnRainSong/hetu-memory/releases/download/v1.1.0/HeTu-linux-x64.tar.gz) | 在 HeTu 文件夹里运行 `sh start.sh` |

[从源码启动](#从源码启动)　·　[升级已有安装](docs/SETUP.md#升级河图)　·　[找不到记录](docs/SETUP.md#找不到记录时)

### 打开工作台

第一次启动直接按 **回车**。复制窗口中以 `http://127.0.0.1` 开头的完整地址，在这台电脑的浏览器打开。地址里的 `#` 和后面的字符用于访问工作台，请勿转发。

### 保存第一条进度

在「项目记忆」里写下你下次开工时想看到的内容。例如：

> 订单导出要兼容旧系统，保留 total，新增 amount。两列金额已核对，还差一笔含退款的订单。

点 **保存记忆**，再点 **以此创建任务**。看板上会出现一张任务卡。下次打开同一项目，搜 `total` 就能找到这条记录。

### 让助手接着做

进入 **控制中心 → Agent 管理**。给两个支持 MCP 标准输入输出的 Agent 分别添加连接，例如 `writer` 和 `reviewer`。把各自的配置导入对应客户端，启动后确认通道在线。

在任务看板分配给 `writer`，请它按卡片提示接手并保存进度。改派给 `reviewer` 后，请它先复述未完成的事项，再继续工作。客户端支持事件接入时，也可以自动带入相关记录。

[接入与用量设置](docs/SETUP.md#控制中心)　·　[多 Agent 交接示例](docs/ADVANCED.md#通用-mcp-交接)　·　[导出与换机](docs/SETUP.md#导出与导入)

**同一数据目录下的助手会共享记录，包括自动保存的回复摘录。** 不同项目请[分别建库](docs/SETUP.md#单独建一个项目)。连接前可以先看[会保存什么](docs/SETUP.md#会保存什么)。

## 河图如何工作

```mermaid
flowchart TD
  A["多个 Agent"] -->|工具调用或会话事件| H["河图"]
  H -->|最近进度和相关记录| A
  B["浏览器工作台"] <-->|保存、搜索、建待办| H
  H <-->|任务描述与建议| M["本地决策模型"]
  H --> C["本机项目库"]
  C --> D["项目记忆和附件"]
  C --> E["任务与交接记录"]
  H --> F["本机运行日志"]
```

河图用 TypeScript 编写，运行在 Node.js 上，项目记录保存在本机 SQLite 和正文文件中。内置分类器先读任务描述，遇到协作线索时用小型神经网络复核。安装包内置 BGE 中文语义模型，帮助区分「实现并行上传」和「让两个人分工开发」。所有判断都在本机完成。在 **控制中心 → 模型与 Token** 调整历史用量，或关闭 BGE 复核。换电脑时需要手动移交项目。[了解数据流与模型](docs/ARCHITECTURE.md)

## 从源码启动

安装 Node.js 24 LTS，在源码根目录执行以下命令即可使用轻量模式。以后启动只需第二条。

```sh
npm install
npm run hetu
```

如需安装包里的 BGE 语义复核，从 [main 分支](https://github.com/AutumnRainSong/hetu-memory/archive/refs/heads/main.zip) 获取源码，在根目录另运行一次 `npm run model:install`，然后重启。安装时联网下载，日常使用离线运行。

Windows PowerShell 若拦截脚本，可用 `npm.cmd install` 和 `npm.cmd run hetu`。开发者可查阅[协作设计](https://github.com/AutumnRainSong/hetu-memory/tree/main/docs/architecture/multi-agent)。

---

[下一步 · 连接助手 →](docs/SETUP.md)
