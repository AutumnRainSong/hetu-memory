import { readFileSync } from 'node:fs';

// PowerShell 5.1 writes a leading UTF-8 BOM. Preserve every character inside JSON.
export function readJsonFile(file: string) {
  return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}
