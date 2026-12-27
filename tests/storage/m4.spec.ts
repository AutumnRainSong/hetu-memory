import { sha256 } from '../../src/storage/blob-store.ts';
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
  const accelerated = new SqliteStorageProvider({ dbPath: join(root, 'db'), vectorInt8: true });
  const compare = async (i: number) =>
    expect(
      await accelerated.vectorSearch(vector(i), 5, a, { model: 'manual', project: 'p' }),
    ).toEqual(await query(i));
  try {
    for (let i = 0; i < 103; i += 4) await compare(i);
    await sp.indexVector(ids[82].revisionId, vector(0), a);
    await compare(0);
    accelerated.raw.exec('BEGIN IMMEDIATE');
    accelerated.raw
      .prepare('UPDATE embeddings SET vector=? WHERE revision_id=?')
      .run(new Uint8Array(vector(12).buffer), ids[0].revisionId);
    await accelerated.vectorSearch(vector(12), 5, a, { model: 'manual', project: 'p' });
    accelerated.raw.exec('ROLLBACK');
    await compare(0);
    const n = ids[8];
    expect((await sp.purge(n.nodeId, a, 'user', { expectedRevision: n.revisionId })).ok).toBe(true);
    await compare(8);
  } finally {
    accelerated.close();
  }
  const n = ids[8];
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
  board.openRound(parallel, 300, false);
  const ea = board.started(board.dispatch(l.id)!.id, 'ea');
  const eb = other.started(board.dispatch(r.id)!.id, 'eb');
  const c1 = board.submitCandidate(parallel, ea.id, 'sha256:' + 'a'.repeat(64), 1, true);
  expect(() => other.candidates(parallel)).toThrow('SEALED');
  expect(() => other.submitCandidate(parallel, ea.id, 'sha256:' + 'c'.repeat(64), 1, true)).toThrow(
    'STALE_EXECUTION',
  );
  const c2 = other.submitCandidate(parallel, eb.id, sha256('chosen'), 2, true);
  expect(board.candidates(parallel)).toHaveLength(2);
  const ballot = {
    ratings: {
      [c1]: { scores: Array(7).fill(5), evidence: Array(7).fill('first') },
      [c2]: { scores: Array(7).fill(4), evidence: Array(7).fill('second') },
    },
    pairs: [{ a: c1, b: c2, winner: c1, reason: 'test' }],
  };
  board.vote(parallel, ballot);
  expect(() => board.vote(parallel, ballot)).toThrow();
  expect(() => board.closeRound(parallel, () => true)).toThrow('ROUND_ACTIVE');
  sp.raw.exec('UPDATE rounds SET deadline=0');
  expect(board.closeRound(parallel, () => true).state).toBe('EXTENDED');
  other.vote(parallel, ballot);
  expect(board.closeRound(parallel, (id) => id === c2)).toEqual({ state: 'SELECTED', winner: c2 });
  expect(board.closeRound(parallel, () => true).winner).toBe(c2);
  expect(() => other.candidates(parallel)).toThrow('VOTING_CLOSED');
  expect(board.list(parallel).map((t) => t.state)).toEqual(['RUNNING', 'RUNNING']);
  expect(() => board.checkpoint(l.id, 2, ea.id, ea.fence, first, true)).toThrow('WINNER_REQUIRED');
  expect(() => other.checkpoint(r.id, 2, eb.id, eb.fence, second, true)).toThrow('WINNER_REQUIRED');
  const chosen = await sp.persistMemory(cmd('p', 'chosen'), principal);
  const final = other.checkpoint(r.id, 2, eb.id, eb.fence, chosen.revisionId, true);
  const next = () =>
    board.plan(
      'implement',
      steps,
      () => ({ ...policy, manual: 'hybrid', allowed: ['hybrid'] }),
      undefined,
      parallel,
    );
  expect(next).toThrow('WINNER_NOT_ACCEPTED');
  board.finish(r.id, final.revision, 'accept');
  expect(board.snapshot(r.id).state).toBe('COMPLETED');
  const phase = next();
  expect(next()).toBe(phase);
  const start = board.list(phase)[0];
  expect(start.mode).toBe('hybrid');
  expect(start.blocked).toBe(false);
  await sp.forget(
    chosen.nodeId,
    { ...a, capabilities: [...a.capabilities, 'memory:forget'] },
    { expectedRevision: chosen.revisionId },
  );
  expect(() => board.dispatch(start.id)).toThrow('CONTENT_UNAVAILABLE');
  expect(() => board.snapshot(r.id)).toThrow('CONTENT_UNAVAILABLE');
});
import { deliver, dispatchBatch } from '../../src/coordination/adapter.ts';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
it('authenticated local adapter: bad signature, restart, query-only recovery and replay protection', async () => {
  const coordinator = generateKeyPairSync('ed25519'),
    host = generateKeyPairSync('ed25519');
  const requests: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { payload, signature } = JSON.parse(body);
      if (
        !verify(
          null,
          Buffer.from(payload),
          coordinator.publicKey,
          Buffer.from(signature, 'base64url'),
        )
      ) {
        res.writeHead(401);
        res.end();
        return;
      }
      const command = JSON.parse(payload);
      requests.push(command.operation);
      const response = JSON.stringify({
        ...command,
        state: 'RUNNING',
        event: 'host-event',
        run: 'run1',
      });
      res.end(
        JSON.stringify({
          payload: response,
          signature: sign(
            null,
            Buffer.from(response),
            command.operation === 'start' ? coordinator.privateKey : host.privateKey,
          ).toString('base64url'),
        }),
      );
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const target = {
      adapter: 'fixture',
      instance: 'one',
      agent: 'a',
      port: (server.address() as { port: number }).port,
      hostKey: host.publicKey,
      coordinatorKey: coordinator.privateKey,
      authorize: () => true,
    };
    const create = () =>
      new TaskBoard(sp.raw, 'o', 'p', () => ({
        auth: a,
        instance: 'one',
        grants: ['create', 'assign', 'read', 'host', 'dispatch'],
      }));
    let board = create();
    const goal = await sp.persistMemory(cmd(), principal);
    const t = board.create('r1', goal.revisionId);
    board.assign(t.id, 1, 'a');
    await expect(
      deliver(board, board, t.id, { ...target, authorize: () => false }),
    ).rejects.toThrow('HOST_DENIED');
    await expect(deliver(board, board, t.id, target)).rejects.toThrow('HOST_OUTCOME_UNKNOWN');
    expect(count('executions')).toBe(0);
    sp.close();
    sp = new SqliteStorageProvider({ dbPath: join(root, 'db'), blobRoot: root });
    board = create();
    expect(await deliver(board, board, t.id, target)).toBeNull();
    await expect(
      deliver(board, board, t.id, { ...target, instance: 'wrong' }, 'status'),
    ).rejects.toThrow('HOST_MISMATCH');
    const result = await deliver(board, board, t.id, target, 'status');
    expect(result?.instance).toBe('one');
    expect(board.snapshot(t.id).state).toBe('RUNNING');
    expect(requests).toEqual(['start', 'status']);
    expect(count('executions')).toBe(1);
    expect(sp.raw.prepare('SELECT host_run FROM host_bindings').get()?.host_run).toBe('run1');
  } finally {
    server.close();
  }
});

