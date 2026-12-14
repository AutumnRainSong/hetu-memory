// A separately trusted inventory pins the public key of each external replica.
// Bind a receipt to one exact encrypted handoff and a unique deletion request.
import { createPublicKey, verify } from 'node:crypto';
export type Inventory = {
  owner: string;
  project: string;
  origin: string;
  request: string;
  digest: string;
  replicas: { id: string; kind: 'device' | 'host' | 'backup' | 'provider'; publicKey?: string }[];
};
type Receipt = { payload: string; signature: string };
const nonempty = (s: unknown) => typeof s === 'string' && s.trim().length > 0;
export function coverage(inventory: Inventory, receipts: Receipt[]) {
  const { owner, project, origin, request, digest, replicas } = inventory;
  if (
    ![owner, project, origin, request, digest].every(nonempty) ||
    !/^sha256:[0-9a-f]{64}$/.test(digest) ||
    !Array.isArray(replicas) ||
    !replicas.length ||
    !Array.isArray(receipts) ||
    new Set(replicas.map((r) => r.id)).size !== replicas.length
  )
    throw Error('INVALID_INVENTORY');
  const expected = new Map(
    replicas.map((r) => {
      if (!nonempty(r.id) || !['device', 'host', 'backup', 'provider'].includes(r.kind))
        throw Error('INVALID_REPLICA');
      const key = r.publicKey ? createPublicKey(r.publicKey) : null;
      if (key && key.asymmetricKeyType !== 'ed25519') throw Error('INVALID_REPLICA_KEY');
      return [r.id, key] as const;
    }),
  );
  const confirmed = new Set<string>();
  let rejected = 0;
  for (const receipt of receipts) {
    try {
      const { payload, signature } = receipt;
      if (
        typeof payload !== 'string' ||
        typeof signature !== 'string' ||
        !/^[A-Za-z0-9_-]{86}$/.test(signature)
      )
        throw Error();
      const a = JSON.parse(payload);
      const key = expected.get(a.replica);
      if (
        !key ||
        a.protocol !== 'hetu-deletion-v1' ||
        a.owner !== owner ||
        a.project !== project ||
        a.request !== request ||
        a.origin !== origin ||
        a.digest !== digest ||
        a.status !== 'DELETED' ||
        !verify(null, Buffer.from(payload), key, Buffer.from(signature, 'base64url'))
      )
        throw Error();
      confirmed.add(a.replica);
    } catch {
      rejected++;
    }
  }
  return {
    request,
    confirmed: confirmed.size,
    unconfirmed: replicas.length - confirmed.size,
    rejected,
    replicas: replicas.map(({ id, kind }) => ({
      id,
      kind,
      status: confirmed.has(id) ? 'EXTERNAL_CONFIRMED' : 'EXTERNAL_UNCONFIRMED',
    })),
  };
}
