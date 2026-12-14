# HeTu · M1-C 设计冻结附录（v3.2.3）

> 补充正文 `M1-C-IMPLEMENTATION-PLAN.md`（v3.2.3）。仅补充时序图/状态机/矩阵/迁移 DDL/代码事实表/技术异议，不冲突。

---

## A. 代码事实核验表（T0-05 完整）
（与正文 §0.1 一致，此处补「对应修订项」列）

| 文件 | 函数 | 当前真实行为 | 对应修订项 | 核验结论 |
|---|---|---|---|---|
| `sqlite-provider.ts:103-118` | `withTx` | 返回 `{ok:false}` 仍 COMMIT | T1 | 确认 |
| `reservation.ts:259-285` | `abortReservation` | 仅 token，缺 reserveAt | T1 | 确认 |
| `sqlite-provider.ts:122-142` | `abortOrphanGen` | 空 token/忽略返回/先 unlink | T1 | 确认 |
| `reservation.ts:95-98` | `reserveGeneration` ACTIVE | 无条件 reused | T3/T4 | 确认 |
| `reservation.ts:294-299` | `quarantineReservation` | 仅 WRITING | T3 | 确认 |
| `blob-lifecycle.ts:65-75` | `registerBlobRef` 复活 | DELETED→ACTIVE 直复活 | T4 | 确认 |
| `blob-store.ts:431-462` | `isolateForDelete/unlinkTombstone` | seq+claimToken | T2 | 确认 |
| `sqlite-provider.ts:542-549` | `revive` ACTIVE 缺文件 | 直写同 gen | T3 | 确认 |
| `auth/context.ts:87-134` | `isVisible` | `project_agents` 非 project 也 true | T7 | 确认 |
| `migrations/006` `blob_cleanup_tasks` | schema | 无 tombstone 列 | T2 | 确认 |

## B. T1 事务/补偿时序
```
persistMemory → T1 reserve(WRITING) → 事务外 write+readVerified → T2 finalTx:
   try { withTx { reverify→ReverifiedPrincipal; commitReservation; _persistCore(node/edge/outbox/blobref/search_terms) } }
   catch (e) → handlePersistFailure(ReservationIdentity, e):
        withTx 重查 { state='ACTIVE'? → 不删；state='WRITING'&gen/token/at 匹配 → abortReservationExact; else → 只旧 gen 孤儿 }
```

## C. tombstone 状态机（T2）
```
not_isolated → isolating → isolated → removed
   ▲             │ (rename canonical→.del-seq-tombstoneToken)
   └─ Worker 崩溃 → lease 过期 → Worker B 读持久化 tombstone_token → 续删
```

## D. ACTIVE freeze 状态机（T3）
```
正常 ACTIVE ─(复用校验失败: 缺文件/hash不符)─▶ FROZEN（独立事务 freezeActiveObject CAS + 告警）
   ▲  复用/registerBlobRef 拒；commit/takeover 不清                                  │
   │                                                      ▼
   │                             维护恢复: 恢复物理内容 → readVerified → unfreezeActiveObject CAS
   │                                                     │ 校验失败/ CAS 失败 → 保持 FROZEN
   └─────────────────────────────────────────────────────┘
   purge/claimForDeletion → 擦除 FROZEN(清 quarantine) → DELETING → DELETED
kind 不符 → 直接 STATE_CONFLICT（不 freeze）
```

## E. 迁移 DDL 总表（007/008/009）
```sql
-- 007 身份/撤销
CREATE TABLE agent_state (
  agent_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL,
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')));
CREATE INDEX idx_agent_state_owner ON agent_state(owner_id);
CREATE TABLE agent_membership (
  agent_id TEXT NOT NULL, project_id TEXT NOT NULL,
  PRIMARY KEY (agent_id, project_id),
  FOREIGN KEY (agent_id) REFERENCES agent_state(agent_id) ON DELETE CASCADE);
CREATE TABLE token_revocation (
  jti TEXT PRIMARY KEY, revoked_at INTEGER NOT NULL, exp INTEGER NOT NULL);
CREATE INDEX idx_token_revocation_exp ON token_revocation(exp);

-- 008 search_terms
CREATE TABLE search_terms (
  term TEXT NOT NULL, revision_id TEXT NOT NULL, tf INTEGER NOT NULL,
  PRIMARY KEY (term, revision_id),
  FOREIGN KEY (revision_id) REFERENCES nodes(revision_id) ON DELETE CASCADE);
CREATE INDEX idx_search_terms_rev ON search_terms(revision_id);

-- 009 tombstone identity
ALTER TABLE blob_cleanup_tasks ADD COLUMN tombstone_token TEXT;
ALTER TABLE blob_cleanup_tasks ADD COLUMN tombstone_state TEXT NOT NULL DEFAULT 'not_isolated'
  CHECK (tombstone_state IN ('not_isolated','isolating','isolated','removed'));
CREATE INDEX idx_cleanup_tombstone ON blob_cleanup_tasks(seq) WHERE tombstone_state IN ('isolating','isolated');
```
Down / Preflight / 兼容见正文 §2.3；007 权威数据 Down 拒绝；008/009 可重建/需 preflight。

## F. 综合自检矩阵（T8）
### T8-01 事务补偿（write 失败/readVerified 失败/TxAbort/DB throw/COMMIT 未知/ACTIVE 已提交/takeover 后迟到/Exact 失败/task 插入失败/unlink 失败/旧 tombstone 遗留）— 正文 §1.2/§2.
### T8-02 生命周期（main 新建/复用/DELETED 恢复/ACTIVE freeze/unfreeze/Revive 新建 gen/Revive 复用/Archive 新建/复用/DELETED 恢复/Minimize 并发/共享/Purge/Cleanup 崩溃）— §3/§4.
### T8-03 权限（token 过期/jti 撤销/agent 禁用/owner 变更/membership 撤销/cap 变化/maxSens 变化/canReadGlobal 变化/shared_list/Edge 两端/Outbox 归属）— §6.
### T8-04 搜索迁移（Remember 立即 Recall/Supersede/Minimize/Revive/Purge/重复 term/空 terms/空 projectIds/scope NULL/SQL-TS 等价/ln 回退/007/008/009 Up/Down/中断）— §7.

## G. Worker 调度（T7-06）
创建（createStorage 装配维护面）→ 启动一次 + 周期 60s `reconcileBlobsReservations`（takeover + 枚举 + cleanup）→ 失败记日志/指标 → 正常关闭停定时器 → 多 Worker 靠 claim 竞争 + takeover CAS + INSERT OR IGNORE 幂等。

## H. 技术异议（T8-05 完整格式，4 项）
1. `.tmp` 仅 mtime → 异议 PID 不可确认 → 替代 PID 存活+TMP_MAX_AGE；已按保守。
2. `project_agents` 仅 project → 异议真实 isVisible 非 project 也 true → 替代忠实复刻；已按。
3. D5 二选一 → 选 HS256 固定；已按。
4. freeze 放 finalTx → 异议随回滚丢冻结 → 替代独立事务；已按。
（每项均含 10 字段，见正文 §9。）

（v3.2.3 不含生产代码；仅文档修订。）