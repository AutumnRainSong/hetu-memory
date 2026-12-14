import { lifecycle, log, reason } from './log.ts';
lifecycle('worker');
import { digestHealth } from '../storage/session.ts';
import { reapExpired } from '../storage/reap-expired.ts';
import { localModel } from './embedding.ts';
/** Run as an independent process. The digest role never receives workspace cleanup operations. */
import { setTimeout as sleep } from 'node:timers/promises';
import { statSync } from 'node:fs';
import { BlobStore } from '../storage/blob-store.ts';
import { DatabaseSync } from '../storage/sqlite.ts';
import { deadLetters, requeueCleanup, runCleanup } from '../storage/blob-lifecycle.ts';
import { MIGRATIONS } from '../storage/migrate.ts';
import { env, openHost } from './runtime.ts';

const [role, arg, extra] = process.argv.slice(2);
const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => stop.abort());
function positive(raw: string | undefined, fallback: number) {
  const n = Number(raw ?? fallback);
  if (!Number.isSafeInteger(n) || n < 1) throw Error('INVALID_PARAMETER');
  return n;
}
async function loop(tick: () => Promise<Record<string, number>>) {
  if (arg !== undefined && arg !== '--once') throw Error('INVALID_PARAMETER');
  const interval = positive(process.env.HETU_POLL_MS, 2000);
  if (interval < 100 || interval > 3600000) throw Error('INVALID_INTERVAL');
  let last = '';
  while (!stop.signal.aborted) {
    const current = await tick();
    const report = JSON.stringify(current);
    if (report !== last) {
      log('worker.' + role, current.failed || current.alert ? 'warning' : 'ok', {
        count: current.processed ?? current.attempted,
        code: String(current.failed ?? 0),
      });
      console.log(report);
      if (current.alert === 1 && (!last || JSON.parse(last).alert !== 1))
        console.error('DIGEST_BACKLOG_ALERT');
      last = report;
    }
    if (arg === '--once' || stop.signal.aborted) break;
    try {
      await sleep(interval, undefined, { signal: stop.signal });
    } catch (e) {
      if (!stop.signal.aborted) throw e;
    }
  }
}
async function main() {
  if (extra !== undefined) throw Error('INVALID_PARAMETER');
  const path = env('DB');
  if (!statSync(path).isFile()) throw Error('INVALID_DB');
  if (role === 'embed') {
    const model = localModel();
    if (!model) throw Error('MISSING_MODEL');
    const { sp, principal, project } = openHost('hetu-embed');
    try {
      await loop(() => sp.embedPending(project, principal, model));
    } finally {
      sp.close();
    }
    return;
  }
  if (role === 'digest') {
    const backlog = positive(process.env.HETU_DIGEST_BACKLOG, 200);
    const age = positive(process.env.HETU_DIGEST_MAX_AGE, 300);
    const { sp, principal, project } = openHost('hetu-digest');
    try {
      await loop(async () => {
        const p = principal();
        if (
          !p.authContext.capabilities.includes('memory:write') ||
          p.authContext.maxSensitivity !== 'restricted'
        )
          throw Error('DENIED');
        let processed = 0,
          failed = 0;
        for (let i = 0; i < 25 && !stop.signal.aborted; i++) {
          try {
            if (!(await sp.digestNext(project, principal))) break;
            processed++;
          } catch {
            principal();
            failed++;
            break;
          }
        }
        const health = digestHealth(sp.raw, p.authContext.ownerId, project, backlog, age);
        return { processed, failed, ...health };
      });
    } finally {
      sp.close();
    }
    return;
  }
  // Local administrator operations. No remote MCP method exposes this entry point.
  const db = new DatabaseSync(path, { readOnly: role === 'dead-letters' });
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON');
    if (
      db.prepare('SELECT MAX(version) v FROM schema_migrations').get()?.v !==
      MIGRATIONS.at(-1)?.version
    )
      throw Error('SCHEMA_MISMATCH');
    if (role === 'dead-letters') {
      console.log(JSON.stringify(deadLetters(db, arg === undefined ? 0 : positive(arg, 1))));
    } else if (role === 'requeue' && arg !== undefined) {
      const ok = requeueCleanup(db, positive(arg, 0));
      console.log(JSON.stringify({ requeued: ok }));
      if (!ok) process.exitCode = 2;
    } else if (role === 'cleanup') {
      const root = env('BLOBS');
      if (!statSync(root).isDirectory()) throw Error('INVALID_ROOT');
      const store = new BlobStore(root);
      await loop(async () => {
        reapExpired(db);
        const r = await runCleanup(db, store);
        const dead = Number(
          db
            .prepare("SELECT COUNT(*) n FROM blob_cleanup_tasks WHERE job_state='dead_letter'")
            .get()?.n,
        );
        return { attempted: r.attempted, removed: r.removed, failed: r.failed.length, dead };
      });
    } else throw Error('INVALID_MODE');
  } finally {
    db.close();
  }
}
main().catch((e) => {
  log('worker.run', 'error', { code: reason(e) });
  console.error('WORKER_STOPPED: check command, grant, storage and schema');
  process.exitCode = 1;
});
