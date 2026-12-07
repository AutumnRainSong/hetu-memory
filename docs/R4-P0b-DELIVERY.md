# R4 P0b 交付：CI 门禁 + F-11 真实并发（提交 `R4_QA_STRICT=1` 严格门禁）

> 本轮属已批准授权范围（CI 改造 + Windows 矩阵 + 严格门禁 + F-11 双 Provider 并发）。
> 独立复审证据见 GitHub Actions Run ID 与本文件附 SHA；不合并 main、不启动 M1-C。

## 本次提交

```
r4/rebuild  HEAD  即将提交（在 a3f105a 之上，P0-fix 后）
```

- `.github/workflows/ci.yml`：`r4/**` 进入 `push` 与 `pull_request` 触发；策略矩阵
  `[ubuntu-latest, windows-latest]`；测试步骤注入 `R4_QA_STRICT=1`（严格门禁，消除 Fail-open）。
  仍保留 `npm ci / audit(high) / lint / build / typecheck / test` 全序列。windows runner 上
  `npm audit` 官方源不受本地 npmmirror 影响。
- `tests/qa-r4/concurrent-providers.spec.ts`：**F-11 重写为真实并发**。
  - 两独立 `SqliteStorageProvider`（各自独立 `DatabaseSync` 连接同一 db 文件 + 同一 blobRoot）；
  - 12 轮并发，每轮 `Promise.all([p1.minimize, p2.minimize])` 同一 node；
  - 每轮断言（Fail-closed，任一不满足即失败）：
    ① 恰一个 `ok:true`；② 最终 `content_state==='MINIMIZED'`；③ 恰一个 archive 文件存在；
    ④ `blob_refs` 中该 archive 引用恰 1 条；⑤ 不得存在指向"仍被引用 archive"的
       `pending/claimed/failed` 清理任务；败者必须以 `STATE_CONFLICT`/`CAS_CONFLICT` 失败。
- `src/storage/lifecycle-cas.ts`：补并发顺序契约注释，明确 `registerArchiveForMinimize`
  必须早于最终 CAS 且在同一事务内，否则败者在引用归零后误登记孤儿。
- `src/storage/sqlite-provider.ts`（Lead 独占，本轮授权范围内）：Minimize 败路径仅当
  `refCountFor==0`（本 owner 下该 archive 引用确实归零）才 `recordOrphanForCleanup`，
  杜绝"败者误登记仍被赢者引用归档 → reconcile 误删"的数据损坏（F-11 实测 round 0 复现并修复）。

## TOCTOU 结论（非 claim_token / 非单次 SELECT）

P0-fix（上轮 a3f105a）已把 BlobStore 统一为「async realpath 长名 + 盘符小写」的单一规范形式，
并用**逐层 realpath + `contains`（大小写不敏感、分隔符感知）**做父目录逃逸判定；`resolve` 用
`/` 归一化前缀判定代替旧 `join+relative`。本机 Windows `tests/storage/**` 141/141，
含真实文件系统 symlink 目标 / symlink 父目录 / TOCTOU 并发三套用例。CI 双平台将实测 Linux/Windows。

## 本机（Windows）证据

| 项 | 结果 |
|---|---|
| `R4_QA_STRICT=1 vitest run` | **375/375 通过**（62 files） |
| `npm run lint` | 0 error 0 warning |
| `npm run build` | 通过 |
| `npm run typecheck` | 通过 |
| 原 R3 基线 178 项断言 | 保留（本轮未删除/未弱化任何既有断言；`git diff` 仅涉上述 4 文件） |

## 178 项保留证明

本轮 `git diff` 未触碰原 R3/R4 既有断言；F-11 文件是 F 组 qa-r4 新增/重写（F 组专责），
其余变更仅为 `ci.yml`/`lifecycle-cas` 注释/`sqlite-provider` 败路径补闸。R3 基线 `.spec` 逐一留存。

## 待独立复审

请架构审查方核对：CI workflow diff（r4/** 双触发 + Ubuntu/Windows 矩阵 + R4_QA_STRICT=1）、
Actions Run ID 与 job 结果、Windows 上行动记录、F-11 源码与结果、原 178 项保留证明、
最终 SHA。**不自行宣布 R4 验收通过；不合并 main；不启动 M1-C。**