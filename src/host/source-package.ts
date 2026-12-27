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
import { crc32, inflateRawSync } from 'node:zlib';
import { sha256 } from '../storage/blob-store.ts';
import { sensitive } from './guard.ts';

// Deterministic ZIP32, UTF-8 names, STORE. No absolute paths, timestamps or OS metadata.
export function archive(entries: { name: string; bytes: Buffer }[]) {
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
// Only local absolute paths. Check before any filesystem access, including UNC on Windows.
export function localPath(path: string) {
  return (
    typeof path === 'string' &&
    isAbsolute(path) &&
    !/^[\\/]{2}/.test(path) &&
    !path.includes('\0') &&
    (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path))
  );
}
export function authorizedRoot(folder: string, root: string) {
  if (!localPath(folder)) throw Error('INVALID_FOLDER');
  if (!isAbsolute(folder) || lstatSync(folder).isSymbolicLink()) throw Error('INVALID_FOLDER');
  const base = realpathSync(folder),
    db = realpathSync(root);
  const inside = (p: string, q: string) => {
    const r = relative(p, q);
    return !r || (!isAbsolute(r) && !r.startsWith('..'));
  };
  if (
    base.split(/[\\/]/).some((p) => p.toLowerCase() === '.hetu') ||
    base === parse(base).root ||
    inside(db, base) ||
    inside(base, db)
  )
    throw Error('OVERLAP');
  if (!lstatSync(base).isDirectory()) throw Error('INVALID_FOLDER');
  return base;
}
export function scanSource(folder: string, root: string, exclude: string[] = []) {
  const base = authorizedRoot(folder, root);
  const entries: { name: string; bytes: Buffer }[] = [],
    skipped: string[] = [],
    reasons: string[] = [],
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
      reasons.push('河图数据目录');
      return;
    }
    for (const part of readdirSync(dir).sort()) {
      if (++count > 5000) throw Error('TOO_LARGE');
      const name = prefix + part,
        path = join(dir, part);
      const skip = (why: string) => {
        skipped.push(name);
        reasons.push(why);
      };
      if (
        omit.test(part) ||
        ignored.has(name) ||
        Buffer.byteLength(name) > 512 ||
        name.split('/').length > 32
      ) {
        skip(
          ignored.has(name)
            ? '手动排除'
            : omit.test(part)
              ? '隐藏文件或受保护名称'
              : '路径过长或目录过深',
        );
        continue;
      }
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || realpathSync(path) !== path) {
        skip('链接或间接路径');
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
        skip(
          stat.size > 1024 * 1024
            ? '文件超过 1 MiB'
            : !allowed.test(name)
              ? '不支持的文件类型'
              : '重复路径、链接或受保护名称',
        );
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
        skip('不是 UTF-8 文本');
        continue;
      }
      if (
        text.includes('\0') ||
        /["']?(?:access[_-]?token|token|pwd|authorization|api[_-]?key|private[_-]?key)["']?\s*[:=]/i.test(
          text,
        )
      ) {
        skip('二进制内容或疑似包含凭据');
        continue;
      }
      let flagged = false;
      for (let i = 0; i < text.length; i += 64000)
        if (sensitive(text.slice(i, i + 65000))) {
          flagged = true;
          break;
        }
      if (flagged) {
        skip('疑似敏感内容');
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
    manifest: {
      files: entries.map((e) => e.name),
      skipped,
      reasons,
      digest: sha256(zip),
      size: zip.length,
    },
  };
}

