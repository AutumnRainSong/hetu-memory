import { randomUUID } from 'node:crypto';
import { isVisible, type AuthContext } from '../auth/context.ts';
import type { Db } from '../storage/blob-lifecycle.ts';
import type { RevisionId } from '../storage/types.ts';

type Grant = 'propose' | 'discuss' | 'decide' | 'apply' | 'read';
type Actor = { auth: AuthContext; grants: readonly Grant[] };
type Proposal = {
  seq: number;
  id: string;
  logical: string;
  intent: RevisionId;
  author: string;
  base: string;
  status: string;
  reviewer: string | null;
};
// The trusted host resolves grants, including those of prior participants, on every transition.
// Only revision references enter the journal. Never duplicate a memory body in the decision log.
export class Decisions {
  constructor(
    private db: Db,
    private owner: string,
    private project: string,
    private resolve: (agent?: string) => Actor,
    private readonly nested = false,
  ) {}
  private actor(grant: Grant, id?: string) {
    const { auth, grants } = this.resolve(id);
    if (
      (id !== undefined && id !== auth.agentId) ||
      auth.ownerId !== this.owner ||
      !auth.projectIds.includes(this.project) ||
      !grants.includes(grant) ||
      !this.db
        .prepare(
          'SELECT 1 FROM agent_state JOIN agent_membership USING(agent_id) WHERE agent_id=? AND project_id=? AND owner_id=? AND disabled=0',
        )
        .get(auth.agentId, this.project, this.owner)
    )
      throw Error('DENIED');
    return auth;
  }
  private tx<T>(grant: Grant, fn: (a: AuthContext) => T) {
    this.db.exec(this.nested ? 'SAVEPOINT decision_write' : 'BEGIN IMMEDIATE');
    try {
      const a = this.actor(grant);
      const expired = this.db
        .prepare(
          "UPDATE proposals SET status='EXPIRED' WHERE owner=? AND project=? AND status IN ('APPROVED','PENDING') AND expires<=unixepoch() RETURNING id",
        )
        .all(this.owner, this.project);
      for (const p of expired) this.log(String(p.id), a, 'EXPIRED');
      const value = fn(a);
      this.db.exec(this.nested ? 'RELEASE decision_write' : 'COMMIT');
      return value;
    } catch (e) {
      this.db.exec(this.nested ? 'ROLLBACK TO decision_write; RELEASE decision_write' : 'ROLLBACK');
      throw e;
    }
  }
  private log(id: string, a: AuthContext, event: string, evidence?: RevisionId) {
    this.db
      .prepare('INSERT INTO proposal_history(proposal,actor,event,evidence) VALUES(?,?,?,?)')
      .run(id, a.agentId, event, evidence ?? null);
  }
  private visible(a: AuthContext, id: RevisionId) {
    const r = this.db
      .prepare(
        `SELECT n.*,coalesce(s.value,'normal') sensitivity FROM nodes n LEFT JOIN sensitivity_overlay s USING(node_id)
 WHERE n.owner_id=? AND n.project_id=? AND n.layer='project' AND n.revision_id=? AND n.content_state='FULL' AND n.version_state='CURRENT'
 AND n.revision_id NOT IN(SELECT revision_id FROM unavailable)`,
      )
      .get(this.owner, this.project, id);
    if (
      !r ||
      !isVisible(
        a,
        {
          owner_id: this.owner,
          project_id: this.project,
          agent_id: null,
          layer: 'project',
          visibility: r.visibility as 'project_agents',
          shared_with: JSON.parse(String(r.shared_with)),
        },
        r.sensitivity as 'normal',
      )
    )
      throw Error('CONTENT_UNAVAILABLE');
  }
  private latest(key: string) {
    return this.db
      .prepare(
        "SELECT id,intent FROM proposals WHERE owner=? AND project=? AND logical=? AND status='APPLIED' ORDER BY seq DESC LIMIT 1",
      )
      .get(this.owner, this.project, key) as { id: string; intent: RevisionId } | undefined;
  }
  private load(id: string, a: AuthContext) {
    const p = this.db
      .prepare('SELECT * FROM proposals WHERE id=? AND owner=? AND project=?')
      .get(id, this.owner, this.project) as Proposal | undefined;
    if (!p) throw Error('NOT_FOUND');
    this.visible(a, p.intent);
    return p;
  }
  propose(key: string, candidate: RevisionId, ttlSeconds: number) {
    return this.tx('propose', (a) => {
      if (
        !key.trim() ||
        key.length > 128 ||
        !Number.isSafeInteger(ttlSeconds) ||
        ttlSeconds < 1 ||
        ttlSeconds > 31536000
      )
        throw Error('INVALID_PROPOSAL');
      this.visible(a, candidate);
      const prev = this.latest(key);
      if (prev) this.visible(a, prev.intent);
      const id = randomUUID();
      this.db
        .prepare(
          "INSERT INTO proposals(id,owner,project,logical,operation,author,base,intent,expires,status) VALUES(?,?,?,?,'ADOPT',?,?,?,unixepoch()+?,'PENDING')",
        )
        .run(id, this.owner, this.project, key, a.agentId, prev?.id ?? '', candidate, ttlSeconds);
      this.log(id, a, 'PENDING');
      return id;
    });
  }
  discuss(id: string, evidence: RevisionId) {
    this.tx('discuss', (a) => {
      const p = this.load(id, a);
      if (p.status !== 'PENDING') throw Error('CLOSED');
      this.visible(a, evidence);
      this.log(id, a, 'DISCUSS', evidence);
    });
  }
  transition(id: string, to: 'APPROVED' | 'REJECTED' | 'CANCELLED' | 'APPLIED') {
    return this.tx(to === 'APPLIED' ? 'apply' : to === 'CANCELLED' ? 'propose' : 'decide', (a) => {
      const p = this.load(id, a);
      if (p.status === 'EXPIRED' || p.status === 'STALE') return p.status;
      if (to === 'CANCELLED') {
        if (a.agentId !== p.author || !['APPROVED', 'PENDING'].includes(p.status))
          throw Error('DENIED');
      } else if (to === 'APPLIED') {
        if (p.status !== 'APPROVED' || !p.reviewer) throw Error('NOT_APPROVED');
        this.visible(this.actor('decide', p.reviewer), p.intent);
      } else if (
        p.status !== 'PENDING' ||
        p.author === a.agentId ||
        !['APPROVED', 'REJECTED'].includes(to)
      )
        throw Error('DENIED');
      if (to === 'APPROVED' || to === 'APPLIED') {
        this.visible(this.actor('propose', p.author), p.intent);
        const prev = this.latest(p.logical);
        if (prev) this.visible(a, prev.intent);
        if ((prev?.id ?? '') !== p.base) throw Error('BASE_CHANGED');
        if (
          this.db
            .prepare(
              "SELECT 1 FROM proposals WHERE owner=? AND project=? AND logical=? AND seq<? AND status IN ('APPROVED','PENDING')",
            )
            .get(this.owner, this.project, p.logical, p.seq)
        )
          return 'WAITING';
      }
      if (
        !this.db
          .prepare(
            "UPDATE proposals SET status=?,reviewer=CASE WHEN ?='APPROVED' THEN ? ELSE reviewer END WHERE id=? AND status=?",
          )
          .run(to, to, a.agentId, id, p.status).changes
      )
        throw Error('STALE');
      this.log(id, a, to);
      if (to === 'APPLIED') {
        const stale = this.db
          .prepare(
            "UPDATE proposals SET status='STALE' WHERE owner=? AND project=? AND logical=? AND status IN ('PENDING','APPROVED') AND base<>? RETURNING id",
          )
          .all(this.owner, this.project, p.logical, id);
        for (const row of stale) this.log(String(row.id), a, 'STALE');
      }
      return to;
    });
  }
  current(key: string) {
    return this.tx('read', (a) => {
      const p = this.latest(key);
      if (p) this.visible(a, p.intent);
      return p?.intent ?? null;
    });
  }
  history(id: string) {
    return this.tx('read', (a) => {
      this.load(id, a);
      const rows = this.db
        .prepare(
          'SELECT event,actor,at,evidence FROM proposal_history WHERE proposal=? ORDER BY seq',
        )
        .all(id);
      for (const row of rows) if (row.evidence) this.visible(a, row.evidence as RevisionId);
      return rows;
    });
  }
}
