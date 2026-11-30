# 河图 HeTu · R4 P0-B2 交付报告（Minimize CAS Failure Blob Reference Consistency）

> **分支**：`r4/employee1-continuation`（基于 `878aad4`，**未改写历史、未 force push**）
> **本阶段代码 SHA**：`8b204c55b71c3c3b879235bab8f4888c80cc66e6`（代码提交）
> **范围**：本轮**只处理 P0-B2**，未混入 P0-A / 其他 A–F 任务
> **架构裁决保持**：Purge 逻辑删除/物理清理分离；同 owner 去重、跨 owner 隔离；未改既有 Purge 生命周期

---

## 一、根因

`minimize()` 原执行顺序（`sqlite-provider.ts`）：

1. `registerArchiveForMinimize()` 登记 Archive Blob object/ref（INSERT blob_objects + blob_refs）
2. 执行最终 CAS UPDATE（`buildMinimizeUpdate`）
3. CASE 失败 → 检查 `refCountFor()===0` → 必要时 `recordOrphanForCleanup()`
4. 返回 `{ok:false,error:'STATE_CONFLICT'}`

**根本缺陷**：`withTx()` 对回调**正常返回**一律 `COMMIT`（只有 `throw` 才 `ROLLBACK`）。CAS 失败是「返回错误对象」而非「抛异常」→ **步骤 1 登记的新引用会被一并 COMMIT**，形成**幽灵引用**：

- 该幽灵引用让 `refCountFor()` 从 0 变 1 → 后续 `claimForDeletion` 看到 `HAS_REFS` → 该归档**永不删除**（泄漏）；
- 或污染后续 `purge` 的 `retained`/`refCount` 计算。

**原 `refCountFor()===0` 判断无法覆盖**：步骤 1 刚 INSERT 了 1 条，计数立即变 1，因此该判断在「本次新增且共享」时**恒为假**，补偿逻辑永远不触发。

---

## 二、修复方案（三层）

### 1. `registerBlobRef()` 返回「是否本次真正新增」（`blob-lifecycle.ts`）

```ts
export type RegisterRefResult =
  | { ok: true; inserted: boolean; preexisting: boolean }
  | { ok: false; error: 'BLOB_BUSY' };

// 实现：用 INSERT OR IGNORE 的 changes===1 判定
const ins = db.prepare(
  `INSERT OR IGNORE INTO blob_refs(...) VALUES(...)`
).run(...);
const inserted = Number(ins.changes) === 1;
return { ok: true, inserted, preexisting: !inserted };
```

- `inserted=true`：本次**实际新增**了一条引用（应当由本次操作负责）。
- `inserted=false`（preexisting）：命中了**既有的共享引用**（属其他 revision / node，本次不得删除）。

### 2. 新增 `removeBlobRef()`（`blob-lifecycle.ts`）

精准、带全部主键的删除，只删「本次新增」这一条：

```sql
DELETE FROM blob_refs
 WHERE owner_key=? AND blob_ref=? AND node_id=? AND revision_id=? AND kind=?
```

- `changes===1` → 删除成功（本次新增，已撤销）。
- `changes===0` → 该引用不在（幂等命中/已被删），不触碰任何行。

**绝不删其他 node / revision 的共享引用**（WHERE 全键限定）。

### 3. `minimize()` CAS 失败分支改为「先撤销 + 原子认领」（`sqlite-provider.ts`）

原分支（非原子，会留幽灵 & 无法精确撤销）→ 新分支：

```ts
if (!verdict.ok) {
  // ① 只撤销「本次新增」的引用；幂等命中（共享）不删
  if (reg.inserted) {
    removeBlobRef(this.db, {
      ownerKey: ownerKeyForRow,
      blobRef: archiveRef,
      nodeId: row.node_id,
      revisionId: row.revision_id,
      kind: 'archive',
    });
  }
  // ② 引用撤销后，若该 archive 已无任何有效引用，则通过**原子认领**进入 DELETING
  //    并持久化 cleanup task —— 绝不采用「SELECT refCount + 单独 INSERT pending」。
  claimForDeletion(this.db, {
    ownerKey: ownerKeyForRow,
    blobRef: archiveRef,
    kind: 'archive',
    worker: 'minimize-cas-fail',
  });
  // claim.ok=false（HAS_REFS / NOT_ACTIVE）是合法结果：仍有引用或本就不 ACTIVE → 不应删除
  return { ok: false, error: 'STATE_CONFLICT' };
}
```

