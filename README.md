# 河图 HeTu Memory

**让 Agent 在换会话之后，接着做同一个项目。**

河图是面向多 Agent 协作的本地项目记忆系统。你可以在当前会话记录一项决定、它的来由和下一步。之后换一个会话，或把工作交给另一个 Agent，都可以在同一项目里找回这些记录。人可以通过本地看板查看项目记忆、从记忆创建任务，并跟进进度。

## 快速开始

需要 Node.js 22.24 或 24.24。[下载源码 ZIP](https://github.com/AutumnRainSong/hetu-memory/archive/3f042e417cffe4aa8daae35a9f77175c16ac4385.zip)，解压后在包含 `package.json` 的目录打开终端。

**Windows PowerShell**

```powershell
npm.cmd ci
npm.cmd run demo
```

**Linux**

```bash
npm ci
npm run demo
```

打开终端打印的完整本机网址。在看板切换到项目记忆，搜索「跨会话」，打开一条记录并选择「以此创建任务」。返回看板即可看到新任务。按 **Ctrl+C** 退出。

演示使用临时项目。要让自己的 Agent 连接持久化项目，并在以后继续使用同一份数据，请按[部署与使用指南](https://github.com/AutumnRainSong/hetu-memory/blob/3f042e417cffe4aa8daae35a9f77175c16ac4385/LOCAL-GUIDE.md)配置项目目录和授权。

## 架构总览

Agent 通过 MCP 读写项目记忆，人通过浏览器操作本地看板。两种入口指向同一个项目时，共享由项目权限控制的记忆和任务。更换会话后，Agent 可从同一个项目库找回上次记录。

```mermaid
flowchart TD
    Agent["Agent 客户端"] -->|"MCP · 记录与查找"| Hetu["河图 · 项目权限、记忆与任务"]
    Human["浏览器"] -->|"本地看板 · 查看与跟进"| Hetu
    Hetu -->|"持久化"| Data["本地项目 · SQLite 与附件"]
```

## 文档

| 文档 | 适合什么时候看 |
| --- | --- |
| [部署与使用指南](https://github.com/AutumnRainSong/hetu-memory/blob/3f042e417cffe4aa8daae35a9f77175c16ac4385/LOCAL-GUIDE.md) | 配置自己的项目和 Agent，处理日常使用问题 |
| [使用反馈](https://github.com/AutumnRainSong/hetu-memory/blob/3f042e417cffe4aa8daae35a9f77175c16ac4385/PARTNER-QA.md) | 记录完成实际工作时遇到的障碍 |
| [架构与设计](https://github.com/AutumnRainSong/hetu-memory/blob/3f042e417cffe4aa8daae35a9f77175c16ac4385/docs/architecture/multi-agent/README.md) | 了解协作、权限和数据治理的设计 |
