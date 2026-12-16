import { copyFileSync, cpSync, mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
const win = process.platform === 'win32';
const out = 'HeTu';
mkdirSync(out);
mkdirSync(join(out, 'runtime'));
const exe = join(out, 'runtime', win ? 'node.exe' : 'node');
copyFileSync(process.execPath, exe);
const license = join(dirname(process.execPath), win ? '.' : '..', 'LICENSE');
const target = join(out, 'runtime', 'LICENSE');
if (existsSync(license)) copyFileSync(license, target);
else {
  const res = await fetch(
    'https://raw.githubusercontent.com/nodejs/node/' + process.version + '/LICENSE',
  );
  if (!res.ok) throw Error('Missing Node license');
  writeFileSync(target, await res.text());
}
for (const entry of [
  'src',
  'schemas',
  'package.json',
  'package-lock.json',
  'README.md',
  'docs/SETUP.md',
  'docs/ADVANCED.md',
  'docs/ARCHITECTURE.md',
  'scripts/hetu.mjs',
  'scripts/demo.mjs',
  'scripts/connect.mjs',
  win ? 'Start.cmd' : 'start.sh',
]) {
  cpSync(entry, join(out, entry), { recursive: true });
}
execFileSync(
  process.execPath,
  [process.env.npm_execpath, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit'],
  { cwd: out, stdio: 'inherit' },
);
execFileSync(exe, ['--experimental-transform-types', join(out, 'scripts', 'hetu.mjs'), '--help'], {
  stdio: 'inherit',
});
