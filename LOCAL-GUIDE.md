# 河图本地开发版使用说明

## 下载与首次启动

按 [README 的 GitHub 下载步骤](README.md#从-github-下载并运行)获取测试版。解压后，确认终端所在目录能看到 `package.json`、`scripts` 和 `src`。首次运行先安装锁定依赖，再启动演示。

| 操作 | Windows | Linux |
| --- | --- | --- |
| 检查 Node.js 版本 | `node --version` | `node --version` |
| 安装依赖 | `npm.cmd ci` | `npm ci` |
| 启动看板演示 | `npm.cmd run demo` | `npm run demo` |
| 验证基础测试 | `npm.cmd test` | `npm test` |

浏览器打开终端显示的完整本机网址。初始有 6 项示例任务，可勾选“只看分配给我的任务”，再切到记忆页搜索“跨会话”，从匹配记录建任务。演示授权有效两小时，退出后重新运行即可获得新地址。按 Ctrl+C 正常退出会清理临时库，强制结束后可能留下临时目录。请使用合成数据。

## 常见问题

| 现象 | 处理方法 |
| --- | --- |
| 找不到 `node` 或 `npm` | 安装 Node.js 后重新打开终端，再检查版本 |
| npm 找不到 `package.json` | 确认已解压 ZIP 并进入含 `package.json` 的内层目录 |
| Windows 提示 `npm.ps1` 无法运行 | 改用表格中的 `npm.cmd` |
| 安装失败 | 检查 npm 源的网络访问并重试 `npm ci`，记录第一条错误 |
| 浏览器无法连接或提示无授权 | 保持演示进程运行，在同一台机器打开完整链接，包含 `#` 后的凭据 |

## 在 MCP 客户端体验双身份

从源码根目录生成两个临时配置。目标目录须尚未存在。

```sh
node --experimental-transform-types scripts/prepare-host-test.mjs ../hetu-qa-profiles
```

1. 将 `writer.json` 和 `reader.json` 内的 `command`、`args`、`env` 分别配置到支持 MCP stdio 的两个独立会话。具体配置入口因客户端而异。
2. 分别调用 `introspect` 确认身份。用 writer 的 `remember` 写入合成文本，再用 reader 的 `recall` 搜索。reader 调用 `remember` 应被拒绝。
3. 重启 reader 并再次召回。随后 writer 用写入返回的节点和修订 ID 执行 `forget`，reader 应无法再召回该条内容。
4. 测试配置有效两小时，含临时授权。测试结束关闭会话并清理生成目录。完整验收见 [PARTNER-QA.md](PARTNER-QA.md)。

## 已配置的本地项目

- 先备份，使用测试副本。启动可能运行数据库迁移。将 HETU_DB、HETU_BLOBS、HETU_PROJECT、HETU_OWNER 指向数据库、附件目录、项目 ID 和所有者 ID。
- HETU_PUBLIC_KEY 指向可信 Ed25519 公钥文件。HETU_GRANT 是 base64url 编码的 JSON 与该编码字符串的签名（同样用 base64url）以点号连接。载荷含 aud、exp（秒）、jti 和 authContext，必须匹配本机有效成员。签发示例见 scripts/demo.mjs。演示授权仅供演示。
- 看板用 npm run dashboard，aud 为 hetu-dashboard，tasks 包含 read，另授 create 才能创建任务。HETU_ADVICE=1 显示建议，不触发执行。调度采用少量示例和字符特征，低把握时按顺序处理。
- 本地向量可选。为 npm run worker -- embed --once 与 npm run stdio 分别签发 hetu-embed 和 hetu-stdio 授权。两端均配置 HETU_EMBED_MODEL=hetu-local。可用 HETU_EMBED_CORPUS 指向同一份 UTF-8 JSON 字符串数组，使用已审查的领域词句。改变语料后重新建索引。内置小语料用于示范，未训练通用语言模型。
- 运行 node --experimental-transform-types scripts/verify-local.mjs 可复测固定双语查询和调度提示。样例和词表有关联，不能当作独立评测。

## 离线管理员移交

仅用于独占的单项目测试副本。先停止所有写入进程和后台任务，清理未完成操作，备份数据库和附件。使用受控目录和支持硬链接的本地文件系统。整个包在内存中处理。受信任管理员负责核对最新回执与来源、保管密钥和控制旧副本。包可能包含聊天原文、归档和已隐藏的内容。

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
- 两项均不配置时没有外部删除记录核对。不得以此方式导入来源不明或可能过期的副本。已交付到外部的包不会被自动销毁。测试使用合成数据，详见 [测试伙伴任务书](PARTNER-QA.md)。

## 首版优化分支专项操作

以下命令使用本分支源码。Windows 可将 npm 替换为 npm.cmd。每个命令只处理一个专项。

### 存量库演练

在隔离环境执行 `node --experimental-transform-types scripts/rehearse-migration.mjs old.db`。程序以只读连接获取 SQLite 快照，在临时副本执行迁移，并核对逻辑节点、修订号、内容哈希、外键、完整性和重复执行结果。退出时移除临时副本。在 PowerShell 先设置 `$env:HETU_AUDIT_BLOBS="D:\qa\files"` 指向该库的现有附件根目录，然后执行同一命令。请暂停写入或使用同一时点的快照。输出 attachments 为核对的不同物理文件数，null 表示未查附件。缺少引用、代际不一致、隔离对象或哈希异常都会中止。版本 001 的旧数据应配置 HETU_LEGACY_OWNER，并在命令末尾追加映射 JSON 文件路径。映射以实际 revision_id 为键，例如：

```json
{"rev_example":{"layer":"project","project_id":"project-a","visibility":"project_agents"}}
```

现有迁移命令使用 HETU_DB、HETU_LEGACY_OWNER 和 HETU_LEGACY_MANIFEST（映射文件路径）。先执行 `npm run migrate -- --dry-run` 查看阻断项。

### 传播删除记录

按离线移交步骤设置密钥、项目和所有者。将 HETU_PACKAGE 和 HETU_PACKAGE_HASH 指向已确认的最新交付包及其摘要。增量输入还需对应的基包和摘要。执行 `npm run portable -- floor latest.df` 生成仅含范围和删除标记的加密文件。记录返回的 digest。接收端用 HETU_FLOOR_PACKAGE 和 HETU_FLOOR_HASH 指向该文件和独立确认的摘要，再执行 receive 或 merge。导入检查同时兼容原有完整基准包。删除文件不能作为项目包恢复。该机制依赖管理员分发最新基准，已存在的外部副本仍需单独处置。

### 外部回执

管理员维护独立可信的 inventory.json，逐项登记设备、备份、宿主或供应商。request 是本次删除请求的唯一编号，digest 为目标副本对应的项目包摘要。每次请求使用新的编号。以下为没有签名能力的离线备份示例。

```json
{"owner":"test","project":"qa","origin":"origin-a","request":"req-001","digest":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","replicas":[{"id":"offline-copy","kind":"backup"}]}
```

支持签名的条目增加 publicKey 字段，值为独立核对的 Ed25519 公钥 PEM。kind 可选 device、backup、host、provider。receipts.json 为数组，空数组写作 `[]`。每项包含 payload 字符串与 signature，签名对象为 payload 原始 UTF-8 字节，签名以无填充 base64url 表示。payload 的 JSON 包含 protocol（hetu-deletion-v1）、owner、project、origin、request、digest、replica（清单中的 id）及 status（DELETED）。由完成处置的外部系统签发。

运行 `node --experimental-transform-types scripts/check-coverage.mjs inventory.json receipts.json`。重复回执只计一次，无可信回执时保留 EXTERNAL_UNCONFIRMED。退出码 2 表示仍有未确认项或回执被拒绝。签名证明外部系统作出了声明，物理清除需结合其审计证据。

### 摘要与调度

- 使用 hetu-digest 授权启动 `npm run worker -- digest`。每轮最多处理 25 批，按项目报告 pending、oldestSeconds、stuck 和 alert。积压达到 200 条、最老事件等待达到 300 秒或存在至少尝试 5 次的待处理事件时，alert 变为 1 并输出 DIGEST_BACKLOG_ALERT。通过 HETU_DIGEST_BACKLOG、HETU_DIGEST_MAX_AGE 调整前两项。日志接收端负责外部通知。
- `node --experimental-transform-types scripts/verify-digest.mjs 65` 使用同一临时库重复写入、摘要、检索并在最后重开校验。参数为运行秒数，24 小时专项可用 86400。定期输出窗口耗时、内存与数据库体积。长消息采用抽取式摘录，独立验收应核对否定、条件、结论和待办是否保真。
- 洛书的 TransferAuthority 默认仅交换选定文本。需携带内部关系时，导出与接收端均显式提供 allowEdge。只处理所选节点之间的普通关系，冲突时停止，已写入的文本可幂等重试。
- 调度器优先匹配稀缺技能，在总成本和 Token 限制内回溯。搜索触及上限会返回 SCHEDULE_SEARCH_LIMIT。受信任宿主通过 dispatchBatch 派发已分配的任务，单批最多 256 项，并发度为 1 至 32。按输入顺序核对每个结果，空返回值表示没有新命令。结果未知时通过原绑定查询 status，防止重复启动。


### 验收时怎样处理离线冲突

- 从第一次交付起在两端配置 `HETU_FLOOR_DIR`，指向管理员为同一项目、同一来源预建的可信目录。目录所在文件系统须支持硬链接。各端用相同的移交密钥。handoff、recover 和 merge 写出加密的 .df 文件。由管理员或可信同步服务将全部文件同步到接收端，再运行 receive。程序在恢复前和发布目录前检查全部标记。空目录、文件摘要错误、来源不符或遗漏已知删除时中止。交付已提交却发布失败时，用原路径执行 recover。
- 此目录采用所有已知约束的并集。撤销遗忘后旧标记仍可能拦截导入，需要管理员核实后重新设定可信基准。目录无法发现尚未同步或被移走的文件，请独立核对清单，并用 HETU_FLOOR_PACKAGE 与 HETU_FLOOR_HASH 固定关键记录。未配置目录时延续单包流程。
- 遇到 SOURCE_CONFLICT 时先分别核对左右源码 ZIP，人工合并并审查。设置 HETU_LEFT_SOURCE_HASH、HETU_RIGHT_SOURCE_HASH 为两份原始源码 ZIP 的摘要，再设置 HETU_RESOLVED_ZIP 和 HETU_RESOLVED_HASH 为批准的 ZIP 路径和摘要。全部摘要用 sha256: 加 64 位小写十六进制。重跑 merge，任一原始摘要改变都应拒绝。HISTORY_CONFLICT 代表记忆或任务历史无法安全合并，保留原包，不要覆盖任一设备。
- 洛书交换由可信宿主调用 exportLuoshu 和 importLuoshu。两端显式开启 TransferAuthority.includeHistory，并提供同一项目、同一作者的全链文本修订和所有来源。导出归档需 memory:revive，导入需 memory:minimize，历史版本需 memory:supersede。普通关系另需 allowEdge。签名包含明文，使用加密通道。原始会话与摘要请走加密项目移交。拒绝截断链、循环来源和覆盖不同历史。事务失败后数据库不会出现半套可见节点，清理任务由维护进程处理。
