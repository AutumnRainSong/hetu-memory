# 河图 HeTu Memory

河图给 AI 助手提供一份可以跨会话使用的项目记忆。比如今天定了接口方案，明天打开新会话，可以先查到当时的决定、原因和待办，再继续做下去。项目资料保存在运行河图的电脑上。

## 快速开始

安装 Node.js 22.24 或 24.24。[下载河图源码 ZIP](https://github.com/AutumnRainSong/hetu-memory/archive/9d676390d26087864f458c53bece3105636ce66b.zip)，解压后打开包含 `package.json` 的文件夹。

请使用上方 ZIP 链接。绿色 **Code** 按钮默认下载 `main`，该分支暂缺 `hetu` 命令。

<details>
<summary>使用 Git 克隆启动版</summary>

```sh
git clone --branch feat/m1c-m5-integration --single-branch https://github.com/AutumnRainSong/hetu-memory.git
cd hetu-memory
```

</details>

在包含 `package.json` 的目录打开终端，依次运行以下两条命令。

```sh
npm install
npm run hetu
```

Windows PowerShell 如果拦截 `npm.ps1`，使用 `npm.cmd install` 和 `npm.cmd run hetu`。第一次安装依赖需要联网。

菜单出现后按回车，河图会在你的用户目录里创建一个项目。打开终端打印的完整网址，就能看到看板。默认项目刚建好时是空的。按提示把生成的连接文件导入 AI 客户端，就可以[存下第一条记录](https://github.com/AutumnRainSong/hetu-memory/blob/9d676390d26087864f458c53bece3105636ce66b/LOCAL-GUIDE.md)。

菜单里也可以自定义项目目录、名称和操作权限。想先看已有记录和待办的样子，选 **3. 打开临时演示**。

设置项的含义和连接步骤见[创建和配置项目](https://github.com/AutumnRainSong/hetu-memory/blob/9d676390d26087864f458c53bece3105636ce66b/docs/SETUP.md)。

## 河图怎样工作

```mermaid
flowchart TD
    Person["浏览器里的任务看板"] -->|"查记录、建待办"| Hetu["河图 · 按项目检查访问权限"]
    Assistant["支持 MCP 的 AI 客户端"] -->|"写入、查找项目记忆"| Hetu
    Hetu --> Files["本机项目目录 · 数据库与附件"]
```

看板与 AI 客户端连到同一个项目时，就能使用同一份记忆。这里的 MCP 是客户端连接河图工具的接口。看板里的待办由人跟进。需要自动派发和执行任务时，还要接入能运行 Agent 的宿主。

## 文档

- [日常使用](https://github.com/AutumnRainSong/hetu-memory/blob/9d676390d26087864f458c53bece3105636ce66b/LOCAL-GUIDE.md) · 怎样记录决定、找回上下文、继续待办。
- [创建和配置项目](https://github.com/AutumnRainSong/hetu-memory/blob/9d676390d26087864f458c53bece3105636ce66b/docs/SETUP.md) · 在哪台电脑配置、填写哪些值、生成什么文件。
- [反馈使用问题](https://github.com/AutumnRainSong/hetu-memory/blob/9d676390d26087864f458c53bece3105636ce66b/PARTNER-QA.md) · 把你当时想办的事和卡住的地方告诉我们。
- [设计文档](https://github.com/AutumnRainSong/hetu-memory/blob/9d676390d26087864f458c53bece3105636ce66b/docs/architecture/multi-agent/README.md) · 协作、任务和跨设备移交的设计。
