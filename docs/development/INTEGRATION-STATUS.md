# 河图 M1-C 至 M5 集成验证记录

**状态为开发分支，未达到首版发布条件。** 基线为员工 1 的 `39ef455` 和 PR #7 的 `20b7810`。首版仍执行 [完整发布范围](../architecture/multi-agent/RELEASE-SCOPE.md) 和 [场景验收表](../architecture/multi-agent/ACCEPTANCE-TESTS.md)。请使用一次性测试库。升级会写入迁移记录并改变表结构，尚未验证所有存量项目与中断恢复路径。

## 已验证的路径和边界

| 阶段 | 本分支执行过的路径 | 首版尚需覆盖的重点 |
|---|---|---|
| M1-C | Ed25519 授权的本地 stdio、项目成员重验、预留写入、原子发布、中文与英文 BM25、重启召回、签名篡改与撤销拒绝 | 真实宿主授权服务、旧库索引回填和跨项目物理迁移、完整 ACTIVE 冻结与归档接管、Windows 和断电测试 |
| M2 | Forget 隐藏、Unforget 恢复、项目内重放阻断、派生失效、精简与恢复、清理接管、退避和死信人工恢复、来源删除预览与批准范围复核 | 删除事件因果合并、完整副本清单、跨设备及外部回执、DEL 全部场景 |
| M3 | 项目会话事件去重、配额、事务性 Outbox 与水位、摘要租约、单次与常驻进程入口、失败回滚、已处理 RAW 到期清理 | 当前为每个事件生成确定性截取摘要。还需跨事件聚合、进程托管、积压告警、持续压力测试 |
| M4 | 授权图遍历、调用方传入向量的精确余弦召回、RRF 融合、洛书样例校验 | 模型与 Embedding Worker、持久 HNSW、洛书 Restore/Merge、Proposal 与 Decision 工作流、性能毕业考 |
| M5 | 顺序任务、检查点、宿主回执去重、接管隔离、独立验收、四种模式优先规则、选举计票 | 真实宿主启动与异常恢复、并行执行及小模型、选举全生命周期、任务看板、私有记忆、跨设备导入导出、成本与质量评估 |

M5 测试直接调用受信任的 TaskBoard，使用合成宿主回执。实际外部 Agent 没有被启动。选举模块只负责对已验证的封闭轮次计票。来源删除模块要求受信任的用户授权服务在事务中验证当前管理员身份与已批准影响指纹，未向 Agent 开放。该模块提交逻辑删除与清理任务，后续仍需执行对账。

## 复现

在仓库根目录使用 Node.js 22.24.0 或 24.24.0，执行以下命令。脚本使用 Node 内置 SQLite 和实验性 TypeScript 转换。

```sh
npm ci
npm run build
npm run typecheck
npm run lint
npm run schema:check
npm audit --audit-level=high
R4_QA_STRICT=1 npm test
node --experimental-transform-types scripts/verify-memory.mjs
```

在 PowerShell 中，严格测试命令换成以下两行。

```powershell
$env:R4_QA_STRICT = '1'
npm test
```

## 本次实测

| Linux 环境 | 严格测试 | 写入 P95 | BM25 查询 P95 | 权限断言 |
|---|---|---|---|---|
| Node.js 22.24.0 | 78 文件，467 通过 | 5.90 ms | 2.82 ms | 375 拒绝，125 允许 |
| Node.js 24.24.0 | 78 文件，467 通过 | 5.30 ms | 2.55 ms | 375 拒绝，125 允许 |

每个环境独立写入 500 条合成文本，发起 500 次单词检索，检查跨项目、敏感级别和共享名单过滤。SQLite 完整性与外键检查通过。该样本只反映本机串行、小数据量、无向量生成的存储调用，未测端到端延迟。两版均通过编译、类型契约、Lint 和洛书样例校验。npm audit 本次报告 0 个已知漏洞。

- [进程级 stdio 测试](../../tests/e2e/stdio.spec.ts) 在临时目录生成密钥、建库、配置成员，启动独立进程并重启，验证实际 JSON-RPC 交互。
- [进程中断测试](../../tests/e2e/crash-recovery.spec.ts) 在临时库中重命名文件后终止子进程，模拟租约到期，验证新进程能找回隔离文件并清理。进程终止与机器断电需分开验收。
- [存储与交接测试](../../tests/storage/persist.spec.ts) 覆盖提交、权限变化、派生传播、来源审批、向量、摘要和任务接续。

