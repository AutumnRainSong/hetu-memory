// Disposable sandbox. No external model, project database or Agent runtime is used.
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskBoard } from '../src/coordination/tasks.ts';
import { SqliteStorageProvider } from '../src/storage/sqlite-provider.ts';
import { runMigrations } from '../src/storage/migrate.ts';
import { sessionCommand } from '../src/storage/persist.ts';
const dir = mkdtempSync(join(tmpdir(), 'hetu-demo-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const owner = 'demo',
  project = '河图记忆 · 演示项目',
  dbPath = join(dir, 'memory.sqlite'),
  blobRoot = join(dir, 'blobs');
const sp = new SqliteStorageProvider({ dbPath, blobRoot });
runMigrations(sp.raw);
const authContext = {
  agentId: '小河',
  ownerId: owner,
  projectIds: [project],
  maxSensitivity: 'restricted',
  capabilities: ['memory:write'],
  canReadGlobal: false,
};
const grant = {
  aud: 'hetu-dashboard',
  tasks: ['read', 'create'],
  authContext,
  jti: 'demo',
  exp: Math.floor(Date.now() / 1000) + 7200,
};
const actor = (id) =>
  new TaskBoard(sp.raw, owner, project, () => ({
    auth: { ...authContext, agentId: id },
    instance: 'demo',
    grants: ['create', 'assign', 'dispatch', 'execute', 'host', 'accept'],
  }));
const board = actor('小河');
for (const id of ['小河', '小洛']) {
  sp.raw.prepare('INSERT INTO agent_state(agent_id,owner_id) VALUES(?,?)').run(id, owner);
  sp.raw.prepare('INSERT INTO agent_membership VALUES(?,?)').run(id, project);
}
const goals = [
  '验证跨会话检索，核对中英文关键词是否都能找到来源。',
  '整理新成员接手项目所需的决策记录。',
  '检查迁移包中的项目记录、归档文件和校验值。',
  '复核两台设备之间的交接记录，确认原设备已锁定。',
  '测试恢复中断的任务，检查是否重复派发。',
  '确定第一版发布范围和验收清单。',
];
for (const [i, text] of goals.entries()) {
  const { revisionId } = await sp.persistMemory(sessionCommand(owner, project, text), () => grant);
  const t = board.create('demo-' + i, revisionId);
  if (i === 0) continue;
  const id = i === 2 ? '小河' : '小洛',
    assignee = actor(id);
  board.assign(t.id, 1, id);
  if (i === 1) continue;
  const run = assignee.started(board.dispatch(t.id).id, 'event-' + i);
  if (i === 2) continue;
  const checkpoint = assignee.checkpoint(t.id, 3, run.id, run.fence, revisionId, i !== 3);
  if (i === 5) board.finish(t.id, checkpoint.revision, 'accept');
}
sp.close();
const pair = generateKeyPairSync('ed25519');
const keyFile = join(dir, 'public.pem');
writeFileSync(keyFile, pair.publicKey.export({ format: 'pem', type: 'spki' }));
const payload = Buffer.from(JSON.stringify(grant)).toString('base64url');
Object.assign(process.env, {
  HETU_ADVICE: '1',
  HETU_DB: dbPath,
  HETU_OWNER: owner,
  HETU_PROJECT: project,
  HETU_BLOBS: blobRoot,
  HETU_PUBLIC_KEY: keyFile,
  HETU_GRANT:
    payload + '.' + sign(null, Buffer.from(payload), pair.privateKey).toString('base64url'),
});
await import('../src/host/dashboard.ts');
