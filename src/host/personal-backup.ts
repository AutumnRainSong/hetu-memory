import { dataRoot } from './layout.ts';
// A personal archive is restored into a fresh directory, never merged or used as a transfer package.
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
  generateKeyPairSync,
} from 'node:crypto';
import { join, dirname, isAbsolute } from 'node:path';
import {
  lstatSync,
  openSync, readSync, closeSync, fstatSync, constants,
  writeFileSync,
  mkdirSync,
  rmSync,
  readdirSync,
  renameSync,
  mkdtempSync,
  existsSync,
} from 'node:fs';
import { DatabaseSync } from '../storage/sqlite.ts';
import type { Db } from '../storage/migrate.ts';
import { authorizedRoot } from './source-package.ts';
import { projects } from './workspaces.ts';
import { restrictNewDirectory, secureLibrary } from './windows-permissions.ts';
import { openLocalProject } from './local-project.ts';

const marker = Buffer.from('HeTuPersonal1');
const limit = 64 * 1024 * 1024;
const safe = (s: string) =>
  s === 'project.json' ||
  s === 'memory.sqlite' ||
  s === 'original.key' ||
  (/^blobs(?:\/[A-Za-z0-9_.-]+)+$/.test(s) &&
    s
      .split('/')
      .every(
        (part) => !part.endsWith('.') && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(part),
      ));
