import { buildAcl } from './build-acl.mjs';
import { readdirSync, readFileSync, copyFileSync, cpSync, mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { compileRuntime } from './compile-runtime.mjs';
// Only copy runtime files for the target platform. Exclude dependency installers.
const bge = 'models/bge';
const win = process.platform === 'win32';
const out = 'HeTu';
const build = readFileSync('src/host/continuity.ts', 'utf8').match(/export const build = '(\d{8}\.\d+)'/)?.[1];
if (!build || !readFileSync('docs/HeTu-Guide.pdf').includes(Buffer.from('(HeTu-Windows-Guide ' + build + ')')))
  throw Error('操作说明书与候选构建号不一致，请更新手册正文和 PDF 主题。');
mkdirSync(out);
copyFileSync('docs/HeTu-Guide.pdf', join(out, 'HeTu-Guide.pdf'));
mkdirSync(join(out, 'runtime'));
const files = JSON.parse(readFileSync(join(bge, 'assets.json'), 'utf8'));
for (const name of [
  ...Object.keys(files),
  'assets.json',
  'inference.mjs',
  'BGE-LICENSE.txt',
  'node_modules/@huggingface/tokenizers',
  'node_modules/onnxruntime-common/package.json',
  'node_modules/onnxruntime-common/dist',
  'node_modules/onnxruntime-node/package.json',
  'node_modules/onnxruntime-node/dist',
  'node_modules/onnxruntime-node/bin/napi-v6/' + process.platform + '/' + process.arch,
]) {
  cpSync(join(bge, name), join(out, bge, name), { recursive: true });
}
if (win) {
  buildAcl(join(out,'runtime','HeTuAclFast.exe'));
  const compiler = join(
    process.env.WINDIR,
    'Microsoft.NET',
    'Framework64',
    'v4.0.30319',
    'csc.exe',
  );
  execFileSync(compiler, [
    '/nologo', '/target:exe', '/platform:x64', '/codepage:65001',
    '/out:' + join(out, 'runtime', 'HeTuAcl.exe'), join('src', 'host', 'WindowsAcl.cs'),
  ]);
  execFileSync(
    compiler,
    [
      '/nologo',
      '/target:winexe',
      '/codepage:65001',
      '/reference:System.Windows.Forms.dll',
      '/reference:System.Drawing.dll',
      '/reference:System.Web.Extensions.dll',
      '/reference:System.Xaml.dll',
      ...['WindowsBase', 'PresentationCore', 'PresentationFramework'].map(
        (name) => '/reference:' + join(dirname(compiler), 'WPF', name + '.dll'),
      ),
      '/platform:x64',
      '/win32manifest:' + join('scripts', 'HeTu.manifest'),
      '/win32icon:' + join('scripts', 'hetu.ico'),
      '/out:' + join(out, 'HeTu.exe'),
      join('scripts', 'HeTu.cs'),
      join('scripts', 'Glass.cs'),
      join('scripts', 'Workspace.cs'),
      ...readdirSync('scripts').filter(file => /^Workspace[.][A-Za-z]+[.]cs$/.test(file)).sort().map(file => join('scripts',file)),
    ],
    { stdio: 'inherit' },
  );
}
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
  'docs/images',
  'docs/SETUP.md',
  'docs/ENDPOINT.md',
  'docs/CONTINUITY.md',
  'docs/ADVANCED.md',
  'docs/ARCHITECTURE.md',
  'scripts/hetu.mjs',
  'scripts/require-runtime.mjs',
  'scripts/demo.mjs',
  'scripts/device-check.mjs',
  'scripts/connect.mjs',
  win ? 'Start.cmd' : 'start.sh',
]) {
  cpSync(entry, join(out, entry), { recursive: true });
}
for (const entry of ['README.md', 'docs/SETUP.md', 'docs/ENDPOINT.md']) {
  const path = join(out, entry);
  const from = entry === 'README.md' ? 'docs/HeTu-Guide.pdf' : '(HeTu-Guide.pdf)';
  const to = entry === 'README.md' ? 'HeTu-Guide.pdf' : '(../HeTu-Guide.pdf)';
  writeFileSync(path, readFileSync(path, 'utf8').replaceAll(from, to));
}
compileRuntime(out);
execFileSync(
  process.execPath,
  [process.env.npm_execpath, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit'],
  { cwd: out, stdio: 'inherit' },
);
execFileSync(exe, ['--disable-warning=ExperimentalWarning', join(out, 'scripts', 'hetu.mjs'), '--help'], {
  stdio: 'inherit',
});

if(win) {
  writeFileSync(join(out,'HeTu-Check.cmd'),[
    '@echo off','chcp 65001 >nul','"%~dp0runtime\\node.exe" --disable-warning=ExperimentalWarning "%~dp0scripts\\device-check.mjs"',
    'if errorlevel 1 echo Check failed. Please keep this window open.','pause',''
  ].join('\r\n'));
  execFileSync(exe,['--disable-warning=ExperimentalWarning',join(out,'scripts','device-check.mjs'),'--ci'],{stdio:'inherit'});
}
