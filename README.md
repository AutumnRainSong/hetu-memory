# 河图 HeTu Memory

河图让你和多个 Agent 在同一个项目里保存决策、查找依据，并在换会话后继续工作。项目数据存放在本机，Agent 通过 MCP 访问获准读取的项目记忆，人在浏览器里查看本地任务看板。

当前提供本地部署预览。使用持久化项目需要管理员提供项目目录和授权。任务自动执行还需要宿主适配器。

## 快速开始

下载并解压源码，安装 Node.js 22.24 或 24.24，在包含 `package.json` 的目录运行。[下载 ZIP](https://github.com/AutumnRainSong/hetu-memory/archive/21f02bccb6ad69d0f9b44f4e21876a88173201ac.zip)

```powershell
npm.cmd ci
```

Linux 使用 `npm ci`。接下来按部署指南打开已有项目的看板或连接 Agent。[本地部署与使用](https://github.com/AutumnRainSong/hetu-memory/blob/21f02bccb6ad69d0f9b44f4e21876a88173201ac/LOCAL-GUIDE.md)

如果手头还没有项目配置，可先运行 `npm.cmd run demo`（Linux 用 `npm run demo`），打开终端打印的完整网址。演示使用临时数据，关闭后请按部署指南启动持久化项目。

## 日常使用

1. 在项目中确定一件正在做的事，用 Agent 记录决定、依据和下一步。
2. 在同一项目的看板中找到这条记忆，从记录创建待办。
3. 换一个会话继续这项工作，先让 Agent 查找上次决定，再更新下一步。

和同事一起体验时，沿用同一套部署和日常操作。遇到断点就记录当时想完成的工作和实际结果。[使用反馈](https://github.com/AutumnRainSong/hetu-memory/blob/21f02bccb6ad69d0f9b44f4e21876a88173201ac/PARTNER-QA.md)

## 框架设计

### 河图与宿主如何协作

```mermaid
flowchart TD
    User["用户、Agent 与本地看板"]
    Entry["访问入口 · MCP stdio / 本地看板"]
    Auth["权限检查 · 签名授权、项目成员与可见性"]
    subgraph Hetu["河图核心"]
        direction TB
        Memory["M1-C 至 M4 · 记忆读写、治理、摘要、检索与决策"]
        Tasks["M5 · 计划、依赖、选优、检查点与接管"]
    end
    Adapter["宿主适配器 · 任务请求与状态回执"]
    Host["宿主框架 · 启动并运行 Agent"]
    User --> Entry --> Auth
    Auth --> Memory
    Auth --> Tasks
    Tasks -->|"召回上下文、引用已验收成果"| Memory
    Tasks <-->|"授权命令与执行状态"| Adapter
    Adapter <-->|"请求与回执"| Host
```

M3 会话摘要使用记忆事件流，M5 任务状态和宿主回执使用独立日志。MCP 记忆工具和本地看板可按下载说明试用。真实宿主的自动调度与接管需要兼容的宿主适配器。

### 共享、私有和移交的数据边界

```mermaid
flowchart TD
    Accepted["获授权的写入与已验收成果"]
    Shared["项目共享记忆 · SQLite、正文与归档附件"]
    Search["检索与交接 · 摘要、索引、来源证据"]
    Portable["离线加密移交 · 全量包或增量包"]
    Private["Agent 私有记忆 · 本地独立保存"]
    Accepted --> Shared
    Shared -->|"按权限召回"| Search
    Shared -->|"经管理员确认移交"| Portable
    Private -.->|"引用可见项目记忆"| Shared
```

虚线表示私有笔记可引用获准访问的项目记忆。离线包的导出范围包括项目记忆和任务历史，私有记忆与授权凭据留在原设备。删除受记忆生命周期规则约束。导入旧副本时，可配置可信删除记录以拒绝过期包。

## 项目资料

- [部署、日常操作与故障排查](https://github.com/AutumnRainSong/hetu-memory/blob/21f02bccb6ad69d0f9b44f4e21876a88173201ac/LOCAL-GUIDE.md)
- [使用反馈](https://github.com/AutumnRainSong/hetu-memory/blob/21f02bccb6ad69d0f9b44f4e21876a88173201ac/PARTNER-QA.md)
- [设计文档](https://github.com/AutumnRainSong/hetu-memory/blob/21f02bccb6ad69d0f9b44f4e21876a88173201ac/docs/architecture/multi-agent/README.md)
