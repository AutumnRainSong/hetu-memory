// Use the same npm CLI as the caller, including Windows paths containing spaces.
import { spawnSync } from 'node:child_process';
if (!process.env.npm_execpath) throw Error('RUN_VIA_NPM');
for (const step of ['build', 'typecheck', 'lint', 'schema:check', 'test']) {
  const result = spawnSync(process.execPath, [process.env.npm_execpath, 'run', step], {
    stdio: 'inherit',
    env: { ...process.env, R4_QA_STRICT: '1' },
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
