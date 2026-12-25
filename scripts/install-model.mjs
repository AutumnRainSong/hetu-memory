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

async function fetchModel(value, max) {
  let url = new URL(value);
  const signal = AbortSignal.timeout(120000);
  for (let i = 0; i < 6; i++) {
    if (
      url.protocol !== 'https:' ||
      url.port ||
      url.username ||
      url.password ||
      !(
        ['raw.githubusercontent.com', 'huggingface.co', 'hf.co'].includes(url.hostname) ||
        url.hostname.endsWith('.huggingface.co') ||
        url.hostname.endsWith('.hf.co')
      )
    )
      throw Error('Unexpected model host');
    const res = await fetch(url, { signal, redirect: 'manual' });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      await res.body?.cancel();
      const next = res.headers.get('location');
      if (!next) throw Error('Missing redirect');
      url = new URL(next, url);
      continue;
    }
    if (!res.ok || !res.body || Number(res.headers.get('content-length')) > max) {
      await res.body?.cancel();
      throw Error('Invalid model response: ' + res.status);
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > max) throw Error('Model download too large');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  }
  throw Error('Too many redirects');
}

async function download(file, asset) {
  const dest = join(root, file);
  if (existsSync(dest) && checksum(readFileSync(dest)) === asset.sha256) return;
  if (!asset.url) throw Error('Local classifier checksum mismatch: ' + file);
  const temp = dest + '.' + randomUUID() + '.tmp';
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const bytes = await fetchModel(asset.url, (file === 'model.onnx' ? 64 : 8) * 1024 * 1024);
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
// Verify in an isolated process as well. Legacy Windows can still install the assets.
const { release } = await import('node:os');
if (
  process.platform === 'win32' &&
  (Number(release().split('.')[2]) < 18362 ||
    !existsSync(join(process.env.SystemRoot, 'System32', 'dxcore.dll')))
) {
  console.log('该系统缺少 DXCore，河图将自动使用轻量模型。');
  process.exit(0);
}
execFileSync(
  process.execPath,
  [
    '--input-type=module',
    '-e',
    "import {classify} from './inference.mjs'; if((await classify('实现文件分片并行上传'))?.mode!=='single')process.exit(1);",
  ],
  { cwd: root, timeout: 30000 },
);
console.log('BGE 中文语义复核已就绪。请重新打开工作台和助手。');
