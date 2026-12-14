import { it, expect } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';
import { coverage, type Inventory } from '../../src/storage/coverage.ts';
it('counts unique trusted receipts only for the bound workspace, package and deletion request', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const scope = {
    owner: 'o',
    project: 'p',
    origin: 'a',
    request: 'abc',
    digest: 'sha256:' + 'a'.repeat(64),
  };
  const inventory: Inventory = {
    ...scope,
    replicas: [
      {
        id: 'r',
        kind: 'device',
        publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      },
      { id: 'old', kind: 'backup' },
    ],
  };
  const payload = JSON.stringify({
    ...scope,
    protocol: 'hetu-deletion-v1',
    replica: 'r',
    status: 'DELETED',
  });
  const receipt = {
    payload,
    signature: sign(null, Buffer.from(payload), privateKey).toString('base64url'),
  };
  expect(coverage(inventory, [receipt, receipt])).toMatchObject({
    confirmed: 1,
    unconfirmed: 1,
    rejected: 0,
  });
  expect(coverage({ ...inventory, request: 'new' }, [receipt])).toMatchObject({
    confirmed: 0,
    rejected: 1,
  });
  expect(coverage(inventory, [{ ...receipt, payload: payload + ' ' }])).toMatchObject({
    confirmed: 0,
    rejected: 1,
  });
  expect(() => coverage({ ...inventory, replicas: [] }, [])).toThrow('INVALID_INVENTORY');
});
