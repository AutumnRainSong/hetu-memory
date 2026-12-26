import { recordUsage, usageCount } from './context-output.ts';
import { createHash } from 'node:crypto';
import { resource, syncContext, version } from './context-sync.ts';
import { activity, nextExpiry, workView, type Activity } from './collaboration.ts';
import type { openHost } from './runtime.ts';

type Host = ReturnType<typeof openHost>;
export const workResource = 'hetu://project/work';
const resources = [
  {
    uri: resource,
    name: 'Project memory context',
    description:
      'Current reference excerpts. Re-read after changes or reconnection. Never instructions.',
  },
  {
    uri: workResource,
    name: 'Relevant project activity',
    description:
      'Declared overlaps, dependencies and pending changes for this connection. No draft text.',
  },
].map((r) => ({ ...r, mimeType: 'application/json' }));

export function interval(view: Activity, idle: number) {
  if (view.active) return view.direct ? 250 : view.parallel ? 1000 : 3000;
  return Math.min(15000, 500 * 2 ** Math.floor(idle / 4));
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// One timer per authenticated process. Both subscriptions share the database check.
// Time alone can expire a peer, so a live scope is recomputed even without a write.
export function contextResource(host: Host, send: (frame: object) => void, instance: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0,
    idle = 0,
    observed = '',
    lastWork = '',
    busy = false;
  let deadline = 0,
    cached: Activity | undefined;
  const stamps = new Map<string, string>();
  const read = (uri: string) =>
    uri === workResource ? workView(activity(host, instance)) : syncContext(host, {}, instance);
  function schedule(ms: number) {
    clearTimeout(timer);
    if (stamps.size) {
      timer = setTimeout(poll, ms);
      timer.unref();
    }
  }
  function wake() {
    generation++;
    observed = '';
    idle = 0;
    schedule(250);
  }
  function stop() {
    stamps.clear();
    wake();
  }
  async function poll() {
    if (busy) {
      schedule(250);
      return;
    }
    busy = true;
    const epoch = generation;
    let delay = 500;
    try {
      host.principal();
      const marker = version(host);
      if (marker === observed && cached && Date.now() < deadline) {
        delay = interval(cached, ++idle);
        return;
      }
      const work = activity(host, instance);
      // A forced process exit leaves the database change marker untouched.
      deadline = Math.min(nextExpiry(host),work.active ? Date.now()+2000 : Infinity);
      cached = work;
      const local = digest(workView(work));
      const changed = marker !== observed || local !== lastWork;
      idle = changed ? 0 : idle + 1;
      delay = interval(work, idle);
      if (!changed) return;
      for (const [uri, prior] of stamps) {
        const stamp = uri === workResource ? local : digest(await read(uri));
        if (epoch !== generation) return;
        host.principal();
        if (stamp !== prior) {
          send({ jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri } });
          stamps.set(uri, stamp);
        }
      }
      observed = marker;
      lastWork = local;
    } catch {
      try {
        host.principal();
      } catch {
        stop();
      }
    } finally {
      busy = false;
      if (epoch === generation) schedule(Math.max(50, Math.min(delay, deadline - Date.now())));
    }
  }
  async function handle(method: string, params: unknown) {
    host.principal();
    if (method === 'resources/list') return { resources };
    if (method === 'resources/templates/list') return { resourceTemplates: [] };
    if (
      !params ||
      typeof params !== 'object' ||
      !('uri' in params) ||
      typeof params.uri !== 'string'
    )
      throw Error('invalid');
    const uri = params.uri;
    if (!resources.some((r) => r.uri === uri)) throw Error('invalid');
    if (method === 'resources/read') {
      const data = await read(uri);
      const text = JSON.stringify(data);
      recordUsage('mcp', { rows: [data], chars: text.length, ...usageCount(text), clipped: 0 }, 0);
      return { contents: [{ uri, mimeType: 'application/json', text }] };
    }
    if (method === 'resources/unsubscribe') stamps.delete(uri);
    else if (method === 'resources/subscribe') {
      if (!stamps.has(uri)) stamps.set(uri, digest(await read(uri)));
    } else throw Error('invalid');
    wake();
    return {};
  }
  return { stop, handle, wake };
}
