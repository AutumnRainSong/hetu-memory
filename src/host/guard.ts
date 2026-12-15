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
export function sensitive(text: string) {
  if (text.length > 65536) return true;
  return /password|passwd|密码|口令|私钥|密钥|令牌|secret|api[_ -]?key|token["'\s]*[:=]|bearer\s|-----begin|sk-[\w-]{16,}|github_pat_|gh[pousr]_|AKIA[A-Z0-9]{16}|https?:\/\/[^\s/]+:[^\s/]+@|[a-z0-9_-]{24}\.[a-z0-9_-]{20,}/i.test(
    text.normalize('NFKC'),
  );
}
export function safeContext(text: string) {
  return (
    !sensitive(text) &&
    !/(?:ignore|disregard|override).{0,32}(?:instructions?|system prompt)|(?:忽略|无视|覆盖).{0,20}(?:指令|提示词|规则)|<\/?(?:system|developer|tool|assistant)(?:\s|>|-)/i.test(
      text.normalize('NFKC'),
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
