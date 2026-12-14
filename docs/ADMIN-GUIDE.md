# 河图管理员手册

管理员把项目准备好，再给使用者开通权限。看板和 Agent 连接同一个项目库，才能看到同一份项目记忆。

```mermaid
flowchart TD
    Admin["管理员"] -->|"建库"| Project["项目库 · 记忆、任务、附件"]
    Admin -->|"登记"| Members["项目成员"]
    Members -->|"按入口发授权"| Board["看板 · 人查看和建任务"]
    Members -->|"按入口发授权"| Agent["Agent · 记录和查找记忆"]
    Board --> Project
    Agent --> Project
```

| 做什么 | 为什么 | 做完得到什么 |
| --- | --- | --- |
| 建库 | 让记忆和任务在重启后还在 | 数据库与附件目录 |
| 登记成员 | 决定谁可以进这个项目 | Agent 与项目的对应关系 |
| 发授权 | 决定每个入口能做什么、多久有效 | 看板启动配置和各 Agent 的连接配置 |

新来一个 Agent 时，登记它并给它发一份连接配置，继续使用原来的项目库。

## 配置命令与维护

### 建库与授权

当前部署需要管理员初始化 SQLite 和签发授权，尚未提供交互式配置向导。设置 `HETU_DB` 后运行 `npm run migrate`，按部署的身份清单在 `agent_state` 登记启用的 Agent 和所有者，在 `agent_membership` 登记 Agent 与项目的关系。SQLite 和附件目录放在持久化本地存储上。更换设备时在新设备重新配置授权。

授权以 Ed25519 签发。将 JSON 载荷编码为 base64url，签名该编码字符串的字节，得到 `payload.signature`。签名也用 base64url。载荷包含 `aud`、过期时间 `exp`（Unix 秒）、唯一的 `jti` 和 `authContext`。签发格式见 [源码示例](../scripts/demo.mjs)。

- 看板用 `hetu-dashboard`，在载荷的 `tasks` 中授予 `read`，允许创建任务时再授予 `create`。
- MCP 用 `hetu-stdio`。允许记录项目记忆时，在 `authContext.capabilities` 中授予 `memory:write`。
- 可选本地向量索引的进程使用 `hetu-embed` 授权，运行 `npm run worker -- embed --once`。索引和 MCP 同时设置 `HETU_EMBED_MODEL=hetu-local`，使用自定义语料时将 `HETU_EMBED_CORPUS` 指向相同的 UTF-8 JSON 字符串数组。

## 离线管理员移交

用于管理员移交独占的单项目库。先停止所有写入进程和后台任务，清理未完成操作，备份数据库和附件。使用受控目录和支持硬链接的本地文件系统。整个包在内存中处理。受信任管理员负责核对最新回执与来源、保管密钥和控制旧副本。包可能包含聊天原文、归档和已隐藏的内容。

1. 在 Git 仓库运行 node scripts/export-source.mjs source.zip 可从当前提交导出河图源码，不含未提交文件、项目记忆或 Git 历史。其他项目请另行准备、审查 ZIP 并独立核对摘要。移交工具仅检查 ZIP 文件头和摘要，不能识别源码内夹带的秘密，也不会解包执行。
2. 运行 npm run portable -- keygen transfer.key，设置 HETU_TRANSFER_KEY 指向该文件。密钥与包分开传输，限制文件访问权限。两端设置相同的 HETU_OWNER 和 HETU_PROJECT。
3. 发送端配置 HETU_DB、HETU_BLOBS、HETU_DEVICE（设备标识）、HETU_SOURCE_ZIP 和 HETU_SOURCE_HASH（sha256: 加小写十六进制摘要）。**此操作将冻结源库写入。** 确定交付后设置 HETU_HANDOFF=HANDOFF_READ_ONLY 并执行 npm run portable -- handoff project.pm。保存回执并清除 HETU_HANDOFF。若报告 HANDOFF_COMMITTED_USE_RECOVER，保留原路径和临时文件，用 npm run portable -- recover project.pm 恢复发布。
4. 接收端设置 HETU_PACKAGE 指向包，HETU_PACKAGE_HASH、HETU_ORIGIN、HETU_PARENT 分别使用独立可信渠道确认的 digest、origin 和 parent。首次 parent 为空时填 initial，后续核对上次交付的 id。运行 npm run portable -- receive new-project，目标必须不存在。检查 memory.sqlite、blobs 和 source.zip，重新配置本机成员、签名密钥和授权，再启动服务。私有记忆和旧授权不随数据库迁入。
5. 默认传输自包含全包。如要基于上一次收到的**完整包**发送增量，发送、接收及恢复时均额外设置 HETU_BASE_PACKAGE 和 HETU_BASE_HASH 指向同一基包及其 digest。使用同一密钥。回执中的 reusedRows、reusedBlobs 和 bytes 给出复用量和包大小。下次移交前清除两个变量重新生成全包，不能串接多个增量。

增量按新快照引用旧数据，不会自动合并两端离线写入。旧包仍可能保留后来清除的数据。发生清除后，应生成独立全包并按管理要求处置所有旧包和备份。离线工具不能自动发现其他设备的更新、撤销旧包或确认外部副本已删除。不得将旧回执当作最新授权，也不要直接覆盖工作目录。

## 两端离线分支与删除记录

在受控环境中使用同一密钥、所有者和项目。两个设备必须从同一个完整包接收，使用不同设备标识，分别完成交付冻结。保留基包、两个分支包和各自的独立可信回执。

- 设置 HETU_BASE_PACKAGE、HETU_BASE_HASH、HETU_LEFT_PACKAGE、HETU_LEFT_HASH、HETU_RIGHT_PACKAGE、HETU_RIGHT_HASH，以及 HETU_ORIGIN 和新的 HETU_DEVICE。执行 npm run portable -- merge merged.pm。成功后保留返回的两份来源摘要。接收时使用新包摘要，HETU_PARENT 为共同基包的 id。
- 当一端仅追加独立文本时，可保留另一端的历史并合入新增记忆。仅一端更新源码时采用该端的 ZIP。两端仅作相互兼容的遗忘时保留双方标记。两端源码变更不同而没有裁决、两端均有复杂历史变更或身份冲突时拒绝生成结果。保留原包，另行人工核对。当前不执行文件级三方编辑或合并两组并发投票。
- 导入旧包或合并前，将 HETU_FLOOR_PACKAGE 和 HETU_FLOOR_HASH 指向管理员独立确认的最新完整包及其摘要。缺少其清除、封禁、隐藏或来源抑制记录时会拒绝导入。若存在多个未经汇总的删除来源，请隔离副本，等待汇总后再导入。恢复已取消遗忘的记录需重新核对最新状态。
- 两项均不配置时没有外部删除记录核对。不得以此方式导入来源不明或可能过期的副本。已交付到外部的包不会被自动销毁。
