import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Tokenizer } from '@huggingface/tokenizers';
import * as ort from 'onnxruntime-node';

const read = (name) => readFileSync(new URL(name, import.meta.url));
const assets = JSON.parse(read('assets.json'));
function verified(name) {
  const bytes = read(name);
  if (createHash('sha256').update(bytes).digest('hex') !== assets[name].sha256)
    throw Error('MODEL_CHECKSUM');
  return bytes;
}

const head = JSON.parse(verified('head.json'));
const tokenizer = new Tokenizer(
  JSON.parse(verified('tokenizer.json')),
  JSON.parse(verified('tokenizer_config.json')),
);
const session = await ort.InferenceSession.create(verified('model.onnx'), {
  executionProviders: ['cpu'],
  intraOpNumThreads: 1,
  interOpNumThreads: 1,
});

async function embed(text) {
  const { ids } = tokenizer.encode(text);
  if (ids.length > 128) return null;
  const tensor = (data) =>
    new ort.Tensor('int64', BigInt64Array.from(data, BigInt), [1, ids.length]);
  const output = await session.run({
    input_ids: tensor(ids),
    attention_mask: tensor(ids.map(() => 1)),
    token_type_ids: tensor(ids.map(() => 0)),
  });
  const cls = output.last_hidden_state.data.subarray(0, 512);
  const norm = Math.hypot(...cls);
  return norm > 0 ? Array.from(cls, (v) => v / norm) : null;
}
export async function classify(text) {
  const cls = await embed(text);
  if (!cls) return null;
  const ranked = head.weights
    .map((row, i) => ({
      mode: head.modes[i],
      score: head.bias[i] + row.reduce((sum, value, j) => sum + value * cls[j], 0),
    }))
    .sort((a, b) => b.score - a.score);
  const margin = ranked[0].score - ranked[1].score;
  if (!Number.isFinite(margin)) throw Error('MODEL_OUTPUT');
  return {
    mode: ranked[0].mode,
    margin,
    id: 'bge-zh-q8/' + assets['head.json'].sha256.slice(0, 12),
  };
}

if (process.send && process.env.HETU_INFERENCE === '1') {
  process.once('disconnect', () => process.exit(0));
  let queue = Promise.resolve();
  process.on('message', ({ id, text, peer }) => {
    queue = queue.then(async () => {
      try {
        if (peer === undefined) return process.send({ id, result: await classify(text) });
        const a = await embed(text),
          b = await embed(peer);
        const similarity = a && b ? a.reduce((sum, x, i) => sum + x * b[i], 0) : null;
        process.send({ id, result: similarity });
      } catch {
        process.send({ id, result: null });
      }
    });
  });
}
