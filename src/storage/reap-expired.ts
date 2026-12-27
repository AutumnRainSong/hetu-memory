import { GRACE, abortReservation, RESERVE_LEASE_SECONDS } from './reservation.ts';
import type { Db } from './blob-lifecycle.ts';

// Run on an administrator connection before the ordinary cleanup worker.
// Acquire the write lock before selecting so takeover cannot change identity
// between the expiry check and the atomic abort + queue insertion.
export function reapExpired(db: Db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("UPDATE blob_objects SET quarantine_reason='INVALID_RESERVATION_TIME' WHERE state='WRITING' " +
      "AND quarantine_reason IS NULL AND (reserve_at IS NULL OR reserve_at<=0 OR reserve_at>unixepoch()+?)").run(GRACE);
    const rows = db
      .prepare(
        `SELECT kind,owner_key,blob_ref,gen,reserve_token FROM blob_objects b
 WHERE state='WRITING' AND kind IN ('main','archive') AND quarantine_reason IS NULL
 AND reserve_token IS NOT NULL AND reserve_at<=unixepoch()-?
 AND NOT EXISTS(SELECT 1 FROM blob_refs r WHERE r.owner_key=b.owner_key AND r.blob_ref=b.blob_ref)
 ORDER BY reserve_at LIMIT 100`,
      )
      .all(RESERVE_LEASE_SECONDS);
    for (const row of rows) {
      const result = abortReservation(db, {
        owner_key: String(row.owner_key),
        blob_ref: String(row.blob_ref),
        kind: row.kind === 'archive' ? 'archive' : 'main',
        gen: Number(row.gen),
        reserveToken: String(row.reserve_token),
      });
      if (!result.ok) throw Error('RESERVATION_CHANGED');
    }
    db.exec('COMMIT');
    return rows.length;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