function read(file: string, max: number) {
  const st = lstatSync(file);
  if (!isAbsolute(file) || !st.isFile() || st.nlink !== 1) throw Error('INVALID_PATH');
  if (st.size > max) throw Error('BACKUP_SIZE');
  const fd = openSync(file,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const same=()=>{
      const current=fstatSync(fd);
      if(!current.isFile() || current.nlink!==1 || st.dev!==current.dev || st.ino!==current.ino ||
        st.size!==current.size || st.ctimeMs!==current.ctimeMs) throw Error('INVALID_PATH');
    };
    same();
    const buf=Buffer.alloc(st.size);
    for(let at=0;at<buf.length;){
      const len=readSync(fd,buf,at,buf.length-at,at);
      if(!len)throw Error('INVALID_PATH');
      at+=len;
    }
    same();
    return buf;
  } finally {closeSync(fd);}
}
export function savePersonal(db: Db, root: string, folder: string) {
  const destination = authorizedRoot(folder, root);
  const scratch = mkdtempSync(join(root, '.snapshot-'));
  const keys = join(root, 'transfer-keys');
  mkdirSync(keys, { recursive: true, mode: 0o700 });
  if (!lstatSync(keys).isDirectory()) throw Error('INVALID_PATH');
  const id = randomUUID(),
    keyPath = join(keys, id + '.key'),
    file = join(destination, 'HeTu-' + id + '.hetubak');
  const key = randomBytes(32);
  try {
    const entries: [string, string][] = [];
    let used = 0;
    function include(name: string, from = root) {
      if (!safe(name) || entries.length >= 10000) throw Error('BACKUP_SIZE');
      const bytes = read(join(from, name), limit - used);
      used += bytes.length;
      entries.push([name, bytes.toString('base64')]);
    }
    const storage = dataRoot(root);
    function walk(prefix: string) {
      const dir = join(storage,prefix);
      if (!lstatSync(dir).isDirectory() || prefix.length > 1024) throw Error('INVALID_PATH');
      for (const item of readdirSync(dir, { withFileTypes: true })) {
        const name = prefix + '/' + item.name;
        if (item.isDirectory()) walk(name);
        else include(name,storage);
      }
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      if (db.prepare("SELECT 1 FROM tasks WHERE state='RUNNING' LIMIT 1").get())
        throw Error('OPEN_TASKS');
      const connection = new DatabaseSync(join(dataRoot(root), 'memory.sqlite'));
      try {
        connection.prepare('VACUUM INTO ?').run(join(scratch, 'memory.sqlite'));
      } finally {
        connection.close();
      }
      const snapshot = new DatabaseSync(join(scratch, 'memory.sqlite'));
      try {
        snapshot.exec('PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON');
        snapshot.exec(
          'DELETE FROM observation;DELETE FROM observed_files;DELETE FROM work_presence;DELETE FROM work_drafts;DELETE FROM memory_access;UPDATE memory_basis SET fetched=NULL,ticket=NULL,execution=NULL',
        );
      } finally {
        snapshot.close();
      }
      include('memory.sqlite', scratch);
      include('project.json');
      if (existsSync(join(root, 'original.key'))) include('original.key');
      walk('blobs');
    } finally {
      db.exec('ROLLBACK');
    }
    const iv = randomBytes(12),
      c = createCipheriv('aes-256-gcm', key, iv);
    c.setAAD(marker);
    const data = Buffer.concat([c.update(JSON.stringify(entries), 'utf8'), c.final()]);
    writeFileSync(keyPath, key, { flag: 'wx', mode: 0o600 });
    writeFileSync(file, Buffer.concat([marker, iv, c.getAuthTag(), data]), {
      flag: 'wx',
      mode: 0o600,
    });
    return { file, keyPath, message: '个人记忆备份已生成。请分开保管备份和密钥，仅限本人恢复。' };
  } finally {
    key.fill(0);
    rmSync(scratch, { recursive: true, force: true });
  }
}
export function restorePersonal(file: string, keyPath: string) {
  const bytes = read(file, 96 * 1024 * 1024),
    key = read(keyPath, 32);
  const n = marker.length;
  let entries;
  try {
    if (!bytes.subarray(0, n).equals(marker)) throw Error('INVALID_BACKUP');
    const d = createDecipheriv('aes-256-gcm', key, bytes.subarray(n, n + 12));
    d.setAAD(marker);
    d.setAuthTag(bytes.subarray(n + 12, n + 28));
    entries = JSON.parse(
      Buffer.concat([d.update(bytes.subarray(n + 28)), d.final()]).toString('utf8'),
    );
    if (!Array.isArray(entries) || entries.length > 10000) throw Error('INVALID_BACKUP');
  } catch {
    throw Error('INVALID_BACKUP');
  } finally {
    key.fill(0);
  }
  mkdirSync(projects(), { recursive: true, mode: 0o700 });
  const temp = mkdtempSync(join(projects(), '.restore-')),
    target = join(projects(), 'restored-' + randomUUID());
  try {
    restrictNewDirectory(temp);
    mkdirSync(join(temp, 'blobs'), { mode: 0o700 });
    let total = 0;
    for (const [name, value] of entries) {
      if (typeof name !== 'string' || typeof value !== 'string' || !safe(name))
        throw Error('INVALID_BACKUP');
      const path = join(temp, name),
        data = Buffer.from(value, 'base64');
      total += data.length;
      if (total > limit) throw Error('BACKUP_SIZE');
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, data, { flag: 'wx', mode: 0o600 });
    }
    const db = new DatabaseSync(join(temp, 'memory.sqlite'));
    try {
      db.exec('PRAGMA trusted_schema=OFF');
      if (
        db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' ||
        db.prepare('PRAGMA foreign_key_check').get() ||
        db.prepare("SELECT 1 FROM sqlite_master WHERE name='transferred'").get()
      )
        throw Error('INVALID_BACKUP');
    } finally {
      db.close();
    }
    const pair = generateKeyPairSync('ed25519');
    writeFileSync(
      join(temp, 'project-signing-key.pem'),
      pair.privateKey.export({ format: 'pem', type: 'pkcs8' }),
      { mode: 0o600, flag: 'wx' },
    );
    writeFileSync(
      join(temp, 'public.pem'),
      pair.publicKey.export({ format: 'pem', type: 'spki' }),
      { flag: 'wx' },
    );
    secureLibrary(temp, true);
    openLocalProject(temp);
    renameSync(temp, target);
    return { target, message: '已恢复为独立记忆库。请核对内容、重新关联工作目录并授权 Agent。' };
  } finally {
    rmSync(temp, { force: true, recursive: true });
  }
}
