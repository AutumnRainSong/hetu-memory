import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { mkdirSync, lstatSync, readdirSync, writeFileSync, chmodSync } from 'node:fs';

// Only use on newly created HeTu-managed directories, before writing secrets.
// Never replace permissions on the user's working tree or a shared parent.
let user: string | undefined;
export function restrictNewDirectory(directory: string) {
  if (process.platform !== 'win32') return;
  const stat = lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory() || !process.env.SystemRoot)
    throw Error('UNSAFE_DIRECTORY');
  const system = join(process.env.SystemRoot, 'System32');
  const run = (name: string, args: string[]) =>
    execFileSync(join(system, name + '.exe'), args, {
      windowsHide: true,
      timeout: 8000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  user ??= run('whoami', ['/user', '/fo', 'csv', '/nh']).match(/S-1-\d+(?:-\d+){1,15}/i)?.[0];
  if (!user) throw Error('UNSAFE_DIRECTORY');
  const ids = new Set([user, 'S-1-5-18', 'S-1-5-32-544']);
  run('icacls', [
    directory,
    '/inheritance:r',
    '/grant:r',
    ...Array.from(ids, (sid) => '*' + sid + ':(OI)(CI)F'),
    '/Q',
  ]);
}

// Repair only recognized HeTu items, never recursively change an arbitrary selected folder.
export function securePaths(files: string[]) {
  for (const file of files) {
    const stat = lstatSync(file);
    if (
      stat.isSymbolicLink() ||
      (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) ||
      (process.getuid && process.getuid() !== stat.uid)
    )
      throw Error('UNSAFE_FILE');
  }
  if (process.platform === 'win32') {
    if (!files.length) return;
    const command = String.raw`
$ErrorActionPreference='Stop'
$raw=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
$PSModuleAutoloadingPreference='None'
$paths=$raw.Split([char]0)
$me=[System.Security.Principal.WindowsIdentity]::GetCurrent().User
$allowed=@($me.Value,'S-1-5-18','S-1-5-32-544')
$sid=[System.Security.Principal.SecurityIdentifier]
foreach ($p in $paths) {
  $info=if ([IO.Directory]::Exists($p)) { [IO.DirectoryInfo]::new($p) } else { [IO.FileInfo]::new($p) }
  if (($info.Attributes -band [IO.FileAttributes]::ReparsePoint) -or (($info.GetAccessControl()).GetOwner($sid).Value -notin $allowed)) {throw 'Unsafe owner or link'}
}
foreach ($p in $paths) {
  $info=if ([IO.Directory]::Exists($p)) { [IO.DirectoryInfo]::new($p) } else { [IO.FileInfo]::new($p) }
  $acl=$info.GetAccessControl()
  $rules=$acl.GetAccessRules($true,$true,$sid)
  $ok=$acl.AreAccessRulesProtected
  $mine=$false
  foreach ($r in $rules) {
    if ($r.IdentityReference.Value -notin $allowed -or $r.AccessControlType -ne 'Allow') { $ok=$false }
    if ($r.IdentityReference.Value -eq $me.Value -and $r.FileSystemRights -eq 'FullControl' -and ($info -is [IO.FileInfo] -or [int]$r.InheritanceFlags -eq 3)) { $mine=$true }
  }
  if ($ok -and $mine) {continue}
  $acl.SetAccessRuleProtection($true,$false)
  foreach ($rule in $acl.GetAccessRules($true,$false,$sid)) { $acl.RemoveAccessRuleSpecific($rule) }
  $flags=if ($info -is [IO.DirectoryInfo]) {'ContainerInherit,ObjectInherit'} else {'None'}
  foreach ($id in $allowed) {
    $rule=[Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($id),'FullControl',$flags,'None','Allow')
    $acl.AddAccessRule($rule)
  }
  $info.SetAccessControl($acl)
  $check=$info.GetAccessControl()
  if (!$check.AreAccessRulesProtected) {throw 'ACL inherited'}
  foreach ($rule in $check.GetAccessRules($true,$true,$sid)) {
    if ($rule.IdentityReference.Value -notin $allowed) { throw 'ACL verification' }
  }
}
`;
    execFileSync(
      join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', command],
      {
        env: {
          ...process.env,
          PSModulePath: join(
            process.env.SystemRoot!,
            'System32',
            'WindowsPowerShell',
            'v1.0',
            'Modules',
          ),
        },
        input: Buffer.from(files.join('\0')).toString('base64'),
        windowsHide: true,
        timeout: 120000,
        stdio: 'pipe',
      },
    );
  } else for (const f of files) chmodSync(f, lstatSync(f).isDirectory() ? 0o700 : 0o600);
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
    if (managed) files.push(root);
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
          /^(memory\.sqlite|project\.json|worktree\.json|public\.pem|project-signing-key\.pem|original\.key|dashboard\.env\.json|[^/]+\.mcp\.json|binding-.+\.json|vault-id)$/.test(
            name,
          )
        )
          files.push(join(dir, name));
      }
    }
    securePaths(files);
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