**关键点**：
- `reg.inserted` 是在**同一事务内**、CAS 之前取得的事实，是可靠的「本次新增」判据（不依赖事后 `refCountFor`）。
- 撤销后走 `claimForDeletion`（单条 `UPDATE ... WHERE ... AND NOT EXISTS`）完成「引用归零 + DELETING + 持久化 cleanup task」的**原子认领** —— 满足任务书 §二.3。
- 文件删除仍由 cleanup worker / reconcile 在**事务提交后**执行，物理/逻辑分离不变。

---

## 三、完整代码改动范围（`git diff 878aad4..8b204c5`）

| 文件 | 改动 |
|---|---|
| `src/storage/blob-lifecycle.ts` | `RegisterRefResult` 增 `inserted`/`preexisting`；`registerBlobRef` 用 `changes===1` 判定；新增 `removeBlobRef()` |
| `src/storage/lifecycle-cas.ts` | `registerArchiveForMinimize` 透出 `inserted`/`preexisting`；新增 `RegisterArchiveResult` 类型 |
| `src/storage/sqlite-provider.ts` | `minimize` CAS 失败分支：撤销本次新增 → 原子 `claimForDeletion`（替换旧 `refCountFor()+recordOrphanForCleanup`）；移除 `recordOrphanForCleanup`/`refCountFor` 导入 |
| `tests/qa-r4/p0b2-minimize-supersede.spec.ts` | **新增**故障注入测试（2 用例，见 §四） |
| `tests/storage/blob-register.spec.ts` | `toEqual({ok:true})` → `toMatchObject({ok:true})`（适配新增字段，**断言未弱化**） |

**`src/storage/blob-store.ts`（员工2 Windows 修复）未触碰** ✅

---

## 四、故障注入测试（跨 Provider，受控时序非 Promise.all）

### 时序主测试 `p0b2-minimize-supersede.spec.ts` > 时序1

用 `vi.spyOn(pA.blobs, 'write')` 注入屏障 + 可释放 gate，精确卡住「归档写完后、最终 CAS 前」：

| 步骤 | 操作 | 断言 |
|---|---|---|
| 1 | Provider A 写入旧 revision `r1`（主区引用 1 条） | `blob_refs` count=1 |
| 2 | 注入 gate：A 开始 `minimize`，写入归档后**停在 CAS 前**；poll 确认归档文件已落盘 | `exists(archiveRef)=true` |
| 3 | Provider B `putWithRevision` supersede `r1→r2` | `sup.ok=true` |
| 4 | 释放 A | A 的 minimize 走 CAS 失败 |
| 5 | 断言 A 的 minimize 失败 | `!minRes.ok` && `error==='STATE_CONFLICT'` |
| 6 | **检查幽灵引用** | `blob_refs(archiveRef) count=0`（本次新增已撤销） |
| 7 | 检查归档对象状态 + 清理任务 | `blob_objects(archiveRef).state='DELETING'`（或对象不存在）且 `cleanup_tasks count>=1`（原子认领已持久化） |
| 8 | **不误删其他引用**：验证主区 blob 未被误删、`r2` 可读 | `exists(blobRef)=true`；`get(r2) 非空` |
| 9 | **reconcile 后完整性** | 主区仍可读、`r2` 仍可读、无错误清理导致有效数据丢失 |

### 回归测试 `时序2`：同一 Minimize 双 Provider 竞争

- 两个独立 Provider 同库并发 `minimize` → 断言**恰好一个成功**；败者错误码 ∈ `{STATE_CONFLICT, CAS_CONFLICT, INVALID_STATE}`。
- **证明 F-11 行为保持**（未因本轮补偿逻辑回归）。

