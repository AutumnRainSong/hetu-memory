import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeJson } from './local-project.ts';
import { activeConnection } from './guard.ts';
import { log } from './log.ts';

export const policies = {
  compact: {
    title: '精简',
    search: 2,
    excerpt: 300,
    count: 1,
    chars: 240,
    seconds: 600,
    detail: '短问题、连续微调。可能漏掉其他决定和长记录的后半段。',
  },
  balanced: {
    title: '均衡',
    search: 4,
    excerpt: 600,
    count: 3,
    chars: 400,
    seconds: 180,
    detail: '日常开发。保留多条线索，长回复的细节可能需要追问。',
  },
  full: {
    title: '完整',
    search: 8,
    excerpt: 4096,
    count: 3,
    chars: 600,
    seconds: 0,
    detail: '排查复杂问题或上下文刚被压缩时使用。沿用原始上限，重复发送会增加消耗。',
  },
};
export type Mode = keyof typeof policies;
export const modeOf = (key: unknown): Mode =>
  key === 'compact' || key === 'full' ? key : 'balanced';
type Note = { revisionId: string; agent: string; text: string; at: unknown };
const hash = (v: string) => createHash('sha256').update(v).digest('hex');
export function readSignal(file: string) {
  try {
    if (activeConnection(file)) return JSON.parse(readFileSync(file, 'utf8'));
  } catch {}
  return null;
}
export function contextNotes(
  hits: Note[],
  mode: Mode,
  sid: string,
  previous: ReturnType<typeof readSignal>,
  now: number,
) {
  const p = policies[mode],
    session = sid ? hash(sid) : '';
  const seen: Record<string, number> = {};
  if (session && session === previous?.session && mode === previous?.mode) {
    for (const [k, t] of Object.entries(previous.seen ?? {}).slice(-32))
      if (
        /^[a-f0-9]{64}$/.test(k) &&
        typeof t === 'number' &&
        now >= t &&
        now - t < p.seconds * 1000
      )
        seen[k] = t;
  }
  const notes = [];
  for (const h of hits.slice(0, p.count)) {
    const k = hash(h.revisionId);
    if (seen[k] !== undefined) continue;
    const text = h.text.slice(0, p.chars).replace(/[\uD800-\uDBFF]$/, '');
    notes.push({ time: h.at, author: h.agent, text });
    if (session && p.seconds) seen[k] = now;
  }
  return { notes, cache: { session, mode, seen } };
}
export function recordHook(binding: string, event: string, cache?: object) {
  try {
    if (!activeConnection(binding)) return;
    const file = binding + '.activity';
    writeJson(file, { at: Date.now(), event, cache: cache ?? readSignal(file)?.cache });
  } catch {
    log('activity.write', 'error');
  }
}
// Only an initialized, authenticated local stdio transport renews this lease.
export function mcpLease(root: string, validate: () => unknown) {
  const file = join(root, 'mcp-' + process.pid + '.lease');
  function pulse() {
    try {
      validate();
      writeJson(file, { at: Date.now(), id: process.env.HETU_LINK_ID || 'default' });
    } catch {
      log('mcp.heartbeat', 'error');
    }
  }
  pulse();
  const timer = setInterval(pulse, 10000);
  timer.unref();
  return () => {
    clearInterval(timer);
    try {
      rmSync(file, { force: true });
    } catch {
      log('mcp.close', 'error');
    }
  };
}
// A lease only describes a channel. Never reuse it for authorization or across refreshes.
export function onlineChannels(root: string, names: string[], now: number) {
  const online = new Set<string>();
  for (const name of names) {
    if (!/^mcp-[1-9]\d{0,8}\.lease$/.test(name)) continue;
    const lease = readSignal(join(root, name));
    if (typeof lease?.id !== 'string' || !lease.id || online.has(lease.id)) continue;
    const t = lease.at;
    if (!Number.isSafeInteger(t) || now < t || now - t >= 30000) continue;
    try {
      process.kill(Number(name.slice(4, -6)), 0);
      online.add(lease.id);
    } catch {
      // The process is gone or its existence could not be confirmed.
    }
  }
  return online;
}
export function liveMcp(root: string, names: string[], now = Date.now(), id = 'default') {
  return onlineChannels(root, names, now).has(id);
}
