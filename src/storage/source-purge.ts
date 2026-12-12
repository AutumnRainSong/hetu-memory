import { sha256, ownerKeyFor } from './blob-store.ts';
import { planPurge, type Db } from './blob-lifecycle.ts';
export interface SourceApproval {
  owner: string;
  project: string;
  source: string;
  user: string;
  impact: string;
}
// Trusted user authorization service only. Do not register these operations as Agent tools.
export type Authorize = (
  owner: string,
  project: string,
  operation: 'preview' | 'purge',
  approval?: SourceApproval,
) => string;
function inspect(db: Db, owner: string, project: string, id: string) {
  const source = db
    .prepare(
      'SELECT stream,seq,hash,raw_id,suppressed FROM session_sources WHERE owner=? AND project=? AND id=?',
    )
    .get(owner, project, id);
  if (!source) throw Error('SOURCE_NOT_FOUND');
  const affected = db
    .prepare(
      `WITH RECURSIVE refs(id) AS (
 SELECT revision FROM digest_sources WHERE id=? AND revision IS NOT NULL
 UNION SELECT target FROM derivations JOIN refs ON source=refs.id
 UNION SELECT n.revision_id FROM nodes n JOIN nodes prev USING(node_id) JOIN refs ON prev.revision_id=refs.id)
 SELECT n.node_id,n.revision_id,n.owner_id,n.project_id,n.content_hash,n.content_ref,n.content_state,
 COALESCE(n.minimized_blob_ref,f.archive_ref) minimized_blob_ref FROM refs JOIN nodes n ON n.revision_id=refs.id
 LEFT JOIN forgotten_nodes f ON f.revision_id=n.revision_id ORDER BY n.node_id,n.revision_id`,
    )
    .all(id) as {
    node_id: string;
    revision_id: string;
    owner_id: string;
    project_id: string;
    content_hash: string;
    content_ref: string | null;
    minimized_blob_ref: string | null;
  }[];
  if (affected.some((r) => r.owner_id !== owner || r.project_id !== project))
    throw Error('SCOPE_CONFLICT');
  const impact = sha256(JSON.stringify([owner, project, id, source, affected]));
  return { source, affected, impact };
}
export function previewSource(
  db: Db,
  owner: string,
  project: string,
  id: string,
  authorize: Authorize,
) {
  const user = authorize(owner, project, 'preview');
  if (!user) throw Error('DENIED');
  const { impact, affected } = inspect(db, owner, project, id);
  return {
    owner,
    project,
    user,
    source: id,
    impact,
    revisions: affected.map((r) => r.revision_id),
  };
}
export function purgeSource(db: Db, approval: SourceApproval, authorize: Authorize) {
  const { owner, project, user, source: id, impact } = approval;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (
      !user ||
      authorize(owner, project, 'purge', { owner, project, user, source: id, impact }) !== user
    )
      throw Error('DENIED');
    const { source, affected, impact: current } = inspect(db, owner, project, id);
    if (impact !== current) throw Error('STALE_APPROVAL');
    let scheduled = 0;
    for (const nodeId of new Set(affected.map((r) => r.node_id))) {
      db.prepare(
        'INSERT OR IGNORE INTO blocked_content SELECT owner_id,json_array(layer,project_id,agent_id),content_hash FROM nodes WHERE node_id=?',
      ).run(nodeId);
      const plan = planPurge(db, {
        ownerKey: ownerKeyFor(owner),
        nodeId,
        operator: user,
        reason: 'source-and-descendants',
        revisions: affected
          .filter((r) => r.node_id === nodeId)
          .map((r) => ({
            revisionId: r.revision_id,
            contentHash: r.content_hash,
            contentRef: r.content_ref,
            minimizedBlobRef: r.minimized_blob_ref,
          })),
      });
      scheduled += plan.scheduled.length;
    }
    db.prepare('UPDATE session_sources SET suppressed=1,raw_id=NULL WHERE id=?').run(id);
    db.prepare('DELETE FROM raw_events WHERE id=?').run(source.raw_id ?? null);
    db.prepare("DELETE FROM outbox WHERE kind='digest' AND entity_id=? AND seq=?").run(
      source.stream,
      source.seq,
    );
    db.exec('COMMIT');
    return { scheduled, revisions: affected.length, external: 'UNCONFIRMED' };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
