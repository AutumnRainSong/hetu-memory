import { verifyBasis } from './basis.ts';
import { tally, type Ballot } from './election.ts';
import type { Binding } from './adapter.ts';
import { validatePlan, type Policy, type Step, type Suggestion } from './planner.ts';
import { sha256 } from '../storage/blob-store.ts';
import { randomUUID } from 'node:crypto';
import type { Db } from '../storage/blob-lifecycle.ts';
import { isVisible, type AuthContext } from '../auth/context.ts';
import type { RevisionId } from '../storage/types.ts';

export type TaskGrant =
  'create' | 'assign' | 'dispatch' | 'execute' | 'accept' | 'cancel' | 'read' | 'host' | 'local';
export type TaskActor = { auth: AuthContext; instance: string; grants: readonly TaskGrant[] };
type Task = {
  id: string;
  revision: number;
  goal: string;
  assigned: string | null;
  checkpoint: string | null;
  state: string;
  fence: number;
};
export type Execution = {
  id: string;
  task: string;
  fence: number;
  agent: string;
  instance: string;
  state: string;
};
export type Command = { id: string; task: string; revision: number; agent: string; state: string };

// Trusted host resolves identity and project-scoped grants inside every transaction.
// Use a dedicated SQLite connection to the migrated workspace.
export class TaskBoard {
  private db: Db;
  private owner: string;
  private project: string;
  private resolve: () => TaskActor;
  constructor(db: Db, owner: string, project: string, resolve: () => TaskActor) {
    this.db = db;
    this.owner = owner;
    this.project = project;
    this.resolve = resolve;
  }
  private member(id: string) {
    return this.db
      .prepare(
        'SELECT 1 FROM agent_state JOIN agent_membership USING(agent_id) WHERE owner_id=? AND project_id=? AND agent_id=? AND disabled=0',
      )
      .get(this.owner, this.project, id);
  }
  private tx<T>(grant: TaskGrant, action: (a: TaskActor) => T, nested = false): T {
    this.db.exec(nested ? 'SAVEPOINT task_write' : grant === 'read' ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try {
      const a = this.resolve();
      if (
        !a.instance ||
        a.auth.ownerId !== this.owner ||
        !a.auth.projectIds.includes(this.project) ||
        !this.member(a.auth.agentId) ||
        !a.grants.includes(grant)
      )
        throw Error('TASK_FORBIDDEN');
      const result = action(a);
      this.db.exec(nested ? 'RELEASE task_write' : 'COMMIT');
      return result;
    } catch (e) {
      this.db.exec(nested ? 'ROLLBACK TO task_write; RELEASE task_write' : 'ROLLBACK');
      throw e;
    }
  }
  private load(id: string, revision?: number) {
    const t = this.db
      .prepare(
        'SELECT id,revision,goal,assigned,checkpoint,state,fence FROM tasks WHERE id=? AND owner=? AND project=?',
      )
      .get(id, this.owner, this.project) as Task | undefined;
    if (!t || (revision !== undefined && revision !== t.revision))
      throw Error('STALE_TASK_REVISION');
    return t;
  }
  private visible(revision: string, a: TaskActor) {
    const r = this.db
      .prepare(
        `SELECT n.*,coalesce(s.value,'normal') sensitivity FROM nodes n LEFT JOIN sensitivity_overlay s USING(node_id)
 WHERE n.revision_id=? AND n.owner_id=? AND n.layer='project' AND n.project_id=? AND n.content_state='FULL' AND n.version_state='CURRENT'
 AND n.revision_id NOT IN (SELECT revision_id FROM unavailable)`,
      )
      .get(revision, this.owner, this.project);
    if (
      !r ||
      !isVisible(
        a.auth,
        {
          owner_id: this.owner,
          layer: 'project',
          project_id: this.project,
          agent_id: null,
          visibility: r.visibility as 'project_agents',
          shared_with: JSON.parse(String(r.shared_with)),
        },
        r.sensitivity as 'normal',
      )
    )
      throw Error('CONTENT_UNAVAILABLE');
  }
  private log(id: string, a: TaskActor, action: string) {
    const t = this.load(id);
    this.db
      .prepare('INSERT INTO task_journal(task,revision,agent,action) VALUES(?,?,?,?)')
      .run(id, t.revision, a.auth.agentId, action);
    return t;
  }
  // Host obtains current policy inside the transaction, never from model-provided steps.
  plan(
    request: string,
    steps: Step[],
    policy: () => Policy,
    suggestion?: Suggestion,
    precedingRound?: string,
  ) {
    return this.tx('create', (a) => {
      if (!request.trim() || !a.grants.includes('assign')) throw Error('TASK_FORBIDDEN');
      const { mode, source } = validatePlan(policy(), steps, suggestion);
      let prerequisite: string | undefined;
      if (mode === 'hybrid') {
        if (!precedingRound) throw Error('ELECTION_REQUIRED');
        this.participants(precedingRound, a);
        const selected = this.db
          .prepare(
            `SELECT t.id,t.checkpoint FROM rounds r JOIN submissions s ON r.winner=s.id AND r.plan=s.plan
          JOIN executions e ON e.id=s.execution JOIN tasks t ON t.id=e.task
          JOIN nodes n ON n.revision_id=t.checkpoint AND n.content_hash=s.fingerprint
          WHERE r.plan=? AND r.state='SELECTED' AND t.state='COMPLETED' AND e.state='SUCCEEDED'`,
          )
          .get(precedingRound);
        if (!selected) throw Error('WINNER_NOT_ACCEPTED');
        this.visible(String(selected.checkpoint), a);
        prerequisite = String(selected.id);
      } else if (precedingRound !== undefined) throw Error('INVALID_PHASE');
      const fingerprint = sha256(
        JSON.stringify([
          mode,
          steps.map((s) => [s.slot, s.agent, s.goal, s.after]),
          ...(prerequisite ? [prerequisite] : []),
        ]),
      );
      for (const s of steps) {
        this.visible(s.goal, a);
        if (!this.member(s.agent)) throw Error('INVALID_ASSIGNMENT');
      }
      const existing = this.db
        .prepare(
          'SELECT id,fingerprint,leader FROM work_plans WHERE owner=? AND project=? AND request=?',
        )
        .get(this.owner, this.project, request);
      if (existing) {
        if (existing.fingerprint !== fingerprint || existing.leader !== a.auth.agentId)
          throw Error('REQUEST_CONFLICT');
        return String(existing.id);
      }
      const id = randomUUID();
      this.db
        .prepare('INSERT INTO work_plans VALUES(?,?,?,?,?,?,?,?)')
        .run(id, this.owner, this.project, request, a.auth.agentId, mode, source, fingerprint);
      const ids = new Map(steps.map((s) => [s.slot, randomUUID()]));
      for (const s of steps) {
        const task = ids.get(s.slot)!;
        this.db
          .prepare(
            "INSERT INTO tasks(id,owner,project,request_id,goal,assigned,fence,state) VALUES(?,?,?,?,?,?,1,'READY')",
          )
          .run(task, this.owner, this.project, randomUUID(), s.goal, s.agent);
        this.db.prepare('INSERT INTO work_items VALUES(?,?,?)').run(id, s.slot, task);
        this.db
          .prepare("INSERT INTO host_commands VALUES(?,?,1,?,'PENDING')")
          .run(randomUUID(), task, s.agent);
        if (prerequisite)
          this.db.prepare('INSERT INTO work_dependencies VALUES(?,?)').run(task, prerequisite);
        this.log(task, a, 'PLANNED');
      }
      for (const s of steps)
        for (const dep of s.after)
          this.db
            .prepare('INSERT INTO work_dependencies VALUES(?,?)')
            .run(ids.get(s.slot)!, ids.get(dep)!);
      return id;
    });
  }
  private participants(plan: string, a: TaskActor) {
    const rows = this.db
      .prepare(
        `SELECT t.assigned agent,t.goal,t.id FROM tasks t JOIN work_items i ON t.id=i.task JOIN work_plans p ON p.id=i.plan
      WHERE p.owner=? AND p.project=? AND p.id=? AND p.mode='independent' ORDER BY t.id`,
      )
      .all(this.owner, this.project, plan);
    if (!rows.length) throw Error('INVALID_ROUND');
    for (const row of rows) this.visible(String(row.goal), a);
    return rows.map((r) => String(r.agent));
  }
  openRound(plan: string, seconds: number, highRisk: boolean) {
    return this.tx('assign', (a) => {
      this.participants(plan, a);
      if (
        !Number.isSafeInteger(seconds) ||
        seconds < 1 ||
        seconds > 604800 ||
        typeof highRisk !== 'boolean'
      )
        throw Error('INVALID_DEADLINE');
      this.db
        .prepare(
          "INSERT INTO rounds(plan,deadline,high_risk,state,rule) VALUES(?,unixepoch()+?,?,'OPEN','schulze-v1')",
        )
        .run(plan, seconds, Number(highRisk));
    });
  }
  // Candidate bodies stay in isolated host storage. Only authenticated evidence metadata is persisted.
  submitCandidate(
    plan: string,
    execution: string,
    fingerprint: string,
    cost: number,
    qualified: boolean,
  ) {
    return this.tx('host', (a) => {
      this.participants(plan, a);
      if (
        !/^sha256:[0-9a-f]{64}$/.test(fingerprint) ||
        !Number.isSafeInteger(cost) ||
        cost < 0 ||
        typeof qualified !== 'boolean'
      )
        throw Error('INVALID_CANDIDATE');
      const id = randomUUID();
      const added = this.db
        .prepare(
          `INSERT INTO submissions(plan,id,execution,author,fingerprint,cost,qualified)
       SELECT r.plan,?,e.id,e.agent,?,?,? FROM rounds r JOIN work_items i ON i.plan=r.plan JOIN executions e ON i.task=e.task JOIN tasks t ON t.id=e.task
       WHERE r.plan=? AND r.state='OPEN' AND r.deadline>unixepoch() AND e.id=? AND e.agent=? AND e.instance=? AND e.fence=t.fence AND e.state='RUNNING' AND t.state='RUNNING'`,
        )
        .run(id, fingerprint, cost, Number(qualified), plan, execution, a.auth.agentId, a.instance);
      if (!added.changes) throw Error('STALE_EXECUTION');
      return id;
    });
  }
  private options(plan: string) {
    return this.db
      .prepare(
        `SELECT s.id,s.author,s.fingerprint,s.cost,s.qualified,e.state,t.fence=e.fence active FROM submissions s JOIN executions e ON e.id=s.execution JOIN tasks t ON t.id=e.task WHERE s.plan=? ORDER BY s.id`,
      )
      .all(plan);
  }
  private ballotOptions(plan: string, a: TaskActor) {
    const agents = this.participants(plan, a);
    if (
      !agents.includes(a.auth.agentId) ||
      !this.db
        .prepare("SELECT 1 FROM rounds WHERE plan=? AND state='OPEN' AND deadline>unixepoch()")
        .get(plan)
    )
      throw Error('VOTING_CLOSED');
    const options = this.options(plan);
    if (options.length !== agents.length) throw Error('SEALED');
    return options
      .filter((o) => o.qualified)
      .map((o) => ({ id: String(o.id), fingerprint: String(o.fingerprint) }));
  }
  candidates(plan: string) {
    return this.tx('execute', (a) => this.ballotOptions(plan, a));
  }
  vote(plan: string, input: Omit<Ballot, 'agent'>) {
    this.tx('execute', (a) => {
      const opts = this.ballotOptions(plan, a);
      const ids = new Set(opts.map((o) => o.id));
      const ratings: Ballot['ratings'] = {};
      for (const id of ids) {
        const r = input.ratings[id];
        if (
          !r ||
          r.scores.length !== 7 ||
          r.evidence.length !== 7 ||
          Array.from(r.scores).some(
            (n, i) => !Number.isInteger(n) || n < 0 || n > 5 || !r.evidence[i]?.trim(),
          )
        )
          throw Error('INVALID_BALLOT');
        ratings[id] = { scores: [...r.scores], evidence: r.evidence.map((s) => sha256(s)) };
      }
      const pairs = new Set<string>();
      const preferences = input.pairs.map(({ a: x, b: y, winner, reason }) => {
        const k = [x, y].sort().join('/');
        if (
          !ids.has(x) ||
          !ids.has(y) ||
          x === y ||
          pairs.has(k) ||
          !reason.trim() ||
          (winner !== null && winner !== x && winner !== y)
        )
          throw Error('INVALID_PAIR');
        pairs.add(k);
        return { a: x, b: y, winner, reason: sha256(reason) };
      });
      if (!ids.size || pairs.size !== (ids.size * (ids.size - 1)) / 2)
        throw Error('INCOMPLETE_BALLOT');
      this.db
        .prepare('INSERT INTO ballots VALUES(?,?,?)')
        .run(
          plan,
          a.auth.agentId,
          JSON.stringify({ agent: a.auth.agentId, ratings, pairs: preferences }),
        );
    });
  }
  closeRound(plan: string, verified: (id: string, fingerprint: string) => boolean) {
    return this.tx('accept', (a) => {
      const agents = this.participants(plan, a);
      const round = this.db
        .prepare(
          'SELECT high_risk,deadline<=unixepoch() due,state,winner,extended FROM rounds WHERE plan=?',
        )
        .get(plan);
      if (!round) throw Error('INVALID_ROUND');
      if (round.state !== 'OPEN') return { state: String(round.state), winner: round.winner };
      const votes = this.db
        .prepare('SELECT agent,vote FROM ballots WHERE plan=?')
        .all(plan)
        .filter((b) => this.member(String(b.agent)))
        .map((b) => JSON.parse(String(b.vote)) as Ballot);
      if (!round.due && votes.length < agents.length) throw Error('ROUND_ACTIVE');
      if (
        round.due &&
        !round.extended &&
        votes.length < Math.max(round.high_risk ? 3 : 2, Math.ceil((agents.length * 2) / 3)) &&
        this.options(plan).length === agents.length
      ) {
        this.db
          .prepare('UPDATE rounds SET extended=1,deadline=unixepoch()+60 WHERE plan=?')
          .run(plan);
        return { state: 'EXTENDED', winner: null };
      }
      const opts = this.options(plan);
      const winner =
        opts.length === agents.length
          ? tally(
              opts.map((o) => ({
                id: String(o.id),
                author: String(o.author),
                fingerprint: String(o.fingerprint),
                qualified: !!o.qualified,
                cost: Number(o.cost),
                verified:
                  !!o.qualified &&
                  !!o.active &&
                  ['RUNNING', 'SUCCEEDED'].includes(String(o.state)) &&
                  !!this.member(String(o.author)) &&
                  verified(String(o.id), String(o.fingerprint)) === true,
              })),
              agents,
              votes,
              !!round.high_risk,
            )
          : null;
      const state = winner ? 'SELECTED' : 'NO_WINNER';
      this.db.prepare('UPDATE rounds SET state=?,winner=? WHERE plan=?').run(state, winner, plan);
      return { state, winner };
    });
  }
  private ready(id: string, a: TaskActor) {
    const deps = this.db
      .prepare(
        'SELECT t.goal,t.checkpoint,t.state FROM work_dependencies d JOIN tasks t ON t.id=d.prerequisite WHERE d.task=?',
      )
      .all(id);
    for (const dep of deps) {
      if (dep.state !== 'COMPLETED' || !dep.checkpoint) throw Error('DEPENDENCY_PENDING');
      this.visible(String(dep.goal), a);
      this.visible(String(dep.checkpoint), a);
    }
  }
  // Only local dashboard-created tasks may be pulled by an explicitly assigned
  // hook. External host bindings and independent rounds retain their own protocol.
  claimLocal(id: string, revision: number) {
    return this.tx('local', (a) => {
      const t = this.load(id, revision);
      if (t.assigned !== a.auth.agentId || !a.grants.includes('execute') || !this.isLocal(id))
        throw Error('TASK_FORBIDDEN');
      this.visible(t.goal, a);
      if (t.checkpoint) this.visible(t.checkpoint, a);
      this.ready(id, a);
      const active = this.runningLocal(a);
      if (active?.task === id && active.fence === t.fence) return t;
      if (active || t.state !== 'READY') throw Error('SESSION_BUSY');
      const cmd = this.db
        .prepare(
          "UPDATE host_commands SET state='ACK' WHERE task=? AND revision=? AND agent=? AND state='PENDING' AND NOT EXISTS(SELECT 1 FROM host_bindings WHERE command=host_commands.id) RETURNING id",
        )
        .get(id, revision, t.assigned);
      if (!cmd) throw Error('STALE_TASK_REVISION');
      const execution = randomUUID();
      this.db
        .prepare("INSERT INTO executions VALUES(?,?,?,?,?,'RUNNING')")
        .run(execution, id, t.assigned, a.instance, t.fence);
      this.db.prepare('INSERT INTO host_inbox VALUES(?,?,?)').run(randomUUID(), cmd.id, execution);
      this.db.prepare("UPDATE tasks SET state='RUNNING',revision=revision+1 WHERE id=?").run(id);
      return this.log(id, a, 'STARTED');
    });
  }
  isLocal(id: string) {
    return !!this.db
      .prepare(
        "SELECT 1 FROM tasks WHERE id=? AND owner=? AND project=? AND request_id LIKE 'dashboard:dashboard-operator:%' AND NOT EXISTS(SELECT 1 FROM work_items WHERE task=tasks.id)",
      )
      .get(id, this.owner, this.project);
  }
  private runningLocal(a: TaskActor) {
    return this.db
      .prepare(
        `SELECT e.* FROM executions e JOIN tasks t ON t.id=e.task
    WHERE e.instance=? AND e.agent=? AND e.state='RUNNING' AND t.owner=? AND t.project=? AND t.state='RUNNING' AND t.fence=e.fence AND t.assigned=e.agent AND t.request_id LIKE 'dashboard:dashboard-operator:%'
    AND NOT EXISTS(SELECT 1 FROM work_items WHERE task=t.id)`,
      )
      .get(a.instance, a.auth.agentId, this.owner, this.project) as Execution | undefined;
  }
  localProgress() {
    return this.tx('local', (a) => {
      const e = this.runningLocal(a);
      if (!e) return null;
      const task = this.load(e.task);
      this.visible(task.goal, a);
      if (task.checkpoint) this.visible(task.checkpoint, a);
      const last = this.db
        .prepare('SELECT action FROM task_journal WHERE task=? AND revision=?')
        .get(task.id, task.revision);
      return { execution: e, task, canSubmit: last?.action === 'CHECKPOINT' };
    });
  }
  list(plan?: string, recent = false, offset = 0) {
    return this.tx('read', (a) => {
      const rows = this.db
        .prepare(
          `SELECT t.id,i.slot,i.plan,p.mode,p.source FROM tasks t LEFT JOIN work_items i ON i.task=t.id LEFT JOIN work_plans p ON p.id=i.plan
      WHERE t.owner=? AND t.project=? AND (? IS NULL OR i.plan=?) ORDER BY t.rowid ${recent ? 'DESC' : 'ASC'}`,
        )
        .iterate(this.owner, this.project, plan ?? null, plan ?? null);
      let skip = offset;
      const visible = [];
      for (const r of rows) {
        const t = this.load(String(r.id));
        if (
          r.mode === 'independent' &&
          t.assigned !== a.auth.agentId &&
          !a.grants.includes('dispatch') &&
          !a.grants.includes('accept')
        )
          continue;
        let blocked = false;
        try {
          this.visible(t.goal, a);
          if (t.checkpoint) this.visible(t.checkpoint, a);
          this.ready(t.id, a);
        } catch (e) {
          if (e instanceof Error && e.message === 'CONTENT_UNAVAILABLE') continue;
          if (!(e instanceof Error) || e.message !== 'DEPENDENCY_PENDING') throw e;
          blocked = true;
        }
        if (skip > 0) {
          skip--;
          continue;
        }
        visible.push({ ...t, slot: r.slot, plan: r.plan, mode: r.mode, source: r.source, blocked });
        if (recent && visible.length === 101) break;
      }
      return visible;
    });
  }
  create(request: string, goal: RevisionId) {
    return this.tx('create', (a) => {
      if (!request) throw Error('INVALID_REQUEST');
      this.visible(goal, a);
      const existing = this.db
        .prepare('SELECT id,goal FROM tasks WHERE owner=? AND project=? AND request_id=?')
        .get(this.owner, this.project, request);
      if (existing) {
        if (existing.goal !== goal) throw Error('REQUEST_CONFLICT');
        const t = this.load(String(existing.id));
        if (t.checkpoint) this.visible(t.checkpoint, a);
        return t;
      }
      const id = randomUUID();
      this.db
        .prepare(
          "INSERT INTO tasks(id,owner,project,request_id,goal,state) VALUES(?,?,?,?,?,'READY')",
        )
        .run(id, this.owner, this.project, request, goal);
      return this.log(id, a, 'CREATED');
    });
  }
  assign(id: string, revision: number, agent: string, returnForReview = false) {
    return this.tx('assign', (a) => {
      const t = this.load(id, revision);
      if (
        this.db
          .prepare(
            "SELECT 1 FROM work_items i JOIN work_plans p ON i.plan=p.id WHERE i.task=? AND p.mode='independent'",
          )
          .get(id)
      )
        throw Error('REPLAN_REQUIRED');
      if (!this.member(agent) ||
          (returnForReview ? !a.grants.includes('accept') || t.state !== 'WAITING' || !this.isLocal(id) : !['READY', 'RUNNING'].includes(t.state)))
        throw Error('INVALID_ASSIGNMENT');
      if (returnForReview)
        this.db.prepare("UPDATE memory_basis SET accepted='',fetched=NULL,ticket=NULL,execution=NULL WHERE task=?").run(id);
      this.visible(t.goal, a);
      if (t.checkpoint) this.visible(t.checkpoint, a);
      this.db
        .prepare("UPDATE executions SET state='HANDED_OFF' WHERE task=? AND state='RUNNING'")
        .run(id);
      this.db
        .prepare(
          "UPDATE host_commands SET state='REVOKED' WHERE task=? AND state IN ('PENDING','UNKNOWN')",
        )
        .run(id);
      this.db
        .prepare(
          "UPDATE tasks SET assigned=?,state='READY',fence=fence+1,revision=revision+1 WHERE id=?",
        )
        .run(agent, id);
      const next = this.log(id, a, returnForReview ? 'RETURNED_FOR_REVIEW' : t.assigned ? 'REASSIGNED' : 'ASSIGNED');
      this.db
        .prepare("INSERT INTO host_commands VALUES(?,?,?,?,'PENDING')")
        .run(randomUUID(), id, next.revision, agent);
      return next;
    });
  }
  dispatch(id: string, target?: Binding, recover = false) {
    return this.tx('dispatch', (a) => {
      const t = this.load(id);
      this.ready(t.id, a);
      this.visible(t.goal, a);
      if (t.checkpoint) this.visible(t.checkpoint, a);
      if (!t.assigned || !this.member(t.assigned)) throw Error('INVALID_ASSIGNMENT');
      if (target && target.agent !== t.assigned) throw Error('HOST_MISMATCH');
      if (recover) {
        if (!target) throw Error('HOST_MISMATCH');
        const c = this.db
          .prepare(
            "SELECT c.* FROM host_commands c JOIN host_bindings h ON c.id=h.command WHERE c.task=? AND c.revision=? AND c.state='UNKNOWN' AND h.adapter=? AND h.instance=? AND h.key_id=?",
          )
          .get(id, t.revision, target.adapter, target.instance, target.keyId) as
          Command | undefined;
        if (!c) throw Error('HOST_MISMATCH');
        return c;
      }
      // A crash after sending is ambiguous. Never reissue automatically.
      const c = this.db
        .prepare(
          "UPDATE host_commands SET state='UNKNOWN' WHERE task=? AND revision=? AND state='PENDING' RETURNING *",
        )
        .get(id, t.revision) as Command | undefined;
      if (c && target)
        this.db
          .prepare('INSERT INTO host_bindings(command,adapter,instance,key_id) VALUES(?,?,?,?)')
          .run(c.id, target.adapter, target.instance, target.keyId);
      return c;
    });
  }
  started(command: string, event: string, receipt?: Binding & { run: string }) {
    return this.tx('host', (a) => {
      const c = this.db.prepare('SELECT * FROM host_commands WHERE id=?').get(command) as
        Command | undefined;
      if (!event || !c || c.agent !== a.auth.agentId) throw Error('INVALID_RECEIPT');
      const binding = this.db.prepare('SELECT * FROM host_bindings WHERE command=?').get(command);
      if (binding || receipt) {
        if (
          !binding ||
          !receipt ||
          !receipt.run ||
          receipt.agent !== c.agent ||
          a.instance !== receipt.instance ||
          binding.instance !== receipt.instance ||
          binding.adapter !== receipt.adapter ||
          binding.key_id !== receipt.keyId ||
          (binding.host_run !== null && binding.host_run !== receipt.run)
        )
          throw Error('INVALID_RECEIPT');
        this.db
          .prepare('UPDATE host_bindings SET host_run=? WHERE command=?')
          .run(receipt.run, command);
      }
      const t = this.load(c.task);
      this.ready(t.id, a);
      this.visible(t.goal, a);
      if (t.checkpoint) this.visible(t.checkpoint, a);
      const prev = this.db
        .prepare(
          'SELECT e.* FROM host_inbox i JOIN executions e ON e.id=i.execution WHERE i.event=? AND i.command=?',
        )
        .get(event, command) as Execution | undefined;
      if (prev && prev.instance === a.instance) return prev;
      if (c.state !== 'UNKNOWN' || t.revision !== c.revision || t.assigned !== c.agent)
        throw Error('STALE_TASK_REVISION');
      const exec = this.db
        .prepare("INSERT INTO executions VALUES(?,?,?,?,?,'RUNNING') RETURNING *")
        .get(randomUUID(), t.id, c.agent, a.instance, t.fence) as Execution;
      this.db.prepare('INSERT INTO host_inbox VALUES(?,?,?)').run(event, command, exec.id);
      this.db.prepare("UPDATE host_commands SET state='ACK' WHERE id=?").run(command);
      this.db.prepare("UPDATE tasks SET state='RUNNING',revision=revision+1 WHERE id=?").run(t.id);
      this.log(t.id, a, 'STARTED');
      return exec;
    });
  }
  checkpoint(
    id: string,
    revision: number,
    execution: string,
    fence: number,
    ref: RevisionId,
    submit = false,
    nested = false,
  ) {
    return this.tx(
      'execute',
      (a) => {
        const t = this.load(id, revision);
        if (
          t.state !== 'RUNNING' ||
          fence !== t.fence ||
          !this.db
            .prepare(
              "SELECT 1 FROM executions WHERE id=? AND task=? AND fence=? AND agent=? AND instance=? AND state='RUNNING'",
            )
            .get(execution, id, fence, a.auth.agentId, a.instance)
        )
          throw Error('STALE_EXECUTION_FENCE');
        this.ready(t.id, a);
        this.visible(t.goal, a);
        this.visible(ref, a);
        const lane = this.db
          .prepare(
            `SELECT i.plan FROM work_items i JOIN work_plans p ON p.id=i.plan WHERE i.task=? AND p.mode='independent'`,
          )
          .get(id);
        if (
          lane &&
          (!submit ||
            !this.db
              .prepare(
                `SELECT 1 FROM rounds r JOIN submissions s ON s.plan=r.plan AND s.id=r.winner
       JOIN nodes n ON n.content_hash=s.fingerprint WHERE r.plan=? AND r.state='SELECTED' AND s.execution=? AND n.revision_id=?`,
              )
              .get(lane.plan, execution, ref))
        )
          throw Error('WINNER_REQUIRED');
        if (submit)
          verifyBasis(this.db, id, this.owner, this.project, (ref) => this.visible(ref, a));
        if (submit)
          this.db.prepare("UPDATE executions SET state='SUCCEEDED' WHERE id=?").run(execution);
        this.db
          .prepare('UPDATE tasks SET checkpoint=?,state=?,revision=revision+1 WHERE id=?')
          .run(ref, submit ? 'WAITING' : 'RUNNING', id);
        return this.log(id, a, submit ? 'SUBMITTED' : 'CHECKPOINT');
      },
      nested,
    );
  }
  finish(id: string, revision: number, action: 'cancel' | 'accept') {
    return this.tx(action, (a) => {
      const t = this.load(id, revision);
      if (['CANCELLED', 'COMPLETED'].includes(t.state)) throw Error('TERMINAL');
      if (action === 'accept') {
        verifyBasis(this.db, id, this.owner, this.project, (ref) => this.visible(ref, a));
        this.ready(t.id, a);
        if (t.state !== 'WAITING' || !t.checkpoint || t.assigned === a.auth.agentId)
          throw Error('INVALID_APPROVAL');
        this.visible(t.goal, a);
        this.visible(t.checkpoint, a);
      } else {
        this.db
          .prepare("UPDATE executions SET state='CANCELLED' WHERE task=? AND state='RUNNING'")
          .run(id);
        this.db
          .prepare(
            "UPDATE host_commands SET state='REVOKED' WHERE task=? AND state IN ('PENDING','UNKNOWN')",
          )
          .run(id);
      }
      this.db
        .prepare('UPDATE tasks SET state=?,fence=fence+1,revision=revision+1 WHERE id=?')
        .run(action === 'accept' ? 'COMPLETED' : 'CANCELLED', id);
      this.log(id, a, action === 'accept' ? 'ACCEPTED' : 'CANCELLED');
    });
  }
  snapshot(id: string) {
    return this.tx('read', (a) => {
      const t = this.load(id);
      if (
        t.assigned !== a.auth.agentId &&
        !a.grants.includes('dispatch') &&
        !a.grants.includes('accept') &&
        this.db
          .prepare(
            "SELECT 1 FROM work_items i JOIN work_plans p ON i.plan=p.id WHERE i.task=? AND p.mode='independent'",
          )
          .get(id)
      )
        throw Error('TASK_FORBIDDEN');
      this.visible(t.goal, a);
      if (t.checkpoint) this.visible(t.checkpoint, a);
      return t;
    });
  }
}
