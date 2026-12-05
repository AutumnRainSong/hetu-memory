/** Scanner（R4 P0-A · T5）—— Blob 文件系统 ↔ 数据库对账的 DB 侧原语。
 *
 *  P0-05（A9 Scanner）核心不变量：
 *   - 孤儿登记用 `INSERT OR IGNORE`；**changes===0 时必须回查既有任务**，绝不静默视为幂等。
 *   - 同一 (owner_key, blob_ref, gen) 的对象只有一种权威 kind；一旦既有任务的 kind 与对象 /
 *     本次登记 kind 不一致，即数据完整性异常 → **fail-closed**（返回 conflict，交由隔离/人工对账）。
 *   - 未知归属文件绝不自动删除。
 *
 *  本模块只做 DB 侧对账原语；文件系统枚举（symlink/reparse/EACCES/EIO 分层）由 BlobStore
 *  与维护面完成。
 */
import type { Db } from './migrate.ts';

export type RegisterOrphanResult =
  | { ok: true; enqueued: boolean }
  | { ok: false; conflict: 'kind' | 'gen' | 'identity'; detail: string };

export interface OrphanArgs {
  owner_key: string;
  blob_ref: string;
  gen: number;
  kind: 'main' | 'archive';
}

/**
 * 登记孤儿 Cleanup task（pending）。幂等且 fail-closed：
 *  - INSERT OR IGNORE changes===1 → 新孤儿，登记成功（enqueued=true）。
 *  - changes===0 → 回查既有 pending/claimed/failed 任务，核对 owner/ref/gen/kind/status：
 *      kind 一致 → 合法幂等（enqueued=false, ok）。
 *      kind 不一致 / gen 不一致 / 身份不符 → fail-closed（ok=false, conflict）。
 */
export function registerOrphanTask(db: Db, a: OrphanArgs): RegisterOrphanResult {
  const ins = db
    .prepare(
      `INSERT OR IGNORE INTO blob_cleanup_tasks(owner_key, blob_ref, kind, gen, status)
       VALUES(?,?,?,?, 'pending')`
    )
    .run(a.owner_key, a.blob_ref, a.kind, a.gen);

  if (Number(ins.changes) === 1) return { ok: true, enqueued: true };

  // 幂等命中：必须回查既有活动任务核对身份，绝不静默吞掉身份冲突。
  const ex = db
    .prepare(
      `SELECT owner_key, blob_ref, kind, gen, status FROM blob_cleanup_tasks
        WHERE owner_key=? AND blob_ref=? AND gen=? AND status IN ('pending','claimed','failed')
        ORDER BY seq DESC LIMIT 1`
    )
    .get(a.owner_key, a.blob_ref, a.gen) as
    | { owner_key: string; blob_ref: string; kind: string; gen: number; status: string }
    | undefined;

  if (!ex) {
    // changes===0 却查不到既有活动行 = 未知数据库状态（例如行刚被 done/缺失）。
    // 任务书 §5.4：不得把未知状态当幂等成功 → 失败关闭。
    return {
      ok: false,
      conflict: 'identity',
      detail: `changes=0 but no active task found for ${a.owner_key}/${a.blob_ref}@${a.gen}`,
    };
  }
  if (ex.owner_key !== a.owner_key || ex.blob_ref !== a.blob_ref || ex.status !== 'pending') {
    return { ok: false, conflict: 'identity', detail: `${a.owner_key}/${a.blob_ref}@${a.gen} status=${ex.status}` };
  }
  if (ex.kind !== a.kind) {
    // P0-05：kind 冲突 fail-closed，不静默覆盖/忽略。
    return { ok: false, conflict: 'kind', detail: `existing=${ex.kind} wanted=${a.kind}` };
  }
  if (Number(ex.gen) !== Number(a.gen)) {
    return { ok: false, conflict: 'gen', detail: `existing=${ex.gen} wanted=${a.gen}` };
  }
  return { ok: true, enqueued: false };
}

export interface ReconcileFile {
  ref: string;
  kind: 'main' | 'archive';
  /** 该物理文件所属世代；未知 gen>0 文件应隔离上报，不自动删。 */
  gen: number;
}

/**
 * 对账给定文件清单：对每个「数据库无对应对象行、或对象 gen/kind 与文件不符」的条目，
 * 尝试登记孤儿任务（fail-closed）。返回待人工对账的冲突项。
 *
 * 未知归属（无法解析 owner/ref/gen/kind）由调用方在枚举阶段隔离，本函数只接受可解析条目。
 */
export function reconcileKnownFiles(
  db: Db,
  ownerKey: string,
  files: ReconcileFile[]
): { enqueued: number; conflicts: RegisterOrphanResult[] } {
  let enqueued = 0;
  const conflicts: RegisterOrphanResult[] = [];
  for (const f of files) {
    const obj = db
      .prepare('SELECT gen, kind FROM blob_objects WHERE owner_key=? AND blob_ref=?')
      .get(ownerKey, f.ref) as { gen: number; kind: string } | undefined;

    if (!obj) {
      // 无对象行 → 孤儿，登记
      const r = registerOrphanTask(db, { owner_key: ownerKey, blob_ref: f.ref, gen: f.gen, kind: f.kind });
      if (r.ok && r.enqueued) enqueued += 1;
      else if (!r.ok) conflicts.push(r);
      continue;
    }
    // 有对象行但 gen 不同 → 旧世代迟到文件（WRITING 期旧 gen 可被发现），登记该 gen 孤儿
    if (Number(obj.gen) !== Number(f.gen)) {
      const r = registerOrphanTask(db, { owner_key: ownerKey, blob_ref: f.ref, gen: f.gen, kind: f.kind });
      if (r.ok && r.enqueued) enqueued += 1;
      else if (!r.ok) conflicts.push(r);
      continue;
    }
    // 对象存在且 gen 一致但 kind 不一致 → kind 冲突 fail-closed
    if (obj.kind !== f.kind) {
      conflicts.push({ ok: false, conflict: 'kind', detail: `object=${obj.kind} file=${f.kind}` });
      continue;
    }
    // 当前代活动文件，正常，跳过
  }
  return { enqueued, conflicts };
}