import { restrictNewDirectory } from './windows-permissions.ts';
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from '../storage/sqlite.ts';
import type { RevisionId } from '../storage/types.ts';
import type { ResolvePrincipal } from '../storage/persist.ts';
import type { SqliteStorageProvider } from '../storage/sqlite-provider.ts';

// Installation and 256-bit secret are supplied by the trusted launcher. Never use the project path.
export function openPrivateMemory(
  installation: string,
  secret: Uint8Array,
  sp: SqliteStorageProvider,
  project: string,
  resolve: ResolvePrincipal,
) {
  if (secret.byteLength !== 32 || !project) throw Error('INVALID_BINDING');
  const {
    authContext: { ownerId, agentId },
  } = resolve();
  const identity = JSON.stringify(['private-v1', ownerId, agentId, project]);
  const key = createHmac('sha256', secret).update(identity).digest();
  const directory = join(realpathSync(installation), 'AgentMemory');
  if (mkdirSync(directory, { recursive: true, mode: 0o700 })) restrictNewDirectory(directory);
  const stat = lstatSync(directory);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)
  )
    throw Error('UNSAFE_DIRECTORY');
  const file = join(directory, createHmac('sha256', key).update('file').digest('hex') + '.sqlite');
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const st = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.nlink !== 1)) throw Error('UNSAFE_FILE');
  }
  const db = new DatabaseSync(file);
  db.exec(
    'PRAGMA secure_delete=ON;CREATE TABLE IF NOT EXISTS notes(id TEXT PRIMARY KEY,version INTEGER NOT NULL,iv BLOB,tag BLOB,body BLOB)',
  );
  function authorize(write = false) {
    const { authContext: a, jti, exp } = resolve();
    if (
      a.agentId !== agentId ||
      a.ownerId !== ownerId ||
      !a.projectIds.includes(project) ||
      !jti ||
      !Number.isSafeInteger(exp) ||
      exp <= Date.now() / 1000 ||
      (write && !a.capabilities.includes('memory:write')) ||
      !sp.raw
        .prepare(
          `SELECT 1 FROM agent_state JOIN agent_membership USING(agent_id) WHERE owner_id=? AND agent_id=? AND project_id=? AND disabled=0
 AND NOT EXISTS(SELECT 1 FROM token_revocation WHERE jti=?)`,
        )
        .get(ownerId, agentId, project, jti)
    )
      throw Error('DENIED');
    return a;
  }
  function slot(id: string) {
    if (!id.trim() || id.length > 128) throw Error('INVALID_SLOT');
    return createHmac('sha256', key)
      .update('slot:' + id)
      .digest('hex');
  }
  async function check(ref: RevisionId) {
    const n = await sp.get({ kind: 'revision', revisionId: ref }, authorize());
    if (
      !n ||
      n.version_state !== 'CURRENT' ||
      n.content_state !== 'FULL' ||
      n.scope.layer !== 'project' ||
      n.scope.project_id !== project
    )
      throw Error('SOURCE_UNAVAILABLE');
  }
  return {
    async save(id: string, expected: number, ref: RevisionId, text: string) {
      if (
        !Number.isSafeInteger(expected) ||
        expected < 0 ||
        !text.trim() ||
        Buffer.byteLength(text) > 65536
      )
        throw Error('INVALID_NOTE');
      await check(ref);
      authorize(true);
      const name = slot(id),
        version = expected + 1,
        iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(name + ':' + version));
      const body = Buffer.concat([
        cipher.update(JSON.stringify({ ref, text }), 'utf8'),
        cipher.final(),
      ]);
      const tag = cipher.getAuthTag();
      const saved =
        expected === 0
          ? db
              .prepare('INSERT OR IGNORE INTO notes VALUES(?,?,?,?,?)')
              .run(name, version, iv, tag, body)
          : db
              .prepare('UPDATE notes SET version=?,iv=?,tag=?,body=? WHERE id=? AND version=?')
              .run(version, iv, tag, body, name, expected);
      if (!saved.changes) throw Error('STALE_NOTE');
      return version;
    },
    async load(id: string, includeStaleVersion = false) {
      authorize();
      const name = slot(id);
      const row = db.prepare('SELECT * FROM notes WHERE id=?').get(name);
      if (!row) return null;
      if (!row.body) return { version: Number(row.version), note: null };
      const decipher = createDecipheriv('aes-256-gcm', key, row.iv as Uint8Array);
      decipher.setAAD(Buffer.from(name + ':' + row.version));
      decipher.setAuthTag(row.tag as Uint8Array);
      const note = JSON.parse(
        Buffer.concat([decipher.update(row.body as Uint8Array), decipher.final()]).toString('utf8'),
      ) as { ref: RevisionId; text: string };
      try { await check(note.ref); }
      catch (error) {
        if (!includeStaleVersion || !(error instanceof Error) || error.message !== 'SOURCE_UNAVAILABLE') throw error;
        authorize();
        return { version: Number(row.version), note: null, sourceUnavailable: true as const };
      }
      authorize();
      return { version: Number(row.version), note };
    },
    erase(id: string, expected: number) {
      authorize(true);
      if (
        !db
          .prepare(
            'UPDATE notes SET version=version+1,iv=NULL,tag=NULL,body=NULL WHERE id=? AND version=? AND body IS NOT NULL',
          )
          .run(slot(id), expected).changes
      )
        throw Error('STALE_NOTE');
    },
    close() {
      db.close();
      key.fill(0);
    },
  };
}