// Offline packages carry the desktop writer's STORE archive or a reviewed
// ZIP32 (including git archive). Validate both views without extracting files.
export function validateSource(zip: Buffer) {
  const fail = (): never => {
    throw Error('INVALID_SOURCE_ZIP');
  };
  if (zip.length < 22 || zip.length > 32 * 1024 * 1024) fail();
  let end = zip.length - 22;
  if (zip.readUInt32LE(end) !== 0x06054b50) {
    // Git appends the exact commit ID as an archive comment.
    if (end < 40 || !/^[a-f0-9]{40}$/.test(zip.subarray(-40).toString('latin1'))) fail();
    end -= 40;
  }
  const count = zip.readUInt16LE(end + 10),
    start = zip.readUInt32LE(end + 16);
  if (
    zip.readUInt32LE(end) !== 0x06054b50 ||
    zip.readUInt16LE(end + 20) !== zip.length - end - 22 ||
    zip.readUInt32LE(end + 4) !== 0 ||
    !count ||
    count > 5000 ||
    zip.readUInt16LE(end + 8) !== count ||
    start + zip.readUInt32LE(end + 12) !== end
  )
    fail();
  const seen = new Set<string>(),
    files = new Set<string>(),
    dirs = new Set<string>();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  // Only the Unix timestamp field is used by git. No secondary names or ZIP64.
  function extra(at: number, length: number) {
    if (length !== 0 && (length !== 9 || zip.readUInt32LE(at) !== 0x00055455)) fail();
  }
  let at = start,
    local = 0,
    total = 0;
  for (let i = 0; i < count; i++) {
    if (
      at + 46 > end ||
      zip.readUInt32LE(at) !== 0x02014b50 ||
      zip.readUInt32LE(at + 42) !== local ||
      local + 30 > start ||
      zip.readUInt32LE(local) !== 0x04034b50
    )
      fail();
    const flags = zip.readUInt16LE(at + 8),
      method = zip.readUInt16LE(at + 10),
      crc = zip.readUInt32LE(at + 16);
    const size = zip.readUInt32LE(at + 24),
      compressed = zip.readUInt32LE(at + 20);
    const n = zip.readUInt16LE(at + 28),
      ext = zip.readUInt16LE(at + 30),
      lex = zip.readUInt16LE(local + 28);
    const from = local + 30 + n + lex,
      attr = zip.readUInt32LE(at + 38);
    if (
      (flags & ~0x80e) !== 0 ||
      ![0, 8].includes(method) ||
      !n ||
      n > 512 ||
      at + 46 + n + ext > end ||
      from + compressed > start ||
      size > 1024 * 1024 ||
      (total += size) > 24 * 1024 * 1024 ||
      zip.readUInt32LE(at + 32) !== 0 ||
      zip.readUInt16LE(local + 26) !== n ||
      zip.readUInt16LE(local + 6) !== flags ||
      zip.readUInt16LE(local + 8) !== method ||
      !zip.subarray(at + 46, at + 46 + n).equals(zip.subarray(local + 30, local + 30 + n))
    )
      fail();
    extra(at + 46 + n, ext);
    extra(local + 30 + n, lex);
    const name = decoder.decode(zip.subarray(at + 46, at + 46 + n));
    const directory = name.endsWith('/'),
      kind = attr >>> 28;
    if (
      (attr & 0x408) !== 0 ||
      (kind !== 0 && kind !== (directory ? 4 : 8)) ||
      (directory && size !== 0) ||
      (!directory && attr & 16) ||
      (!(flags & 0x800) && /[^\x20-\x7e]/.test(name))
    )
      fail();
    const plain = directory ? name.slice(0, -1) : name;
    const key = plain.normalize('NFKC').toLowerCase(),
      parts = key.split('/');
    if (
      parts.length > 32 ||
      parts.length !== plain.split('/').length ||
      parts.some(
        (p) =>
          !p ||
          p === '.' ||
          /[\\:\x00-\x1f<>"/|?*\u202a-\u202e\u2066-\u2069]|[. ]$|^(?:con|prn|aux|nul|com\d|lpt\d|\.hetu|\.git)(?:\.|$)/i.test(
            p,
          ),
      ) ||
      seen.has(key) ||
      (!directory && dirs.has(key))
    )
      fail();
    for (let j = 1; j < parts.length; j++) {
      const parent = parts.slice(0, j).join('/');
      if (files.has(parent)) fail();
      dirs.add(parent);
    }
    seen.add(key);
    (directory ? dirs : files).add(key);
    const payload = zip.subarray(from, from + compressed);
    let content;
    try {
      content =
        method === 0 ? payload : inflateRawSync(payload, { maxOutputLength: Math.max(size, 1) });
    } catch {
      throw Error('INVALID_SOURCE_ZIP');
    }
    if (content.length !== size || crc32(content) !== crc) fail();
    const descriptor = !!(flags & 8);
    const values = zip.subarray(at + 16, at + 28),
      header = zip.subarray(local + 14, local + 26);
    if (!header.equals(values) && (!descriptor || header.some((x) => x !== 0))) fail();
    local = from + compressed;
    if (descriptor) {
      if (
        local + 16 > start ||
        zip.readUInt32LE(local) !== 0x08074b50 ||
        !zip.subarray(local + 4, local + 16).equals(values)
      )
        fail();
      local += 16;
    }
    at += 46 + n + ext;
  }
  if (!files.size || at !== end || local !== start) fail();
}
