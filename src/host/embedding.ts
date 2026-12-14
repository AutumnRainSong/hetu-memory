import { offlineModel } from './offline.ts';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { unit } from '../storage/persist.ts';

// Trusted launcher only. Never follow redirects or receive endpoints from MCP arguments.
export function localModel() {
  const model = process.env.HETU_EMBED_MODEL;
  if (!model) return null;
  if (model === 'hetu-local') {
    const path = process.env.HETU_EMBED_CORPUS;
    return offlineModel(path ? JSON.parse(readFileSync(path, 'utf8')) : undefined);
  }
  const port = Number(process.env.HETU_EMBED_PORT ?? 11434);
  const dimensions = Number(process.env.HETU_EMBED_DIM);
  const revision = process.env.HETU_EMBED_REV;
  if (
    !revision ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !Number.isInteger(dimensions) ||
    dimensions < 1 ||
    dimensions > 8192
  )
    throw Error('INVALID_MODEL_CONFIG');
  return {
    id: JSON.stringify(['embed-v1', model, revision, dimensions]),
    async encode(input: string) {
      const signal = AbortSignal.timeout(10000);
      const body = await new Promise<string>((resolve, reject) => {
        const req = request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/embed',
            method: 'POST',
            agent: false,
            signal,
            headers: { 'Content-Type': 'application/json' },
          },
          (res) => {
            if (res.statusCode !== 200) {
              res.destroy();
              reject(Error('MODEL_UNAVAILABLE'));
              return;
            }
            let data = '';
            res.setEncoding('utf8');
            res.on('error', reject);
            res.on('data', (chunk) => {
              data += chunk;
              if (data.length > 524288) res.destroy(Error('MODEL_RESPONSE_LIMIT'));
            });
            res.on('end', () => resolve(data));
          },
        );
        req.on('error', reject);
        req.end(JSON.stringify({ model, input, truncate: false }));
      });
      const rows = JSON.parse(body).embeddings;
      if (
        !Array.isArray(rows) ||
        rows.length !== 1 ||
        !Array.isArray(rows[0]) ||
        rows[0].length !== dimensions ||
        !rows[0].every(Number.isFinite)
      )
        throw Error('INVALID_VECTOR');
      return unit(Float32Array.from(rows[0]));
    },
  };
}
