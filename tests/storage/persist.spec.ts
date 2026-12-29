import { it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStorageProvider } from '../../src/storage/sqlite-provider.ts';
import { rollbackTo, runMigrations } from '../../src/storage/migrate.ts';
import type { PersistMemoryCommand } from '../../src/storage/persist.ts';
import type { AuthContext } from '../../src/auth/context.ts';
const a: AuthContext = {
  agentId: 'a',
  ownerId: 'o',
  projectIds: ['p', 'q'],
  capabilities: ['memory:write', 'memory:minimize', 'memory:revive', 'memory:purge'],
  maxSensitivity: 'restricted',
  canReadGlobal: false,
};
const principal = () => ({ authContext: a, jti: 'j', exp: 4102444800 });
const cmd = (project = 'p', content = '河图 memory'): PersistMemoryCommand => ({
  scope: {
    owner_id: 'o',
    agent_id: null,
    layer: 'project',
    project_id: project,
    visibility: 'project_agents',
    shared_with: [],
  },
  content,
  sensitivity: 'normal',
  modality: 'text',
  provenance: { method: 'rule', confidence: 1, source_refs: [] },
  relations: [],
  outboxIntents: [{ kind: 'index' }],
});
let sp: SqliteStorageProvider, root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hetu-'));
  sp = new SqliteStorageProvider({ blobRoot: root });
  runMigrations(sp.raw);
  sp.raw.exec(
    "INSERT INTO agent_state(agent_id,owner_id) VALUES('a','o');INSERT INTO agent_membership VALUES('a','p'),('a','q')",
  );
});
afterEach(() => {
  sp.close();
  rmSync(root, { recursive: true, force: true });
});
const count = (name: string) => sp.raw.prepare('SELECT COUNT(*) AS n FROM ' + name).get()?.n;
it('retries only a visible unchanged save and never recreates a purged request', async () => {
  const key = 'demo-retry';
  const first = await sp.remember(cmd(),principal,key);
  expect(await sp.remember(cmd(),principal,key)).toEqual(first);
  expect(count('outbox')).toBe(1);
  await expect(sp.remember(cmd('p','different'),principal,key)).rejects.toThrow('REQUEST_CONFLICT');
  expect((await sp.remember(cmd('q'),principal,key)).nodeId).not.toBe(first.nodeId);
  expect((await sp.remember(cmd(),principal,'another')).nodeId).not.toBe(first.nodeId);
  expect(await sp.purge(first.nodeId,a,'user',{expectedRevision:first.revisionId})).toMatchObject({ok:true});
  await expect(sp.remember(cmd(),principal,key)).rejects.toThrow('REQUEST_CONFLICT');
  expect(count('nodes')).toBe(2);
  sp.raw.exec("DELETE FROM agent_membership WHERE project_id='q'");
  await expect(sp.remember(cmd('q'),principal,key)).rejects.toThrow('PERMISSION_DENIED');
});

