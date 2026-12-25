import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { lstatSync, readdirSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';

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
export function secureLibrary(root: string, fresh: boolean) {
  const marker = join(root, '.permissions-v2');
  const done = lstatSync(marker, { throwIfNoEntry: false });
  if (
    done?.isFile() &&
    done.nlink === 1 &&
    done.size === 2 &&
    readFileSync(marker, 'utf8') === 'ok'
  )
    return;
  if (done) throw Error('UNSAFE_FILE');
  if (!fresh) {
    const managed = dirname(root) === join(homedir(), '.hetu', 'projects');
    const files: string[] = [];
    function inspect(file: string, descend: boolean) {
      const stat = lstatSync(file);
      if (
        stat.isSymbolicLink() ||
        (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) ||
        (process.getuid && process.getuid() !== stat.uid)
      )
        throw Error('UNSAFE_FILE');
      files.push(file);
      if (descend && stat.isDirectory())
        for (const f of readdirSync(file)) inspect(join(file, f), true);
    }
    if (!lstatSync(root).isDirectory()) throw Error('UNSAFE_DIRECTORY');
    if (managed) inspect(root, false);
    for (const file of readdirSync(root)) {
      if (file === 'blobs' || (managed && /^(logs|transfer-keys|exports)$/.test(file)))
        inspect(join(root, file), true);
      else if (
        /^(memory\.sqlite(?:-wal|-shm|-journal)?|project\.json|worktree\.json|public\.pem|project-signing-key\.pem|original\.key|dashboard\.env\.json|[^/]+\.mcp\.json|binding-.+\.json)$/.test(
          file,
        )
      )
        inspect(join(root, file), false);
    }
    if (process.platform === 'win32') {
      const command = String.raw`
$ErrorActionPreference='Stop'
$raw=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
$paths=ConvertFrom-Json -InputObject $raw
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
          env: { ...process.env, PSModulePath: join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules') },
          input: Buffer.from(JSON.stringify(files)).toString('base64'),
          windowsHide: true,
          timeout: 120000,
          stdio: 'pipe',
        },
      );
    } else for (const f of files) chmodSync(f, lstatSync(f).isDirectory() ? 0o700 : 0o600);
  }
  writeFileSync(marker, 'ok', { flag: 'wx', mode: 0o600 });
}
