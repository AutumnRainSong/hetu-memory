# HeTu · M1-C 正式设计实施计划

> 状态：**设计规划**（R4 冻结中，暂不启动生产业务代码）。
> 基线：`r4/employee1-continuation` @ `4f029da`（R4 独立架构复核 PASS WITH DEFERRED，待最终签署）。
> 依据：`docs/development/第一版研发计划.md`（M1-C 里程碑）· 现有 `M1-C-DESIGN-PREP.md`（前置接口责任）。
> 本文件是 M1-C **唯一设计规划**；等 R4 正式合并 + 设计审核通过后进入实现。

---

## 1. 当前代码基础与可复用能力

| 层 | 现状 | M1-C 复用 |
|---|---|---|
| `src/storage` | SQLite Storage Engine 完整（Migration 001–006、Reservation、BlobStore no-replace、Cleanup/Scanner/Down 预检、`service`/`maintenance` façade） | 直接复用，作为存储层 |
| `src/auth/context.ts` | `AuthContext`（ownerId/agentId/projectIds/maxSensitivity/capabilities）+ `isVisible`/`isVisibleRules` 权限判定 | 权限执行链的基础，但**恒为静态结构**，尚无 Token→AuthContext 的解析工厂 |
| `src/errors/registry.ts` | 统一错误码注册表（含 WRITE_PAUSED/RAW_QUOTA/ARCHIVE_MISSING 等，为 M3 预留） | 复用，M1-C 新增工具层错误码 |
| `src/storage/spi.ts` | `StorageProvider`（get/put/query）+ `StorageTx`（putWithRevision/minimize/revive/purge） | **新增 `persist` 受信任入口** |
| `src/tools` | 空目录 | M1-C 在此新增业务服务（remember/recall） |
| `src/storage/factory.ts` | `createStorage()` 产出互斥 service/maintenance | 服务层通过它获得只读 service，不直接持有底层 |

**缺口（需新增）**：
- Identity/Token 层（Token 校验 + AuthContext 构造）。
- 业务 Service 层（remember/recall/persist 编排）。
- MCP Server 与真实 Agent Adapter。
- 首次 Blob 写入的受信任 `persist()`。
- 真实 SQLite+BlobStore 的跨会话集成测试（不同 Agent）。

## 2. 需新增的模块与接口

| 新模块 | 文件（提案） | 职责 |
|---|---|---|
| Identity | `src/identity/token.ts` | Token 解析、签名校验、会话绑定（iss/sub/exp/projectIds/agentId）→ AuthContext |
| Identity | `src/identity/authz.ts` | Token→`AuthContext` 构造工厂（唯一可信入口，`assertValidAuth` 复用） |
| Service | `src/service/remember.ts` | Remember ADD-only 语义（闸门：写入时机/去重/冲突） |
| Service | `src/service/persist.ts` | 首次 Blob 写入编排（Reserve→Write(gen)→Verify→Commit→RegisterRef）——**受信任入口** |
| Service | `src/service/recall.ts` | BM25 + 元数据过滤 + 权限前置过滤 + 结果组装后校验 |
| Storage SPI | 扩展 `StorageTx` | 新增 `persist(blob, meta, auth)` 签名 |
| Adapter | `src/adapter/mcp.ts` | MCP Server 装配，暴露 remember/recall/query 工具，一律经 Service |
| Errors | `src/errors/registry.ts` 扩 | 工具层错误码（BM25 参数错误等，若需） |

**接口责任——Agent/MCP 不得直接持有 BlobStore 或 StorageTx**：
- 所有业务入口只经 `facade.service`（get/put/query）+ 新增的受信任 `persist`。
- BlobStore 实例只存在于 `SqliteStorageProvider` 内部（`private readonly blobs`），不对外泄漏。
- MCP 层只接收 Token→AuthContext，再调 Service；Service 编排 Storage。

## 3. 数据流与权限流

### 3.1 Remember → Persist → Recall 数据流

```
[Agent/MCP] --token--> adapter --AuthContext--> service.remember(content, scope, auth)
                                                       │
                                                       └── persist(content, auth)
                                                             │ global? no
                                                             ├─ ReserveGeneration (DB tx, get gen+token)
                                                             ├─ BlobStore.write(genRefFor(ref,gen), content)  [事务外]
                                                             ├─ BlobStore.readVerified(genRefFor, hash)
                                                             ├─ CommitReservation (DB tx, 精确身份)
                                                             └─ putWithRevision(node{content_ref,content_hash}, edges, outbox, auth, cas)  [RegisterRef]
service.recall(query, auth) --Storage.query--> HM25+权限前置过滤--> 结果组装--> isVisible 二次校验--> 返回
```

### 3.2 权限流（Token → AuthContext → Storage）

```
Token --identity/authz--> AuthContext(ownerId/agentId/projectIds/maxSensitivity/capabilities)
        │
        └─ service.remember / service.recall 均先 assertValidAuth(auth)
                                             │
 写：each call 校验 capability(memory:write) + owner/agent/project 归属
 读：Storage.query/get 内 isVisible(auth, scope, sensitivity) —— SQL 前置 + 结果二次校验
```

- 私有记忆隔离：`isVisible` 对 `agent_persona`/`private_annotation` 要求 `agent_id===auth.agentId`。
- 项目共享记忆授权：`project` 层要求 `project_id ∈ auth.projectIds` + `visibility==='project_agents'`。
- 跨 owner 越权拒绝：`scope.owner_id !== auth.ownerId → false`（绝对隔离）。

## 4. `persist()` 完整事务语义（Reserve→Write→Verify→Commit→RegisterRef）

