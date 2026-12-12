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
  const peers = db
    .prepare(
      `SELECT s.id,s.stream,s.seq,s.hash,s.raw_id,s.suppressed,s.owner,s.project,
    n.content_state='FULL' AND n.version_state='CURRENT' AND NOT EXISTS(SELECT 1 FROM unavailable WHERE revision_id=d.revision) AS visible
    FROM digest_sources d JOIN session_sources s USING(id) JOIN nodes n ON n.revision_id=d.revision
    WHERE d.revision=(SELECT revision FROM digest_sources WHERE id=?) AND s.id<>? ORDER BY s.seq`,
    )
    .all(id, id);
  if (peers.some((p) => p.owner !== owner || p.project !== project || p.stream !== source.stream))
    throw Error('SCOPE_CONFLICT');
  const rebuild = peers.filter((p) => p.visible && !p.suppressed && p.raw_id !== null);
  const impact = sha256(JSON.stringify([owner, project, id, source, affected, peers]));
  return { source, affected, impact, rebuild };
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
  const { impact, affected, rebuild } = inspect(db, owner, project, id);
  return {
    owner,
    project,
    user,
    source: id,
    impact,
    rebuild: rebuild.map((p) => p.id),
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
    const { source, affected, rebuild, impact: current } = inspect(db, owner, project, id);
    if (impact !== current) throw Error('STALE_APPROVAL');
    // Detach recoverable peers before the node deletion trigger suppresses all linked sources.
    for (const peer of rebuild) {
      db.prepare('DELETE FROM digest_sources WHERE id=?').run(peer.id);
      db.prepare(
        `INSERT INTO outbox(kind,entity_id,seq) VALUES('digest',?,?)
        ON CONFLICT(kind,entity_id,seq) DO UPDATE SET consumed_at=NULL`,
      ).run(peer.stream, peer.seq);
    }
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
