# HeTu · M1-C 设计冻结附录（v3.2.2）

> 补充正文 `M1-C-IMPLEMENTATION-PLAN.md`（v3.2.2）。本附录仅补充细节（时序图/状态图/自检矩阵/映射表），不与主文档冲突。

---

## A. 历史结论保留清单（任务 3.1 三方对照已达）
| 原有设计 | v3.2b 结论 | v3.2.1 状态 | v3.2.2 保留/修订位置 |
|---|---|---|---|
| P1-01 两路径 | TxAbort + 两事务 | 补 T2 补偿 | 正文 §1（保留+补 sequence） |
| P1-02 延迟 Writer | 收敛时序 | gen0 保留判定 | 正文 §2（保留+调度） |
| P1-03 quarantine | freeze 闭环 | 六调用链 | 正文 §3（保留+主/archive 拆分） |
| P1-04 BM25 | 6-CTE | 全语料统计 | 正文 §4（保留+生命周期+SQL 修复） |
| P1-05 边界 | MemoryService/PersistPort | 恢复 | 正文 §5（保留+完整 TS+runtime 阻断） |
| P1-06 身份 | 内部派生 | 恢复 | 正文 §6（保留+VerifiedPrincipal） |
| D1-D5 | 事务/takeover/quarantine/quarantine/token | — | 正文按 §1-§8 映射 |
| P1-A 补偿 | v3.2.1 新增 | abortReservationExact | 正文 §2（保留+五失败+COMMIT 未知） |
| P1-B 原子接口 | v3.2.1 新增 | persistMemory | 正文 §5（补全 TS 类型） |
| P1-C 文件清理 | v3.2.1 新增 | 分类清理 | 正文 §7（补 tombstone 持久化 + tmp 保守） |
| P1-D 复活安全 | v3.2.1 新增 | 移除复活 | 正文 §3（补 archive 独立协议 + revive 对齐） |
| P1-E SQL 执行 | v3.2.1 新增 | 6-CTE | 正文 §4（补空数组/ln/等价） |
| P1-F Principal | v3.2.1 新增 | VerifiedPrincipal | 正文 §6（补 T2 全字段重验 + 三表 DDL） |

## B. P1-01 两条路径时序图
```
【路径 A 新 Reservation】
T1: withTx reserveGeneration ─▶ (gen,token,reserveAt) WRITING[DB committed]
          │
事务外: canon=canonicalizeContent; BlobStore.write(genRefFor(ref,gen), canon) ─▶ 物理文件
        BlobStore.readVerified(genRefFor(ref,gen), contentHash) ─▶ 校验
          │
T2: withTx { reverifyPrincipal        ─ 失败抛 TxAbort
             commitReservation        ─ 失败抛 TxAbort
             _persistCore(node,edge,outbox,BlobRef,search_terms) ─ 失败抛 TxAbort }
          │
T2 提交 ─▶ ACTIVE + node + blob_refs + search_terms 原子可见
T2 catch(TxAbort) ─▶ compensate: abortReservationExact + unlink(gen) ─▶ 无残留

【路径 B ACTIVE 复用】
T1: withTx reserveGeneration ─▶ reused (get expectedGen=realGen)
事务外: (不写、不 advance)
T2: withTx { reverifyPrincipal; 读对象 CAS(state=ACTIVE,gen=expectedGen,kind=main,hash,quarantine NULL);
             readVerified(genRefFor(ref,expectedGen)); _persistCore(...) ─ 失败抛 TxAbort }
          └ ▶ 只登记引用，无 commitReservation
```

## C. WRITING → takeover → 延迟文件恢复状态图
```
WRITING(gen, token, at) ──超时──▶ [takeoverReservation 精确 CAS]
        ├─ 旧 gen ─▶ DELETING ─▶ cleanup(unlink genRefFor(gen)) ─▶ DELETED
        └─ 新 gen+1 ─▶ WRITING(新 token/at) ─▶ (新 Writer commit) ─▶ ACTIVE

旧 Writer 迟到写旧 gen 文件 ─▶ (commit 拒绝, token 失效) ─▶ 物理 gen 文件残留
        ─▶ 周期对账枚举 ─▶ 判定(gen0 合法保留? ACTIVE gen0 或活跃 gen0 引用)
                ├ 合法 ─▶ 跳过
                └ 非法 ─▶ registerOrphanTask ─▶ cleanup ─▶ 文件删除 ─▶ 收敛(幂等)
```

## D. ACTIVE quarantine 状态机
```
正常 ACTIVE ──复用校验失败(文件缺/hash不符/kind不符)──▶ FROZEN(quarantine_reason, freezeActiveObject CAS)
   ▲                                                       │
   │ frontier/复用/persist/registerBlobRef 均拒；commit/takeover 不清                │
   │                                                       ▼
   │                                     维护恢复: 恢复物理内容 → readVerified(预期hash)
   │                                       → unfreezeActiveObject(expected gen/hash/reason CAS)
   │                                                     │ 校验失败/CAS 失败 → 保持 FROZEN
   └─────────────────────────────────────────────────────┘
   purge/claimForDeletion ─▶ 擦除 FROZEN(清 quarantine_reason) ─▶ DELETING ─▶ DELETED
```

