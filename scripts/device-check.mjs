import { runtimeOptions } from '../src/host/runtime-options.ts';
// This smoke test never opens an existing library, reads a real conversation or sends a report.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir, release } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { connectionFile } from '../src/host/guard.ts';
import { randomUUID } from 'node:crypto';
import { build } from '../src/host/continuity.ts';
import { openLocalProject, defaultProjectSettings } from '../src/host/local-project.ts';
import { localDecision, modelHealth } from '../src/coordination/semantic.ts';

const app = fileURLToPath(new URL('../', import.meta.url));
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'HeTu-check-')));
const report = {
  build,
  os: process.platform,
  version: release(),
  target17763: process.platform === 'win32' && release().split('.')[2] === '17763',
  status: 'FAIL',
  checks: [],
};
const options = runtimeOptions;
const env = { ...process.env, HOME: scratch, USERPROFILE: scratch };
for (const k of Object.keys(env)) if (k.startsWith('HETU_')) delete env[k];
for (const k of Object.keys(process.env)) if (k.startsWith('HETU_')) delete process.env[k];
const message = '河图自检记录：文件分片并行上传';
try {
  if (process.platform === 'win32') {
    report.step = 'desktop';
    execFileSync(join(app, 'HeTu.exe'), ['--smoke'], {
      env,
      timeout: 90000,
      cwd: scratch,
      stdio: 'pipe',
    });
    assert.ok(existsSync(join(scratch, '.hetu', 'projects', 'my-project', 'memory.sqlite')));
    report.checks.push('desktop');
  }
  report.step = 'model';
  const result = await localDecision('实现文件分片并行上传');
  const health = modelHealth();
  report.nativeReady = health.nativeReady;
  report.semantic = result.semantic || 'local';
  if (report.target17763) assert.equal(health.nativeReady, false);
  if (!health.nativeReady) {
    assert.equal(health.loaded, false);
    assert.equal(health.failures, 0);
    assert.ok(!['checked', 'adjusted'].includes(result.semantic));
  }
  report.checks.push('model');
  report.step = 'workspace';
  const folder = join(scratch, '项目 A'),
    root = join(scratch, 'settings');
  mkdirSync(folder);
  openLocalProject(root, defaultProjectSettings, undefined, false, '', false, folder);
  assert.ok(existsSync(join(folder, '.hetu', 'memory.sqlite')));
  report.checks.push('workspace');
  for (const name of ['remember', 'recall']) {
    report.step = name;
    const { agentEnv } = openLocalProject(root, undefined, 'mcp', true, name);
    const proc = spawn(process.execPath, [...options, join(app, 'src/host/stdio.ts')], {
      env: { ...env, ...agentEnv, HETU_LOCAL_MCP: '1' },
      windowsHide: true,
      timeout: 30000,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const closed = once(proc, 'close');
    try {
      const stream = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
      async function rpc(id, method, params = {}) {
        proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        const frame = JSON.parse((await stream.next()).value);
        assert.equal(frame.id, id);
        assert.ok(frame.result && !frame.result.isError);
        return frame.result;
      }
      await rpc(1, 'initialize');
      const answer = await rpc(2, 'tools/call', {
        name,
        arguments: name === 'remember' ? { text: message } : { query: '分片' },
      });
      if (name === 'recall') assert.ok(answer.content[0].text.includes('分片'));
      report.checks.push(name);
    } finally {
      proc.stdin.end();
      const [code] = await closed;
      assert.equal(code, 0);
    }
  }
  // Exercise the real short-lived hook against this disposable project only.
  report.step = 'hook';
  const id = randomUUID();
  openLocalProject(root, undefined, 'claude', true, 'check');
  writeFileSync(connectionFile(root, folder, 'claude'), JSON.stringify({client:'claude',alias:'check',id}),{flag:'wx',mode:0o600});
  report.hookMs = [];
  for (let i=0;i<3;i++) {
    const start=performance.now();
    const answer=execFileSync(process.execPath,[...options,join(app,'src/host/hook.ts'),root,folder,'claude','check'],{
      env:{...env,HETU_ADVICE:'0',HETU_TOKEN_CAP:'invalid'},
      input:JSON.stringify({cwd:folder,session_id:'check-'+i,hook_event_name:'UserPromptSubmit',prompt:'分片'}),
      windowsHide:true,encoding:'utf8',timeout:15000,stdio:'pipe',
    });
    report.hookMs.push(Math.round(performance.now()-start));
    assert.ok(JSON.parse(answer).hookSpecificOutput.additionalContext.includes('分片'));
  }
  const logs = join(root, 'logs');
  const events = readdirSync(logs).filter(f => f.endsWith('.jsonl'))
    .flatMap(f => readFileSync(join(logs,f),'utf8').trim().split('\n').map(line => JSON.parse(line)));
  report.budgetFallbacks = events.filter(e => e.event === 'hook.budget' && e.code === 'INVALID_TOKEN_CAP').length;
  assert.equal(report.budgetFallbacks, 3);
  report.checks.push('hook');
  report.status = 'PASS';
  delete report.step;
} catch (e) {
  const acl=String(e.stderr||'').match(/UNSAFE_FILE ([A-Za-z]+Exception)/);
  report.code = acl ? 'ACL_'+acl[1] : /^[A-Z0-9_]+$/.test(e.code || '') ? e.code : 'CHECK_FAILED';
  process.exitCode = 1;
} finally {
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    report.cleanup = 'incomplete';
    process.exitCode = 1;
    report.status = 'FAIL';
  }
  const output = JSON.stringify(report, null, 2);
  console.log(output);
  if (!process.argv.includes('--ci')) {
    const file = join(tmpdir(), 'HeTu-check-' + Date.now() + '.json');
    writeFileSync(file, output, { mode: 0o600, flag: 'wx' });
    console.log('报告保存在 ' + file);
    if (process.platform === 'win32')
      spawn('notepad.exe', [file], { detached: true, stdio: 'ignore' }).unref();
  }
  process.exit(process.exitCode || 0);
}
