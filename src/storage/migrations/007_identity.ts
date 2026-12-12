import type { Migration } from '../migrate.ts';
export const migration: Migration = {
  version: 7,
  name: 'identity',
  up: `CREATE TABLE agent_state (
  agent_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL,
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')));
CREATE INDEX idx_agent_state_owner ON agent_state(owner_id);
CREATE TABLE agent_membership (
  agent_id TEXT NOT NULL, project_id TEXT NOT NULL,
  PRIMARY KEY (agent_id, project_id),
  FOREIGN KEY (agent_id) REFERENCES agent_state(agent_id) ON DELETE CASCADE);
CREATE TABLE token_revocation (
  jti TEXT PRIMARY KEY, revoked_at INTEGER NOT NULL, exp INTEGER NOT NULL);
CREATE INDEX idx_token_revocation_exp ON token_revocation(exp);

`,
  down(db) {
    if (
      db.prepare('SELECT 1 FROM agent_state UNION ALL SELECT 1 FROM token_revocation LIMIT 1').get()
    )
      throw Error('MIGRATION_ABORTED: authoritative identity data');
    db.exec('DROP TABLE agent_membership; DROP TABLE agent_state; DROP TABLE token_revocation');
  },
};
