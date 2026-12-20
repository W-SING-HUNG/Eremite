import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

// Open, check the access list and read through a single handle. Neither the
// contents nor the path are placed on the command line or in diagnostics.
const reader = String.raw`
$ErrorActionPreference = 'Stop'
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
$allowed = @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value, 'S-1-5-18', 'S-1-5-32-544')
function Assert-PrivateAccess($acl) {
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $allowed) { throw 'owner' }
  $grants = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) |
    Where-Object { $_.AccessControlType -eq 'Allow' })
  if ($grants.Count -eq 0) { throw 'empty' }
  foreach ($grant in $grants) {
    if ($grant.IdentityReference.Value -notin $allowed) { throw 'access' }
  }
}
$file = $env:EREMITE_PRIVATE_INPUT
$parent = [IO.Path]::GetDirectoryName($file)
Assert-PrivateAccess ([IO.Directory]::GetAccessControl($parent))
$stream = [IO.File]::Open($file, 'Open', 'Read', 'Read')
try {
  Assert-PrivateAccess ($stream.GetAccessControl())
  if ($stream.Length -le 0 -or $stream.Length -gt 65536) { throw 'length' }
  $stream.CopyTo([Console]::OpenStandardOutput())
} finally { $stream.Dispose() }
`;
const encoded = Buffer.from(reader, 'utf16le').toString('base64');

export function readWindowsPrivateFile(filename) {
  const reject = () => { throw new Error('private_file_unavailable'); };
  if (process.platform !== 'win32' || !/^[A-Za-z]:[\\/]/u.test(filename) ||
      filename.slice(2).includes(':') || realpathSync(filename) !== filename) reject();
  for (let dir = path.dirname(filename); ; dir = path.dirname(dir)) {
    const info = lstatSync(dir);
    if (!info.isDirectory() || info.isSymbolicLink()) reject();
    if (path.dirname(dir) === dir) break;
  }
  const before = lstatSync(filename, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size < 1n || before.size > 65536n) reject();
  const system = process.env.SystemRoot ?? 'C:\\Windows';
  const program = path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(program, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    windowsHide: true, timeout: 15000, maxBuffer: 65536, stdio: ['ignore', 'pipe', 'ignore'],
    env: { SystemRoot: system, WINDIR: system, EREMITE_PRIVATE_INPUT: filename },
  });
  const after = lstatSync(filename, { bigint: true });
  if (result.status !== 0 || result.error || !after.isFile() || after.nlink !== 1n ||
      before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs ||
      before.mtimeNs !== after.mtimeNs || before.size !== after.size ||
      result.stdout?.length !== Number(after.size) || realpathSync(filename) !== filename) reject();
  return result.stdout;
}
