import { secureOutput } from './windows-permissions.ts';
import { dataRoot } from './layout.ts';
import { restrictNewDirectory } from './windows-permissions.ts';
import { join, dirname } from 'node:path';
import { randomUUID, randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  writeFileSync,
  readFileSync,
  mkdtempSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { handoff, receive, snapshotCopy, recoverHandoff } from '../storage/portable.ts';
import { openLocalProject, writeJson, type LocalProjectSettings } from './local-project.ts';
import { authorizedRoot, scanSource, localPath } from './source-package.ts';

function trustedFile(path: string, max: number) {
  if (!localPath(path)) throw Error('INVALID_PATH');
  const st = lstatSync(path);
  if (!st.isFile() || st.nlink !== 1 || st.size > max) throw Error('INVALID_PATH');
  return path;
}
export async function importCopy(
  receipt: string,
  keyPath: string,
  destination: string,
  agent: string,
) {
  if (!localPath(destination) || existsSync(destination)) throw Error('DESTINATION_EXISTS');
  const raw = readFileSync(trustedFile(receipt, 8192), 'utf8');
  let r;
  try {
    r = JSON.parse(raw);
  } catch {
    throw Error('INVALID_RECEIPT');
  }
  if (!r || !['copy', 'handoff'].includes(r.kind) ||
      ![r.owner, r.project, r.digest, r.origin].every(x => typeof x === 'string' && x.length))
    throw Error('INVALID_RECEIPT');
  if (!localPath(keyPath) || lstatSync(keyPath).size !== 32) throw Error('INVALID_KEY');
  const file = trustedFile(join(dirname(receipt), 'project.pm'), 256 * 1024 * 1024);
  const key = readFileSync(trustedFile(keyPath, 32));
  let staging: string | undefined;
  try {
    if (key.length !== 32) throw Error('INVALID_KEY');
    staging = mkdtempSync(join(dirname(destination), '.hetu-import-'));
    const path = join(staging, 'data');
    restrictNewDirectory(staging);
    const info = await receive({
      file,
      key,
      destination: path,
      owner: r.owner,
      project: r.project,
      digest: r.digest,
      origin: r.origin,
      parent: r.parent,
    });
    openLocalProject(
      path,
      { workspace: r.owner, project: r.project, agent, canWrite: true, canCreate: true },
      undefined,
      false,
      '',
      true,
    );
    if (existsSync(destination)) throw Error('DESTINATION_EXISTS');
    renameSync(path, destination);
    openLocalProject(destination);
    return {
      message:
        '已导入 ' +
        info.records +
        ' 条记录。源码保存在新目录的 source.zip，请核对后解压到单独的工作目录，重新连接 Agent。',
    };
  } finally {
    key.fill(0);
    if (staging) rmSync(staging, { recursive: true, force: true });
  }
}
export async function publishProject(
  root: string,
  s: LocalProjectSettings,
  kind: 'clean' | 'copy' | 'handoff',
  folder: string,
  exclude: string[],
  digest: string,
  confirm: string,
  outputFolder = '',
) {
  const { zip, manifest } = scanSource(folder, root, exclude);
  if (manifest.digest !== digest) throw Error('SOURCE_CHANGED');
  if (kind === 'handoff' && confirm !== '移交 ' + s.project) throw Error('CONFIRM_REQUIRED');
  const id = randomUUID();
  const out = outputFolder ? authorizedRoot(outputFolder, root) : join(root, 'exports'),
    keys = join(root, 'transfer-keys');
  secureOutput(keys);
  if(!outputFolder) secureOutput(out);
  const dir = join(out,id);
  secureOutput(dir);
  const sourceZip = join(dir, 'source.zip');
  writeFileSync(sourceZip, zip, { flag: 'wx', mode: 0o600 });
  if (kind === 'clean') return { dir, message: '已导出 ' + sourceZip + ' · ' + digest };
  const key = randomBytes(32),
    keyPath = join(keys, id + '.key');
  writeFileSync(keyPath, key, { flag: 'wx', mode: 0o600 });
  const scope = { owner: s.workspace, project: s.project };
  const dbPath = join(dataRoot(root), 'memory.sqlite'),
    output = join(dir, 'project.pm');
  try {
    const opts = {
      ...scope,
      dbPath,
      blobRoot: join(dataRoot(root), 'blobs'),
      device: id,
      output,
      key,
      sourceZip,
      approvedSourceHash: digest,
    };
    const result = await (kind === 'handoff' ? handoff(opts) : snapshotCopy(opts)).catch((e) => {
      if (e.message === 'HANDOFF_COMMITTED_USE_RECOVER') return recoverHandoff(dbPath, output, key);
      throw e;
    });
    writeJson(join(dir, 'receipt.json'), { kind, ...scope, ...result });
    return {
      dir,
      keyPath,
      message:
        (kind === 'handoff' ? '原库已只读。' : '原库可继续工作。') +
        '项目包和回执在 ' +
        dir +
        ' 。通过另一条可信渠道单独传送密钥 ' +
        keyPath,
    };
  } finally {
    key.fill(0);
    rmSync(sourceZip, { force: true });
  }
}