`persist` 是**受信任 StorageTx 方法**，首次 Blob 物理写入的唯一入口。

```
persist(blob: {content: Buffer, ownerKey, blobRef, kind, contentHash}, ownerId, auth):
  1. assertValidAuth(auth); hasCap(memory:write)；owner 归属校验
  2. withTx: r = reserveGeneration(db, {owner, ref, kind, hash})
       若 !r.ok → STATE_CONFLICT
       若 r.reused → 已 ACTIVE，跳过写入（改走 register 复用）
       否则 → 记录 (gen, token, reserveAt)
  3. write gen 路径 ([事务外])：writtenHash = BlobStore.write(BlobStore.genRefFor(ref, gen), content)
  4. readVerified(genRefFor(ref,gen), writtenHash)   // Hash 校验
  5. withTx: commitReservation(db, {owner, ref, kind, gen, token, reserveAt, hash})
       若 !ok → abortOrphanGen(owner, ref, gen) + return STATE_CONFLICT
  6. withTx: putWithRevision(node{content_ref, content_hash}, ..., auth, cas)  // 内部 registerBlobRef，事务内
  7. return { ok, revision_id }
```

**关键约束**：
- gen 推进唯一入口 `reserveGeneration`（DB 事务内）；BlobStore 只写文件不推进 DB 状态。
- 失败补偿统一 `abortOrphanGen`（unlink gen 路径 + pending Cleanup），与 Cleanup 一致。
- Agent/MCP 不可能绕过 —— 它们不持有 BlobStore 或 StorageTx，只能调 `service.remember`。

## 5. 工作包依赖顺序（修正）

上一版 `M1-C-DESIGN-PREP.md` 顺序需修正：**先确立权限链再做写入**，且 persist 必须在 remember 之前。

| 顺序 | 工作包 | 目标 | 验收 |
|---|---|---|---|
| 1 | **W5 Identity/Token** | Token→AuthContext 解析工厂 | 越权 token 拒绝、两会话绑定 |
| 2 | **W6 权限执行链** | Service 写/读统一权限校验 | 跨 owner/agent/project 越权拒绝 |
| 3 | **W1 persist** | 受信任 StorageTx.persist（Reserve→Write→Verify→Commit→RegisterRef） | gen 单调、失败补偿、无幽灵引用 |
| 4 | **W3 Persist 边界 | 真实 Blob/DB 持久化 | 重启持久、崩溃可 reconcile |
| 5 | **W2 Remember** | ADD-only 闸门语义 | 去重/冲突/闸门 |
| 6 | **W4 Recall** | BM25+元数据+权限 | 召回正确、结果二次校验 |
| 7 | **W8 MCP/Adapter** | MCP 工具暴露，走服务层 | 真实 adapter 连通 |
| 8 | **W9 错误码/审计** | 统一错误 + 审计 | 可追踪 |
| 9 | **W10 e2e** | 跨会话闭环 | Remember→Persist→Recall→重启→Recall 成功；私有隔离/项目授权/跨owner拒绝 |

**依赖链**：W5 → W6 → W1 → W3 → W2 → W4 → W8 → W9 → W10。

## 6. 关键异常与恢复场景

| 失败位置 | 处理 | 恢复 |
|---|---|---|
| Reserve 失败 | 不写文件 | — |
| Write 失败 | abort 或保留可恢复 Reservation | Cleanup 回收 |
| 写完 Hash 不符 | 不 Commit，隔离 + 安排 Cleanup | reconcile |
| Commit 失败 | abortOrphanGen 清理 | Cleanup |
| 进程中断 | 重启 Scanner 发现遗留文件/任务 | 对账 |
| Takeover 后旧 Writer 迟到 | 旧 Writer 只能操作旧 gen | gen 路径隔离 |
| 跨会话重启 | 已提交的记录保持可召回 | — |

## 7. E2E 验收标准

1. Agent A Remember 一条记忆 → Persist 物理写盘 + DB 登记 → Recall 命中。
2. 重启（重开 Provider+BlobStore）→ Recall 仍成功。
3. 两个不同 Agent 跨会话：A 写的私有记忆 B 不可见；项目共享记忆在成员内可见。
4. 跨 owner 越权访问 → 拒绝。
5. MCP 真实连接：adapter 调 remember/recall 返回正确结果，且 MCP 无法绕过服务层触达 BlobStore。

## 8. 与 M2-M4 的兼容性分析

| 下游 | M1-C 预留 | 兼容措施 |
|---|---|---|
| M2 生命周期 | Scope/Node 双维状态机 + `version_state`/`content_state` 已定型 | `putWithRevision`/CAS 已支持 supersede；Minimize/Revive 已接 Reservation |
| M3 后台 | `ErrorCodes` 已含 WRITE_PAUSED/RAW_QUOTA；`OutboxEntry`（digest/index/gc）已定义 | M1-C 的 outbox 写入复用现有 `insertOutbox`；背压错误码已在 registry |
| M4 向量/洛书 | `graphTraverse`/`vectorSearch` 留 stub（spi） | M1-C 不实现，保留 `UNIMPLEMENTED` 契约；洛书与 `scope`/`visibility` 在 types 已对齐 |

**结论**：M1-C 的新增模块（identity/service/mcp/persist）全部在既有类型与接口之上构建，不破坏 M2–M4 的数据模型；`StorageTx.persist` 是唯一需新增的接口签名。

## 9. 下一步（不越界）

- 等 R4 独立架构复核最终签署 + R4 正式合并。
- 设计审核通过后，按 W5→W6→W1→W3→W2→W4→W8→W9→W10 进入实现。
- 每工作包独立提交，测试与实现绑定同一 SHA。