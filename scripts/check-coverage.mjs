import { readFileSync } from 'node:fs';
import { coverage } from '../src/storage/coverage.ts';
const read = (file) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const result = coverage(read(process.argv[2]), read(process.argv[3]));
console.log(JSON.stringify(result));
if (result.unconfirmed || result.rejected) process.exitCode = 2;