// Only the installation that owns the secret can resolve an external private store.
// Never accept a database filename or an installation secret from a browser.
export function purgeRetiredStore(
  db: InstanceType<typeof DatabaseSync>,
  installation: string,
  secret: Uint8Array,
  owner: string,
  project: string,
  agent: string,
  confirmed: string,
) {
  if (
    secret.byteLength !== 32 ||
    confirmed !== '清除 ' + agent ||
    !db
      .prepare(
        'SELECT 1 FROM agent_state WHERE owner_id=? AND agent_id=? AND disabled=1 AND NOT EXISTS(SELECT 1 FROM agent_membership WHERE agent_id=?)',
      )
      .get(owner, agent, agent)
  )
    throw Error('NOT_RETIRED');
  const key = createHmac('sha256', secret)
    .update(JSON.stringify(['private-v1', owner, agent, project]))
    .digest();
  const dir = join(realpathSync(installation), 'AgentMemory');
  const file = join(dir, createHmac('sha256', key).update('file').digest('hex') + '.sqlite');
  key.fill(0);
  const st = lstatSync(dir);
  if (!st.isDirectory() || (process.platform !== 'win32' && (st.mode & 0o077) !== 0))
    throw Error('UNSAFE_DIRECTORY');
  const target = lstatSync(file, { throwIfNoEntry: false });
  if (!target) return { message: '本机未找到对应私有库，不能确认其他位置已清理。' };
  if (
    !target.isFile() ||
    target.nlink !== 1 ||
    ['-journal', '-wal', '-shm'].some((x) => lstatSync(file + x, { throwIfNoEntry: false }))
  )
    throw Error('UNSAFE_FILE');
  const local = new DatabaseSync(file);
  try {
    local.exec('PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; BEGIN EXCLUSIVE');
    if (
      local
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND (type<>'table' OR name<>'notes')",
        )
        .get() ||
      local.prepare("SELECT group_concat(name) names FROM pragma_table_info('notes')").get()
        ?.names !== 'id,version,iv,tag,body'
    )
      throw Error('INVALID_DB');
    local.exec('DELETE FROM notes;COMMIT;VACUUM');
    if (local.prepare('SELECT 1 FROM notes').get()) throw Error('FAILED');
  } finally {
    local.close();
  }
  const current = lstatSync(file);
  if (current.dev !== target.dev || current.ino !== target.ino || current.nlink !== 1)
    throw Error('UNSAFE_FILE');
  unlinkSync(file);
  return { message: '该安装目录的私有库已清除。其他设备、备份和存储介质残留未核实。' };
}
import { unlinkSync } from 'node:fs';
