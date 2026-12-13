import { it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStorageProvider } from '../../src/storage/sqlite-provider.ts';
import { runMigrations } from '../../src/storage/migrate.ts';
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
  sp = new SqliteStorageProvider({ dbPath: join(root, 'db'), blobRoot: root });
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
import { Decisions } from '../../src/coordination/decisions.ts';
import { randomBytes } from 'node:crypto';
it('persists multiple graph layers, isolates projects, cascades removal and tolerates disconnected entries', async () => {
  const vector = (i: number) => Float32Array.of(Math.cos(i / 22), Math.sin(i / 22), 0.2);
  const ids = [];
  for (let i = 0; i < 104; i++) {
    const n = await sp.persistMemory(cmd(i === 103 ? 'q' : 'p', 'item' + i), principal);
    ids.push(n);
    await sp.indexVector(n.revisionId, vector(i), a);
  }
  expect(count('ann_edges')).toBeGreaterThan(100);
  sp.close();
  sp = new SqliteStorageProvider({ dbPath: join(root, 'db'), blobRoot: root });
  const query = (i: number) => sp.vectorSearch(vector(i), 5, a, { model: 'manual', project: 'p' });
  let correct = 0;
  for (let i = 0; i < 103; i++)
    if ((await query(i))[0]?.revision_id === ids[i].revisionId) correct++;
  expect(correct).toBeGreaterThanOrEqual(100);
  expect((await query(103)).every((h) => h.scope.project_id === 'p')).toBe(true);
  const n = ids[8];
  expect((await sp.purge(n.nodeId, a, 'user', { expectedRevision: n.revisionId })).ok).toBe(true);
  expect(count('ann_vertices')).toBe(103);
  expect(
    sp.raw.prepare('SELECT * FROM ann_edges WHERE src=? OR dst=?').all(n.revisionId, n.revisionId),
  ).toEqual([]);
  sp.raw.exec('DELETE FROM ann_edges');
  expect((await query(9))[0].revision_id).toBe(ids[9].revisionId);
  expect(sp.raw.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
}, 30000);
it('round trips signed primary records and blocks stale snapshots after purge', async () => {
  const t = await sp.persistMemory(cmd(), principal);
  const auth = { key: randomBytes(32), allow: () => true };
  const packet = await sp.exportLuoshu('p', [t.revisionId], principal, auth);
  const targetRoot = mkdtempSync(join(tmpdir(), 'restore-'));
  const target = new SqliteStorageProvider({ blobRoot: targetRoot });
  try {
    runMigrations(target.raw);
    target.raw.exec(
      "INSERT INTO agent_state(agent_id,owner_id) VALUES('a','o');INSERT INTO agent_membership VALUES('a','p')",
    );
    for (const mode of ['restore', 'merge'] as const) {
      const denied = { ...auth, allow: () => false };
      expect((await target.importLuoshu('p', packet, mode, principal, denied))[0].status).toBe(
        'blocked',
      );
      await expect(target.importLuoshu('q', packet, mode, principal, auth)).rejects.toThrow();
      for (let i = 0; i < 20; i++) {
        const j = Math.floor(Math.random() * packet.payload.length);
        await expect(
          target.importLuoshu(
            'p',
            { ...packet, payload: packet.payload.slice(0, j) + packet.payload.slice(j + 1) },
            mode,
            principal,
            auth,
          ),
        ).rejects.toThrow('INVALID_SIGNATURE');
      }
    }
    expect((await target.importLuoshu('p', packet, 'restore', principal, auth))[0].status).toBe(
      'imported',
    );
    expect((await target.importLuoshu('p', packet, 'merge', principal, auth))[0].status).toBe(
      'duplicate',
    );
    expect((await target.query({ text: '河图' }, a))[0].revision_id).toBe(t.revisionId);
    expect((await target.purge(t.nodeId, a, 'user', { expectedRevision: t.revisionId })).ok).toBe(
      true,
    );
    for (const mode of ['restore', 'merge'] as const)
      expect((await target.importLuoshu('p', packet, mode, principal, auth))[0].status).toBe(
        'blocked',
      );
    expect(await target.query({}, a)).toEqual([]);
  } finally {
    target.close();
    rmSync(targetRoot, { recursive: true, force: true });
  }
});
it('decisions: ordered approval, expiry, revocation, independent CAS and stale successors', async () => {
  sp.raw.exec(
    "INSERT INTO agent_state(agent_id,owner_id) VALUES('b','o');INSERT INTO agent_membership VALUES('b','p')",
  );
  let who = 'a',
    denied = false;
  const board = new Decisions(sp.raw, 'o', 'p', (agent = who) => ({
    auth: { ...a, agentId: agent },
    grants: denied && agent === 'b' ? [] : ['read', 'propose', 'discuss', 'decide', 'apply'],
  }));
  const x = await sp.persistMemory(cmd(), principal);
  const y = await sp.persistMemory(cmd('p', 'alternative'), principal);
  const first = board.propose('key', x.revisionId, 60),
    second = board.propose('key', y.revisionId, 60);
  expect(() => board.transition(first, 'APPROVED')).toThrow('DENIED');
  who = 'b';
  board.discuss(first, y.revisionId);
  expect(board.transition(second, 'APPROVED')).toBe('WAITING');
  expect(board.transition(first, 'APPROVED')).toBe('APPROVED');
  expect(board.current('key')).toBeNull();
  who = 'a';
  denied = true;
  expect(() => board.transition(first, 'APPLIED')).toThrow('DENIED');
  denied = false;
  expect(board.transition(first, 'APPLIED')).toBe('APPLIED');
  expect(board.current('key')).toBe(x.revisionId);
  expect(board.transition(second, 'APPROVED')).toBe('STALE');
  expect(board.history(first).map((r) => r.event)).toEqual([
    'PENDING',
    'DISCUSS',
    'APPROVED',
    'APPLIED',
  ]);
  const last = board.propose('key', y.revisionId, 60);
  sp.raw.exec('UPDATE proposals SET expires=0');
  expect(board.transition(last, 'APPROVED')).toBe('EXPIRED');
});

import { TaskBoard, type TaskActor } from '../../src/coordination/tasks.ts';
import { recommend, type Policy } from '../../src/coordination/planner.ts';
it('transactional planning, dependency checks, duplicate request and independent parallel starts', async () => {
  sp.raw.exec(
    "INSERT INTO agent_state(agent_id,owner_id) VALUES('b','o');INSERT INTO agent_membership VALUES('b','p')",
  );
  const actor: TaskActor = {
    auth: a,
    instance: 'A',
    grants: ['create', 'assign', 'dispatch', 'host', 'accept', 'execute', 'read'],
  };
  const board = new TaskBoard(sp.raw, 'o', 'p', () => actor);
  const other = new TaskBoard(sp.raw, 'o', 'p', () => ({
    ...actor,
    instance: 'B',
    auth: { ...a, agentId: 'b' },
  }));
  const first = (await sp.persistMemory(cmd(), principal)).revisionId;
  const second = (await sp.persistMemory(cmd('p', 'second'), principal)).revisionId;
  const steps = [
    { slot: 'one', agent: 'a', goal: first, after: [] },
    { slot: 'two', agent: 'b', goal: second, after: ['one'] },
  ];
  const policy: Policy = {
    manual: 'collaborative',
    eligible: ['a', 'b'],
    maxTasks: 4,
    automatic: true,
    allowed: ['collaborative', 'independent'],
  };
  expect(
    await recommend(policy, async () => {
      throw Error('not called');
    }),
  ).toBeNull();
  expect(
    await recommend({ ...policy, manual: undefined }, () => new Promise(() => {}), 5),
  ).toBeNull();
  expect(() =>
    board.plan('request', [{ ...steps[0], after: ['two'] }, steps[1]], () => policy),
  ).toThrow('INVALID_DEPENDENCY');
  expect(count('tasks')).toBe(0);
  const id = board.plan('request', steps, () => policy);
  expect(board.plan('request', steps, () => policy)).toBe(id);
  const [x, y] = board.list(id);
  expect(y.blocked).toBe(true);
  expect(() => board.dispatch(y.id)).toThrow('DEPENDENCY_PENDING');
  const exec = board.started(board.dispatch(x.id)!.id, 'first');
  const submitted = board.checkpoint(x.id, 2, exec.id, exec.fence, first, true);
  other.finish(x.id, submitted.revision, 'accept');
  expect(board.list(id)[1].blocked).toBe(false);
  expect(board.dispatch(y.id)).toBeTruthy();
  const parallel = board.plan(
    'parallel',
    [steps[0], { ...steps[1], after: [], goal: first }],
    () => ({ ...policy, manual: 'independent' }),
    { mode: 'single', model: 'm', reason: 'test' },
  );
  const [l, r] = board.list(parallel);
  board.started(board.dispatch(l.id)!.id, 'ea');
  other.started(board.dispatch(r.id)!.id, 'eb');
  expect(board.list(parallel).map((t) => t.state)).toEqual(['RUNNING', 'RUNNING']);
});
