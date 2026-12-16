# 河图记忆 · HeTu Memory

河图把项目决定、工作进度和待办保存在你的电脑上。今天用 Claude Code 改接口，明天换 Codex 继续做，两边都能查到上一次为什么这样改、还有什么没做。

你也可以只用浏览器记笔记、查资料和建待办。打开工作台无需注册账号，也不用提供模型密钥。

[安装与设置](docs/SETUP.md) · [进阶操作](docs/ADVANCED.md) · [架构与技术栈](docs/ARCHITECTURE.md)

## 快速开始

从 [GitHub Releases](https://github.com/AutumnRainSong/hetu-memory/releases/latest) 下载与你的电脑对应的文件，完整解压到一个固定位置。

| 系统 | 下载文件 | 如何启动 |
| --- | --- | --- |
| Windows x64 | [HeTu-windows-x64.zip](https://github.com/AutumnRainSong/hetu-memory/releases/download/v1.1.0/HeTu-windows-x64.zip) | 打开 HeTu 文件夹，双击 `Start.cmd` |
| Linux x64 | [HeTu-linux-x64.tar.gz](https://github.com/AutumnRainSong/hetu-memory/releases/download/v1.1.0/HeTu-linux-x64.tar.gz) | 在 HeTu 文件夹里运行 `sh start.sh` |

已经用过 v1.1.0？本次沿用版本号。新版安装包包含 `models/bge/model.onnx`。更换程序前请先[断开旧版助手连接并备份](docs/SETUP.md#升级河图)。

第一次启动直接按 **回车**。复制窗口中以 `http://127.0.0.1` 开头的完整地址，在这台电脑的浏览器打开。地址里的 `#` 和后面的字符用于访问工作台，请勿转发。

在「项目记忆」写下今天的决定，例如「订单接口暂时保留旧字段，等移动端升级后再删除」。点 **保存记忆**，再点 **以此创建任务**，这件事就会出现在任务看板上。下次启动再按回车，搜索「旧字段」就能找到它。

## 让助手接着做

重新打开启动菜单，选 **4**。数据目录按回车，工作目录填你平时打开代码的文件夹，例如 `D:\work\shop`。选择 `claude` 或 `codex`，确认连接后重启助手。要换助手，在同一项目再连接另一个即可。

开启后，河图会摘录助手的回复。新会话会收到最近的项目记录，提问时还能按关键词补充相关内容。**同一数据目录下的记录会共享给接入的助手**。不同项目请分别建库，敏感对话请关闭自动接续。[设置、隐私与故障排查](docs/SETUP.md)

## 河图如何工作

例如「先确认字段，再分别实现前后端」，河图会建议分工。你可以把两项工作分别建卡，交给不同助手。改派时，新助手会收到原始目标和最近一次保存的进度。最终由你核对结果并验收。[查看交接实例](docs/ADVANCED.md)

```mermaid
flowchart TD
  A["Claude Code / Codex"] -->|回复摘录| H["河图"]
  H -->|最近进度和相关记录| A
  B["浏览器工作台"] <-->|保存、搜索、建待办| H
  H <-->|任务描述与建议| M["本地初判与神经网络复核"]
  H --> C["本机项目库"]
  C --> D["项目记忆和附件"]
  C --> E["任务与交接记录"]
  H --> F["本机运行日志"]
```

河图用 TypeScript 编写，运行在 Node.js 上，项目记录保存在本机 SQLite 和正文文件中。内置分类器先读任务描述，遇到协作线索时用小型神经网络复核。安装包内置 BGE 中文语义模型，帮助区分「实现并行上传」和「让两个人分工开发」。所有判断都在本机完成。启动菜单 **6** 可切换轻量模式。换电脑时需要手动移交项目。[了解数据流与模型](docs/ARCHITECTURE.md)

## 从源码启动

安装 Node.js 24 LTS，在源码根目录执行以下命令即可使用轻量模式。以后启动只需第二条。

```sh
npm install
npm run hetu
```

如需安装包里的 BGE 语义复核，从 [main 分支](https://github.com/AutumnRainSong/hetu-memory/archive/refs/heads/main.zip) 获取源码，在根目录另运行一次 `npm run model:install`，然后重启。安装时联网下载，日常使用离线运行。

Windows PowerShell 若拦截脚本，可用 `npm.cmd install` 和 `npm.cmd run hetu`。开发者可查阅[协作设计](https://github.com/AutumnRainSong/hetu-memory/tree/main/docs/architecture/multi-agent)。
