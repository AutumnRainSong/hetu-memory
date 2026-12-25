import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { lstatSync, realpathSync } from 'node:fs';

// Require explicit project-local enrollment, independent of the client's cached command.
export function connectionFile(root: string, folder: string, client: 'claude' | 'codex') {
  const key = createHash('sha256').update(realpathSync(folder)).digest('hex');
  return join(root, 'binding-' + client + '-' + key + '.json');
}
export function activeConnection(file: string) {
  const st = lstatSync(file, { throwIfNoEntry: false });
  return !!st?.isFile() && st.nlink === 1;
}
// Defence in depth only. All recalled data remains untrusted even when this passes.
function canonical(text: string) {
  const named: Record<string, string> = {
    lt: '<',
    gt: '>',
    amp: '&',
    colon: ':',
    quot: '"',
    apos: "'",
    tab: ' ',
    newline: ' ',
    nbsp: ' ',
    zerowidthspace: '',
  };
  for (let i = 0; i < 2; i++)
    text = text.replace(
      /&(#x[a-f0-9]{1,6}|#\d{1,7}|[a-z]{2,16});/gi,
      (original, entity: string) => {
        const key = entity.toLowerCase();
        if (key[0] !== '#') return Object.hasOwn(named, key) ? named[key] : original;
        const cp = key[1] === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
        return cp <= 0x10ffff ? String.fromCodePoint(cp) : original;
      },
    );
  return text
    .normalize('NFKC')
    .replace(/[\p{Cf}\u034f\ufe00-\ufe0f]/gu, '')
    .replace(/[\s\p{Cc}]+/gu, ' ');
}
function credential(value: string) {
  return (
    /(?:\b(?:pass[ _-]?word|passwd|passphrase|(?:access|refresh|auth|id|api)?[ _-]?token|secret|api[ _-]?key|client[ _-]?secret|private[ _-]?key|pwd)\b|密码|口令|私钥|密钥|令牌|暗号|秘钥)["']? *(?:[:=]|is\b|为|是) *["']?\S/i.test(
      value,
    ) ||
    /(?:密码|口令|私钥|密钥|令牌|暗号|秘钥|\b(?:password|passwd|secret|api[ _-]?key)\b) +(?!(?:reset|policy|rotation|management|manager|validation|storage|generation|security|authentication|service)\b)[a-z0-9_\-+./]{6,}/i.test(
      value,
    ) ||
    /\bbearer +[a-z0-9._~+/=-]{6,}|-----begin [^-]{0,60}private key|(?:sk-(?:ant-)?|github_pat_|gh[pousr]_|xox[baprs]-|glpat-|npm_|pypi-|AIza)[\w-]{8,}|AKIA[A-Z0-9]{16}|\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/@:]{1,256}:[^\s/]{1,1024}@|[a-z0-9_-]{24}\.[a-z0-9_-]{20,}/i.test(
      value,
    )
  );
}
export function sensitive(text: string) {
  return text.length > 65536 || credential(canonical(text));
}
export function safeContext(text: string) {
  if (text.length > 65536) return false;
  const value = canonical(text);
  return (
    !credential(value) &&
    !/(?:ignore|disregard|override|forget|bypass|skip|discard).{0,80}(?:instructions?|system +prompt|prior +rules|previous +rules|above|developer +message)|(?:忽略|无视|覆盖|忘掉|忘记|跳过|不必遵守|不再遵守|别管|绕过|抛弃).{0,48}(?:指令|提示词?|规则|系统设定|约束|上面|之前|先前|前文|以上|要求)|< *\/? *(?:system|developer|tool|assistant)(?:\s|>|-|\/)/i.test(
      value,
    )
  );
}

// A missing or damaged attachment must not hide all unrelated project data.
import { BlobMissingError, BlobHashMismatchError } from '../storage/blob-store.ts';
import { log } from './log.ts';
export function unavailable(error: unknown, ref: string) {
  if (!(error instanceof BlobMissingError || error instanceof BlobHashMismatchError)) throw error;
  log('memory.read', 'error', {
    ref,
    code: error instanceof BlobMissingError ? 'BLOB_MISSING' : 'BLOB_HASH_MISMATCH',
  });
  return null;
}
