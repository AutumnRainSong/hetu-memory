import { controller, requestPrediction, shareModel } from './inference-bus.ts';
import { freemem } from 'node:os';
import { fork, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { release } from 'node:os';

// Avoid entering native ONNX code on Windows systems without DXCore.
export function supportsNative(platform: string, version: string, dxcore: boolean) {
  return platform !== 'win32' || (Number(version.split('.')[2]) >= 18362 && dxcore);
}
const nativeReady = supportsNative(
  process.platform,
  release(),
  process.platform !== 'win32' ||
    existsSync(join(process.env.SystemRoot || 'C:/Windows', 'System32', 'dxcore.dll')),
);
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { decision, descriptions } from './advisor.ts';
import { intentFeatures } from './intent.ts';
import type { Suggestion } from './planner.ts';

type Vote = { mode: Suggestion['mode']; margin: number; id: string };
type Pending = { finish: (value: Vote | number | null) => void; timer: NodeJS.Timeout };
const pending = new Map<number, Pending>();
const cache = new Map<string, Promise<Vote | number | null>>();
let worker: ChildProcess | undefined;
let until = 0,
  failures = 0;
let next = 0;

function settle(id: number, value: Vote | number | null) {
  const request = pending.get(id);
  if (!request) return;
  clearTimeout(request.timer);
  pending.delete(id);
  if (value !== null) failures = 0;
  request.finish(value);
  if (!pending.size) {
    worker?.channel?.unref();
    worker?.unref();
  }
}

function stop() {
  until = Date.now() + Math.min(60000, 2000 * 2 ** Math.min(5, failures++));
  const old = worker;
  worker = undefined;
  for (const id of pending.keys()) settle(id, null);
  cache.clear();
  if (old && old.exitCode === null && !old.killed) old.kill();
}

export function modelHealth() {
  return {
    loaded: !!worker,
    nativeReady,
    waiting: pending.size,
    capacity: 32,
    cooldown: Math.max(0, until - Date.now()),
    rss: Math.round(process.memoryUsage().rss / 1048576),
    failures,
  };
}
export function startInference(file: string) {
  return shareModel(file, (text) => evaluate(text));
}
export async function similarity(a: string, b: string) {
  if (
    process.env.HETU_SEMANTIC === '0' ||
    !existsSync(new URL('../../models/bge/model.onnx', import.meta.url))
  )
    return null;
  const value = await evaluate(a, b);
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function evaluate(text: string, peer?: string): Promise<Vote | number | null> {
  if (
    !nativeReady ||
    Date.now() < until ||
    process.env.HETU_SEMANTIC === '0' ||
    (!worker && freemem() < 384 * 1048576)
  )
    return Promise.resolve(null);
  const key = createHash('sha256')
    .update(JSON.stringify([text, peer]))
    .digest('hex');
  const hit = cache.get(key);
  if (hit) return hit;
  if (pending.size >= 32) return Promise.resolve(null);
  if (!worker) {
    try {
      worker = fork(new URL('../../models/bge/inference.mjs', import.meta.url), {
        execArgv: [],
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: {
          SystemRoot: process.env.SystemRoot,
          PATH: process.env.PATH,
          TEMP: process.env.TEMP,
          TMP: process.env.TMP,
          HETU_INFERENCE: '1',
        },
      });
      worker.on('message', (message: { id: number; result: Vote | number | null }) =>
        settle(message.id, message.result),
      );
      const current = worker;
      const failed = () => {
        if (current === worker) stop();
      };
      worker.once('error', failed);
      worker.once('exit', failed);
    } catch {
      stop();
      return Promise.resolve(null);
    }
  }
  const id = ++next;
  const request = new Promise<Vote | number | null>((finish) => {
    pending.set(id, { finish, timer: setTimeout(stop, 4000) });
    const current = worker!;
    current.ref();
    current.channel?.ref();
    try {
      current.send({ id, text, peer }, (err) => {
        if (err && current === worker) stop();
      });
    } catch {
      stop();
    }
  });
  if (cache.size >= 256) cache.delete(cache.keys().next().value!);
  if (worker) cache.set(key, request);
  void request.then((result) => {
    if (result === null && cache.get(key) === request) cache.delete(key);
  });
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
  const file = process.env.HETU_DB;
  const vote =
    file && !controller(file)
      ? await requestPrediction<Vote>(file, text).catch(() => null)
      : await evaluate(text);
  if (typeof vote === 'number') return base;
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