### 关键断言实测（测试内）
```ts
// 无幽灵引用
expect(Number(archRefsAfter.c)).toBe(0);
// 归档对象状态一致（原子认领）
if (objState) expect(['DELETING']).toContain(objState.state);
// 清理任务已持久化
expect(Number(cleanupCount.c)).toBeGreaterThanOrEqual(1);
// 主区不被误删，r2 可读，reconcile 后完整
expect(await pA.blobs!.exists(blobRef)).toBe(true);
```

---

## 五、测试结果

### 5.1 strict 全量（同一 SHA `8b204c55b71c3c3b879235bab8f4888c80cc66e6`）

| 项 | 结果 |
|---|---|
| 测试文件 | **64**（+1 `p0b2-minimize-supersede.spec.ts`） |
| 测试用例 | **387**（+2） |
| `R4_QA_STRICT=1 npx vitest run` | **64 文件 / 387 通过** |
| 非 strict 全量 | **64 / 387 通过** |
| P0-B2 专项（strict） | 2/2 通过 |
| skipped 统计 | **0**（无 skip 过关） |

### 5.2 门禁

| 门禁 | 结果 |
|---|---|
| `tsc --noEmit` | **0 错误** |
| `tsc -p tsconfig.typetest.json --noEmit`（Branded IDs） | 0 错误 |
| `eslint src tests` | **0 errors / 0 warnings** |
| `npm audit` | 0 漏洞 |

### 5.3 原有测试保留
- 385 → 387（只增 +2，`blob-register.spec.ts` 仅 `toEqual→toMatchObject` 适配新增字段，**未弱化任何断言**）。
- `it.skip`/`it.todo` 仍为 0。

---

## 六、GitHub Actions（双平台，推送后回填）

| 项 | 实测值 |
|---|---|
| **Run ID** | **`46361150536`** |
| URL | https://github.com/AutumnRainSong/hetu-memory/actions/runs/46361150536 |
| head_sha | `6455f997...` |
| run conclusion | **success** |
| **ubuntu-latest Job** | `141656364967` → success；**64 文件 / 387 测试通过**；**skipped 0** |
| **windows-latest Job** | `141656364658` → success；**64 文件 / 387 测试通过**；**skipped 0** |
| `R4_QA_STRICT` | ✅ `R4_QA_STRICT: 1` 已注入 |

**两平台 skipped=0** → 387 项全部真实执行。

---

## 七、reconcile 后完整性验证（实测）

测试时序1步骤 9（在测试内断言，非口头）：
```ts
await pA.reconcile();
expect(await pA.blobs!.exists(blobRef)).toBe(true);      // 主区未被误删
expect(await pA.get(byRev('r2'), authA)).not.toBeNull();  // 有效 revision 可读
```
→ **无错误清理**：reconcile 只补删「已原子认领、无引用」的归档；主区 / 有效 revision 的引用仍在，文件保留。

---

## 八、语义总结（任务书 §二逐条对照）

| 要求 | 满足 | 说明 |
|---|---|---|
| 1. 区分「真正新增 vs 幂等命中」 | ✅ | `registerBlobRef` 返回 `inserted`/`preexisting`（`changes===1` 判据） |
| 2. CAS 失败精准补偿 | ✅ | `removeBlobRef` 全键限定，只删「本次新增且该 rev/node」一条；共享引用不动 |
| 3. 引用归零后原子认领 | ✅ | `claimForDeletion` 单条 `UPDATE...WHERE...AND NOT EXISTS` → DELETING + cleanup task，**非 SELECT+INSERT** |
| 4. 保持生命周期裁决 | ✅ | 物理 unlink 在事务提交后；未改 Purge；reconcile 可恢复；F-11 双 Provider 行为回归通过 |
| 文件删除失败可 reconcile | ✅ | 沿用既有 `runCleanup`/`reconcileBlobs`（未改动） |

---

## 九、尚未解决的问题 / 风险

