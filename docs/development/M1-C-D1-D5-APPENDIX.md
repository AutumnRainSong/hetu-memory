# HeTu · M1-C 设计冻结附录（v3.1 · D1-D5 + P1 修订）

> 补充正文 `M1-C-IMPLEMENTATION-PLAN.md`（v3.1）中 D1–D5 与四项 P1 的逐项结论，供主审逐条核对。
> 基线：正文 v3.1（提交将记录 SHA）。

## D1 · 最终事务失败回滚
- 已并入正文 §1。关键：`_persistCore` 对非成功抛 `TxAbort`，By withTx 的 catch 触发 ROLLBACK。
- 提交前重跑 owner/agent/project/sensitivity/capability/边端点权限（防 Reserve 后撤销 TOCTOU）。
- **不改 `withTx`**：既避免影响 minimize/purge 既有「返回 {ok:false} 仍提交」语义，也保证其他调用方不受扰。

## D2 · 旧 Writer 延迟写入 + Cleanup 竞态
- 正文 §2 全时序：A 迟到写 gen0 → 物理枚举发现 → orphan task → unlink → done；gen1 与内存完好。
- 保证：旧 Writer 无法提交新代（gen/token 失效）；无法破坏新代（gen0 物理分离）；Cleanup 后迟到文件仍可发现（物理对账）；收敛（幂等 unlink）。
- 测试 `delayed-old-writer-after-cleanup`（非仅 commit 失败）。

## D3 · ACTIVE 损坏修复状态机
- 正文 §3 状态表 + 修复状态机：默认 fail-closed → **freezeActiveObject + 告警** → 人工/维护修复；不自动重建。
- **代码边界（交叉审确认）**：现有 `quarantineReservation` 只匹配 `state='WRITING'`（reservation.ts:294-299），够不到损坏 ACTIVE；`reserveGeneration` ACTIVE 分支不查 quarantine（reservation.ts:98-102）。故 M1-C 必须先：
  (a) 新增 ACTIVE 冻结原语（或扩展 quarantine 允许 ACTIVE）；
  (b) ACTIVE 复用对 quarantine fail-closed（`AND quarantine_reason IS NULL`）。
- 并发竞争：freezeActiveObject 冻结让 reusable/commit/takeover 均拒，防并发误复用损坏文件。

## D4 · BM25 可见集合与快照
- 正文 §4：单快照、V(auth) 含权限+scope、dl=Σtf、未就绪索引不入候选、Minimize/Revive/Purge 同步更新索引；合法 SQL(CTE `visible` JOIN `search_terms`)。
- **NULL 陷阱修正**：`sensitivity<=max` 必须 NULL-safe——`(so.value IS NULL OR so.value<=:max)`，否则无 overlay 节点被误排排除。
- Remember 成功 ⇒ Recall 立即可见（M1-C 同步索引）。

## D5 · Token 最终约束
- 正文 §5：算法白名单、iss/aud/exp/iat/nbf、kid 白环、agent 禁用+jti 撤销**每次调用实时生效**（recall/persist 入口 verify()）；`token_revocation`/`agent_disabled` 表在 **D1 前新迁移**落库；多版本轮换为完整初版。

## 其他（一次列出）
P2/P3 backlog（不阻断）：
- P2：中文分词降级；撤销表无 TTL。
- P3：密钥宽限配置化、索引后台批处理。
无额外 P0/P1 新增数据/越权/一致性问题。

## 故障→测试矩阵摘要
见正文 §8（注入矩阵：finalTx 失败 / CAS / BLOB_BUSY / 权限撤销 / 迟到写入 / ACTIVE 损坏 / BM25 隔离 / 并发索引）。

## 工作包依赖
W5 → W6 → W1 → W3 → W2 → W4 → W8 → W9 → W10（正文 §9）。