import { Worker } from 'node:worker_threads';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { decision, descriptions } from './advisor.ts';
import { intentFeatures } from './intent.ts';
import type { Suggestion } from './planner.ts';

type Vote = { mode: Suggestion['mode']; margin: number; id: string };
type Pending = { finish: (value: Vote | null) => void; timer: NodeJS.Timeout };
const pending = new Map<number, Pending>();
const cache = new Map<string, Promise<Vote | null>>();
let worker: Worker | undefined;
let unavailable = false;
let next = 0;

function settle(id: number, value: Vote | null) {
  const request = pending.get(id);
  if (!request) return;
  clearTimeout(request.timer);
  pending.delete(id);
  request.finish(value);
  if (pending.size === 0) worker?.unref();
}

function stop() {
  unavailable = true;
  const old = worker;
  worker = undefined;
  for (const id of pending.keys()) settle(id, null);
  cache.clear();
  if (old) void old.terminate();
}

// One local CPU worker per process, loaded only on the first eligible task.
function evaluate(text: string): Promise<Vote | null> {
  if (unavailable) return Promise.resolve(null);
  const key = createHash('sha256').update(text).digest('hex');
  const hit = cache.get(key);
  if (hit) return hit;
  if (pending.size >= 16) return Promise.resolve(null);
  if (!worker) {
    try {
      worker = new Worker(new URL('../../models/bge/inference.mjs', import.meta.url), {
        execArgv: [],
      });
      worker.on('message', ({ id, result }) => settle(id, result));
      worker.once('error', stop);
      worker.once('exit', stop);
    } catch {
      stop();
      return Promise.resolve(null);
    }
  }
  const id = ++next;
  const request = new Promise<Vote | null>((finish) => {
    pending.set(id, { finish, timer: setTimeout(stop, 2000) });
    worker!.ref();
    worker!.postMessage({ id, text });
  });
  if (cache.size >= 256) cache.delete(cache.keys().next().value!);
  cache.set(key, request);
  return request;
}

export async function localDecision(text: string): Promise<
  ReturnType<typeof decision> & {
    semantic?: 'missing' | 'skipped' | 'checked' | 'adjusted';
  }
> {
  const base = decision(text);
  if (
    base.source === 'user' ||
    !base.reviewed ||
    text.length > 512 ||
    process.env.HETU_SEMANTIC === '0'
  )
    return base;
  const cues = intentFeatures(text.normalize('NFKC').toLowerCase());
  if (
    cues.roles ||
    cues.separate ||
    cues.assignment ||
    (base.mode === 'single' &&
      !cues.propose &&
      !cues.competition &&
      !cues.vote &&
      !cues.alternatives)
  )
    return base;
  if (!existsSync(new URL('../../models/bge/model.onnx', import.meta.url)))
    return { ...base, semantic: 'missing' };
  const vote = await evaluate(text);
  if (!vote) return { ...base, semantic: 'skipped' };
  const checked = { ...base, model: base.model + '+' + vote.id, semantic: 'checked' as const };
  if (vote.mode === base.mode || vote.margin < 0.5) return checked;
  // A strong semantic vote can prevent spurious parallelism. Require separate
  // evidence of competition or sequencing before recommending extra work.
  const veto = vote.mode === 'single' && !cues.afterChoice;
  const choose =
    vote.mode === 'independent' &&
    base.mode === 'single' &&
    vote.margin >= 1 &&
    (cues.vote || cues.competition || cues.propose || cues.alternatives);
  const phased = vote.mode === 'hybrid' && base.mode !== 'single' && cues.sequence;
  if (!veto && !choose && !phased) return checked;
  return {
    ...checked,
    mode: vote.mode,
    semantic: 'adjusted',
    reason: descriptions[vote.mode],
    source: 'model',
    uncertain: false,
  };
}
