import { createHash, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import {
  readdirSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
  readFileSync,
} from 'node:fs';
import { restrictNewDirectory, securePaths } from './windows-permissions.ts';
import { regular } from './layout.ts';

function secureDirectory(path: string) {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const stat = lstatSync(path);
    if (!stat.isDirectory()) throw Error('UNSAFE_DIRECTORY');
    return false;
  }
  restrictNewDirectory(path);
  return true;
}

export function privateHost(root: string, trustedCopy?: string) {
  const { HETU_PRIVATE_INSTALLATION, HETU_PRIVATE_KEY_FILE } = process.env;
  if (HETU_PRIVATE_INSTALLATION || HETU_PRIVATE_KEY_FILE)
    return { HETU_PRIVATE_INSTALLATION, HETU_PRIVATE_KEY_FILE };
  const home = join(homedir(), '.hetu');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!lstatSync(home).isDirectory()) throw Error('UNSAFE_DIRECTORY');
  const parent = join(home, 'private');
  const checks: string[] = [];
  if (!secureDirectory(parent)) checks.push(parent);
  const id = createHash('sha256')
    .update(realpathSync(root))
    .update(readFileSync(join(root, 'public.pem')))
    .digest('hex');
  const anchor = join(root, 'vault-id');
  const pinned = !!lstatSync(anchor, { throwIfNoEntry: false });
  if (pinned) regular(anchor);
  const legacy = join(parent, id);
  let install = legacy;
  if (pinned) {
    const pin = readFileSync(anchor, 'utf8');
    if (!/^[a-f0-9]{64}:[a-f0-9]{64}$/.test(pin)) throw Error('UNSAFE_KEY');
    install = join(parent, pin.slice(0, 64));
  } else {
    const existing = lstatSync(legacy, { throwIfNoEntry: false });
    if (existing && !existing.isDirectory()) throw Error('UNSAFE_DIRECTORY');
    const prior = join(legacy, 'AgentMemory');
    const notes = lstatSync(prior, { throwIfNoEntry: false });
    if (notes && !notes.isDirectory()) throw Error('UNSAFE_DIRECTORY');
    if (!notes || !readdirSync(prior).length)
      install = join(parent, randomBytes(32).toString('hex'));
    else if (!trustedCopy) throw Error('VAULT_CONFIRM_REQUIRED');
  }
  const key = join(install, 'host.key');
  const digest = () =>
    install.slice(-64) + ':' + createHash('sha256').update(readFileSync(key)).digest('hex');
  const created = !pinned && install !== legacy;
  if (created) {
    if (!secureDirectory(install)) throw Error('UNSAFE_DIRECTORY');
    writeFileSync(key, randomBytes(32), { flag: 'wx', mode: 0o600, flush: true });
    writeFileSync(anchor, digest(), {
      flag: 'wx',
      mode: 0o600,
      flush: true,
    });
  } else {
    if (!lstatSync(install).isDirectory()) throw Error('UNSAFE_DIRECTORY');
    regular(key);
    checks.push(install, key);
    if (pinned) checks.push(anchor);
  }
  const notes = join(install, 'AgentMemory');
  if (!secureDirectory(notes)) checks.push(notes);
  if (!created)
    for (const name of readdirSync(notes)) {
      if (/^[a-f0-9]{64}\.sqlite$/.test(name)) checks.push(join(notes, name));
    }
  securePaths(checks);
  regular(key);
  if (lstatSync(key).size !== 32) throw Error('UNSAFE_KEY');
  if (!pinned && !created) {
    if (!trustedCopy || !isAbsolute(trustedCopy)) throw Error('UNSAFE_KEY');
    regular(trustedCopy);
    if (
      lstatSync(trustedCopy).size !== 32 ||
      realpathSync(trustedCopy) === realpathSync(key) ||
      !readFileSync(trustedCopy).equals(readFileSync(key))
    )
      throw Error('UNSAFE_KEY');
    writeFileSync(anchor, digest(), { flag: 'wx', mode: 0o600, flush: true });
  }
  if (readFileSync(anchor, 'utf8') !== digest()) throw Error('UNSAFE_KEY');
  return { HETU_PRIVATE_INSTALLATION: install, HETU_PRIVATE_KEY_FILE: key };
}
