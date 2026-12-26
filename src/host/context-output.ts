import { AsyncLocalStorage } from 'node:async_hooks';
// Use the actual response envelope while selecting rows, without affecting
// subscription polling, other transports or standalone storage callers.
const envelopes = new AsyncLocalStorage<(data: unknown) => unknown>();
export function withEnvelope<T>(wrap: (data: unknown) => unknown, run: () => T) {
  return envelopes.run(wrap, run);
}
export function budgetFrame(data: unknown) {
  const wrap = envelopes.getStore();
  return wrap ? JSON.stringify(wrap(data)) + '\n' : JSON.stringify(data);
}
import { createRequire } from 'node:module';
import { log } from './log.ts';
const require = createRequire(import.meta.url);
// Loading the full vocabulary in every short-lived hook would slow down the
// default path. No provider calls. Interpret special token strings as text.
let initialized = false;
let missingTokenizer = false;
export function tokenCount(text: string): number {
  if (!text) return 0;
  if (missingTokenizer) return Buffer.byteLength(text);
  try {
    const { countTokens } =
      require('gpt-tokenizer/encoding/o200k_base') as typeof import('gpt-tokenizer/encoding/o200k_base');
    initialized = true;
    return countTokens(text, { disallowedSpecial: new Set() });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error;
    missingTokenizer = true;
    log('context.tokenizer', 'error', { code: 'TOKENIZER_UNAVAILABLE_BYTE_BOUND' });
    return Buffer.byteLength(text);
  }
}
// Every o200k_base token consumes at least one UTF-8 byte. This proves fit
// without loading a vocabulary into every concurrent short-lived process.
export function fitsBudget(text: string, cap: number) {
  return Buffer.byteLength(text) <= cap || tokenCount(text) <= cap;
}
export function usageCount(text: string) {
  return initialized || !text
    ? { tokens: tokenCount(text) }
    : { tokens: undefined, upperBound: Buffer.byteLength(text) };
}
// Never treat a long model response as a verified decision. Mark omissions explicitly.
export function progressText(input: string, limit = 1800) {
  const text = input.trim();
  if (/^(好的|谢谢|收到|ok|okay|thanks|thank you)[。.!！]*$/iu.test(text)) return '';
  if (text.length <= limit) return text;
  const marker = '\n[…中间已省略…]\n';
  const tail = Math.floor((limit - marker.length) / 2);
  return (
    cut(text, limit - marker.length - tail) +
    marker +
    text.slice(-tail).replace(/^[\uDC00-\uDFFF]/, '')
  );
}

export function cut(text: string, n: number) {
  return text.slice(0, n).replace(/[\uD800-\uDBFF]$/, '');
}
// Prefer an exact match over a boilerplate opening when a record is long.
export function excerpt(text: string, n: number, query = '') {
  if (text.length <= n || !query || query.length > n / 2) return cut(text, n);
  const at = text.indexOf(query);
  if (at < 0 || at + query.length <= n) return cut(text, n);
  let start = Math.min(text.length - n + 1, at - Math.floor(n / 3));
  if (/[\uDC00-\uDFFF]/.test(text[start])) start++;
  return '…' + cut(text.slice(start), n - 1);
}
type Row = { text: string };
// Count after JSON escaping. Never cache an omitted or partially sent row as complete.
export function fit<T extends Row>(
  rows: T[],
  serialize: (rows: T[]) => string,
  cap: number,
  trim: (row: T, text: string) => T,
  focus = '',
  quick = false,
) {
  const full = serialize(rows);
  if (quick && !initialized && Buffer.byteLength(full) <= cap)
    return { rows, chars: full.length, ...usageCount(full), clipped: 0 };
  if (!cap) return { rows, chars: full.length, tokens: undefined, clipped: 0 };
  const tokens = tokenCount(full);
  if (tokens <= cap)
    return {
      rows,
      chars: full.length,
      ...(missingTokenizer ? { upperBound: tokens } : { tokens }),
      clipped: 0,
    };
  // Find a fitting prefix in logarithmic probes, then trim just the next row.
  let start = 0,
    end = rows.length;
  while (start + 1 < end) {
    const mid = (start + end) >>> 1;
    if (tokenCount(serialize(rows.slice(0, mid))) <= cap) start = mid;
    else end = mid;
  }
  const kept = rows.slice(0, start);
  const row = rows[start];
  if (row) {
    const shorten = (n: number) => trim(row, excerpt(row.text, n, focus) + '…');
    let lo = 0,
      hi = row.text.length;
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (tokenCount(serialize([...kept, shorten(mid)])) <= cap) lo = mid;
      else hi = mid;
    }
    if (lo >= 24) kept.push(shorten(lo));
  }
  const sent = serialize(kept),
    used = tokenCount(sent);
  return {
    rows: kept,
    chars: sent.length,
    ...(missingTokenizer ? { upperBound: used } : { tokens: used }),
    clipped: tokens - used,
  };
}
export function recordUsage(
  channel: 'auto' | 'mcp' | 'full',
  result: { rows: unknown[]; chars: number; tokens?: number; upperBound?: number; clipped: number },
  reused: number,
) {
  log('context.' + channel, 'ok', {
    count: result.rows.length,
    chars: result.chars,
    tokens: missingTokenizer ? undefined : result.tokens,
    upperBound: missingTokenizer
      ? (result.upperBound ?? result.tokens)
      : result.tokens === undefined
        ? result.upperBound
        : undefined,
    clipped: result.clipped,
    reused,
  });
}
