# HeTu · M1-C 设计 v3 — D1-D5 补充说明（附录）
> 与 `M1-C-IMPLEMENTATION-PLAN.md`（主体 v2 + P1 修订）配套，本文独立承载主审本轮 D1–D5 的逐项修订结论。

## D1 · 最终事务与 Provider 调用关系（拆内层事务）
- 已并入主文档 §1（D1 拆分 + `_persistCore`）。
- 关键：`putWithRevision` 的 `withTx` 掉 → 拆出 **`_persistCore`（事务内同步核心）**；对外公开 `StorageTx.persist` 负责校验 + `reserve`(T1) + 写/校验(事务外) + `commitReservation + _persistCore`(T2 单一最终事务)。
- `registerBlobRef` 归属 `_persistCore`（= T2）。事务时序见主文档 §7。

## D2 · WRITING 超时接管与崩溃恢复
- 已并入主文档 §2 状态机 + 现有/新增能力表。
- 现有：`takeoverReservation` 存在无生产调用；`reconcileBlobs` 只跑 cleanup 不扫 WRITING。
- M1-C 新增：`reconcileBlobsReservations()`（发现过期 WRITING → takeover），幂等（`changes===1` 防重复推进）。

## D3 · ACTIVE 复用的真实世代定位
- 已并入主文档 §6（D3）。关键：复用定位用 DB 实际 `realGen`（非 0），校验 kind/hash/文件 + `readVerified`；不一致 → 隔离/新 gen 重建，fail-closed 不覆盖。

## D4 · BM25 可见语料统计隔离
- 已并入主文档 §3.7b。N/df/avgdl 均基于 `V(auth)`（每查询可见文档集）；评分隔离 + 跨 owner/agent/project 测试。

## D5 · Token 撤销与密钥生命周期
- 已并入主文档 §4（D5 表）。最小：exp + jti 撤销 + agent 禁用即时拒；密钥 kid 环预留。多实例共享 DB 撤销表。

## 存在其他一致性问题？（一次性列出）
当前设计审阅未发现额外 P0/P1 级数据丢失/越权/事务不一致问题。以下为 P2/P3（登记 Backlog，不阻断本设计）：
- P2：BM25 中文分词（单字/二元组为降级方案）—— M1-C 可接受，M4 前改进。
- P2：撤销表无 TTL 清理（只增）—— 完整初版加时间戳/TTL。
- P3：密钥环宽限期长度配置化。

## 故障场景→测试矩阵（主文档 §7 + 此处归纳）
见主文档「附加故障场景→测试矩阵」。

## 工作包依赖
主文档 §7 顺序不变：W5 → W6 → W1 → W3 → W2 → W4 → W8 → W9 → W10。