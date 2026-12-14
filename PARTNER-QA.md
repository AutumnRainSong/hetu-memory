# 河图首版专项测试任务书

使用同一开发提交或对应 ZIP，记录提交号、ZIP 的 SHA-256、操作系统、文件系统、Node.js 版本、时间和负责人。建议 Node.js 22.24 或 24.24。所有操作限隔离测试机、全新目录和合成数据。不要传回密钥、授权配置、原始数据库、完整包或业务原文。以下轮数是本轮建议，不能替代正式验收合同。

从 [GitHub 开发分支](https://github.com/AutumnRainSong/hetu-memory/tree/feat/m1c-m5-integration)进入负责人指定的提交，优先用带完整提交号的 ZIP，统一两位伙伴的测试基线。解压后先按 [README](README.md#从-github-下载并运行)启动一次演示，确认环境可用，再分头验收。

在源码根目录安装依赖并做基础检查。Windows PowerShell 可把 npm 换为 npm.cmd。

```sh
npm ci
npm run build
npm run typecheck
npm run lint
npm run schema:check
npm test
```

## 开始前统一检查

安装依赖后运行 `npm.cmd run verify`，Linux 使用 `npm run verify`。保存终端结果和提交号，失败时先停止该环境的后续测试。附件核对、删除目录同步和冲突裁决见[本地使用说明](LOCAL-GUIDE.md)。两端各遗忘不同条目后合并，确认两条均不可见。缺少同步记录时单独报告副本覆盖缺口。对错误授权、损坏附件和过期包应得到拒绝结果。

## A 负责存储、跨设备与断电

1. 在 Windows 和 Linux 各运行一次下列测试。记录通过、跳过与失败。自动化用不同目录模拟分支，物理设备仍需单独测试。

```sh
npm test -- tests/storage/portable.spec.ts tests/e2e/crash-recovery.spec.ts
```

2. 参考 LOCAL-GUIDE.md，在两个设备上用同一个测试全包建立副本。使用下节的测试配置生成器可创建初始测试库，项目 qa，所有者 test，数据库 test.db，附件 files。接收后须由本机管理员重新配置成员和授权，不可直接复用旧授权。只对刚接收且无成员的 test / qa 专用测试目录，执行 node --experimental-transform-types scripts/prepare-host-test.mjs 接收目录 --received-qa，生成新配置。此时数据库为 memory.sqlite，附件目录为 blobs。分别新增 A、B 唯一标记并交付，合并后应各出现一次。再用新基包做两端不同 ZIP，必须报告 SOURCE_CONFLICT，无输出包。清除测试只使用可销毁的合成数据，使用有清除权限的专用测试管理员。设置可信删除基准后重导旧包，必须拒绝。旧包、增量基包、备份、另一设备、宿主缓存逐项登记负责人、处置时间和回执编号。无回执记 EXTERNAL_UNCONFIRMED，不能记为已删除。
3. 断电测试使用可重装的专用设备及实验室受控电源，由设备管理员操作。禁止在生产机、共享存储或个人工作电脑上实施。虚拟机强制关机和进程强杀单独记录。先正常写入 50 条，验证核对流程，然后每轮换空路径，建议做 10 轮。下列路径必须事先不存在。

```sh
node --experimental-transform-types scripts/verify-recovery.mjs write qa-run-01 5000
```

4. 在另一台设备实时记录标准输出。写入过程中随机中断，保存中断前最后一行完整 JSON，含 batch 与 committed。重启后先保留现场副本，将该行作为 UTF-8 单行文本存入 receipt.txt。缺少独立记录的轮次无效，不得依据恢复库反推确认值。

```sh
node --experimental-transform-types scripts/verify-recovery.mjs check qa-run-01 @receipt.txt
```

5. 检查完整性、外键、已确认内容哈希、索引和最后确认项可召回。verified 不能少于 confirmed。若只有 pending 非零，记录现场，待最后写入满 600 秒后在隔离副本运行清理并复查。不要修改时钟或数据库时间。以下为 PowerShell 命令。Linux 用 export 设置相同变量。

```powershell
$env:HETU_DB = (Resolve-Path ./qa-run-01/test.db).Path
$env:HETU_BLOBS = (Resolve-Path ./qa-run-01/files).Path
npm.cmd run worker -- cleanup --once
node --experimental-transform-types scripts/verify-recovery.mjs check qa-run-01 "@receipt.txt"
```

清理后 pending 必须归零，worker 的 failed 和 dead 应为零。另检查 files 内是否存在 .tmp- 或 .del- 残留。任何丢失、损坏、残留或重启后无法打开均保留现场并上报。这个工具只覆盖写入路径，移交、清除期间的真实断电要分开记录。

## B 负责真实宿主与独立质量评测

1. 在宿主本机运行以下命令，生成两个有效期两小时的测试配置。路径必须不存在。仅在受限目录使用，避免同步、上传或提交。不要把授权发给模型。

```sh
node --experimental-transform-types scripts/prepare-host-test.mjs ../hetu-qa-profiles
```

2. 在支持 MCP stdio 的实际客户端建立两个独立配置，分别导入 writer.json 和 reader.json 内的 command、args、env。不要让两个会话共享同一身份。调用 introspect 核对身份。writer 使用 remember 写入唯一字符串并记下 nodeId、revisionId。reader 用 recall 读取、尝试 remember 被拒、重启后仍能读取。writer 用上述两个 ID 调用 forget，reader 再查应消失。记录脱敏工具返回、客户端版本与步骤。测试结束关闭会话并安全处置测试目录。上述仅覆盖 MCP 记忆能力。
3. 如果宿主支持河图任务适配器，另测任务开始、回执丢失、状态查询、检查点接管、原执行者迟到提交。每个命令仅启动一次，旧执行者不能覆盖新结果。保留脱敏命令 ID、执行 ID、修订号和状态时间线。只有 MCP 工具时此项标 BLOCKED，不得用手动聊天代替。
4. 评测人员在查看系统结果之前独立准备至少 100 条不重复查询和 200 条脱敏文档。覆盖同义改写、跨语言、相近干扰、代码标识符。每题只有一个正确文档，expected 为从 0 开始的文档序号。冻结后将 UTF-8 JSON 保存在仓库外。下面仅为格式示例。

```json
{"docs":["每周备份","回收账号权限","工单按时间排序"],"queries":[{"text":"备份周期","expected":0}]}
```

```sh
node --experimental-transform-types scripts/verify-semantic.mjs ../blind.json
node --experimental-transform-types scripts/verify-memory.mjs 5000
```

分别记录 BM25 和混合检索的 top1、top3 命中数、总题数和 misses 序号。首次结果保留，禁止按错题修改同一评测集后覆盖。质量阈值应在跑分前约定。持续测试建议 24 小时，独立记录同一测试库的运行时间、进程重启、内存与磁盘增长、延迟和越权。verify-memory 每次使用新库，连续启动它只能测重复回归，不能证明单库长期稳定。

## 回传模板

每个场景一行。结论选 PASS、FAIL、BLOCKED 或 EXTERNAL_UNCONFIRMED。出现越权、确认数据丢失、已清除内容复活、重复执行或静默覆盖时，停止该场景，保留脱敏证据。

| 提交 / 环境 | 场景 / 轮次 | 预期 | 实际 / 耗时 | 结论 | 复现步骤 / 脱敏证据编号 |
|---|---|---|---|---|---|
| | | | | | |

## 开发者对照样例

用 node --experimental-transform-types scripts/verify-semantic.mjs tests/fixtures/semantic-smoke.json 检查工具。20 个开发样例的三轮本地重建均得到 BM25 首位 14、前三位 17，混合检索首位 13、前三位 17。这组题已公开，不能混入盲测集，尤其不能据此宣称混合检索优于关键词检索。当前仅固定了 BM25 同分项的内容排序，近似向量图、大批量候选和不同平台的结果仍需重复测量。
