// A project controller owns the worker. Other local processes use its short-lived,
// authenticated loopback socket. No prompts or inference results are written to disk.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createConnection, createServer, type Socket } from 'node:net';
import { join, dirname } from 'node:path';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const signal = (file: string) => join((file === process.env.HETU_DB && process.env.HETU_CONTROL) || dirname(file), '.hetu-inference.json');
const nonce = () => randomBytes(24).toString('hex');
const matches = (input:string, expected:string) =>
  /^[0-9a-f]{64}$/.test(input) && timingSafeEqual(Buffer.from(input),Buffer.from(expected));
const mac = (key: string, s: string) => createHmac('sha256', key).update(s).digest('hex');
function lines(s: Socket) {
  let size = 0;
  s.setTimeout(2500, () => s.destroy());
  s.on('error', () => s.destroy());
  s.on('data', (part) => {
    size += part.length;
    if (size > 8192) s.destroy();
  });
  const reader = createInterface({ input: s });
  reader.on('error', () => s.destroy());
  s.once('close', () => reader.close());
  return reader;
}
function info(file: string) {
  try {
    const { id, key, pid, port } = JSON.parse(readFileSync(signal(file), 'utf8'));
    if (
      !/^[a-f0-9]{48}$/.test(id) ||
      !/^[a-f0-9]{48}$/.test(key) ||
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !Number.isSafeInteger(port) ||
      port < 1 ||
      port > 65535
    )
      return;
    process.kill(pid, 0);
    return { id, key, pid, port };
  } catch {
    /* controller absent */
  }
}

export function shareModel(file: string, predict: (text: string) => Promise<unknown>) {
  const id = nonce(),
    key = nonce();
  const server = createServer((s) => {
    const reader = lines(s),
      challenge = nonce();
    s.write(challenge + '\n');
    reader.once('line', (auth) => {
      if (!matches(auth,mac(key, 'client' + challenge))) return s.destroy();
      s.write(mac(key, 'server' + challenge) + '\n');
      reader.once('line', async (line) => {
        try {
          const text = JSON.parse(line);
          if (typeof text !== 'string' || text.length > 512) throw Error();
          s.end(JSON.stringify(await predict(text)) + '\n');
        } catch {
          s.destroy();
        }
      });
    });
  });
  server.maxConnections = 32;
  server.on('error', () => server.close());
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (!address || typeof address === 'string') return server.close();
    try {
      if (info(file)) {
        server.close();
        return;
      }
      try {
        unlinkSync(signal(file));
      } catch {
        /* first start */
      }
      writeFileSync(
        signal(file),
        JSON.stringify({ pid: process.pid, port: address.port, id, key }),
        {
          mode: 0o600,
          flag: 'wx',
        },
      );
    } catch {
      server.close();
    }
  });
  server.unref();
  return () => {
    if (server.listening) server.close();
    try {
      if (info(file)?.id === id) unlinkSync(signal(file));
    } catch {
      /* stale signals fail closed */
    }
  };
}
export function controller(file: string) {
  return info(file)?.pid === process.pid;
}
export function requestPrediction<T>(file: string, text: string): Promise<T | null> {
  const peer = info(file);
  if (!peer || peer.pid === process.pid) return Promise.resolve(null);
  return new Promise((resolve) => {
    const s = createConnection(peer.port, '127.0.0.1');
    const reader = lines(s);
    s.on('close', () => resolve(null));
    reader.once('line', (challenge) => {
      if (!/^[a-f0-9]{48}$/.test(challenge)) return s.destroy();
      s.write(mac(peer.key, 'client' + challenge) + '\n');
      reader.once('line', (auth) => {
        if (!matches(auth,mac(peer.key, 'server' + challenge))) return s.destroy();
        s.write(JSON.stringify(text) + '\n');
        reader.once('line', (line) => {
          try {
            resolve(JSON.parse(line));
          } catch {
            resolve(null);
          } finally {
            s.destroy();
          }
        });
      });
    });
  });
}
