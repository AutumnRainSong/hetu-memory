import {
  lstatSync,
  readdirSync,
  realpathSync,
  openSync,
  closeSync,
  fstatSync,
  readFileSync,
  constants,
  existsSync,
} from 'node:fs';
import { isAbsolute, join, relative, parse } from 'node:path';
import { crc32 } from 'node:zlib';
import { sha256 } from '../storage/blob-store.ts';
import { sensitive } from './guard.ts';

// Deterministic ZIP32, UTF-8 names, STORE. No absolute paths, timestamps or OS metadata.
function archive(entries: { name: string; bytes: Buffer }[]) {
  const data: Buffer[] = [],
    index: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name),
      local = Buffer.alloc(30),
      central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(33, 12);
    local.writeUInt32LE(crc32(e.bytes), 14);
    local.writeUInt32LE(e.bytes.length, 18);
    local.writeUInt32LE(e.bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4, 30);
    central.writeUInt32LE(offset, 42);
    index.push(central, name);
    data.push(local, name, e.bytes);
    offset += 30 + name.length + e.bytes.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(
    index.reduce((n, b) => n + b.length, 0),
    12,
  );
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...data, ...index, end]);
}
export const omit =
  /^\.|[\\:\x00-\x1f<>"/|?*\u202a-\u202e\u2066-\u2069]|[. ]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)|^(?:node_modules|target|out|vendor|dist|build|coverage|venv|__pycache__|logs?|backups?|blobs|agentmemory|runtime|memory|private|secrets?|config|credentials|sessions?|cache|data|models|uploads)(?:$|[._-])|(?:password|apikey|token|auth\.json|secret|credential|\.env|\.mcp\.|\.local\.|\.key\.|\.pem\.|binding-|dashboard\.env)/i;
export const allowed =
  /\.(?:[cm]?[jt]sx?|css|scss|html?|vue|svelte|py|go|rs|java|kt|cs|cpp|c|h|hpp|swift|rb|php|dart|md|sh|toml|xml|ya?ml|json)$|^(?:Dockerfile|Makefile|LICENSE|go\.mod)$/i;
export function authorizedRoot(folder:string,root:string){
  if (!isAbsolute(folder) || lstatSync(folder).isSymbolicLink()) throw Error('INVALID_FOLDER');
  const base = realpathSync(folder),
    db = realpathSync(root);
  const inside = (p: string, q: string) => {
    const r = relative(p, q);
    return !r || (!isAbsolute(r) && !r.startsWith('..'));
  };
  if (base.split(/[\\/]/).some(p=>p.toLowerCase()==='.hetu') || base === parse(base).root || inside(db, base) || inside(base, db)) throw Error('OVERLAP');
  if(!lstatSync(base).isDirectory())throw Error('INVALID_FOLDER');
  return base;
}
export function scanSource(folder: string, root: string, exclude: string[] = []) {
  const base=authorizedRoot(folder,root);
  const entries: { name: string; bytes: Buffer }[] = [],
    skipped: string[] = [],
    seen = new Set<string>(),
    ignored = new Set(exclude);
  let total = 0,
    count = 0;
  function walk(dir: string, prefix: string) {
    if (
      existsSync(join(dir, 'memory.sqlite')) ||
      existsSync(join(dir, 'project-signing-key.pem'))
    ) {
      skipped.push(prefix || '/');
      return;
    }
    for (const part of readdirSync(dir).sort()) {
      if (++count > 5000) throw Error('TOO_LARGE');
      const name = prefix + part,
        path = join(dir, part);
      const skip = () => skipped.push(name);
      if (
        omit.test(part) ||
        ignored.has(name) ||
        Buffer.byteLength(name) > 512 ||
        name.split('/').length > 32
      ) {
        skip();
        continue;
      }
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || realpathSync(path) !== path) {
        skip();
        continue;
      }
      if (stat.isDirectory()) {
        walk(path, name + '/');
        continue;
      }
      const canonical = name.normalize('NFKC').toLowerCase();
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.size > 1024 * 1024 ||
        !allowed.test(name) ||
        seen.has(canonical) ||
        canonical.split('/').some((p) => omit.test(p))
      ) {
        skip();
        continue;
      }
      if ((total += stat.size) > 24 * 1024 * 1024) throw Error('TOO_LARGE');
      const fd = openSync(
        path,
        constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0),
      );
      let bytes: Buffer;
      try {
        const live = fstatSync(fd);
        if (
          !live.isFile() ||
          live.ino !== stat.ino ||
          live.dev !== stat.dev ||
          live.nlink !== 1 ||
          live.size !== stat.size
        )
          throw Error('SOURCE_CHANGED');
        bytes = readFileSync(fd);
      } finally {
        closeSync(fd);
      }
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        skip();
        continue;
      }
      if (
        text.includes('\0') ||
        /["']?(?:access[_-]?token|token|pwd|authorization|api[_-]?key|private[_-]?key)["']?\s*[:=]/i.test(
          text,
        )
      ) {
        skip();
        continue;
      }
      let flagged = false;
      for (let i = 0; i < text.length; i += 64000)
        if (sensitive(text.slice(i, i + 65000))) {
          flagged = true;
          break;
        }
      if (flagged) {
        skip();
        continue;
      }
      seen.add(canonical);
      entries.push({ name, bytes });
    }
  }
  walk(base, '');
  if (!entries.length) throw Error('NO_SOURCE');
  const zip = archive(entries);
  return {
    zip,
    manifest: { files: entries.map((e) => e.name), skipped, digest: sha256(zip), size: zip.length },
  };
}
