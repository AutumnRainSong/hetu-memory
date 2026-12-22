import type { Db } from '../storage/migrate.ts';

// Tracking is tied to the task so renewal, disconnect and reassignment cannot erase a stale basis.
export function latestDecision(db: Db, owner: string, project: string, topic: string) {
  return String(
    db
      .prepare(
        "SELECT intent FROM proposals WHERE owner=? AND project=? AND logical=? AND status='APPLIED' ORDER BY seq DESC LIMIT 1",
      )
      .get(owner, project, 'work/' + topic)?.intent ?? '',
  );
}
export function trackTopics(
  db: Db,
  task: string,
  owner: string,
  project: string,
  topics: string[],
) {
  const put = db.prepare("INSERT OR IGNORE INTO memory_basis(task,topic,accepted) VALUES(?,?,'')");
  for (const topic of topics) put.run(task, topic);
  if (Number(db.prepare('SELECT count(*) n FROM memory_basis WHERE task=?').get(task)?.n) > 32)
    throw Error('DEPENDENCY_LIMIT');
  // An already approved topic also needs a first explicit read. Never acknowledge on declaration.
  return outstanding(db, task, owner, project);
}
export function outstanding(db: Db, task: string, owner: string, project: string) {
  const rows = db
    .prepare('SELECT topic,accepted FROM memory_basis WHERE task=? ORDER BY topic')
    .all(task);
  return rows
    .filter((row) => latestDecision(db, owner, project, String(row.topic)) !== row.accepted)
    .map((r) => String(r.topic));
}
export function verifyBasis(
  db: Db,
  task: string,
  owner: string,
  project: string,
  visible: (rev: string) => void,
) {
  if (outstanding(db, task, owner, project).length) throw Error('STALE_DEPENDENCY');
  for (const row of db
    .prepare("SELECT accepted FROM memory_basis WHERE task=? AND accepted<>''")
    .all(task)) {
    try {
      visible(String(row.accepted));
    } catch {
      throw Error('STALE_DEPENDENCY');
    }
  }
}