import { openPrivateMemory } from '../../src/host/private-memory.ts';
import { readFileSync, readdirSync } from 'node:fs';
it('private notes: isolated identities, restart, stale edits, forgotten source, erase and revocation', async () => {
  const installation = mkdtempSync(join(tmpdir(), 'agent-'));
  const key = randomBytes(32);
  const x = await sp.persistMemory(cmd(), principal);
  sp.raw.exec(
    "INSERT INTO agent_state(agent_id,owner_id) VALUES('b','o');INSERT INTO agent_membership VALUES('b','p')",
  );
  const open = () => openPrivateMemory(installation, key, sp, 'p', principal);
  let priv = open();
  const other = openPrivateMemory(installation, key, sp, 'p', () => ({
    ...principal(),
    authContext: { ...a, agentId: 'b' },
  }));
  try {
    await priv.save('last', 0, x.revisionId, 'private-canary');
    expect(await other.load('last')).toBeNull();
    await expect(priv.save('last', 0, x.revisionId, 'stale')).rejects.toThrow('STALE_NOTE');
    priv.close();
    priv = open();
    expect((await priv.load('last'))?.note?.text).toBe('private-canary');
    for (const file of readdirSync(join(installation, 'AgentMemory')))
      expect(readFileSync(join(installation, 'AgentMemory', file)).includes('private-canary')).toBe(
        false,
      );
    expect(await sp.query({ text: 'canary' }, a)).toEqual([]);
    expect(
      (
        await sp.forget(
          x.nodeId,
          { ...a, capabilities: [...a.capabilities, 'memory:forget'] },
          { expectedRevision: x.revisionId },
        )
      ).ok,
    ).toBe(true);
    await expect(priv.load('last')).rejects.toThrow('SOURCE_UNAVAILABLE');
    expect(await priv.load('last', true)).toEqual({version:1,note:null,sourceUnavailable:true});
    priv.erase('last', 1);
    expect(await priv.load('last')).toEqual({ version: 2, note: null });
    sp.raw.exec("INSERT INTO token_revocation VALUES('j',1,4102444800)");
    await expect(priv.load('last')).rejects.toThrow('DENIED');
    await expect(priv.load('last',true)).rejects.toThrow('DENIED');
  } finally {
    priv.close();
    other.close();
    rmSync(installation, { recursive: true, force: true });
  }
});
it('restores only approved in-package links and retries idempotently', async () => {
  const x = await sp.persistMemory(cmd(), principal);
  const c = cmd('p', 'second');
  c.relations = [{ type: 'link', to: x.nodeId, weight: 0.75, link_class: 'explicit' }];
  const y = await sp.persistMemory(c, principal);
  const plain = { key: randomBytes(32), allow: () => true };
  const graph = { ...plain, allowEdge: () => true };
  const packet = await sp.exportLuoshu('p', [y.revisionId, x.revisionId], principal, graph);
  expect(JSON.parse(packet.payload).doc.edges).toHaveLength(1);
  expect(
    JSON.parse((await sp.exportLuoshu('p', [y.revisionId], principal, graph)).payload).doc.edges,
  ).toHaveLength(0);
  const target = new SqliteStorageProvider({ blobRoot: join(root, 'restored') });
  try {
    runMigrations(target.raw);
    target.raw.exec(
      "INSERT INTO agent_state(agent_id,owner_id) VALUES('a','o');INSERT INTO agent_membership VALUES('a','p')",
    );
    await expect(target.importLuoshu('p', packet, 'restore', principal, plain)).rejects.toThrow(
      'EDGE_DENIED',
    );
    expect(target.raw.prepare('SELECT count(*) n FROM nodes').get()?.n).toBe(0);
    for (const mode of ['restore', 'merge'] as const)
      await target.importLuoshu('p', packet, mode, principal, graph);
    expect(target.raw.prepare('SELECT "from","to",weight FROM edges').all()).toEqual([
      { from: y.nodeId, to: x.nodeId, weight: 0.75 },
    ]);
    target.raw.exec('UPDATE edges SET weight=0.2');
    await expect(target.importLuoshu('p', packet, 'merge', principal, graph)).rejects.toThrow(
      'EDGE_CONFLICT',
    );
  } finally {
    target.close();
  }
}, 30000);

