// Isolated, non-production MCP profiles. No private key is persisted.
import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from '../src/storage/sqlite.ts';
import { runMigrations } from '../src/storage/migrate.ts';
const root = resolve(process.argv[2]);
const received = process.argv[3] === '--received-qa';
if (!received) mkdirSync(root, { mode: 0o700 });
const path = join(root, received ? 'memory.sqlite' : 'test.db'),
  blobs = join(root, received ? 'blobs' : 'files'),
  pub = join(root, 'test.pem');
if (!received) mkdirSync(blobs, { mode: 0o700 });
else if (
  !existsSync(path) ||
  !existsSync(blobs) ||
  existsSync(pub) ||
  !existsSync(join(root, 'source.zip'))
)
  throw Error('EXPECTED_NEW_QA_IMPORT');
const db = new DatabaseSync(path);
try {
  if (received) {
    if (
      !db.prepare("SELECT 1 FROM lineage WHERE owner='test' AND project='qa'").get() ||
      db
        .prepare("SELECT 1 FROM nodes WHERE owner_id IS NOT 'test' OR project_id IS NOT 'qa'")
        .get() ||
      db.prepare('SELECT 1 FROM agent_state').get() ||
      db.prepare('SELECT 1 FROM agent_membership').get() ||
      db.prepare("SELECT 1 FROM sqlite_master WHERE name='transferred'").get()
    )
      throw Error('EXPECTED_NEW_QA_IMPORT');
  } else runMigrations(db);
  db.exec(
    "INSERT INTO agent_state(agent_id,owner_id) VALUES('writer','test'),('reader','test'); INSERT INTO agent_membership VALUES('writer','qa'),('reader','qa')",
  );
} finally {
  db.close();
}
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
writeFileSync(pub, publicKey.export({ format: 'pem', type: 'spki' }), { flag: 'wx', mode: 0o600 });
const exp = Math.floor(Date.now() / 1000) + 7200;
for (const agentId of ['writer', 'reader']) {
  const authContext = {
    ownerId: 'test',
    agentId,
    projectIds: ['qa'],
    capabilities: agentId === 'writer' ? ['memory:write', 'memory:forget'] : [],
    maxSensitivity: 'normal',
    canReadGlobal: false,
  };
  const payload = Buffer.from(
    JSON.stringify({ authContext, jti: randomUUID(), aud: 'hetu-stdio', exp }),
  ).toString('base64url');
  const env = {
    HETU_DB: path,
    HETU_BLOBS: blobs,
    HETU_OWNER: 'test',
    HETU_PROJECT: 'qa',
    HETU_PUBLIC_KEY: pub,
    HETU_GRANT: payload + '.' + sign(null, Buffer.from(payload), privateKey).toString('base64url'),
  };
  const server = {
    command: process.execPath,
    args: [
      '--experimental-transform-types',
      fileURLToPath(new URL('../src/host/stdio.ts', import.meta.url)),
    ],
    env,
  };
  writeFileSync(
    join(root, agentId + '.json'),
    JSON.stringify({ mcpServers: { hetu: server } }, null, 2),
    { flag: 'wx', mode: 0o600 },
  );
}
console.log(
  'Created two local test profiles. Keep both private. Expiry ' +
    new Date(exp * 1000).toISOString(),
);
