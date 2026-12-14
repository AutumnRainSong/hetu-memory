import { lifecycle, log, reason } from './log.ts';
lifecycle('portable');
import { readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import {
  exportFloor,
  mergeBranches,
  handoff,
  receive,
  recoverHandoff,
} from '../storage/portable.ts';
import { env } from './runtime.ts';

async function main() {
  const [op, path, extra] = process.argv.slice(2);
  if (['keygen', 'recover', 'floor', 'merge', 'handoff', 'receive'].includes(op))
    log('portable.' + op, 'start');
  if (!path || extra) throw Error('EXPECTED_OPERATION_AND_PATH');
  if (op === 'keygen') {
    writeFileSync(path, randomBytes(32), { mode: 0o600, flag: 'wx' });
    return { created: true };
  }
  const key = readFileSync(env('TRANSFER_KEY'));
  if (key.length !== 32) throw Error('INVALID_KEY');
  const base =
    process.env.HETU_BASE_PACKAGE || process.env.HETU_BASE_HASH
      ? { file: env('BASE_PACKAGE'), digest: env('BASE_HASH') }
      : undefined;
  const floorDir = process.env.HETU_FLOOR_DIR === undefined ? undefined : env('FLOOR_DIR');
  if (op === 'recover') return recoverHandoff(env('DB'), path, key, base, floorDir);
  const floor =
    process.env.HETU_FLOOR_PACKAGE || process.env.HETU_FLOOR_HASH
      ? { file: env('FLOOR_PACKAGE'), digest: env('FLOOR_HASH') }
      : undefined;
  const scope = { base, floor, floorDir, owner: env('OWNER'), project: env('PROJECT'), key };
  if (op === 'floor')
    return exportFloor({
      ...scope,
      file: env('PACKAGE'),
      digest: env('PACKAGE_HASH'),
      output: path,
    });
  if (op === 'merge') {
    if (!base) throw Error('BASE_REQUIRED');
    return mergeBranches({
      ...scope,
      base,
      device: env('DEVICE'),
      origin: env('ORIGIN'),
      output: path,
      resolution: process.env.HETU_RESOLVED_ZIP
        ? {
            file: env('RESOLVED_ZIP'),
            digest: env('RESOLVED_HASH'),
            left: env('LEFT_SOURCE_HASH'),
            right: env('RIGHT_SOURCE_HASH'),
          }
        : undefined,
      left: { file: env('LEFT_PACKAGE'), digest: env('LEFT_HASH') },
      right: { file: env('RIGHT_PACKAGE'), digest: env('RIGHT_HASH') },
    });
  }
  if (op === 'handoff') {
    if (env('HANDOFF') !== 'HANDOFF_READ_ONLY') throw Error('EXPLICIT_HANDOFF_REQUIRED');
    return handoff({
      ...scope,
      dbPath: env('DB'),
      blobRoot: env('BLOBS'),
      device: env('DEVICE'),
      output: path,
      sourceZip: env('SOURCE_ZIP'),
      approvedSourceHash: env('SOURCE_HASH'),
    });
  }
  if (op === 'receive') {
    const previous = env('PARENT');
    return receive({
      ...scope,
      digest: env('PACKAGE_HASH'),
      origin: env('ORIGIN'),
      parent: previous === 'initial' ? null : previous,
      destination: path,
      file: env('PACKAGE'),
    });
  }
  throw Error('UNKNOWN_OPERATION');
}
main()
  .then((data) => {
    log('portable.run', 'ok');
    console.log(JSON.stringify(data));
  })
  .catch((e) => {
    log('portable.run', 'error', { code: reason(e) });
    console.error(
      e instanceof Error && /^[A-Z_]+$/.test(e.message) ? e.message : 'TRANSFER_FAILED',
    );
    process.exitCode = 1;
  });
