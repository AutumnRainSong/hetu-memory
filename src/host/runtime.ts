import { dirname, join } from 'node:path';
import { readSignal } from './context-policy.ts';
import { createPublicKey, verify } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { assertValidAuth, type AuthContext } from '../auth/context.ts';
import { SqliteStorageProvider } from '../storage/sqlite-provider.ts';
import { runMigrations } from '../storage/migrate.ts';
import { BlobStore } from '../storage/blob-store.ts';
export function env(name: string) {
  const value = process.env['HETU_' + name];
  if (!value) throw Error('missing HETU_' + name);
  return value;
}
export function openHost(audience: 'hetu-stdio' | 'hetu-digest' | 'hetu-embed' | 'hetu-dashboard') {
  const key = createPublicKey(readFileSync(env('PUBLIC_KEY')));
  const [payload, signature, extra] = env('GRANT').split('.');
  if (
    extra !== undefined ||
    !signature ||
    key.asymmetricKeyType !== 'ed25519' ||
    !verify(null, Buffer.from(payload), key, Buffer.from(signature, 'base64url'))
  )
    throw Error('invalid grant');
  const grant = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
    aud: string;
    tasks?: string[];
    exp: number;
    jti: string;
    authContext: AuthContext;
  };
  const auth = assertValidAuth(grant.authContext);
  const project = env('PROJECT');
  if (
    grant.aud !== audience ||
    auth.ownerId !== env('OWNER') ||
    !auth.projectIds.includes(project) ||
    !grant.jti ||
    grant.exp <= Date.now() / 1000 ||
    !Number.isSafeInteger(grant.exp)
  )
    throw Error('invalid binding');
  if (!statSync(env('DB')).isFile() || !statSync(env('BLOBS')).isDirectory())
    throw Error('INVALID_DB');
  const root = env('BLOBS'),
    store = new BlobStore(root),
    sp = new SqliteStorageProvider({
      dbPath: env('DB'),
      blobRoot: root,
      vectorInt8: process.env.HETU_VECTOR_INT8 === '1',
    });
  runMigrations(sp.raw);
  const checkMembership = sp.raw
        .prepare(
          `SELECT 1 FROM agent_state JOIN agent_membership USING(agent_id)
 WHERE agent_id=? AND owner_id=? AND project_id=? AND disabled=0 AND NOT EXISTS(SELECT 1 FROM token_revocation WHERE jti=?)`,
        );
  function principal() {
    if (
      audience === 'hetu-stdio' &&
      process.env.HETU_LINK_ALIAS &&
      readSignal(join((process.env.HETU_CONTROL || dirname(env('DB'))), 'binding-mcp-' + process.env.HETU_LINK_ALIAS + '.json'))
        ?.id !== env('LINK_ID')
    )
      throw Error('NOT_CONNECTED');
    if (
      grant.exp <= Date.now() / 1000 ||
      !checkMembership
        .get(auth.agentId, auth.ownerId, project, grant.jti)
    )
      throw Error('denied');
    return { ...grant, authContext: { ...auth, projectIds: [project] } };
  }
  return { sp, store, principal, project };
}
