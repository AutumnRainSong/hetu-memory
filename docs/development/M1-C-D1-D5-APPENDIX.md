# HeTu · M1-C 设计冻结附录（v3.2.1 · D1-D5 + P1-A..P1-F）

> 补充正文 `M1-C-IMPLEMENTATION-PLAN.md`（v3.2.1）逐项结论，供主审逐条核对。
> 基线：正文 v3.2.1（提交将记录 SHA）。

## P1-A 补偿协议（abortReservationExact）
- 现状缺陷：`abortOrphanGen` 传空 token、忽略返回、无脑 INSERT pending（`sqlite-provider.ts:122-142`）；`abortReservation` 缺 reserveAt（`reservation.ts:259-285`）。
- 新增 `abortReservationExact(owner/ref/kind/gen/reserveToken/reserveAt)`：精确 CAS，`WRITING→DELETING + 清 token/at + pending task` 原子，`changes===1` 才成功。
- 五类失败全覆盖：write 失败 / readVerified 失败 / T2 业务失败(TxAbort) / T2 DB throw / COMMIT 异常（重查实际状态：已 ACTIVE 不删、when WRITING 补 abort、when 被接管只登记孤儿）。
- 幂等 + CAS 失败由维护 Worker 兜底。

## P1-B PersistPort 原子接口
- 否定 `persistBlob()→BlobHandle→put()` 拆分。
- `PersistPort.persistMemory(input, principal, cas?)` 单原子入口：Blob 写 + Reservation + readVerified + finalTx(Node/Edge/Outbox/BlobRef) 一体。
- `MemoryService.remember` 负责 token→VerifiedPrincipal→persistMemory；Agent/MCP 只持 MemoryService。
- gen/token/reserveAt 不外泄；StorageTx/BlobStore/raw DB/provider 不可见。

## P1-C 文件分类清理
- `.tmp-*`（mtime 超时 TMP_MAX_AGE）、`.del-*`（原 seq/token 精确 tombstone 删除）、`.gN`（按 gen）、canonical gen0（对象 gen0 或活跃 gen0 引用才保留）、symlink/unknown/EACCES/EIO → fail-closed 告警不删。
- ACTIVE hash 不一致 → freeze/quarantine + 告警 + 维护，不删、不白名单。
- 多轮 reconcile 收敛测试（每类出现→收敛）。

## P1-D ACTIVE 冻结/复活安全
- **移除 registerBlobRef 的 DELETED→ACTIVE 复活**（`blob-lifecycle.ts:65-75`）——主区恢复必须走 persistMemory（Reserve→write→verify→Commit→register）。
- quarantine 对 reserveGeneration / registerBlobRef / 复用 finalTx 全生效。
- purge/claimForDeletion 擦除冻结对象时清 quarantine_reason。
- unfreezeActiveObject：完整 CAS + readVerified 前置；失败保冻结。
- 状态图 + 并发测试。

## P1-E BM25 可执行 SQL
- `ln()` 实测 node:sqlite 可用；SQL 侧用 ln，移植性回退服务端 Math.log。
- qterms/qprojects 用 CTE 展开（不假设数组参数）。
- 六阶段可见 SQL：visible_docs（分层/visibility/sensitivity/scope 逐个展开）→ doc_lengths → corpus_stats → query_tf → doc_freq → 打分。
- N/df/avgdl 基于完整可见语料；非命中文档计入 N/avgdl。
- visible_docs 与 `isVisible()` 逐行 diff 测试。

## P1-F VerifiedPrincipal 与 jti
- `VerifiedPrincipal = {authContext, jti, exp, issuer, audience, kid?, algorithm}`。
- verify 构造（alg 白名单 + iss/aud/exp/iat/nbf/kid + 服务端策略 cap/maxSens/canReadGlobal）。
- MemoryService 接收；T1/T2 沿用 principal；T2 `reverifyPrincipal(jti)` 实时查 `token_revocation`/`agent_state`。
- 三表（agent_state/agent_membership/token_revocation）D1 前迁移。

## canonical content + Migration
- `canonicalizeContent(input)` 单一函数：strict UTF-8 + 去 BOM + NFC → 唯一不可变 Buffer；contentHash 与 write 用同一 canon。
- 迁移：007 身份/撤销表；008 search_terms；Down 限制（007 权威数据 preflight 拒绝；008 语料可重建允许 drop）。

## 交付清单（对照任务 §四）
1. P1-A..F 规格 ✅
2. 事务/补偿时序 ✅（§1/§2）
3. ACTIVE 冻结状态图 ✅（§4.5）
4. 文件分类清理状态机 ✅（§3）
5. 完整可执行 SQL ✅（§5）
6. VerifiedPrincipal 调用链 ✅（§6）
7. Migration + canonical ✅（§7）
8. 故障注入/测试矩阵 ✅（§1.5/§3.3/§4.6/§5.4）
9. 现有/新增对照表 ✅（§8）
10. 逐项关闭证据 ✅（§11）

## P2/P3 backlog（不升级）
- P2：中文分词降级；撤销表 TTL（仅删已过期）；索引后台批处理。
- P3：密钥宽限配置化。

## 工作包依赖
W5 → W6 → W1 → W3 → W2 → W4 → W8 → W9 → W10。