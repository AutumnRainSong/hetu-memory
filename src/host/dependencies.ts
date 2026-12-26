import { budgetFrame } from './context-output.ts';
import { randomUUID } from 'node:crypto';
import { latestDecision } from '../coordination/basis.ts';
import { readMemory, readSource } from './recall.ts';
import { asRevisionId } from '../storage/types.ts';
import type { openHost } from './runtime.ts';
import { runtimeBudget } from './budget.ts';
import { tokenCount } from './context-output.ts';

export async function reviewDependency(
  host: ReturnType<typeof openHost>,
  instance: string,
  args: Record<string, string>,
  confirm: boolean,
) {
  const db = host.sp.raw;
  const { taskId, topic, ticket } = args;
  function current() {
    const { tasks, authContext: a } = host.principal();
    if (!tasks?.includes('local') || !a.capabilities.includes('memory:write'))
      throw Error('denied');
    const row = db
      .prepare(
        `SELECT b.*,e.id run FROM memory_basis b JOIN tasks t ON t.id=b.task JOIN executions e ON e.task=t.id
 WHERE t.id=? AND t.owner=? AND t.project=? AND t.state='RUNNING' AND e.state='RUNNING'
 AND t.assigned=? AND e.agent=t.assigned AND e.instance=? AND t.fence=e.fence AND b.topic=?`,
      )
      .get(taskId, a.ownerId, host.project, a.agentId, instance, topic);
    if (!row) throw Error('TASK_FORBIDDEN');
    const version = latestDecision(db, a.ownerId, host.project, topic);
    if (!version || !readSource(host, asRevisionId(version))) throw Error('STALE_DEPENDENCY');
    return { row, version };
  }
  const { version, row } = current();
  const note = confirm ? null : await readMemory(host, asRevisionId(version), true);
  db.exec('BEGIN IMMEDIATE');
  try {
    const now = current();
    if (now.version !== version || row.run !== now.row.run) throw Error('STALE_DEPENDENCY');
    if (confirm) {
      if (now.row.fetched !== version || now.row.ticket !== ticket || now.row.execution !== row.run)
        throw Error('STALE_DEPENDENCY');
      db.prepare(
        'UPDATE memory_basis SET accepted=?,ticket=NULL,fetched=NULL WHERE task=? AND topic=?',
      ).run(version, taskId, topic);
      db.exec('COMMIT');
      return { confirmed: version };
    }
    if (!note || note.sourceClipped) throw Error('STALE_DEPENDENCY');
    const result = { topic, revision: version, referenceOnly: note.text, ticket: randomUUID() };
    const { cap } = runtimeBudget();
    if (cap && tokenCount(budgetFrame(result)) > cap) throw Error('DEPENDENCY_BUDGET');
    db.prepare(
      'UPDATE memory_basis SET fetched=?,ticket=?,execution=? WHERE task=? AND topic=?',
    ).run(version, result.ticket, row.run, taskId, topic);
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
