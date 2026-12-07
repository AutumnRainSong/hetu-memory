# HeTu · M1-C 设计准备（Remember → Persist → Recall 业务闭环）

> 状态：**设计准备**（R4 执行计划 §七允许写设计文档，**禁启动 M1-C 业务代码**）。
> 依据：`docs/R4-EXECUTION-PLAN.md`（阶段边界）· `docs/development/第一版研发计划.md`（M1-C 里程碑）。
> 本文件是 M1-C 唯一设计准备文档，随设计推进在此增量更新，不另建冲突副本。

---

## 0. 定位与边界

M1-C = **Remember → Persist → Recall 端到端业务闭环 + 权限执行链**。目标是「一条真实记忆从进入系统、写入磁盘、登记引用、可被召回」的完整闭环。**不含** supersede 链 / 生命周期操作 / 向量检索（那些属 M2/后续）。

R4 已冻结的底层可复用：
- Storage SPI（`get`/`put`/`query`，`graphTraverse`/`vectorSearch` stub 抛 UNIMPLEMENTED）。
- Migration 006 + Reservation 原语 + BlobStore no-replace + Cleanup/Scanner/Down 预检。
- 互斥的 `service` / `maintenance` façade。

## 1. 接口责任说明（Reservation 生产写入边界，本轮固化）

| 方法/层 | 职责 | 物理写 | reserveGeneration |
|---|---|---|---|
| `BlobStore.write/writeAtomic` | no-replace 物理发布 | ✅ | ❌ |
| `putWithRevision()` | 纯引用登记（CAS + node/edge/outbox + registerBlobRef） | ❌ | ❌ |
| `revive()` | 归档→主区恢复 | ✅ | ✅（已接入） |
| `minimize()` | 主区→归档 | ✅ archive | ❌（archive 暂未走 gen） |
| **M1-C `persist()`（待建，受信任面）** | 首次 Blob 写入 | ✅ | ✅（Reserve→Write→Verify→Commit） |

**结论**：
1. 首次 Blob 物理写入当前**无生产入口**，M1-C 需新建 `persist`（受信任 StorageTx 面）。
2. Reserve→Write(gen)→Verify(Hash)→Commit → RegisterRef 必须在**服务层受信任方法**内完成；gen 推进唯一入口 `reserveGeneration`（DB 事务内），不向 Agent/MCP 暴露。
3. `BlobStore` 只写文件不推进 DB 状态；业务经 `StorageTx` 受信任面调用，外部不直接持有 BlobStore/StorageTx。
4. 失败补偿统一 `abortOrphanGen`（unlink gen 路径 + pending Cleanup），与 Cleanup 一致。

## 2. 工作包拆解（依赖顺序）

| # | 工作包 | 目标 | 输入 | 输出 | 验收 | 依赖 |
|---|---|---|---|---|---|---|
| W1 | `persist` 受信任写入方法 | 首次 Blob Reserve→Write(gen)→Verify→Commit→RegisterRef | content/hash/owner/scope | StorageTx.persist | gen 单调、共享 ref 不误删、失败补偿 | Reservation + BlobStore + registerBlobRef |
| W2 | Remember 语义（ADD-only 闸门） | 新增记忆的写入语义 | 书面拆解 | remember 服务层 | 闸门/去重/冲突 | W1 + Scope/权限 |
| W3 | Persist 边界 | 真实 Blob 与 DB 持久化边界 | 拆解 | persist 服务层 | 重启持久、崩溃可 reconcile | W1 |
| W4 | Recall（BM25+元数据过滤） | 召回 | 文本/元数据 | recall 服务层 | 权限前置、BM25 正确性 | 权限链 |
| W5 | Token 解析与会话绑定 | 认证→AuthContext | token | auth 中间件 | 越权拒绝 | Identity/Token |
| W6 | Owner/Agent/Project/Scope 权限执行 | 权限链 | AuthContext | scope 校验 | 跨 owner/agent/project 越权拒绝 | Scope 模型 |
| W7 | Storage SPI 与服务层边界 | 隔离 | spi | 服务层 façade | 运行时互斥 | D 线成果 |
| W8 | MCP Server + 真实 Adapter | 工具暴露 | 工具定义 | adapter | 真实 adapter 连通 | W2/W4 |
| W9 | 错误码 + 审计 | 统一错误 | 错误枚举 | 审计日志 | 错误分类、审计可追踪 | 全局 |
| W10 | 最小端到端闭环测试 | 闭环 | 全部 | e2e 测试 | Remember→Recall 重启持久 | W1–W9 |

## 3. 实现顺序（建议）

W5（Token/Scope）→ W6（权限）→ W1（persist）→ W3（Persist 边界）→ W2（Remember）→ W4（Recall）→ W7（SPI 边界）→ W8（MCP）→ W9（错误码）→ W10（e2e）。

## 4. 风险（历史 P1 是否影响 M1-C）

| 风险 | 是否影响 M1-C | 说明 |
|---|---|---|
| Linux O_NOFOLLOW / Windows reparse 实测 P1 | 部分 | 上线前需补齐，不影响设计 |
| Down 枚举并发竞态 P1 | 否 | 维护模式，非业务路径 |
| Reservation 未接 put 首次上传 | **是** | 即 W1 任务本体 |

## 5. 下一步

- R4 全部技术出口满足后，进入 M1-C 实际编码，从 W5/W6/W1 开始。
- 每完成一工作包提交一次，测试与实现绑定同一 SHA。