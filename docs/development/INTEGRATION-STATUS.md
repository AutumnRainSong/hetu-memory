# 河图 M1-C 至 M5 集成验证记录

**状态为开发分支，未达到首版发布条件。** 基线为员工 1 的 `39ef455` 和 PR #7 的 `20b7810`。首版仍执行 [完整发布范围](../architecture/multi-agent/RELEASE-SCOPE.md) 和 [场景验收表](../architecture/multi-agent/ACCEPTANCE-TESTS.md)。请使用一次性测试库。升级会写入迁移记录并改变表结构，尚未验证所有存量项目与中断恢复路径。

## 已验证的路径和边界

| 阶段 | 本分支执行过的路径 | 首版尚需覆盖的重点 |
|---|---|---|
| M1-C | Ed25519 授权的本地 stdio、项目成员重验、预留写入、原子发布、中文与英文 BM25、重启召回、签名篡改与撤销拒绝 | 真实宿主授权服务、旧库索引回填和跨项目物理迁移、完整 ACTIVE 冻结与归档接管、Windows 和断电测试 |
| M2 | Forget 隐藏、Unforget 恢复、项目内重放阻断、派生失效、精简与恢复、清理接管、来源删除预览与批准范围复核 | 删除事件因果合并、完整副本清单、死信与人工恢复、跨设备及外部回执、DEL 全部场景 |
| M3 | 项目会话事件去重、配额、事务性 Outbox 与水位、摘要提交失败回滚、已处理 RAW 到期清理 | 当前为每个事件生成确定性截取摘要。还需跨事件聚合、守护进程调度、积压告警、持续压力测试 |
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
| Node.js 22.24.0 | 76 文件，460 通过 | 7.03 ms | 4.12 ms | 375 拒绝，125 允许 |
| Node.js 24.24.0 | 76 文件，460 通过 | 7.04 ms | 3.26 ms | 375 拒绝，125 允许 |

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

先用已有项目副本验证旧路径迁移、权限回填、归档失败恢复与完整删除矩阵，再接入后台常驻处理与实际宿主。旧库已有索引及授权记录不能靠本次建表自动补全。未验证前不要将此分支用于唯一的生产数据副本。
