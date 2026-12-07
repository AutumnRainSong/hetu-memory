# HeTu · M1-C 设计冻结附录（v3.2 · D1-D5 + P1 修订）

> 补充正文 `M1-C-IMPLEMENTATION-PLAN.md`（v3.2）中逐项结论，供主审逐条核对。
> 基线：正文 v3.2（提交将记录 SHA）。

## D1 / P1-01 最终事务两条路径 + 失败回滚
- 新 Reservation：T1 reserve → 事务外 write+readVerified → T2 `commitReservation + _persistCore`（同一最终事务）。
- ACTIVE 复用：**不调 commitReservation**；T2 重读对象做 CAS（`state='ACTIVE' AND gen=expectedGen AND kind/content_hash 一致 AND quarantine IS NULL`）→ `_persistCore`。
- `reverifyAuth` 在 T2 开始后、状态变更前**重读 DB**：`agent_state`（禁用/owner）、`agent_membership`（项目成员）、服务端规则（cap/sens）、`token_revocation`（jti），不复用 T1 快照。
- `_persistCore` 非成功抛 `TxAbort`；withTx ROLLBACK；**T2 回滚后 catch 内即时 `abortOrphanGen`（T1 WRITING 补偿 + unlink 孤儿文件）**再映射 `TxResult`。
- 注入测试 8 项（含「ACTIVE reused 不调 commit」「T1→T2 冻结/项目撤销/agent 禁用/jti 撤销」「无部分 Node/Edge/Outbox/BlobRef」「T2 回滚后无 WRITING 租约占用/无孤儿文件」）。

## D1 数据源（§5.1 补充，防 cross-ref 悬空）
- `agent_state(agent_id PK, owner_id, disabled, created_at)`
- `agent_membership(agent_id, project_id, PK(agent_id,project_id))`
- `token_revocation(jti PK, revoked_at, exp)`
以上在 **D1 前新迁移**落库，供 reverifyAuth 与 token verify 共用。

## D2 / P1-02 延迟 Writer + gen0 孤儿 + 调度
- gen0 合法保留条件不再仅「hash 相等」：需「对象 ACTIVE 且 gen=0」或「存在活跃 gen0 引用」；否则同 hash 迟到 gen0 也清理。
- `ReconcileFile` 增 `fileHash`；安全枚举分级 `.gN`/canonical-`.tmp`/`.del`/symlink/不可读。
- 调度：启动一次性 + 周期 `RECONCILE_INTERVAL_SECONDS`；`MaintenanceApi.reconcileBlobsReservations()` = 过期 WRITING takeover + 物理枚举 orphan 登记 + runCleanup。
- 测试 7 项（delayed-after-cleanup / done 后再现 / 半写 / gen0 合法勿删 / gen0 无引用同 hash 清 / gen1 不受影响 / 多轮收敛）。

## D3 / P1-03 ACTIVE quarantine 闭环（六条，补齐寄存器复活 + claim/cleanup 两条边）
- `freezeActiveObject`（ACTIVE CAS：owner/ref/kind/gen/hash/state='ACTIVE'/quarantine NULL）。
- 调用链六条：
  1. reserveGeneration ACTIVE 分支查 quarantine 拒 reused；
  2. 复用 finalTx 再查；
  3. registerBlobRef 主路径拒冻结态，**且复活分支显式清 `quarantine_reason=NULL`**（防「DELETED+陈旧 quarantine 复活」跑出 ACTIVE+陈旧 quarantine）；
  4. `claimForDeletion`/`runCleanup` 允许擦除冻结对象，但推进时**清空 quarantine_reason**（对象离开 ACTIVE 生命周期，陈旧 reason 失效）；
  5. commit/takeover 不清 ACTIVE 冻结；
  6. 解冻走 `unfreezeActiveObject`（readVerified 后按 expected gen/hash/reason CAS）。
- 并发测试：冻结 × 复用×registerBlobRef×claimForDeletion×Node 写入均不得绕过。

## D4 / P1-04 BM25 完整
- `search_terms` DDL `(term, revision_id)` 主键唯一 + revision 索引 + FK cascade。
- 分词/tf/IDF 公式、k1=1.2、b=0.75；N/df/avgdl 基于完整可见语料。
- 6-CTE 计算 SQL；敏感级数值映射 + 无 overlay 默认 normal；**6-CTE 无 JS 兜底 → 可见 SQL 谓词必须与 `isVisible` 逐分支等价，测试用可见集合逐行 diff 校验**。
- 索引行入 Persist 最终事务（或 index-ready 门控），保证 Remember 成功 ⇒ Recall 立即可见。
- 测试 8 项（含「非命中文档计入 N/avgdl」「索引更新失败不出现已发布不可 Recall」）。
- 快照：6-CTE 单条 SELECT 天然一致；若拆多语句必须显式 BEGIN（只读）。

## D5 最终 Token 约束（收紧）
- M1-C 最小只允许：**A 固定 HS256 拒绝其他 alg**（多 HS256 key 时 kid 只映射 HS256），或 **B kid→固定算法→密钥类型严格映射且验证时 header alg 必须等于 kid 声明的算法**（二选一）。
- 保留 iss/aud/exp/iat/nbf/kid/jti 撤销/agent 禁用即时拒/每次 verify/多实例共享。
- 撤销清理：仅删「exp 已过 + 撤销写入早于 exp」的记录；未过期 jti 永不删。

## P1-05 / P1-06 边界与派生（恢复）
见正文 §5/§6：Agent/MCP 只持 MemoryService；受信任 Service 才持窄化 PersistPort；不暴露 StorageTx/BlobStore/raw/provider。Blob 身份全部内部派生，外部不传 blobRef/ownerKey/contentHash/路径/handle。

## 其他 P2/P3 backlog（不阻断，不升级）
- P2：中文分词降级（单字/二元组）；撤销表无 TTL（仅删已过期）。
- P3：密钥宽限配置化；索引后台批处理（不破坏首版一致性）。

## 故障→测试矩阵汇总
见正文 §1.5 / §2.5 / §3.4 / §4.8。

## 工作包依赖
W5 → W6 → W1 → W3 → W2 → W4 → W8 → W9 → W10（正文 §10）。