## E. 文件分类清理状态机
```
枚举条目 ─ property(classify)
  ├ .tmp-*  ─ PID 存活? ─ 是/未知 ─▶ 保留告警
  │                      └ 否 且 age>TMP_MAX_AGE ─▶ 删
  ├ .del-*  ─ 反解析 seq/token(来自 blob_cleanup_tasks) ─ 匹配 ─▶ 精确删；不匹配 ─▶ 告警
  ├ .gN     ─ 对象当前 gen==N?或活跃 ref gen==N ─ 是 ─▶ 保留；否 ─▶ orphan task
  ├ canonical gen0 ─ 对象 ACTIVE gen0 或活跃 gen0 引用 ─ 是 ─▶ 保留；否(即便 hash 等) ─▶ orphan
  └ symlink/reparse/unknown/EACCES/EIO ─▶ fail-closed 告警，不删
```

## F. 综合自检矩阵（逐项：涉及章节/预期/测试/失败结果）
### 7.1 事务与补偿
| 场景 | 章节 | 预期 | 测试 |
|---|---|---|---|
| Reserve 成功 write 失败 | §2.2 | WRITING 转 DELETING+task | abort 精确 |
| 写成功 hash 失败 | §2.2 | unlink + DELETING+task | readVerified 失败 |
| T2 权限撤销 | §1.4/§6.3 | TxAbort 回滚 | rewery 失败 |
| T2 CAS 失败 | §1.2 | 回滚无残留 | CAS 冲突 |
| 最终事务提交异常 | §2.3 | 重读再补偿 | 注入 throw |
| COMMIT 未知 | §2.3 | 已 ACTIVE 不删 / WRITING 补 abort / 被接管 only 旧 gen | 重读分支 |
| 补偿中 DB 异常 | §2.4 | 维护 Worker 兜底 | 注入 |
| 补偿中 unlink 失败 | §2.4 | task 保留重试 | 注入 EIO |
| 多 Worker 同时恢复 | §7.5 | 恰一成功 | 双连接 |

### 7.2 Reservation 世代
| 场景 | 预期 | 测试 |
|---|---|---|
| 两 Writer 同 Blob | 恰一 WRITING，另一 IN_PROGRESS | 双连接 |
| 旧 Writer 超时 | 可 takeover | 过期注入 |
| 新 Writer takeover | 旧 gen DELETING+新 gen WRITING | 精确 CAS |
| 旧 Writer 迟到写 | commit 拒绝；物理旧 gen 由对账清 | delayed |
| 旧 Writer 试 Commit | token 失效拒绝 | token 错 |
| Cleanup done 后迟到文件再现 | 对账发现并清 | 再出现 |
| 同 hash 不同 gen | 旧 gen 仍清（不因 hash 保留） | gen0 判定 |
| 旧 gen 仍合法引用 | 保留不上删 | 活跃 ref |
| ACTIVE quarantine 与新写竞争 | freeze 拒绝复用 | 并发 |

### 7.3 Blob 生命周期
主区首建/ACTIVE 复用/DELETED 恢复/Archive 首建/Archive 共享/Minimize CAS 失败/Archive Purge/ACTIVE 丢失/ACTIVE hash 不符/symlink/Cleanup tombstone 崩溃 —— 见 §3.1-§3.4 逐一对应，测试覆盖。

### 7.4 权限与安全
T1 后 agent 禁用/项目撤销/token 撤销/token 到期/能力策略变/maxSens 降低/跨 owner/非授权改他人 persona/未授权 shared_list/未授权 global —— §6.3 `reverifyPrincipal` 全字段重验 + 测试。

### 7.5 搜索与索引
新 Remember 立即 Recall/非命中文档计入 N·avgdl/权限不足不影响统计/敏感级变化/Minimize 后 Revive 后 Purge 后索引/空查询词/空 projectIds/无可见语料/ln 不可用回退/SQL vs isVisible 差异 —— §4 对应。

### 7.6 内容与迁移
非法 UTF-8/BOM/NFC/同规范化同 hash/迁移中断/迁移重复/权威表 Down 拒绝/search_terms 重建/新旧库兼容 —— §8 对应。

### 7.7 并发 Worker
多 Worker 恢复/多 Worker 对账/多 Writer persist —— §2.4/§7.5 双连接 + 恰一成功断言。

## G. 现有能力 / 新增能力边界（完整）
| 能力 | 现有（代码行） | v3.2.2 新增 |
|---|---|---|
| 精确补偿 | ❌ abortReservation 缺 reserveAt；abortOrphanGen 空 token | abortReservationExact |
| 原子首写 | ❌ put 只登记 | persistMemory |
| 冻结 ACTIVE | ❌ 仅 WRITING quarantine | freezeActiveObject / unfreezeActiveObject |
| 主区复活安全 | 泛化复活 | 移除复活 + archiveReserve 分拆 |
| tombstone 持久化 | 006 已持久化 seq+claim_token（无新迁移） | 崩溃恢复从 DB 取 token |
| BM25 | ❌ LIKE+1.0 | search_terms + 6-CTE + ln/JS 回退 |
| Token 身份 | ❌ 无 | VerifiedPrincipal + 三表 |
| 内容规范 | ❌ 无规范化 | canonicalizeContent 单点 |

## H. 技术异议与替代方案（正文 §14 的完整格式）
1-3 见正文 §14。

（v3.2.2 不含生产代码；仅文档修订。）