## 宿主接入

受信任的启动器通过 `node --experimental-transform-types src/host/stdio.ts` 启动子进程。标准输入和输出采用每行一个 JSON-RPC 消息。仅在受控启动器内提供以下环境变量，禁止提交私钥或真实授权。

| 变量 | 含义 |
|---|---|
| HETU_DB、HETU_BLOBS | 测试数据库路径与专用 Blob 根目录，根目录应已存在 |
| HETU_OWNER、HETU_PROJECT | 工作空间及项目绑定 |
| HETU_PUBLIC_KEY | 受信任签发方的 Ed25519 公钥 PEM 文件路径 |
| HETU_GRANT | 短期授权，格式为 base64url(JSON) 加点号及签名的 base64url。签名覆盖编码后的第一段 |

授权包含 aud 为 hetu-stdio、唯一 jti、秒级 exp 和 authContext。启动器应预先建立 agent_state 与 agent_membership，固定工作空间、项目和验证公钥。授权范围由签发方决定。测试中的长期有效期仅用于固定测试数据。生产密钥发行、撤销同步和真实 Host Adapter 尚未验收。

## 下一轮优先级

先用已有项目副本验证旧路径迁移、权限回填、归档失败恢复与完整删除矩阵，再验证长期积压恢复和实际宿主联调。旧库已有索引及授权记录不能靠本次建表自动补全。未验证前不要将此分支用于唯一的生产数据副本。

## 后台进程与恢复

Migration 013 为清理作业增加退避和死信，014 为摘要增加租约。停止旧版写入进程和清理进程后，在数据库与对应 Blob 目录的一致副本上验证升级。使用已有的可信启动器启动新版 stdio 服务会调用 runMigrations。旧版清理程序不认识新的退避和死信标记，不能与新版同时运行。清理命令要求已完成迁移。

| 用途 | 命令 | 权限与结果 |
|---|---|---|
| 单批摘要 | `npm run worker -- digest --once` | 使用独立签名授权，aud 为 hetu-digest，需要 memory:write 和 restricted 级别，按项目处理 |
| 常驻摘要 | `npm run worker -- digest` | 每批最多 25 条。过期、撤销或成员关系失效后停止 |
| 单批清理 | `npm run worker -- cleanup --once` | 仅可信本机维护进程，实际清理整库已登记目标 |
| 常驻清理 | `npm run worker -- cleanup` | 每批最多 25 条，默认间隔 2000 毫秒。可用 HETU_POLL_MS 调整 |
| 查询死信 | `npm run worker -- dead-letters` | 只读，最多返回 100 条。附加上一页最后的 job_id 可继续翻页 |
| 人工恢复 | `npm run worker -- requeue 42` | 42 是示例编号。确认根因已解决后使用实际编号，非死信返回退出码 2 |

摘要沿用宿主接入表的环境变量。清理只读取 HETU_DB、HETU_BLOBS 和可选的轮询间隔。运维命令依赖操作系统文件权限，具有整个库的访问能力。必须核对路径配对，错误的 Blob 根目录可能让缺失文件被当作已清理。死信查询和恢复只需 HETU_DB。上述运维入口均不向 MCP 暴露。

清理默认最多尝试 5 次，首次失败延迟 1 秒，后续倍增，上限 60 秒。连续崩溃耗尽领取次数后进入死信。人工恢复会保留物理隔离标识和历史失败数，重置本轮尝试数。以 job_state 查询当前状态，原 status 列用于兼容历史约束。升级会把旧错误详情替换为 LEGACY_ERROR。存在未处置的租约、重试、死信或摘要作业时，对应迁移拒绝降级。

摘要失败只暂停同会话后续事件。摘要重试持续进行，间隔上限 60 秒，尝试次数达到 5 次的未结项计入 stuck。两个进程只输出计数，报告变更时打印。单批退出成功仅表示该批处理结束，仍需检查 failed、dead 或 stuck。清理进程不执行 Minimize 归档过期删除，也不会自动运行 RAW GC。

本轮验证覆盖 [旧库升级](../../tests/migrations/013-cleanup.spec.ts)、[清理恢复](../../tests/storage/purge-cleanup.spec.ts)、[进程与授权隔离](../../tests/e2e/worker.spec.ts) 和 [摘要失败隔离](../../tests/storage/persist.spec.ts)。常驻清理已在 Linux 临时库验证启动、空闲、新任务和终止。摘要进程执行了单批和重复启动测试，未完成生产时长压力测试。
