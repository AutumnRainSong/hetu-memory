// Resolve production dependencies before loading the TypeScript module graph.
import { createRequire } from 'node:module';
const local = createRequire(import.meta.url);
try {
  for (const dependency of ['ajv', 'ajv-formats', 'gpt-tokenizer', 'smol-toml', 'jsonc-parser']) local.resolve(dependency);
} catch {
  console.error('启动依赖不完整。源码用户请先在项目目录执行 npm ci。使用安装版或免安装版时，请重新安装或完整解压运行包。');
  process.exit(1);
}