it('同项目去重，跨项目隔离，BM25 按可见域计分', async () => {
  await sp.persistMemory(cmd(), principal);
  await sp.persistMemory(cmd(), principal);
  await sp.persistMemory(cmd('q'), principal);
  expect(count('blob_objects')).toBe(2);
  expect(count('blob_refs')).toBe(3);
  expect(count('outbox')).toBe(3);
  const auth = { ...a, projectIds: ['p'] };
  const hits = await sp.query({ text: 'MEMORY' }, auth);
  expect(hits).toHaveLength(2);
  expect(hits[0].score).toBeGreaterThan(0);
  expect(await sp.query({ text: 'memory MEMORY' }, auth)).toEqual(hits);
  expect(await sp.query({ text: '河图' }, auth)).toHaveLength(2);
});
it.each([
  'DELETE FROM agent_membership',
  'UPDATE agent_state SET disabled=1',
  "INSERT INTO token_revocation VALUES('j',1,4102444800)",
])('T2 权限变化 %s 不发布', async (sql) => {
  let calls = 0;
  await expect(
    sp.persistMemory(cmd(), () => {
      if (++calls === 2) sp.raw.exec(sql);
      return principal();
    }),
  ).rejects.toThrow('PERMISSION_DENIED');
  for (const table of ['nodes', 'search_terms', 'outbox', 'blob_refs'])
    expect(count(table)).toBe(0);
  expect(count('blob_cleanup_tasks')).toBe(1);
});
it('索引失败时事务回滚，保留其他节点已有引用', async () => {
  await sp.persistMemory(cmd(), principal);
  sp.raw.exec(
    "CREATE TRIGGER fail BEFORE INSERT ON search_terms BEGIN SELECT RAISE(ABORT,'index failed'); END",
  );
  await expect(sp.persistMemory(cmd(), principal)).rejects.toThrow('index failed');
  for (const table of ['nodes', 'outbox', 'blob_refs']) expect(count(table)).toBe(1);
  expect(count('blob_cleanup_tasks')).toBe(0);
});
it('精简移除正文索引，恢复重建，清除级联删除', async () => {
  const { nodeId, revisionId } = await sp.persistMemory(cmd(), principal);
  const cas = { expectedRevision: revisionId };
  expect(await sp.minimize(nodeId, a, cas)).toMatchObject({ ok: true });
  expect(await sp.query({ text: 'memory' }, a)).toEqual([]);
  expect(await sp.revive(revisionId, a, cas)).toMatchObject({ ok: true });
  expect(await sp.query({ text: 'memory' }, a)).toHaveLength(1);
  expect(await sp.purge(nodeId, a, 'user', cas)).toMatchObject({ ok: true });
  expect(count('search_terms')).toBe(0);
});
const owner: AuthContext = { ...a, capabilities: [...a.capabilities, 'memory:forget'] };
it('Forget 隐藏历史及派生链，独立恢复权限，旧派生不会复活', async () => {
  const src = await sp.persistMemory(cmd(), principal);
  const child = cmd('p', 'summary');
  child.provenance.source_refs = [src.revisionId];
  child.relations = [{ type: 'link', to: src.nodeId, weight: 1 }];
  const derived = await sp.persistMemory(child, principal);
  const b = { maxNodes: 5, maxEdges: 4, maxFanOut: 3, maxTimeMs: 500 };
  expect(
    (await sp.graphTraverse({ kind: 'node', nodeId: derived.nodeId }, b, a)).nodes,
  ).toHaveLength(2);
  const cas = { expectedRevision: src.revisionId };
  expect((await sp.forget(src.nodeId, a, cas)).ok).toBe(false);
  expect((await sp.forget(src.nodeId, owner, cas)).ok).toBe(true);
  expect(await sp.query({}, a)).toEqual([]);
  expect(
    await sp.get({ kind: 'revision', revisionId: src.revisionId }, a, { includeArchived: true }),
  ).toBeNull();
  expect((await sp.graphTraverse({ kind: 'node', nodeId: derived.nodeId }, b, a)).nodes).toEqual(
    [],
  );
  expect((await sp.unforget(src.nodeId, { ...a, capabilities: ['memory:forget'] }, cas)).ok).toBe(
    false,
  );
  expect((await sp.unforget(src.nodeId, a, cas)).ok).toBe(true);
  expect((await sp.query({ text: 'memory' }, a)).length).toBe(1);
  expect((await sp.query({}, a)).map((h) => h.node_id)).toEqual([src.nodeId]);
});
it('Forget 后 Purge 清除归档，拒绝同项目重放，其他项目仍可写', async () => {
  const src = await sp.persistMemory(cmd(), principal);
  const cas = { expectedRevision: src.revisionId };
  expect((await sp.minimize(src.nodeId, a, cas)).ok).toBe(true);
  expect((await sp.forget(src.nodeId, owner, cas)).ok).toBe(true);
  expect((await sp.purge(src.nodeId, a, 'user', cas)).ok).toBe(true);
  expect(sp.raw.prepare("SELECT COUNT(*) n FROM blob_objects WHERE state='DELETED'").get()?.n).toBe(
    2,
  );
  await expect(sp.persistMemory(cmd(), principal)).rejects.toThrow('MARKER_CONFLICT');
  expect((await sp.persistMemory(cmd('q'), principal)).nodeId).toBeTruthy();
});
import { gcRaw } from '../../src/storage/session.ts';
import { createStorage } from '../../src/storage/factory.ts';
it('RAW 事件去重、背压、摘要水位、故障回滚和 GC', async () => {
  const event = { project: 'p', session: 's', role: 'user' as const, key: '1', text: '12345678' };
  const policy = { quota: 10, ttlSeconds: 60 };
  expect(await sp.ingestEvent(event, policy, principal)).toMatchObject({ pressure: 'high' });
  expect(await sp.ingestEvent(event, policy, principal)).toMatchObject({ duplicate: true });
  await expect(sp.ingestEvent({ ...event, text: 'change' }, policy, principal)).rejects.toThrow(
    'EVENT_CONFLICT',
  );
  await expect(sp.ingestEvent({ ...event, key: '2' }, policy, principal)).rejects.toThrow(
    'WRITE_PAUSED',
  );
  sp.raw.exec('UPDATE session_sources SET expires=0');
  expect(gcRaw(sp.raw)).toBe(0);
  sp.raw.exec(
    "CREATE TRIGGER nope BEFORE INSERT ON search_terms BEGIN SELECT RAISE(ABORT,'broken'); END",
  );
  const started = Number(sp.raw.prepare("SELECT unixepoch('subsec') AS t").get()?.t);
  await expect(sp.digestNext('p', principal)).rejects.toThrow('broken');
  expect(Number(sp.raw.prepare('SELECT due FROM digest_jobs').get()?.due)).toBeGreaterThanOrEqual(
    started + 1,
  );
  expect(count('digest_watermarks')).toBe(0);
  expect(count('digest_sources')).toBe(0);
  sp.raw.exec('DROP TRIGGER nope');
  expect(await sp.digestNext('p', principal)).toBeNull();
  sp.raw.exec('UPDATE digest_jobs SET due=0');
  await sp.reconcile();
  const digest = await sp.digestNext('p', principal);
  expect(digest).toBeTruthy();
  expect(await sp.digestNext('p', principal)).toBeNull();
  expect(gcRaw(sp.raw)).toBe(1);
  expect(await sp.query({ text: '12345678' }, a)).toHaveLength(1);
  expect(await sp.query({ text: '12345678' }, { ...a, maxSensitivity: 'normal' })).toEqual([]);
});
it('向量召回应用权限和失效过滤，旧 Worker 无法回填', async () => {
  const src = await sp.persistMemory(cmd(), principal);
  const v = new Float32Array([3, 4]);
  await sp.indexVector(src.revisionId, v, a);
  expect((await sp.vectorSearch(v, 1, a))[0].score).toBeCloseTo(1);
  expect(await sp.vectorSearch(v, 1, { ...a, projectIds: [] })).toEqual([]);
  await sp.forget(src.nodeId, owner, { expectedRevision: src.revisionId });
  expect(count('embeddings')).toBe(0);
  await expect(sp.indexVector(src.revisionId, v, a)).rejects.toThrow('CANCELLED_BY_DELETION');
});
it('service.put 拒绝跨项目借用文件', async () => {
  const src = await sp.persistMemory(cmd(), principal);
  const n = (await sp.get({ kind: 'node', nodeId: src.nodeId }, a))!;
  n.scope.project_id = 'q';
  expect(await createStorage(sp).service.put(n, [], [], a)).toMatchObject({
    ok: false,
    error: 'PERMISSION_DENIED',
  });
});
import { TaskBoard, type TaskActor } from '../../src/coordination/tasks.ts';
it('交接、重复回执、旧执行者隔离、独立验收、来源失效', async () => {
  const src = await sp.persistMemory(cmd(), principal);
  const cp = await sp.persistMemory(cmd('p', 'checkpoint'), principal);
  sp.raw.exec(
    "INSERT INTO agent_state(agent_id,owner_id) VALUES('b','o');INSERT INTO agent_membership VALUES('b','p')",
  );
  const actor: TaskActor = {
    auth: a,
    instance: 'A1',
    grants: ['create', 'assign', 'dispatch', 'read', 'execute', 'accept', 'host'],
  };
  const board = new TaskBoard(sp.raw, 'o', 'p', () => actor);
  const other = new TaskBoard(sp.raw, 'o', 'p', () => ({
    ...actor,
    auth: { ...a, agentId: 'b' },
    instance: 'B1',
  }));
  const t = board.create('req', src.revisionId);
  expect(board.create('req', src.revisionId).id).toBe(t.id);
  board.assign(t.id, 1, 'a');
  const first = board.dispatch(t.id)!;
  expect(board.dispatch(t.id)).toBeUndefined();
  expect(board.snapshot(t.id).state).toBe('READY');
  const e = board.started(first.id, 'ack1');
  expect(board.started(first.id, 'ack1')).toEqual(e);
  const c = board.checkpoint(t.id, 3, e.id, e.fence, cp.revisionId);
  board.assign(t.id, c.revision, 'b');
  const second = board.dispatch(t.id)!;
  const next = other.started(second.id, 'ack2');
  expect(other.snapshot(t.id).checkpoint).toBe(cp.revisionId);
  expect(() => board.checkpoint(t.id, 6, e.id, e.fence, cp.revisionId)).toThrow(
    'STALE_EXECUTION_FENCE',
  );
  const submitted = other.checkpoint(t.id, 6, next.id, next.fence, cp.revisionId, true);
  expect(() => other.finish(t.id, submitted.revision, 'accept')).toThrow('INVALID_APPROVAL');
  board.finish(t.id, submitted.revision, 'accept');
  expect(board.snapshot(t.id).state).toBe('COMPLETED');
  expect(count('task_journal')).toBe(8);
  expect(count('executions')).toBe(2);
  await sp.forget(cp.nodeId, owner, { expectedRevision: cp.revisionId });
  expect(() => other.snapshot(t.id)).toThrow('CONTENT_UNAVAILABLE');
});
import { previewSource, purgeSource } from '../../src/storage/source-purge.ts';
it('来源审批绑定影响范围，拒绝过期批准，保留同会话无关事件', async () => {
  const event = { project: 'p', session: 's', role: 'user' as const, key: '1', text: 'first' };
  const policy = { quota: 100, ttlSeconds: 60 };
  const { id } = await sp.ingestEvent(event, policy, principal);
  await sp.ingestEvent({ ...event, key: '2', text: 'next' }, policy, principal);
  const digest = (await sp.digestNext('p', principal))!;
  const admin = () => 'admin';
  const preview = () => previewSource(sp.raw, 'o', 'p', id, admin);
  const old = preview();
  const d = cmd('p', 'derived');
  d.sensitivity = 'restricted';
  d.provenance.source_refs = [digest.revisionId];
  await sp.persistMemory(d, principal);
  expect(() => purgeSource(sp.raw, old, admin)).toThrow('STALE_APPROVAL');
  const approved = preview();
  expect(() => purgeSource(sp.raw, approved, () => '')).toThrow('DENIED');
  expect(purgeSource(sp.raw, approved, admin).revisions).toBe(2);
  expect(count('raw_events')).toBe(1);
  expect(count('nodes')).toBe(0);
  expect(await sp.digestNext('p', principal)).toBeTruthy();
  await expect(sp.ingestEvent(event, policy, principal)).rejects.toThrow('EVENT_CONFLICT');
});
import { hybridRecall } from '../../src/storage/fusion.ts';
it('融合双路召回、去重、项目授权和 top K', async () => {
  const x = await sp.persistMemory(cmd(), principal);
  const y = await sp.persistMemory(cmd('p', 'other'), principal);
  const v = new Float32Array([0, 1]);
  await sp.indexVector(x.revisionId, new Float32Array([1, 0]), a);
  await sp.indexVector(y.revisionId, v, a);
  const hits = await hybridRecall(sp, a, 'memory', v, 1);
  expect(hits.map((h) => h.revision_id)).toEqual([x.revisionId]);
  expect(await hybridRecall(sp, { ...a, projectIds: ['q'] }, 'memory', v)).toEqual([]);
});
it('failed stream backs off without stalling another session, and leases survive crashes', async () => {
  const policy = { quota: 500, ttlSeconds: 60 };
  const first = { project: 'p', session: 's', role: 'user' as const, key: 'one', text: 'one' };
  const { id } = await sp.ingestEvent(first, policy, principal);
  await sp.ingestEvent({ ...first, key: 'two', text: 'two' }, policy, principal);
  await sp.ingestEvent({ ...first, session: 'other', text: 'other' }, policy, principal);
  sp.raw.exec(
    "CREATE TRIGGER fail_digest BEFORE INSERT ON digest_sources WHEN (SELECT count(*) FROM digest_sources)=1 BEGIN SELECT RAISE(ABORT,'private'); END",
  );
  await expect(sp.digestNext('p', principal)).rejects.toThrow('private');
  expect(count('digest_sources')).toBe(0);
  expect(count('nodes')).toBe(0);
  expect(count('digest_watermarks')).toBe(0);
  expect(count('digest_jobs')).toBe(2);
  sp.raw.exec('DROP TRIGGER fail_digest; UPDATE digest_jobs SET due=unixepoch()+60');
  expect(sp.raw.prepare('SELECT source_id,last_error FROM digest_jobs').get()).toMatchObject({
    source_id: id,
    last_error: 'DIGEST_FAILED',
  });
  expect(await sp.digestNext('p', principal)).toBeTruthy();
  expect(await sp.query({ text: 'other' }, a)).toHaveLength(1);
  expect(await sp.digestNext('p', principal)).toBeNull();
  sp.raw.exec("UPDATE digest_jobs SET due=0,token='previous',expires=unixepoch()+60");
  expect(await sp.digestNext('p', principal)).toBeNull();
  sp.raw.exec('UPDATE digest_jobs SET expires=0');
  await sp.reconcile();
  expect(await sp.digestNext('p', principal)).toBeTruthy();
  expect(await sp.digestNext('p', principal)).toBeNull();
  expect(count('digest_sources')).toBe(3);
  expect(count('digest_jobs')).toBe(0);
});

