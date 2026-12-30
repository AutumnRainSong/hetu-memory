// Applied before each spec (and its imports). Child processes inherit the same
// disposable home, including ones started without an explicit env override.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const home = realpathSync(mkdtempSync(join(tmpdir(), 'hetu-vitest-')));
process.env.HOME = process.env.USERPROFILE = home;
for (const key of Object.keys(process.env)) {
  if (/^HETU_/i.test(key) && key !== 'HETU_CHROME') delete process.env[key];
}
if (realpathSync(homedir()) !== home) throw Error('TEST_HOME_NOT_ISOLATED');
afterAll(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
