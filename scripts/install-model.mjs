// Explicit build-time installation. No runtime network access.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../models/bge/', import.meta.url));
const assets = JSON.parse(readFileSync(join(root, 'assets.json'), 'utf8'));
const checksum = (bytes) => createHash('sha256').update(bytes).digest('hex');
if (!process.env.npm_execpath) throw Error('Run npm run model:install');
execFileSync(
  process.execPath,
  [process.env.npm_execpath, 'ci', '--ignore-scripts', '--no-fund', '--no-audit'],
  { cwd: root, stdio: 'inherit' },
);

async function download(file, asset) {
  const dest = join(root, file);
  if (existsSync(dest) && checksum(readFileSync(dest)) === asset.sha256) return;
  if (!asset.url) throw Error('Local classifier checksum mismatch: ' + file);
  const temp = dest + '.' + randomUUID() + '.tmp';
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(asset.url, { signal: AbortSignal.timeout(120000) });
        if (!res.ok) throw Error(file + ' HTTP ' + res.status);
        const bytes = Buffer.from(await res.arrayBuffer());
        if (checksum(bytes) !== asset.sha256) throw Error('Checksum mismatch: ' + file);
        writeFileSync(temp, bytes, { flag: 'wx' });
        renameSync(temp, dest);
        return;
      } catch (error) {
        if (attempt === 2) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
      }
    }
  } finally {
    rmSync(temp, { force: true });
  }
}
await Promise.all(Object.entries(assets).map(([file, asset]) => download(file, asset)));
const { classify } = await import('../models/bge/inference.mjs');
if ((await classify('实现文件分片并行上传'))?.mode !== 'single')
  throw Error('Local BGE check failed');
console.log('BGE 中文语义复核已就绪。请重新打开工作台和助手。');
