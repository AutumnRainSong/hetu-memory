import { randomUUID, createHash, sign, verify, type KeyObject } from 'node:crypto';
import { request } from 'node:http';
import type { TaskBoard } from './tasks.ts';

export type Binding = { adapter: string; agent: string; instance: string; keyId: string };
export type LocalHost = {
  adapter: string;
  agent: string;
  instance: string;
  port: number;
  hostKey: KeyObject;
  coordinatorKey: KeyObject;
  // Verified capability checks, project permissions and current availability supplied by the host registry.
  authorize: (task: string, operation: 'start' | 'status') => boolean;
};
function transport(port: number, body: string) {
  return new Promise<string>((resolve, reject) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/hetu/v1/commands',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        agent: false,
        signal: AbortSignal.timeout(5000),
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.destroy();
          reject(Error('UNKNOWN'));
          return;
        }
        let data = '';
        res.on('error', reject);
        res.setEncoding('utf8');
        res.on('data', (c) => {
          data += c;
          if (data.length > 16384) res.destroy(Error('UNKNOWN'));
        });
        res.on('end', () => resolve(data));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}
// A timeout leaves the durable command UNKNOWN. Recovery can query the original ID only.
export async function deliver(
  board: TaskBoard,
  recipient: TaskBoard,
  task: string,
  host: LocalHost,
  operation: 'start' | 'status' = 'start',
) {
  const { adapter, agent, instance, hostKey, coordinatorKey, port, authorize } = host;
  if (
    !adapter ||
    !agent ||
    !instance ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    hostKey.asymmetricKeyType !== 'ed25519' ||
    hostKey.type !== 'public' ||
    coordinatorKey.type !== 'private' ||
    coordinatorKey.asymmetricKeyType !== 'ed25519' ||
    !['start', 'status'].includes(operation) ||
    authorize(task, operation) !== true
  )
    throw Error('HOST_DENIED');
  const keyId = createHash('sha256')
    .update(hostKey.export({ format: 'der', type: 'spki' }))
    .digest('hex');
  const target = { agent, adapter, instance, keyId };
  const cmd = board.dispatch(task, target, operation === 'status');
  if (!cmd) return null;
  const nonce = randomUUID();
  const payload = JSON.stringify({
    protocol: 1,
    operation,
    nonce,
    command: cmd.id,
    revision: cmd.revision,
    task,
    agent,
    instance,
    adapter,
    expires: Date.now() + 5000,
  });
  const signature = sign(null, Buffer.from(payload), coordinatorKey).toString('base64url');
  try {
    const envelope = JSON.parse(await transport(port, JSON.stringify({ payload, signature })));
    if (
      typeof envelope.payload !== 'string' ||
      !verify(
        null,
        Buffer.from(envelope.payload),
        hostKey,
        Buffer.from(envelope.signature, 'base64url'),
      )
    )
      throw Error();
    const ack = JSON.parse(envelope.payload);
    if (
      ack.protocol !== 1 ||
      ack.nonce !== nonce ||
      ack.command !== cmd.id ||
      ack.task !== task ||
      ack.revision !== cmd.revision ||
      ack.agent !== agent ||
      ack.instance !== instance ||
      ack.adapter !== adapter ||
      ack.state !== 'RUNNING' ||
      typeof ack.event !== 'string' ||
      !ack.event ||
      typeof ack.run !== 'string' ||
      !ack.run ||
      authorize(task, operation) !== true
    )
      throw Error();
    return recipient.started(cmd.id, ack.event, { ...target, run: ack.run });
  } catch {
    throw Error('HOST_OUTCOME_UNKNOWN');
  }
}

// Only previously assigned tasks are eligible. Each dispatch still checks the
// current dependency graph, authorization, agent and durable command state.
export async function dispatchBatch(
  board: TaskBoard,
  jobs: readonly {
    task: string;
    recipient: TaskBoard;
    host: LocalHost;
    operation?: 'start' | 'status';
  }[],
  concurrency: number,
) {
  if (
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > 32 ||
    jobs.length > 256 ||
    new Set(jobs.map((job) => job.task)).size !== jobs.length
  )
    throw Error('INVALID_DISPATCH_BATCH');
  const pending = jobs.map((job) => ({ ...job }));
  const results: PromiseSettledResult<Awaited<ReturnType<typeof deliver>>>[] = [];
  let cursor = 0;
  async function lane() {
    while (cursor < pending.length) {
      const index = cursor++;
      const { task, recipient, host, operation } = pending[index];
      try {
        results[index] = {
          status: 'fulfilled',
          value: await deliver(board, recipient, task, host, operation),
        };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, lane));
  return results;
}
