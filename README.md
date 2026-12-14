# 河图 HeTu Memory

河图给 AI 助手提供一份可以跨会话使用的项目记忆。比如今天定了接口方案，明天打开新会话，可以先查到当时的决定、原因和待办，再继续做下去。项目资料保存在运行河图的电脑上。

## 快速开始

安装 Node.js 22.24 或 24.24。[下载河图源码 ZIP](https://github.com/AutumnRainSong/hetu-memory/archive/75b7dac2b6b68c52d0285820579d2d4759f30310.zip)，解压后在有 `package.json` 的目录打开终端。

**Windows PowerShell**

```powershell
npm.cmd ci
npm.cmd run demo
```

**Linux**

```sh
npm ci
npm run demo
```

打开终端给出的完整网址。进入 **项目记忆**，搜索「跨会话」，选一条记录并点击 **以此创建任务**。回到 **任务看板** 就能看到这项任务。按 **Ctrl+C** 结束演示。

演示使用自带的示例资料。要保存自己的工作记录，请[在电脑上创建项目](https://github.com/AutumnRainSong/hetu-memory/blob/75b7dac2b6b68c52d0285820579d2d4759f30310/docs/SETUP.md)。手上已有项目配置，可以直接[打开看板、连接 AI 助手](https://github.com/AutumnRainSong/hetu-memory/blob/75b7dac2b6b68c52d0285820579d2d4759f30310/LOCAL-GUIDE.md)。

## 河图怎样工作

```mermaid
flowchart TD
    Person["浏览器里的任务看板"] -->|"查记录、建待办"| Hetu["河图 · 按项目检查访问权限"]
    Assistant["支持 MCP 的 AI 客户端"] -->|"写入、查找项目记忆"| Hetu
    Hetu --> Files["本机项目目录 · 数据库与附件"]
```

看板与 AI 客户端连到同一个项目时，就能使用同一份记忆。这里的 MCP 是客户端连接河图工具的接口。看板里的待办由人跟进。需要自动派发和执行任务时，还要接入能运行 Agent 的宿主。

## 文档

- [日常使用](https://github.com/AutumnRainSong/hetu-memory/blob/75b7dac2b6b68c52d0285820579d2d4759f30310/LOCAL-GUIDE.md) · 怎样记录决定、找回上下文、继续待办。
- [创建和配置项目](https://github.com/AutumnRainSong/hetu-memory/blob/75b7dac2b6b68c52d0285820579d2d4759f30310/docs/SETUP.md) · 在哪台电脑配置、填写哪些值、生成什么文件。
- [反馈使用问题](https://github.com/AutumnRainSong/hetu-memory/blob/75b7dac2b6b68c52d0285820579d2d4759f30310/PARTNER-QA.md) · 把你当时想办的事和卡住的地方告诉我们。
- [设计文档](https://github.com/AutumnRainSong/hetu-memory/blob/75b7dac2b6b68c52d0285820579d2d4759f30310/docs/architecture/multi-agent/README.md) · 协作、任务和跨设备移交的设计。
