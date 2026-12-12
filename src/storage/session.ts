import { sha256 } from './blob-store.ts';
import type { Db } from './blob-lifecycle.ts';
export type EventInput = {
  project: string;
  session: string;
  key: string;
  role: 'user' | 'assistant';
  text: string;
};
export type RawPolicy = { quota: number; ttlSeconds: number };
export function append(db: Db, owner: string, e: EventInput, policy: RawPolicy) {
  const { quota, ttlSeconds } = policy;
  if (
    !Number.isSafeInteger(quota) ||
    quota < 1 ||
    !Number.isSafeInteger(ttlSeconds) ||
    ttlSeconds < 1 ||
    !e.project ||
    !e.key ||
    !e.session ||
    !e.text.trim() ||
    !['user', 'assistant'].includes(e.role)
  )
    throw Error('INVALID_EVENT');
  const stream = sha256(JSON.stringify([owner, e.project, e.session])),
    id = sha256(JSON.stringify([stream, e.key]));
  const hash = sha256(JSON.stringify([e.role, e.text]));
  const old = db.prepare('SELECT hash,suppressed FROM session_sources WHERE id=?').get(id);
  if (old) {
    if (old.hash !== hash || old.suppressed) throw Error('EVENT_CONFLICT');
    return { id, duplicate: true };
  }
  const used = Number(
    db
      .prepare(
        'SELECT COALESCE(sum(bytes),0) n FROM raw_events JOIN session_sources ON raw_id=raw_events.id WHERE owner=?',
      )
      .get(owner)?.n,
  );
  const bytes = Buffer.byteLength(e.text);
  if (used + bytes > quota) throw Error('WRITE_PAUSED');
  const seq = Number(
    db.prepare('SELECT coalesce(max(seq),0)+1 n FROM session_sources WHERE stream=?').get(stream)
      ?.n,
  );
  const raw = db
    .prepare('INSERT INTO raw_events(session_id,role,text,bytes) VALUES(?,?,?,?)')
    .run(stream, e.role, e.text, bytes);
  db.prepare(
    'INSERT INTO session_sources(id,stream,owner,project,seq,hash,raw_id,expires) VALUES(?,?,?,?,?,?,?,unixepoch()+?)',
  ).run(id, stream, owner, e.project, seq, hash, raw.lastInsertRowid, ttlSeconds);
  db.prepare("INSERT INTO outbox(kind,entity_id,seq) VALUES('digest',?,?)").run(stream, seq);
  const ratio = (used + bytes) / quota;
  return {
    id,
    duplicate: false,
    pressure: ratio >= 1 ? 'paused' : ratio >= 0.95 ? 'critical' : ratio >= 0.8 ? 'high' : 'normal',
  };
}
export function gcRaw(db: Db) {
  return db
    .prepare(
      `DELETE FROM raw_events WHERE id IN(SELECT raw_id FROM session_sources s JOIN digest_sources d USING(id)
 JOIN digest_watermarks w ON w.session_id=s.stream WHERE s.seq<=w.watermark AND s.expires<=unixepoch()
 AND (s.suppressed=1 OR d.revision IS NOT NULL))`,
    )
    .run().changes;
}
