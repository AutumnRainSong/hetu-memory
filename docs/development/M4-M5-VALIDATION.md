# M4 与 M5 开发分支验证

## 2026-12-13 开发分支补充

以[本地使用说明](../../LOCAL-GUIDE.md)为准。新增独立演示、授权看板、本地语料向量、任务模式建议及单项目离线加密移交。Linux Node.js 22.24 和 24.24 严格回归各通过 83 个文件、492 项测试，包含缺失或错误基包拒绝、往返移交、清除后导入和提交后恢复。固定样例首位命中 12/12，模式建议符合预期 12/12。未验证真实断电、独立语义效果、离线分叉合并与外部副本撤销。开发包不等同于正式发行版。

## 此前阶段记录（保留原测试口径）

**发布判定为暂缓。** [首版范围](../architecture/multi-agent/RELEASE-SCOPE.md)和[全量场景](../architecture/multi-agent/ACCEPTANCE-TESTS.md)仍然有效。以下能力通过 TypeScript 接口调用，除已有 recall 检索外，未作为通用 MCP 工具公开。所有测试均使用临时项目。

## M4

| 入口 | 验证内容 | 范围限制 |
|---|---|---|
| SqliteStorageProvider.vectorSearch | 按可见性分组的多层邻接图、重启复用、节点清除级联删边、小集合与候选不足回退精确搜索 | 仍遍历权限元数据。旧库未建图的向量走精确搜索，向量进程对匹配项目回填。长期增删后的召回率待评估 |
| exportLuoshu / importLuoshu | 选定的本人项目首版独立文本，保留节点和版本身份、哈希、来源与时间。AJV 校验、HMAC 验证、重复导入、篡改、项目授权和本地清除账本拦截 | 只用于受信任的选定记录交换。Restore 对冲突预检失败，Merge 逐项报告。写入按记录提交，非整库事务。多版本链、图边、归档、派生来源、跨设备删除账本和离线冲突尚未完成 |
| Decisions | 引用已有候选版本，讨论只保存证据引用。按逻辑键排队，独立审批后再次验权并采纳，后继失效。等待不占写锁 | 已实现正式采纳指针。未把全部写入和关系变更操作接入审批。过期按访问检查 |

TransferAuthority.key 需要至少 32 个随机字节，必须与包分开管理。签名提供完整性，未加密正文。allow 必须由可信管理服务检查当前用户批准、最新删除与交接状态，无法确认则拒绝。不得将测试中的恒真回调接入实际用户数据。

## M5

| 入口 | 验证内容 | 范围限制 |
|---|---|---|
| TaskBoard.plan / list | 原子建计划与任务、重复请求去重、拒绝环、前置任务验收后才放行、独立任务并发 | 模型建议通过 recommend 注入，未接生产模型。混合模式将后续分工绑定到已验收的胜出任务，来源隐藏后阻断下游派发。列表为接口，尚无图形看板 |
| openRound / submitCandidate / vote / closeRound | 绑定执行与候选哈希、提交前封存、每个逻辑 Agent 一票、一次补评、验收失败顺位回退、胜出指纹检查 | 候选正文由宿主隔离。仍需验证实际宿主清理落选正文、异议复核和完整审计。选举不替代用户批准 |
| deliver | 本机 HTTP 请求和响应均用 Ed25519，绑定适配器、实例、公钥、命令、任务版本与随机数。无效签名后重启，按原命令查询状态，无重复启动 | 使用回环测试服务。缺真实宿主和进度、控制、失败、终止回执全链路 |
| openPrivateMemory | 安装目录下 AgentMemory 独立 SQLite，按所有者、Agent、项目派生密钥，AES-256-GCM 加密注解，版本条件更新，读取时复核来源 | 需由启动器提供隔离安装目录和 32 字节密钥。来源隐藏会阻止读取，尚未完成跨设备副本清除和密钥轮换 |
| scripts/export-source.mjs | 从当前 Git 提交的源码白名单生成新 ZIP，拒绝链接、非 UTF-8 和部分常见凭据格式 | 仅供本仓库开发验证，不能保证识别全部秘密。未实现通用项目完整包、回流合并或设备交接只读锁 |

### 接入本地测试宿主

由可信服务构造 LocalHost，配置端口、adapter、agent、instance、协调方私钥、宿主公钥与实时授权回调。调用 deliver 时分别提供派发方与接收方 TaskBoard。只有宿主注册表确认能力、可用性及当前授权时才返回 true。不要把密钥或授权回调暴露给 Agent。

适配器向 127.0.0.1 的 /hetu/v1/commands 发送 POST。信封包含 payload 字符串与 signature，签名覆盖 payload 的 UTF-8 字节，使用 base64url 编码。宿主检查签名、有效期、命令幂等性与目标后执行 start 或 status。响应按同样方式签名，回显 protocol、nonce、command、task、revision、agent、instance、adapter，另带 state=RUNNING、event 与 run。消息没有项目正文。

启动结果不明时保留 UNKNOWN。重新调用 start 不会重新投递，使用 status 查询。宿主失联时保持未知，禁止推断已停止。完整示例见 [集成测试](../../tests/storage/m4.spec.ts)。

## 复现与发布缺口

在隔离副本上依次运行以下命令。迁移 017 至 019 新增图、决议、计划、宿主绑定和投票记录。存在协调历史时降级会拒绝执行，升级前先备份数据库和对应 Blob 目录。

```bash
npm ci
npm run build
npm run typecheck
npm run lint
npm run schema:check
R4_QA_STRICT=1 npm test
node --experimental-transform-types scripts/verify-memory.mjs
node --experimental-transform-types scripts/verify-search.mjs
node scripts/export-source.mjs clean-source.zip
```

Linux Node.js 22.24.0 和 24.24.0 的严格回归分别执行 80 个文件、483 项测试。M4 与 M5 的新增集成场景集中在同一测试文件中，测试总数与设计场景数量不能直接换算。500 条合成记忆的权限检查中，375 次应拒绝和 125 次应允许的结果符合预期。

本机合成检索测试使用 300 条 64 维向量和 100 次查询，对照全量余弦排序。一次 Linux Node.js 24 测量中 Recall@8 为 1.00，混合查询 P95 为 17.51 ms，单条索引 P95 为 6.05 ms。该记录不含模型推理，不能替代实际语义评测、冷启动与长期并发、Persona 装配及后台影响验收。

发布前仍需按首版范围补齐上表限制，并完成存量迁移、断电恢复、真实宿主与模型、删除传播、设备移交、成本与质量评估。没有生成正式版本或发布标签。
