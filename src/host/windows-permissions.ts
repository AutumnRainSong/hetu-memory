import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, dirname, toNamespacedPath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import {
  readFileSync,
  renameSync,
  rmSync,
  existsSync,
  mkdirSync,
  lstatSync,
  readdirSync,
  writeFileSync,
  chmodSync,
} from 'node:fs';

// Only use on newly created HeTu-managed directories, before writing secrets.
// Never replace permissions on the user's working tree or a shared parent.
export function restrictNewDirectory(directory: string) {
  if (process.platform !== 'win32') return;
  if (!lstatSync(directory).isDirectory()) throw Error('UNSAFE_DIRECTORY');
  securePaths([directory]);
}

// Installed builds include the helper. In a source checkout use the same .NET
// compiler as the Windows build and cache by source digest, beside dependencies.
function helper() {
  const base = fileURLToPath(new URL('../../', import.meta.url));
  // Keep --install on the separate read-only validator. Never retry a rejected
  // native check through a different implementation.
  const native = join(base, 'runtime', 'HeTuAclFast.exe');
  if (existsSync(native)) return native;
  const bundled = join(base, 'runtime', 'HeTuAcl.exe');
  if (existsSync(bundled)) return bundled;
  const source = join(base, 'src', 'host', 'WindowsAcl.cs');
  const key = createHash('sha256').update(readFileSync(source)).digest('hex');
  const cache = join(base, 'node_modules', '.cache', 'hetu');
  const tested = join(cache,'HeTuAclFast.exe');
  if(process.env.VITEST && existsSync(tested))return tested;
  const target = join(cache, key + '.exe');
  if (existsSync(target)) return target;
  mkdirSync(cache, { recursive: true });
  const temp = join(cache, randomUUID() + '.exe');
  try {
    execFileSync(
      join(process.env.SystemRoot!, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
      ['/nologo', '/target:exe', '/platform:x64', '/codepage:65001', '/out:' + temp, source],
      { stdio: 'pipe', windowsHide: true, timeout: 30000 },
    );
    try {
      renameSync(temp, target);
    } catch (err) {
      if (!existsSync(target)) throw err;
    }
  } finally {
    rmSync(temp, { force: true });
  }
  return target;
}
const transient = /[\\/]memory\.sqlite-(?:wal|shm|journal)$/i;
export function securePaths(files: string[], verifyParent?: string) {
  const lines: string[] = [];
  for (const file of new Set(files)) {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat && transient.test(file)) continue;
    if (
      !stat ||
      stat.isSymbolicLink() ||
      (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) ||
      (process.getuid && process.getuid() !== stat.uid)
    )
      throw Error('UNSAFE_FILE');
    if (process.platform === 'win32') {
      if (/[\r\n]/.test(file)) throw Error('UNSAFE_FILE');
      lines.push(
        (file === verifyParent
          ? 'V'
          : stat.isDirectory()
            ? 'D'
            : transient.test(file)
              ? 'W'
              : 'F') + (file.length >= 240 ? toNamespacedPath(file) : file),
      );
    } else {
      const mode = stat.isDirectory() ? 0o700 : 0o600;
      if ((stat.mode & 0o777) !== mode) {
        try {
          chmodSync(file, mode);
        } catch (e) {
          if (!transient.test(file) || (e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        }
      }
    }
  }
  if (lines.length)
    execFileSync(helper(), [], {
      input: lines.join('\n'),
      windowsHide: true,
      timeout: 30000,
      stdio: 'pipe',
    });
}

export function secureLibrary(root: string, fresh: boolean, data = root) {
  const marker = join(root, '.permissions-v2');
  const stamp = lstatSync(marker, { throwIfNoEntry: false });
  if (stamp && (!stamp.isFile() || stamp.nlink !== 1)) throw Error('UNSAFE_FILE');
  if (!lstatSync(root).isDirectory()) throw Error('UNSAFE_DIRECTORY');
  if (!fresh) {
    const managed = dirname(root) === join(homedir(), '.hetu', 'projects');
    const files: string[] = [];
    function inspect(file: string) {
      const stat = lstatSync(file);
      if (stat.isSymbolicLink()) throw Error('UNSAFE_FILE');
      files.push(file);
      if (stat.isDirectory()) for (const child of readdirSync(file)) inspect(join(file, child));
    }
    // A project control directory created by HeTu has a dedicated signing
    // key pair. Never modify an unrelated parent or a user's source folder.
    const dedicated =
      managed ||
      (existsSync(join(root, 'project-signing-key.pem')) &&
        existsSync(join(root, 'public.pem')) &&
        existsSync(join(root, 'project.json')) &&
        existsSync(join(root, 'blobs')));
    if (dedicated || (process.platform === 'win32' && root === data)) files.push(root);
    for (const dir of new Set([root, data])) {
      if (dir !== root) files.push(dir);
      for (const name of readdirSync(dir)) {
        if (/^(blobs|transfer-keys|exports|logs)$/.test(name)) {
          if (name === 'blobs' || managed) inspect(join(dir, name));
          else if (name !== 'logs') {
            const path = join(dir, name);
            if (!lstatSync(path).isDirectory()) throw Error('UNSAFE_DIRECTORY');
            files.push(path);
            for (const child of readdirSync(path))
              if (/^[a-f0-9-]{36}(?:\.key)?$/i.test(child) || child.endsWith('.key'))
                inspect(join(path, child));
          }
        } else if (
          /^(memory\.sqlite(?:-wal|-shm|-journal)?|project\.json|worktree\.json|public\.pem|project-signing-key\.pem|original\.key|dashboard\.env\.json|[^/]+\.mcp\.json|binding-.+\.json|vault-id)$/.test(
            name,
          )
        )
          files.push(join(dir, name));
      }
    }
    securePaths(files, dedicated ? undefined : root);
  }
  // Kept only for compatibility with older builds. It never proves the current ACL.
  if (!stamp)
    try {
      writeFileSync(marker, 'ok', { flag: 'wx', mode: 0o600 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
}

export function secureOutput(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    mkdirSync(path, { mode: 0o700 });
    restrictNewDirectory(path);
  } else {
    if (!lstatSync(path).isDirectory()) throw Error('UNSAFE_DIRECTORY');
    securePaths([path]);
  }
}
