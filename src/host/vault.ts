import { createHash, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { lstatSync, mkdirSync, realpathSync, writeFileSync, readFileSync } from 'node:fs';
import { restrictNewDirectory } from './windows-permissions.ts';
import { regular } from './layout.ts';

function secureDirectory(path: string) {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const stat = lstatSync(path);
    if (!stat.isDirectory() || (process.platform !== 'win32' && stat.mode & 0o077))
      throw Error('UNSAFE_DIRECTORY');
    return false;
  }
  restrictNewDirectory(path);
  return true;
}

export function privateHost(root: string) {
  const { HETU_PRIVATE_INSTALLATION, HETU_PRIVATE_KEY_FILE } = process.env;
  if (HETU_PRIVATE_INSTALLATION || HETU_PRIVATE_KEY_FILE)
    return { HETU_PRIVATE_INSTALLATION, HETU_PRIVATE_KEY_FILE };
  const home = join(homedir(), '.hetu');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!lstatSync(home).isDirectory()) throw Error('UNSAFE_DIRECTORY');
  const parent = join(home, 'private');
  secureDirectory(parent);
  const id = createHash('sha256')
    .update(realpathSync(root))
    .update(readFileSync(join(root, 'public.pem')))
    .digest('hex');
  const install = join(parent, id),
    key = join(install, 'host.key');
  if (secureDirectory(install))
    writeFileSync(key, randomBytes(32), { flag: 'wx', mode: 0o600, flush: true });
  regular(key);
  const stats = lstatSync(key);
  if (stats.size !== 32 || (process.platform !== 'win32' && stats.mode & 0o077))
    throw Error('UNSAFE_KEY');
  secureDirectory(join(install, 'AgentMemory'));
  return { HETU_PRIVATE_INSTALLATION: install, HETU_PRIVATE_KEY_FILE: key };
}
