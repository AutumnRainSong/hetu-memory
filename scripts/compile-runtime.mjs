// Compile once using the Node 24 build toolchain. Do not transform user content
// or arbitrary TS tokens. Rewrite only relative paths in our own module graph.
import { stripTypeScriptTypes } from 'node:module';
import { readdirSync, readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';

export function compileRuntime(directory) {
  const paths = readdirSync(join(directory, 'src'), { recursive: true })
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.d.ts'))
    .map((name) => join('src', name));
  const scripts = ['hetu', 'connect', 'device-check', 'demo'].map((name) =>
    join('scripts', name + '.mjs'),
  );
  for (const file of [...paths, ...scripts]) {
    const original = join(directory, file);
    const source = readFileSync(original, 'utf8');
    const code = file.endsWith('.ts')
      ? stripTypeScriptTypes(source, { mode: 'transform', sourceMap: false })
      : source;
    const emitted = code.replace(/(['"])((?:\.\.?\/|src\/)[\w./-]+)\.ts\1/g, (_, quote, name) => {
      const target = join(name.startsWith('src/') ? directory : dirname(original), name + '.ts');
      if (!existsSync(target)) throw Error('Unknown packaged entry ' + target);
      return quote + name + '.mjs' + quote;
    });
    writeFileSync(original.replace(/\.ts$/, '.mjs'), emitted);
  }
  // Existing external MCP and hook settings may still invoke a .ts entry.
  // Keep just those entry points as import shims, not another module graph.
  const legacy = new Set(['local-stdio.ts', 'stdio.ts', 'hook.ts', 'dashboard.ts', 'worker.ts', 'portable.ts']);
  for (const file of paths) {
    const original = join(directory, file);
    if (dirname(file) === join('src', 'host') && legacy.has(basename(file))) {
      writeFileSync(original, "import './" + basename(file, '.ts') + ".mjs';\n");
    } else unlinkSync(original);
  }
  const pkg = join(directory, 'package.json');
  const manifest = JSON.parse(readFileSync(pkg, 'utf8'));
  for (const [name, command] of Object.entries(manifest.scripts)) {
    if (!['hetu', 'stdio', 'dashboard', 'portable', 'worker', 'migrate', 'demo'].includes(name)) {
      delete manifest.scripts[name];
    } else
      manifest.scripts[name] = command
        .replace(' --experimental-transform-types', '')
        .replace(/\.ts$/, '.mjs');
  }
  writeFileSync(pkg, JSON.stringify(manifest, null, 2) + '\n');
}
