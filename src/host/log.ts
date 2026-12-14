import { appendFileSync, mkdirSync, readdirSync, unlinkSync, statSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';

const run = randomUUID();
const fingerprint = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 12);
let warned = false;
let lastFile = '';
export function reason(e: unknown) {
  const code = (e as NodeJS.ErrnoException)?.code;
  if (typeof code === 'string' && /^(E[A-Z_]+|SQLITE_[A-Z_]+)$/.test(code)) return code;
  const s = e instanceof Error ? e.message : '';
  if (
    [
      'invalid grant',
      'invalid binding',
      'denied',
      'invalid',
      'stale',
      'STALE',
      'INVALID_PARAMETER',
      'SCHEMA_MISMATCH',
      'DENIED',
      'INVALID_DB',
      'INVALID_MODE',
      'MISSING_MODEL',
    ].includes(s)
  )
    return s;
  return e instanceof SyntaxError ? 'INVALID_JSON' : 'FAILED';
}
// Only pass fixed operation names, never request arguments, URLs or error messages.
export function log(
  event: string,
  status = 'ok',
  details: {
    trace?: string;
    ms?: number;
    count?: number;
    actor?: string;
    ref?: string;
    code?: string;
  } = {},
  db = process.env.HETU_DB,
) {
  const now = new Date();
  const dir = join(db ? dirname(db) : join(homedir(), '.hetu'), 'logs');
  const day = 'hetu-' + now.toISOString().slice(0, 10);
  const file = join(dir, day + '.jsonl');
  try {
    if (lastFile !== file) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const cutoff = new Date(+now - 13 * 86400000).toISOString().slice(0, 10);
      for (const f of readdirSync(dir))
        if (
          /^hetu-\d{4}-\d\d-\d\d(?:\.[a-f0-9-]{36})?\.jsonl$/.test(f) &&
          f.slice(5, 15) < cutoff
        ) {
          try {
            unlinkSync(join(dir, f));
          } catch {
            /* concurrent rotation */
          }
        }
      lastFile = file;
    }
    if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) >= 5 * 1024 * 1024) {
      try {
        renameSync(file, join(dir, day + '.' + randomUUID() + '.jsonl'));
      } catch {
        /* concurrent rotation */
      }
    }
    appendFileSync(
      file,
      JSON.stringify({
        time: now.toISOString(),
        version: '1.0.0',
        pid: process.pid,
        run,
        event,
        status,
        ...details,
        actor: details.actor ? fingerprint(details.actor) : undefined,
        ref: details.ref ? fingerprint(details.ref) : undefined,
      }) + '\n',
      { mode: 0o600 },
    );
  } catch {
    if (!warned) {
      console.error('HETU_LOG_UNAVAILABLE');
      warned = true;
    }
  }
}
export function lifecycle(component: string) {
  log(component + '.start');
  process.on('uncaughtExceptionMonitor', (e) =>
    log(component + '.crash', 'error', { code: reason(e) }),
  );
  process.once('exit', (code) =>
    log(component + '.exit', code ? 'error' : 'ok', { code: String(code) }),
  );
}
