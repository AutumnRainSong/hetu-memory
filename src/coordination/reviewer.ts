import { readFileSync } from 'node:fs';
import { sha256 } from '../storage/blob-store.ts';
import { intentFeatures } from './intent.ts';
import type { Suggestion } from './planner.ts';

type Layer = { weights: number[][]; bias: number[] };
type Network = { inputs: string[]; modes: Suggestion['mode'][]; layers: Layer[] };
let cached: (Network & { id: string }) | null | undefined;

function load() {
  if (cached !== undefined) return cached;
  try {
    const data = readFileSync(new URL('./reviewer.json', import.meta.url), 'utf8').trim();
    const network: Network = JSON.parse(data);
    const names = Object.keys(intentFeatures(''));
    if (
      JSON.stringify(network.inputs) !== JSON.stringify(names) ||
      JSON.stringify(network.modes) !== '["collaborative","hybrid","independent","single"]' ||
      network.layers.length !== 2
    )
      throw Error('MODEL_LAYOUT');
    let width = names.length;
    for (const [index, layer] of network.layers.entries()) {
      if (
        layer.bias.length !== (index === 0 ? 12 : 4) ||
        !layer.bias.every(Number.isFinite) ||
        layer.weights.length !== layer.bias.length ||
        !layer.weights.every((row) => row.length === width && row.every(Number.isFinite))
      )
        throw Error('MODEL_WEIGHTS');
      width = layer.bias.length;
    }
    cached = { ...network, id: 'mlp12/' + sha256(data).slice(7, 19) };
  } catch {
    cached = null;
  }
  return cached;
}

export function review(cues: Record<string, number>) {
  const network = load();
  if (!network) return null;
  let values = network.inputs.map((key) => cues[key]);
  for (const [index, layer] of network.layers.entries()) {
    values = layer.weights.map((row, i) => {
      const sum = row.reduce((acc, weight, j) => acc + weight * values[j], layer.bias[i]);
      return index === 0 ? Math.tanh(sum) : sum;
    });
  }
  const peak = Math.max(...values);
  const exp = values.map((v) => Math.exp(v - peak));
  const total = exp.reduce((a, b) => a + b, 0);
  if (!Number.isFinite(total)) return null;
  const scores = network.modes
    .map((mode, i) => ({ mode, score: exp[i] / total }))
    .sort((a, b) => b.score - a.score);
  return { id: network.id, scores };
}
