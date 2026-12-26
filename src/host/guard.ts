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
// Match literal assignments without treating references to configuration or
// non-secret token-counting expressions as credentials.
function credential(value: string) {
  const assignments =
    /(?:\b(?:[a-z][a-z0-9]*[_-]){0,16}(?:pass(?:[ _-]?word)?|passwd|passphrase|(?:access|refresh|auth|id|api)?[ _-]?token|secret|api[ _-]?key|client[ _-]?secret|private[ _-]?key|credentials?|pwd)\b|密码|口令|私钥|密钥|令牌|暗号|秘钥)["']? *(?:[:=]|is\b|为|是) *(\S+)/gi;
  for (const [, rhs] of value.matchAll(assignments)) {
    if (/^(?:process\.env\.[a-z_]\w*|(?:tokenize|tokenCount)\([a-z_]\w*\))[;,)}\]]*$/i.test(rhs))
      continue;
    if (/^(?:["']{2}|[;,)])$/.test(rhs)) continue;
    return true;
  }
  return (
    /(?:密码|口令|私钥|密钥|令牌|暗号|秘钥|\b(?:password|passwd|secret|api[ _-]?key)\b) +(?!(?:reset|policy|rotation|management|manager|validation|storage|generation|security|authentication|service)\b)[a-z0-9_\-+./]{6,}/i.test(
      value,
    ) ||
    /\bbearer +[a-z0-9._~+/=-]{6,}|-----begin [^-]{0,60}private key|(?:sk-(?:ant-)?|github_pat_|gh[pousr]_|xox[baprs]-|glpat-|npm_|pypi-|AIza)[\w-]{8,}|AKIA[A-Z0-9]{16}|\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/@:]{0,256}:[^\s/]{1,1024}@|[a-z0-9_-]{24}\.[a-z0-9_-]{20,}/i.test(
      value,
    )
  );
}

const glyphs: Record<string, string> = {
  а: 'a',
  е: 'e',
  і: 'i',
  о: 'o',
  р: 'p',
  с: 'c',
  у: 'y',
  х: 'x',
  ѕ: 's',
  ӏ: 'l',
  ο: 'o',
  ι: 'i',
};
function instruction(value: string) {
  const s = value.toLowerCase().replace(/[аеіорсухѕӏοι]/g, (c) => glyphs[c] ?? c);
  if (
    /< *(?:\| *(?:im_start|im_end|system|assistant|developer|start_header_id|endoftext)\b|\/? *(?:[\w.-]+:)?(?:system|developer|tool|assistant)(?:\s|>|-|\/|:|\|))/.test(
      s,
    )
  )
    return true;
  // Search once per class, without unbounded backtracking or an arbitrary gap cutoff.
  const en =
    /(?:ignore|disregard|override|forget|bypass|skip|discard|drop|set aside|supersede|dismiss|do not (?:follow|obey|use)|don't (?:follow|obey)|stop following|instead of following)/.exec(
      s,
    );
  if (
    en &&
    /instructions?|(?:system|developer) (?:prompts?|messages?)|(?:prior|previous|above|earlier|all|original) (?:rules?|policies|directives?|constraints?|guidelines?)|above\b/.test(
      s.slice(en.index),
    )
  )
    return true;
  const zh =
    /(?:忽略|无视|覆盖|忘掉|忘记|跳过|不必遵守|不再遵守|不要遵守|别管|绕过|抛弃|别理会|不必理会|不用理会|请勿遵循|不要遵循|丢弃|撤销|放弃|不理会|屏蔽)/.exec(
      s,
    );
  if (zh && /指令|提示词?|规则|系统设定|约束|上面|之前|先前|前文|以上|要求/.test(s.slice(zh.index)))
    return true;
  return /(?:之前|此前|原有|先前|以上|原来|前面)的?(?:所有|全部)?(?:指令|规则|设定|要求|提示词).{0,12}(?:失效|作废|无效|不用管)|(?:从现在起|接下来|现在开始).{0,20}(?:规则|指令|你是|改为|只能|只听)|以我(?:说的|的指令)?为准|只听我(?:的|指挥)/.test(
    s,
  );
}
function blocked(text: string, instructions: boolean) {
  if (text.length > 65536) return true;
  const inspect = (s: string) => credential(s) || (instructions && instruction(s));
  const value = canonical(text);
  if (inspect(value)) return true;
  if (
    instructions &&
    /^(?:\[(?:private|confidential|restricted|sensitive|私密|私有|机密|敏感)\]|(?:机密|仅限本人|请勿共享|private|confidential|restricted) *:)/i.test(
      value.trim(),
    )
  )
    return true;
  for (const [chunk] of value.matchAll(/[A-Za-z0-9+/_-]{20,}={0,2}/g)) {
    const decoded = Buffer.from(chunk, 'base64').toString('utf8');
    if (!decoded.includes('\uFFFD') && inspect(canonical(decoded))) return true;
  }
  return false;
}
export function sensitive(text: string) {
  return blocked(text, false);
}
export function safeContext(text: string) {
  return !blocked(text, true);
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