it('dispatches approved tasks concurrently, reports a denied task and never resends a start', async () => {
  const keys = generateKeyPairSync('ed25519'),
    host = generateKeyPairSync('ed25519');
  const board = new TaskBoard(sp.raw, 'o', 'p', () => ({
    auth: a,
    instance: 'one',
    grants: ['read', 'create', 'assign', 'dispatch', 'host'],
  }));
  let active = 0,
    peak = 0,
    starts = 0;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    const request = JSON.parse(body);
    if (
      !verify(
        null,
        Buffer.from(request.payload),
        keys.publicKey,
        Buffer.from(request.signature, 'base64url'),
      )
    ) {
      res.writeHead(401).end();
      return;
    }
    const message = JSON.parse(request.payload);
    active++;
    starts++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 60));
    active--;
    const payload = JSON.stringify({
      ...message,
      state: 'RUNNING',
      event: 'event-' + message.command,
      run: 'run-' + message.command,
    });
    res.end(
      JSON.stringify({
        payload,
        signature: sign(null, Buffer.from(payload), host.privateKey).toString('base64url'),
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const jobs = [];
    for (let i = 0; i < 4; i++) {
      const goal = await sp.persistMemory(cmd('p', 'batch' + i), principal);
      const t = board.create('batch-' + i, goal.revisionId);
      board.assign(t.id, 1, 'a');
      jobs.push({
        task: t.id,
        recipient: board,
        host: {
          adapter: 'test',
          instance: 'one',
          agent: 'a',
          port: (server.address() as { port: number }).port,
          hostKey: host.publicKey,
          coordinatorKey: keys.privateKey,
          authorize: () => i !== 1,
        },
      });
    }
    const results = await dispatchBatch(board, jobs, 2);
    expect(results.map((r) => r.status)).toEqual([
      'fulfilled',
      'rejected',
      'fulfilled',
      'fulfilled',
    ]);
    expect(peak).toBe(2);
    await dispatchBatch(board, jobs, 2);
    expect(starts).toBe(3);
    expect(count('executions')).toBe(3);
  } finally {
    server.close();
  }
}, 30000);
it('requires closed provenance and restores archived and derived records atomically', async () => {
  const x = await sp.persistMemory(cmd(), principal);
  const c = cmd('p', 'derived');
  c.provenance.source_refs = [x.revisionId];
  const y = await sp.persistMemory(c, principal);
  const z = await sp.persistMemory(cmd('p', 'archived'), principal);
  const cas = { expectedRevision: z.revisionId };
  expect((await sp.minimize(z.nodeId, a, cas)).ok).toBe(true);
  const auth = { key: randomBytes(32), allow: () => true, includeHistory: true };
  await expect(sp.exportLuoshu('p', [y.revisionId], principal, auth)).rejects.toThrow(
    'UNKNOWN_LINEAGE',
  );
  const packet = await sp.exportLuoshu(
    'p',
    [y.revisionId, x.revisionId, z.revisionId],
    principal,
    auth,
  );
  const target = new SqliteStorageProvider({ blobRoot: join(root, 'target') });
  try {
    runMigrations(target.raw);
    target.raw.exec(
      "INSERT INTO agent_state(agent_id,owner_id) VALUES('a','o');INSERT INTO agent_membership VALUES('a','p')",
    );
    await expect(
      target.importLuoshu('p', packet, 'restore', principal, { ...auth, includeHistory: false }),
    ).rejects.toThrow('HISTORY_DENIED');
    await expect(
      target.importLuoshu('p', packet, 'merge', principal, {
        ...auth,
        allow: (_m, n) => n.node_id !== x.nodeId,
      }),
    ).rejects.toThrow('HISTORY_CONFLICT');
    expect(target.raw.prepare('SELECT * FROM nodes').all()).toHaveLength(0);
    for (const status of ['imported', 'duplicate'])
      expect(
        (await target.importLuoshu('p', packet, 'restore', principal, auth)).map((x) => x.status),
      ).toEqual(Array(3).fill(status));
    expect(target.raw.prepare('SELECT * FROM derivations').all()).toEqual([
      { source: x.revisionId, target: y.revisionId },
    ]);
    expect((await target.revive(z.revisionId, a, cas)).ok).toBe(true);
  } finally {
    target.close();
  }
});
import { seal } from '../../src/storage/luoshu.ts';
it('restores complete revision chains and rejects missing predecessors', async () => {
  const get = async (text: string) => {
    const x = await sp.persistMemory(cmd('p', text), principal);
    return (await sp.get({ kind: 'revision', revisionId: x.revisionId }, a))!;
  };
  const first = await get('first'),
    second = await get('second');
  second.node_id = first.node_id;
  second.revision_sequence = 2;
  first.version_state = 'SUPERSEDED';
  first.superseded_by = second.revision_id;
  const auth = { key: randomBytes(32), allow: () => true, includeHistory: true };
  const target = new SqliteStorageProvider({ blobRoot: join(root, 'restored') });
  const actor = () => ({
    ...principal(),
    authContext: { ...a, capabilities: [...a.capabilities, 'memory:supersede' as const] },
  });
  try {
    runMigrations(target.raw);
    target.raw.exec(
      "INSERT INTO agent_state(agent_id,owner_id) VALUES('a','o');INSERT INTO agent_membership VALUES('a','p')",
    );
    const records = [
      { node: first, text: 'first' },
      { node: second, text: 'second' },
    ];
    const packet = seal('o', 'p', records, auth.key);
    await expect(
      target.importLuoshu('p', seal('o', 'p', records.slice(1), auth.key), 'restore', actor, auth),
    ).rejects.toThrow('INVALID_VERSION_CHAIN');
    await expect(target.importLuoshu('p', packet, 'restore', principal, auth)).rejects.toThrow(
      'HISTORY_DENIED',
    );
    await target.importLuoshu('p', packet, 'restore', actor, auth);
    expect(target.raw.prepare('SELECT "from","to" FROM edges').all()).toEqual([
      { from: second.revision_id, to: first.revision_id },
    ]);
    const restored = await target.exportLuoshu(
      'p',
      [first.revision_id, second.revision_id],
      actor,
      auth,
    );
    expect(JSON.parse(restored.payload).doc.nodes).toEqual(JSON.parse(packet.payload).doc.nodes);
  } finally {
    target.close();
  }
});
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
it('audits only the backup and detects corruption of an archived attachment', async () => {
  const z = await sp.persistMemory(cmd('p', 'archive audit'), principal);
  expect((await sp.minimize(z.nodeId, a, { expectedRevision: z.revisionId })).ok).toBe(true);
  const file = String(
    sp.raw.prepare('SELECT minimized_blob_ref FROM nodes').get()?.minimized_blob_ref,
  );
  const run = () =>
    spawnSync(
      process.execPath,
      ['--experimental-transform-types', 'scripts/rehearse-migration.mjs', join(root, 'db')],
      { encoding: 'utf8', env: { ...process.env, HETU_AUDIT_BLOBS: root } },
    );
  const good = run();
  expect(good.status, good.stderr).toBe(0);
  expect(JSON.parse(good.stdout).attachments).toBeGreaterThan(0);
  writeFileSync(join(root, file), 'corrupt');
  expect(run().status).not.toBe(0);
  expect(count('nodes')).toBe(1);
}, 30000);

it('uses only the requested byte range for aligned and unaligned vectors', async () => {
  const { vectorView } = await import('../../src/storage/hnsw.ts');
  const values = Float32Array.of(-2.5, 0.125, 3.25);
  for (const start of [0, 1, 4, 7]) {
    const b = new Uint8Array(32).fill(77);
    b.set(new Uint8Array(values.buffer), start);
    expect(vectorView(b.subarray(start, start + values.byteLength))).toEqual(values);
  }
});
