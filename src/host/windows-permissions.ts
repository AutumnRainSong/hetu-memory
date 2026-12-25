import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { lstatSync } from 'node:fs';

// Only use on newly created HeTu-managed directories, before writing secrets.
// Never replace permissions on the user's working tree or a shared parent.
let user: string | undefined;
export function restrictNewDirectory(directory: string) {
  if (process.platform !== 'win32') return;
  const stat = lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory() || !process.env.SystemRoot)
    throw Error('UNSAFE_DIRECTORY');
  const system = join(process.env.SystemRoot, 'System32');
  const run = (name: string, args: string[]) =>
    execFileSync(join(system, name + '.exe'), args, {
      windowsHide: true,
      timeout: 8000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  user ??= run('whoami', ['/user', '/fo', 'csv', '/nh']).match(/S-1-\d+(?:-\d+){1,15}/i)?.[0];
  if (!user) throw Error('UNSAFE_DIRECTORY');
  const ids = new Set([user, 'S-1-5-18', 'S-1-5-32-544']);
  run('icacls', [
    directory,
    '/inheritance:r',
    '/grant:r',
    ...Array.from(ids, (sid) => '*' + sid + ':(OI)(CI)F'),
    '/Q',
  ]);
}
