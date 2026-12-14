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

type Source = { id: string; seq: number; hash: string; role: string; text: string };
export type DigestBatch = { token: string; stream: string; items: Source[] };

// Watermarks never decrease. Source deletion can explicitly reopen older outbox rows.
export function claimBatch(
  db: Db,
  owner: string,
  project: string,
  token: string,
): DigestBatch | null {
  const head = db
    .prepare(
      `SELECT s.stream,s.seq FROM outbox o
    JOIN session_sources s ON s.stream=o.entity_id AND s.seq=o.seq
    LEFT JOIN digest_jobs j ON j.source_id=s.id
    WHERE o.kind='digest' AND o.consumed_at IS NULL AND s.owner=? AND s.project=?
    AND s.suppressed=0 AND s.raw_id IS NOT NULL
    AND coalesce(j.due,0)<=unixepoch() AND coalesce(j.expires,0)<=unixepoch()
    AND NOT EXISTS (SELECT 1 FROM outbox prev JOIN session_sources p ON p.stream=prev.entity_id AND p.seq=prev.seq
      WHERE prev.kind='digest' AND prev.consumed_at IS NULL AND prev.entity_id=s.stream AND prev.seq<s.seq AND p.suppressed=0)
    ORDER BY s.raw_id LIMIT 1`,
    )
    .get(owner, project);
  if (!head) return null;
  const stream = String(head.stream);
  const rows = db
    .prepare(
      `SELECT s.id,s.seq,s.hash,r.role,r.text,
    coalesce(j.due,0)<=unixepoch() AND coalesce(j.expires,0)<=unixepoch() AS ready
    FROM session_sources s JOIN raw_events r ON r.id=s.raw_id
    JOIN outbox o ON o.kind='digest' AND o.entity_id=s.stream AND o.seq=s.seq
    LEFT JOIN digest_jobs j ON j.source_id=s.id
    WHERE s.stream=? AND s.owner=? AND s.project=? AND s.seq>=? AND s.suppressed=0
    AND o.consumed_at IS NULL ORDER BY s.seq LIMIT 8`,
    )
    .all(stream, owner, project, Number(head.seq)) as (Source & { ready: number })[];
  const items: Source[] = [];
  const claim =
    db.prepare(`INSERT INTO digest_jobs(source_id,token,expires,attempts) VALUES(?,?,unixepoch()+300,1)
        ON CONFLICT(source_id) DO UPDATE SET token=excluded.token,expires=excluded.expires,attempts=attempts+1`);
  for (const row of rows) {
    if (!row.ready || row.seq !== Number(head.seq) + items.length) break;
    claim.run(row.id, token);
    items.push(row);
  }
  return items.length ? { token, stream, items } : null;
}
// Keep complete short messages. For long turns preserve the opening, the last
// actionable sentence and the ending, in source order, within 240 code points.
function extractTurn(input: string) {
  const text = input.trim().replace(/\s+/gu, ' ');
  const chars = Array.from(text);
  if (chars.length <= 240) return text;
  const cues =
    /(决定|结论|风险|阻塞|待办|下一步|必须|禁止|决议|\b(?:decision|todo|blocked|risk|next step|must)\b)/giu;
  let marker: RegExpMatchArray | undefined;
  for (const match of text.matchAll(cues)) marker = match;
  if (marker) {
    const pivot = Array.from(text.slice(0, marker.index)).length;
    if (pivot > 95 && pivot < chars.length - 96) {
      const start = Math.max(64, Math.min(pivot - 24, chars.length - 166));
      return (
        chars.slice(0, 64).join('') +
        ' … ' +
        chars.slice(start, start + 110).join('') +
        ' … ' +
        chars.slice(-60).join('')
      );
    }
  }
  return chars.slice(0, 117).join('') + ' … ' + chars.slice(-120).join('');
}

export function digestHealth(
  db: Db,
  owner: string,
  project: string,
  limit: number,
  maxAge: number,
) {
  const row = db
    .prepare(
      `SELECT count(*) pending,
 coalesce(max(unixepoch()-unixepoch(o.created_at)),0) oldest,
 coalesce(sum(CASE WHEN j.attempts>=5 THEN 1 ELSE 0 END),0) stuck
 FROM session_sources s JOIN outbox o ON o.entity_id=s.stream AND o.seq=s.seq AND o.kind='digest'
 LEFT JOIN digest_jobs j ON j.source_id=s.id
 WHERE s.owner=? AND s.project=? AND s.suppressed=0 AND o.consumed_at IS NULL`,
    )
    .get(owner, project)!;
  const pending = Number(row.pending),
    oldestSeconds = Math.max(0, Number(row.oldest)),
    stuck = Number(row.stuck);
  return {
    pending,
    oldestSeconds,
    stuck,
    alert: Number(pending >= limit || oldestSeconds >= maxAge || stuck > 0),
  };
}

export function summarize(batch: DigestBatch) {
  return batch.items
    .map(({ role, text, hash }) => {
      if (sha256(JSON.stringify([role, text])) !== hash) throw Error('SOURCE_HASH_MISMATCH');
      return role + ' ' + extractTurn(text);
    })
    .join('\n');
}
export function verifyBatch(db: Db, batch: DigestBatch, owner: string, project: string | null) {
  for (const s of batch.items) {
    const raw = db
      .prepare(
        `SELECT r.text,r.role FROM session_sources s JOIN raw_events r ON r.id=s.raw_id
      WHERE s.id=? AND s.hash=? AND s.stream=? AND s.seq=? AND s.owner=? AND s.project=? AND s.suppressed=0`,
      )
      .get(s.id, s.hash, batch.stream, s.seq, owner, project);
    if (!raw) throw Error('CANCELLED_BY_DELETION');
    if (sha256(JSON.stringify([raw.role, raw.text])) !== s.hash)
      throw Error('SOURCE_HASH_MISMATCH');
    if (
      !db
        .prepare('DELETE FROM digest_jobs WHERE source_id=? AND token=? AND expires>unixepoch()')
        .run(s.id, batch.token).changes
    )
      throw Error('STALE_DIGEST');
  }
}
export function completeBatch(db: Db, batch: DigestBatch, revision: string) {
  for (const s of batch.items) {
    db.prepare('INSERT INTO digest_sources VALUES(?,?)').run(s.id, revision);
    if (
      !db
        .prepare(
          "UPDATE outbox SET consumed_at=CURRENT_TIMESTAMP WHERE kind='digest' AND entity_id=? AND seq=? AND consumed_at IS NULL",
        )
        .run(batch.stream, s.seq).changes
    )
      throw Error('STALE_DIGEST');
  }
  db.prepare(
    'INSERT INTO digest_watermarks(session_id,watermark) VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET watermark=excluded.watermark,updated_at=CURRENT_TIMESTAMP WHERE watermark<excluded.watermark',
  ).run(batch.stream, batch.items.at(-1)!.seq);
}
