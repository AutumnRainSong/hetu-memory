import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';

// Use the same native code in Windows integration tests and the release build.
// Workstations with no C++ toolchain retain the existing source-only fallback.
export function buildAcl(output, optional = false) {
  const finder = join(
    process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
    'Microsoft Visual Studio',
    'Installer',
    'vswhere.exe',
  );
  const vs = existsSync(finder)
    ? execFileSync(
        finder,
        [
          '-latest',
          '-products',
          '*',
          '-requires',
          'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
          '-property',
          'installationPath',
        ],
        { encoding: 'utf8' },
      ).trim()
    : '';
  if (!vs) {
    if (optional) return;
    throw Error('Windows packaging requires Visual Studio C++ x64 build tools');
  }
  mkdirSync(dirname(output), { recursive: true });
  execFileSync(process.env.ComSpec, ['/d', '/c', 'scripts\\build-acl.cmd', output], {
    env: { ...process.env, HETU_VC_ENV: join(vs, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat') },
    stdio: 'inherit',
  });
}
if (process.argv[2] === '--test' && process.platform === 'win32') {
  buildAcl(
    join('node_modules', '.cache', 'hetu', 'HeTuAclFast.exe'),
    process.env.GITHUB_ACTIONS !== 'true',
  );
}
