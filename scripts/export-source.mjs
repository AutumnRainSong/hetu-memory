// Clean source archive of a fixed commit. Never read working tree data or include Git history.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
const destination = process.argv[2];
if (!destination || !destination.endsWith('.zip')) throw Error('Provide a new .zip path');
function git(...args) {
  return execFileSync('git', ['--literal-pathspecs', ...args], { maxBuffer: 64 * 1024 * 1024 });
}
const ref = git('rev-parse', '--verify', 'HEAD^{commit}').toString().trim();
const roots = new Set([
  '.gitignore',
  '.gitattributes',
  '.prettierrc',
  'README.md',
  'docs/SETUP.md',
  'docs/ENDPOINT.md',
  'docs/CONTINUITY.md',
  'src/host/WindowsAcl.cs',
  'docs/ADVANCED.md',
  'docs/ARCHITECTURE.md',
  'Start.cmd',
  'start.sh',
  'scripts/train-advisor.py',
  'scripts/train-bge.py',
  'models/bge/assets.json',
  'models/bge/head.json',
  'models/bge/BGE-LICENSE.txt',
  'models/bge/package.json',
  'models/bge/package-lock.json',
  'models/bge/inference.mjs',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'tsconfig.typetest.json',
  'eslint.config.mjs',
  'vitest.config.ts',
]);
const files = [];
for (const entry of git('ls-tree', '-rz', ref).toString('utf8').split('\0')) {
  if (!entry) continue;
  const [header, file, ...extra] = entry.split('\t');
  const [mode, type, oid] = header.split(' ');
  if (
    !roots.has(file) &&
    !/^(src|tests|scripts|schemas)\/[a-zA-Z0-9_./-]+\.(ts|mjs|json)$/.test(file)
  )
    continue;
  if (
    extra.length ||
    !['100644', '100755'].includes(mode) ||
    type !== 'blob' ||
    /(^|\/)(AgentMemory|\.hetu|credentials|secrets|\.env|cache|blobs)([/.]|$)/i.test(file)
  )
    throw Error('Unsafe export path: ' + file);
  const content = new TextDecoder('utf8', { fatal: true }).decode(git('cat-file', 'blob', oid));
  if (
    /\0|-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|(?:gh[pousr]_|github_pat_|sk-)[a-zA-Z0-9_-]{24,}|AKIA[A-Z0-9]{16}|(?:token|api[_-]?key|password)\s*["']?\s*[:=]\s*["'][^"'\s]{16,}["']|https?:\/\/[^\s/]+:[^\s/]+@/i.test(
      content,
    )
  )
    throw Error('Review sensitive content: ' + file);
  files.push(file);
}
if (!files.includes('package.json') || !files.includes('src/storage/migrate.ts'))
  throw Error('Unexpected project');
const zip = git('archive', '--format=zip', ref, '--', ...files);
writeFileSync(resolve(destination), zip, { flag: 'wx', mode: 0o600 });
console.log(
  JSON.stringify({
    ref,
    files: files.length,
    sha256: createHash('sha256').update(zip).digest('hex'),
  }),
);
