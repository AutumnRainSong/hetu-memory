import { readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { handoff, receive, recoverHandoff } from '../storage/portable.ts';
import { env } from './runtime.ts';

async function main() {
  const [op, path, extra] = process.argv.slice(2);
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
  if (op === 'recover') return recoverHandoff(env('DB'), path, key, base);
  const scope = { base, owner: env('OWNER'), project: env('PROJECT'), key };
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
  .then((data) => console.log(JSON.stringify(data)))
  .catch((e) => {
    console.error(
      e instanceof Error && /^[A-Z_]+$/.test(e.message) ? e.message : 'TRANSFER_FAILED',
    );
    process.exitCode = 1;
  });
