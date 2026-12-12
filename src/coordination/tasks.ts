import { randomUUID } from 'node:crypto';
import type { Db } from '../storage/blob-lifecycle.ts';
import { isVisible, type AuthContext } from '../auth/context.ts';
import type { RevisionId } from '../storage/types.ts';

export type TaskGrant =
  'create' | 'assign' | 'dispatch' | 'execute' | 'accept' | 'cancel' | 'read' | 'host';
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
  private tx<T>(grant: TaskGrant, action: (a: TaskActor) => T): T {
    this.db.exec('BEGIN IMMEDIATE');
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
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      this.db.exec('ROLLBACK');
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
  assign(id: string, revision: number, agent: string) {
    return this.tx('assign', (a) => {
      const t = this.load(id, revision);
      if (!this.member(agent) || !['READY', 'RUNNING'].includes(t.state))
        throw Error('INVALID_ASSIGNMENT');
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
      const next = this.log(id, a, t.assigned ? 'REASSIGNED' : 'ASSIGNED');
      this.db
        .prepare("INSERT INTO host_commands VALUES(?,?,?,?,'PENDING')")
        .run(randomUUID(), id, next.revision, agent);
      return next;
    });
  }
  dispatch(id: string) {
    return this.tx('dispatch', (a) => {
      const t = this.load(id);
      this.visible(t.goal, a);
      if (t.checkpoint) this.visible(t.checkpoint, a);
      if (!t.assigned || !this.member(t.assigned)) throw Error('INVALID_ASSIGNMENT');
      // A crash after sending is ambiguous. Never reissue automatically.
      return this.db
        .prepare(
          "UPDATE host_commands SET state='UNKNOWN' WHERE task=? AND revision=? AND state='PENDING' RETURNING *",
        )
        .get(id, t.revision) as Command | undefined;
    });
  }
  started(command: string, event: string) {
    return this.tx('host', (a) => {
      const c = this.db.prepare('SELECT * FROM host_commands WHERE id=?').get(command) as
        Command | undefined;
      if (!event || !c || c.agent !== a.auth.agentId) throw Error('INVALID_RECEIPT');
      const t = this.load(c.task);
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
  ) {
    return this.tx('execute', (a) => {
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
      this.visible(t.goal, a);
      this.visible(ref, a);
      if (submit)
        this.db.prepare("UPDATE executions SET state='SUCCEEDED' WHERE id=?").run(execution);
      this.db
        .prepare('UPDATE tasks SET checkpoint=?,state=?,revision=revision+1 WHERE id=?')
        .run(ref, submit ? 'WAITING' : 'RUNNING', id);
      return this.log(id, a, submit ? 'SUBMITTED' : 'CHECKPOINT');
    });
  }
  finish(id: string, revision: number, action: 'cancel' | 'accept') {
    return this.tx(action, (a) => {
      const t = this.load(id, revision);
      if (['CANCELLED', 'COMPLETED'].includes(t.state)) throw Error('TERMINAL');
      if (action === 'accept') {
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
      this.visible(t.goal, a);
      if (t.checkpoint) this.visible(t.checkpoint, a);
      return t;
    });
  }
}
