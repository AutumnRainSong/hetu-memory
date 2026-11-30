# 河图 HeTu · R4 P0-A 交付报告（Cleanup Worker stale unlink 安全）

> **分支**：`r4/employee1-continuation`（基于 P0-B2 基线 `5378bc9`，未 force push、未改写员工2 历史）
> **设计**：`docs/R4-P0A-DESIGN.md`　**代码 SHA**：见 §五
> **本轮目标**：仅 P0-A（stale unlink 安全），未混入其他阶段

---

## 一、根因与修复方案（详见 `docs/R4-P0A-DESIGN.md`）

- **根因**：Blob 路径内容寻址（同 hash → 同路径），旧 Worker 直接 unlink canonical，在「接管 + 同 hash 重建」后会误删新 generation；且可能覆盖 B 的任务状态。
- **修复**：**物理隔离删除协议** —— 删除目标用每次 claim 唯一的 `.del-<seq>-<claimToken>` tombstone；先原子 rename(canonical→tombstone) 清空 canonical，再只 unlink 自己的 tombstone。旧 worker 的删除目标在物理上不可能是新 generation 的 canonical。另加 `blob_objects.state=ACTIVE` gate 收敛「从未隔离的 A」。
- **明确不用**：unlink 前 token 检查（先读后删仍留 TOCTOU）、固定 sleep、Promise 顺序。

代码改动范围：
- `src/storage/blob-store.ts`：新增 `isolateForDelete(ref,seq,token)` / `unlinkTombstone(ref,seq,token)`。
- `src/storage/blob-lifecycle.ts`：`WorkerLike` 扩展 + `runCleanup` 循环 gate→isolate→unlinkTombstone→推进状态。

---

## 二、核心故障注入测试（`tests/qa-r4/p0a-stale-unlink.spec.ts`，4 用例）

### 2.1 核心验收：A 失去执行权后恢复不误删新 generation（确定性时序，非 sleep）

| 阶段 | 真实执行 | 关键断言 |
|---|---|---|
| **A 认领** | `planPurge` 归零引用→claim→DELETING；显式把任务置为 A 的 `claimed`（`claimed_at=-10min` 模拟 A 已暂停很久） | canonical 存在 |
| **B 接管** | 独立连接 `runCleanup(worker:'purge-worker')`：领取谓词因 A 超时而接管 | `attempted≥1`、`removed≥1`、canonical 消失、任务 `done + claimed_by='purge-worker'` |
| **C 重建** | 同 hash `blobs.write(canonical)` 重建 | 新 hash 相同、canonical 存在、内容正确 |
| **D A 恢复** | `runCleanup(worker:'workerA')` 触达 A 的删除路径 | **canonical 仍存在、内容正确（A 未误删）** |
| **E reconcile** | 再跑 `runCleanup` | 无 active 任务；canonical 新 generation 合法存在 |

### 2.2 其他覆盖
- **多 Worker 竞争唯一任务**：5 worker 并发 `runCleanup` → 至多 1 个 `removed>0`，文件被删，无 active 残留。
- **物理 unlink 失败**：`isolateForDelete` 抛 EIO → 任务 `failed + retry_count+1`，canonical 保留；重试（真实 blobs）成功删除，任务转 done。
- **共享保护**：两节点引用同一 blob → purge 其一 `plan.scheduled=[]`、`retained.refCount=1`、**无 cleanup task**、文件保留、refCount=1。

---

## 三、关键断言（全部真实执行，无 `if` 跳过）

```ts
// A 恢复后 canonical 未被误删、内容正确
expect(await A.blobs.exists(ref)).toBe(true);
expect((await A.blobs.read(ref)).toString('utf8')).toBe(CONTENT);
// B 完成、任务 done、claimed_by=purge-worker
expect(tB.status).toBe('done'); expect(tB.claimed_by).toBe('purge-worker');
// 无 active 任务残留
expect(Number(active.c)).toBe(0);
// 多 worker 至多一个删除
expect(removals.length).toBeLessThanOrEqual(1);
```

---

## 四、完整测试结果（最终同一 SHA）

| 项 | 结果 |
|---|---|
| 测试文件 | **65**（+1 `p0a-stale-unlink.spec.ts`） |
| 测试用例 | **392**（=388 + 4 P0-A） |
| strict / 非 strict 全量 | 均 **65 文件 / 392 通过** |
| skipped | **0** |
| lint | 0 errors / 0 warnings |
| tsc build | 0 错误 |
| typecheck（Branded IDs） | 0 错误 |
| audit | 0 漏洞 |
| 回归（存储/迁移/集成） | 236 / 236 通过（P0-B2、F-11、r3-security 全保留） |

**P0-B2 已验收成果未回退**：共享 Archive 保护、CAS 失败补偿、reconcile 清理、F-11 双 Provider 竞争均在 392 内通过。

---

## 五、GitHub Actions（双平台，最终 SHA 对应）

| 项 | 值 |
|---|---|
| **Run ID** | **`46396122070`** |
| URL | https://github.com/AutumnRainSong/hetu-memory/actions/runs/46396122070 |
| head_sha | `0600183` |
| run conclusion | success |
| ubuntu-latest Job | `141770448288` → success；65 文件 / 392 测试 / skipped 0 / strict✅ |
| windows-latest Job | `141770447745` → success；65 文件 / 392 测试 / skipped 0 / strict✅ |

P0-A 专项（CI）：`tests/qa-r4/p0a-stale-unlink.spec.ts (4 tests) ✓` 两平台。

---

## 六、风险说明（未把未验证项当作已解决）

1. **tombstone 残留的 GC**：worker 在 isolate 后、unlinkTombstone 前崩溃会遗留 `.del-xxx` 文件。这是**磁盘泄漏**（非数据丢失），本轮未实现 tombstone 回收；建议 P3 阶段补。
2. **tombstone 名称长度**：`canonical+.del-<seq>-<token>` 在极端长 hash 下可能接近路径上限；Windows 已走长路径处理，但未做压力测试。
3. **同 db 高并发 runCleanup**：本测试用 `Promise.all` 5 worker 覆盖；未做极端并发压测。
4. **gate 命中 ACTIVE 置 done**：不删文件，符合「有有效引用则保护」；done 陈旧行由 reconcile 清理，未单独压测其收敛速度。

---

## 七、边界
- ✅ 只处理 P0-A；未合并 main、未启动 M1-C、未开放 Agent/MCP、未宣称 R4 整体通过。
- ✅ 未 force push、未改写员工2 历史；P0-B2 基线 `5378bc9` 保留。
- ✅ 未删除/弱化任何既有断言。

**本阶段完成，等待架构审查方独立复审。**