async function appendTurns(n: number) {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const { id } = await sp.ingestEvent(
      {
        project: 'p',
        session: 'batch',
        role: i % 2 ? 'assistant' : 'user',
        key: String(i),
        text: 'turn' + i,
      },
      { quota: 1000, ttlSeconds: 600 },
      principal,
    );
    ids.push(id);
  }
  return ids;
}
const admin = () => 'admin';
const inspectTurn = (id: string) => previewSource(sp.raw, 'o', 'p', id, admin);
it('batches eight ordered turns, then rebuilds below the watermark without replaying later turns', async () => {
  const ids = await appendTurns(9);
  const digest = (await sp.digestNext('p', principal))!;
  const node = await sp.get({ kind: 'revision', revisionId: digest.revisionId }, a);
  expect(node?.provenance.source_refs).toEqual(ids.slice(0, 8));
  expect(count('digest_sources')).toBe(8);
  expect(() => rollbackTo(sp.raw, 14)).toThrow('shared digest');
  await sp.digestNext('p', principal);
  expect(count('nodes')).toBe(2);
  const approval = inspectTurn(ids[0]!);
  expect(approval.rebuild).toEqual(ids.slice(1, 8));
  sp.raw.exec("DELETE FROM outbox WHERE kind='digest' AND consumed_at IS NOT NULL");
  purgeSource(sp.raw, approval, admin);
  expect(await sp.query({ text: 'turn1' }, a)).toHaveLength(0);
  const next = (await sp.digestNext('p', principal))!;
  expect(
    (await sp.get({ kind: 'revision', revisionId: next.revisionId }, a))?.provenance.source_refs,
  ).toEqual(ids.slice(1, 8));
  expect(await sp.query({ text: 'turn0' }, a)).toEqual([]);
  expect(await sp.query({ text: 'turn1' }, a)).toHaveLength(1);
  expect(await sp.query({ text: 'turn8' }, a)).toHaveLength(1);
  expect(sp.raw.prepare('SELECT watermark FROM digest_watermarks').get()?.watermark).toBe(9);
  expect(await sp.digestNext('p', principal)).toBeNull();
});
it('cancels a leased batch if a source is deleted before publication', async () => {
  const ids = await appendTurns(2);
  let calls = 0;
  await expect(
    sp.digestNext('p', () => {
      if (++calls === 2) purgeSource(sp.raw, inspectTurn(ids[1]!), admin);
      return principal();
    }),
  ).rejects.toThrow('CANCELLED_BY_DELETION');
  expect(count('nodes')).toBe(0);
  expect(count('digest_jobs')).toBe(1);
  sp.raw.exec('UPDATE digest_jobs SET due=0');
  await sp.digestNext('p', principal);
  expect(await sp.query({ text: 'turn1' }, a)).toEqual([]);
  expect(await sp.query({ text: 'turn0' }, a)).toHaveLength(1);
});
it.each(['forgotten', 'collected'])('does not regenerate %s digest content', async (mode) => {
  const ids = await appendTurns(2);
  const d = (await sp.digestNext('p', principal))!;
  const old = inspectTurn(ids[0]!);
  if (mode === 'forgotten')
    await sp.forget(
      d.nodeId,
      { ...a, capabilities: [...a.capabilities, 'memory:forget'] },
      { expectedRevision: d.revisionId },
    );
  else {
    sp.raw.exec('UPDATE session_sources SET expires=0 WHERE seq=2');
    expect(gcRaw(sp.raw)).toBe(1);
  }
  expect(() => purgeSource(sp.raw, old, admin)).toThrow('STALE_APPROVAL');
  const current = inspectTurn(ids[0]!);
  expect(current.rebuild).toEqual([]);
  purgeSource(sp.raw, current, admin);
  expect(await sp.digestNext('p', principal)).toBeNull();
  expect(count('nodes')).toBe(0);
});
it('preserves single-source links through 014 upgrade and validates foreign keys', async () => {
  const ids = await appendTurns(1);
  await sp.digestNext('p', principal);
  rollbackTo(sp.raw, 14);
  runMigrations(sp.raw);
  expect(inspectTurn(ids[0]!).revisions).toHaveLength(1);
  expect(sp.raw.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(await sp.digestNext('p', principal)).toBeNull();
});

it('projects only authorized text, separates model versions and recovers from a failed write', async () => {
  const x = await sp.persistMemory(cmd(), principal);
  await sp.persistMemory(cmd('q', 'isolated'), principal);
  const v = new Float32Array([1, 0]);
  const seen: string[] = [];
  const model = {
    id: 'v1',
    encode: async (text: string) => {
      seen.push(text);
      return v;
    },
  };
  sp.raw.exec(
    "CREATE TRIGGER fail_ack BEFORE UPDATE OF consumed_at ON outbox BEGIN SELECT RAISE(ABORT,'no'); END",
  );
  expect(await sp.embedPending('p', principal, model)).toEqual({ processed: 0, failed: 1 });
  expect(count('embeddings')).toBe(0);
  expect(await sp.embedPending('p', principal, model)).toEqual({ processed: 0, failed: 0 });
  sp.raw.exec('DROP TRIGGER fail_ack; UPDATE embedding_retry SET due=0');
  expect(await sp.embedPending('p', principal, model)).toEqual({ processed: 1, failed: 0 });
  expect(seen).toEqual(['河图 memory', '河图 memory']);
  expect(await sp.vectorSearch(v, 5, a, { project: 'p', model: 'v2' })).toEqual([]);
  expect(await sp.vectorSearch(v, 5, a)).toEqual([]);
  expect(
    (await hybridRecall(sp, a, 'unrelated', v, 1, { project: 'p', model: 'v1' }))[0]?.revision_id,
  ).toBe(x.revisionId);
  expect(await sp.embedPending('p', principal, { ...model, id: 'v2' })).toEqual({
    processed: 1,
    failed: 0,
  });
  expect(await sp.vectorSearch(v, 5, a, { project: 'p', model: 'v1' })).toEqual([]);
  expect(count('embedding_retry')).toBe(0);
});
it.each(['forget', 'revoke'])('rejects late embedding after %s', async (action) => {
  const x = await sp.persistMemory(cmd(), principal);
  const pending = sp.embedPending('p', principal, {
    id: 'local',
    encode: async () => {
      if (action === 'forget') await sp.forget(x.nodeId, owner, { expectedRevision: x.revisionId });
      else sp.raw.exec("INSERT INTO token_revocation VALUES('j',1,4102444800)");
      return new Float32Array([1, 0]);
    },
  });
  if (action === 'forget') expect((await pending).failed).toBe(1);
  else await expect(pending).rejects.toThrow('PERMISSION_DENIED');
  expect(count('embeddings')).toBe(0);
  expect(count('embedding_retry')).toBe(0);
});
it('015 upgrade preserves manual vectors and downgrade removes model projections', async () => {
  const x = await sp.persistMemory(cmd(), principal);
  const vector = new Float32Array([1, 0]);
  rollbackTo(sp.raw, 15);
  sp.raw
    .prepare('INSERT INTO embeddings VALUES(?,?)')
    .run(x.revisionId, new Uint8Array(vector.buffer));
  runMigrations(sp.raw);
  expect(await sp.vectorSearch(vector, 2, a)).toHaveLength(1);
  expect(await sp.vectorSearch(vector, 2, a, { project: 'p', model: 'new' })).toEqual([]);
  await sp.embedPending('p', principal, { id: 'new', encode: async () => vector });
  expect(await sp.vectorSearch(vector, 2, a, { project: 'p', model: 'new' })).toHaveLength(1);
  rollbackTo(sp.raw, 15);
  expect(count('embeddings')).toBe(0);
  expect(count('nodes')).toBe(1);
  expect(sp.raw.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

it('BM25 同分按内容哈希稳定排序，最后才使用随机修订 ID', async () => {
  for (const word of ['red', 'blue', 'pink', 'green', 'orange', 'yellow'])
    await sp.persistMemory(cmd('p', 'colour ' + word), principal);
  const hits = await sp.query({ text: 'colour' }, a);
  expect(hits).toHaveLength(6);
  expect(new Set(hits.map((h) => h.score)).size).toBe(1);
  const hashes = hits.map(
    (hit) =>
      sp.raw.prepare('SELECT content_hash FROM nodes WHERE revision_id=?').get(hit.revision_id)!
        .content_hash,
  );
  expect(hashes).toEqual([...hashes].sort());
});

it('scores only current visible terms, ignores empty documents and observes changes from another connection', async () => {
  const dbPath = join(root, 'multi.sqlite');
  const writer = new SqliteStorageProvider({ dbPath, blobRoot: root });
  const reader = new SqliteStorageProvider({ dbPath, blobRoot: root });
  try {
    runMigrations(writer.raw);
    writer.raw.exec(
      "INSERT INTO agent_state(agent_id,owner_id) VALUES('a','o');INSERT INTO agent_membership VALUES('a','p'),('a','q')",
    );
    const read = { ...a, projectIds: ['p'], maxSensitivity: 'normal' as const };
    const lookup = () => reader.query({ text: 'red red' }, read);
    const first = await writer.persistMemory(cmd('p', 'red red blue'), principal);
    await writer.persistMemory(cmd('p', 'blue'), principal);
    const baseline = await lookup();
    expect(baseline).toHaveLength(1);
    expect(baseline[0].score).toBeCloseTo(
      (Math.log(2) * 4.4) / (2 + 1.2 * (0.25 + (0.75 * 3) / 2)),
      12,
    );
    await writer.persistMemory(cmd('p', '!!!'), principal);
    await writer.persistMemory(cmd('q', 'red red red red'), principal);
    await writer.persistMemory({ ...cmd('p', 'red secret'), sensitivity: 'restricted' }, principal);
    expect(await lookup()).toEqual(baseline);
    const last = await writer.persistMemory(cmd('p', 'red'), principal);
    expect(await lookup()).toHaveLength(2);
    writer.raw.prepare('INSERT INTO invalidated VALUES(?)').run(first.revisionId);
    expect((await lookup()).map((h) => h.revision_id)).toEqual([last.revisionId]);
    expect(
      (await writer.purge(last.nodeId, a, 'user', { expectedRevision: last.revisionId })).ok,
    ).toBe(true);
    expect(await lookup()).toEqual([]);
    expect(await reader.query({ text: 'red' }, a)).toHaveLength(2);
  } finally {
    reader.close();
    writer.close();
  }
});
