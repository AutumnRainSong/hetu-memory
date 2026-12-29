import { readJsonFile } from './read-json.ts';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from '../storage/sqlite.ts';
import { restrictNewDirectory } from './windows-permissions.ts';

export type Location = { folder: string; localId?: string };

export function regular(file: string) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw Error('UNSAFE_FILE');
}

export function location(root: string): Location {
  const file = join(root, 'worktree.json');
  const pending = join(root, 'relocation.pending.json');
  if (existsSync(pending)) {
    regular(pending);
    const next = readJsonFile(pending);
    const old = new DatabaseSync(join(root, 'memory.sqlite'), { readOnly: true });
    try {
      if (old.prepare("SELECT 1 FROM sqlite_master WHERE name='hetu_relocated'").get()) {
        if (!old.prepare('SELECT 1 FROM hetu_relocated WHERE id=?').get(next.localId))
          throw Error('INVALID_PROJECT');
        renameSync(pending, file);
      }
    } finally {
      old.close();
    }
  }
  if (!existsSync(file)) return { folder: '' };
  regular(file);
  const value = readJsonFile(file);
  if (!isAbsolute(value.folder) || ('localId' in value && !/^[a-f0-9-]{36}$/.test(value.localId)))
    throw Error('INVALID_PROJECT');
  return value;
}

export function workspaceData(folder: string, id: string) {
  const dir = join(folder, '.hetu');
  if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) throw Error('UNSAFE_DIRECTORY');
  const marker = join(dir, 'workspace.id');
  regular(marker);
  if (readFileSync(marker, 'utf8') !== id) throw Error('WORKSPACE_CONFLICT');
  regular(join(dir, 'memory.sqlite'));
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = join(dir, 'memory.sqlite' + suffix);
    if (lstatSync(sidecar, { throwIfNoEntry: false })) regular(sidecar);
  }
  if (!lstatSync(join(dir, 'blobs')).isDirectory()) throw Error('UNSAFE_DIRECTORY');
  return dir;
}

export function dataRoot(root: string) {
  const { folder, localId } = location(root);
  return localId ? workspaceData(folder, localId) : root;
}

export function createWorkspace(folder: string) {
  const dir = join(folder, '.hetu');
  if (!isAbsolute(folder) || realpathSync(folder) !== folder) throw Error('INVALID_FOLDER');
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw Error('WORKSPACE_CONFLICT');
    throw e;
  }
  restrictNewDirectory(dir);
  const localId = randomUUID();
  writeFileSync(join(dir, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 });
  writeFileSync(join(dir, 'workspace.id'), localId, { flag: 'wx', mode: 0o600 });
  return { dir, localId, folder };
}