1. **P0-A（Cleanup Worker 迟到 unlink）未处理**：本轮按授权范围不混入。其风险独立存在，待下一阶段。
2. **`claimForDeletion` 的 HAS_REFS / NOT_ACTIVE 为静默接受**：在 CAS 失败补偿路径里是有意为之（有共享引用或本就不 ACTIVE 时不该删）。若需审计可见性，可将来在返回中显式带 reason（本轮未扩展，避免越界）。
3. **`removeBlobRef` 未在 `purge` 主路径使用**：purge 走 `planPurge` 的整体引用移除，语义不同；本轮只服务 minimize CAS 失败补偿。

---

## 十、边界（本轮守住）

- ❌ 未合并 main
- ❌ 未启动 M1-C
- ❌ 未开放 Agent/MCP 生产直连
- ❌ 未宣布 R4 整体验收通过
- ✅ 只处理 P0-B2；`r4/employee1-continuation` 基于 `878aad4`，未 force push、未改写员工2 历史

**本阶段完成，等待架构审查方独立复审。**

---

## 附：复审修订轮（2026-11-30）

### 修订交付
- 代码 + 专项测试：`5378bc9`
- 交付报告 HEAD：`5378bc9`（`2d2c1b5` 之后）+ 本附
- Run **`46371358247`**，head_sha `5378bc9`，**success**
- ubuntu `141688691589` / windows `141688691864`：均 **64 文件 / 388 通过** / skipped **0** / strict **1**

### 一、新增【共享 Archive 保护】故障注入（时序1 重写）
- 第2有效节点（同 owner、同 hash、同 archiveRef）：先 `put` 再 `minimize` 成功，形成**已存在的有效 archive 引用**（`blob_refs=1`）。
- 节点1 minimize CAS 失败后逐条验证：
  1. 失败节点新增引用被撤销 → archive 引用仍 **1**（不增不减）；
  2. 第二个节点有效引用仍在；
  3. `blob_objects.state` 仍 **ACTIVE**（共享不 DELETING）；
  4. **不产生 cleanup task**（count=0）；
  5. archive **文件仍存在**；
  6. 节点2 可 **Revive 成功**（content_state MINIMIZED→FULL）；
  7. reconcile 后节点2 仍可读、archive 未被删。
- **使用共享 Archive（非主区 Blob）作为保护判据** —— 满足复审要求。

### 二、Cleanup Worker 认领与 reconcile 实际执行
- **根因修正**：补偿 `claimForDeletion` worker 原为自定义 `minimize-cas-fail` → 默认 `reconcile(runCleanup→PURGE_WORKER)` 无法立即执行该任务（只能等 5 分钟租约超时），造成「任务被不存在 worker 永久占有」的错觉。
- **修正**：补偿认领改用 **`PURGE_WORKER`**。时序2 实测：
  - 归档无引用 → `blob_objects.state=DELETING`；
  - `blob_cleanup_tasks` 出现 **`status='claimed'`, `claimed_by='purge-worker'`**；
  - `pA.reconcile()`（即 runCleanup+PURGE_WORKER）→ **archive 物理删除**、任务转 done 并被清除、`filesRemoved≥1`；
  - 有效 revision r2 仍可读、主区未误删。
- 明确区分：**真实执行了 reconcile（物理删除发生）**，而非「仅创建任务就声称成功」。

### 三、断言强化
- 删除 `if(objState)` 放行 → **显式 `expect(objRow).toBeDefined()` + `expect(objRow!.state).toBe('ACTIVE'/'DELETING')`**。
- 固定 sleep 替换为 **gate-entered 信号**（`gateEntered` promise），保证 B supersede 时 A 已到达屏障。
- 修正测试注释：gate 在**归档文件写入完成、进入 DB 事务登记之前**暂停 A（与真实时序一致）。

### 测试数
- 387 → **388**（时序1 重写 + 新增时序2 无共享引用路径；原断言未删减/弱化）。
- strict / 非 strict 均 64 文件 / 388 通过，skipped **0**。
