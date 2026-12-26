import { randomUUID } from 'node:crypto';
import { BlobStore, ownerKeyFor } from '../storage/blob-store.ts';
import type { Db } from '../storage/migrate.ts';
import { mainPath } from '../storage/persist.ts';
import { dataRoot } from './layout.ts';
import { join } from 'node:path';
import { safeContext } from './guard.ts';

// A complete copy is allowed only for projects without isolated records.
export const isolation =
  "layer<>'project' OR visibility='owner' OR agent_id IS NOT NULL OR EXISTS(SELECT 1 FROM sensitivity_overlay s WHERE s.node_id=nodes.node_id AND s.value<>'normal')";

// Local operator only. No automatic reinterpretation of legacy "owner" rows.
// The operator sees one verified current record and must approve that exact revision.
export function legacyReview(db: Db, root: string, owner: string, project: string) {
  let ticket: { nonce: string; revision: string; hash: string; expires: number } | undefined;
  const scope = "layer='project' AND visibility='owner' AND owner_id=? AND project_id=?";
  const eligible =
    scope +
    " AND agent_id IS NULL AND version_state='CURRENT' AND content_state='FULL' AND revision_id NOT IN (SELECT revision_id FROM unavailable) AND NOT EXISTS(SELECT 1 FROM sensitivity_overlay s WHERE s.node_id=nodes.node_id AND s.value<>'normal')";
  const count = () =>
    Number(db.prepare('SELECT count(*) AS n FROM nodes WHERE ' + eligible).get(owner, project)?.n);
  const isolated = () =>
    Number(db.prepare('SELECT count(*) AS n FROM nodes WHERE ' + isolation).get()?.n) - count();
  async function review(after: string) {
    ticket = undefined;
    const row = db
      .prepare(
        'SELECT revision_id,content_ref,content_hash FROM nodes WHERE ' +
          eligible +
          ' AND revision_id>? ORDER BY revision_id LIMIT 1',
      )
      .get(owner, project, after);
    if (!row) return { done: true };
    const revision = String(row.revision_id),
      hash = String(row.content_hash);
    if (row.content_ref !== mainPath(owner, project, hash)) throw Error('STALE');
    const gen = db
      .prepare(
        "SELECT gen FROM blob_objects WHERE owner_key=? AND blob_ref=? AND content_hash=? AND kind='main' AND state='ACTIVE' AND quarantine_reason IS NULL",
      )
      .get(ownerKeyFor(owner), row.content_ref, hash)?.gen;
    if (typeof gen !== 'number') throw Error('STALE');
    const store = new BlobStore(join(dataRoot(root), 'blobs'));
    const text = (
      await store.readVerified(BlobStore.genRefFor(row.content_ref, gen), hash)
    ).toString('utf8');
    if (!safeContext(text) || text.length > 4096) return { revision, blocked: true };
    if (
      !db
        .prepare('SELECT 1 FROM nodes WHERE ' + eligible + ' AND revision_id=? AND content_hash=?')
        .get(owner, project, revision, hash)
    )
      throw Error('STALE');
    ticket = { nonce: randomUUID(), revision, hash, expires: Date.now() + 120000 };
    return { revision, text, nonce: ticket.nonce };
  }
  function share(revision: string, nonce: string, confirm: string) {
    const old = ticket;
    ticket = undefined;
    if (
      !old ||
      !nonce ||
      nonce !== old.nonce ||
      old.expires <= Date.now() ||
      revision !== old.revision ||
      confirm !== '共享此条'
    )
      throw Error('CONFIRM_REQUIRED');
    const result = db
      .prepare(
        "UPDATE nodes SET visibility='project_agents' WHERE " +
          eligible +
          ' AND revision_id=? AND content_hash=?',
      )
      .run(owner, project, revision, old.hash);
    if (result.changes !== 1) throw Error('STALE');
    return { message: '已将这一条记忆设为项目共享。' };
  }
  return { count, isolated, review, share };
}
