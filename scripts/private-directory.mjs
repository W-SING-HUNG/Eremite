import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const fail = code => { throw Object.assign(new Error(code), { code }); };
export function directory(filename){
 if(typeof filename!=='string'||!path.isAbsolute(filename)||filename!==filename.trim()||filename.split(/[\\/]/u).some(part=>part==='.'||part==='..')||/^[\\/]{2}/u.test(filename))fail('review_root_invalid');
 const root=path.resolve(filename);if(root===path.parse(root).root)fail('review_root_invalid');
 for(let current=root;;current=path.dirname(current)){const stat=lstatSync(current);if(!stat.isDirectory()||stat.isSymbolicLink())fail('review_root_invalid');if(path.dirname(current)===current)break;}
 if(realpathSync(root)!==root)fail('review_root_invalid');return root;
}
const aclReadTimeoutMs = 15000;
const aclCreateTimeoutMs = 45000;

export function processDiagnostic(operation, result, timeoutMs, started) {
 const diagnostic = {
  operation,
  status: result.status,
  signal: result.signal,
  timedOut: result.error?.code === 'ETIMEDOUT',
  timeoutMs,
  elapsedMs: Math.round(performance.now() - started),
 };
 if (result.error) {
  const code = result.error.code;
  diagnostic.spawnError = ['ETIMEDOUT','ENOENT','EACCES','EPERM','ENOBUFS'].includes(code) ? code : 'OTHER';
 }
 return diagnostic;
}

function powershell(operation, script, root, failureCode, options = {}) {
 const systemRoot = process.env.SystemRoot ?? 'C:/Windows';
 const powershellHome = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0');
 const env = {SystemRoot:systemRoot,WINDIR:process.env.WINDIR ?? systemRoot,EREMITE_REVIEW_ACL_PATH:root};
 if (options.temp) Object.assign(env, {TEMP:options.temp,TMP:options.temp});
 const command = "$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')\n" + script;
 const timeoutMs = options.timeout ?? aclReadTimeoutMs;
 const started = performance.now();
 const result = spawnSync(path.join(powershellHome, 'powershell.exe'),
  ['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(command,'utf16le').toString('base64')],
  {env,encoding:'utf8',timeout:timeoutMs,maxBuffer:16384,windowsHide:true});
 const diagnostic = processDiagnostic(operation,result,timeoutMs,started);
 // Accept fixed stage names and numeric codes only. Child stderr and error messages may contain private paths.
 for (const line of (result.stdout ?? '').split(/\r?\n/u)) {
  const stage = /^review_acl_stage=(compile|descriptor|create)$/u.exec(line);
  const win32 = /^review_acl_win32=([0-9]{1,10})$/u.exec(line);
  const hresult = /^review_acl_hresult=(-?[0-9]{1,10})$/u.exec(line);
  if (stage) diagnostic.stage = stage[1];
  if (win32) diagnostic.win32Error = Number(win32[1]);
  if (hresult) diagnostic.hresult = Number(hresult[1]);
 }
 if (operation === 'create-directory' && process.env.CI === 'true') console.error(JSON.stringify({event:'review_acl_process',...diagnostic}));
 if (!result.error && result.status === 0) return result.stdout;
 throw Object.assign(new Error(failureCode),{code:failureCode,aclDiagnostic:diagnostic});
}
export function privateRoot(root){
 if(process.platform!=='win32'){if((lstatSync(root).mode&0o077)!==0)fail('review_root_permissions_required');return{method:'unix-mode',verified:true,mode:'0700'};}
 const script="$ErrorActionPreference='Stop'; $acl=Get-Acl -LiteralPath $env:EREMITE_REVIEW_ACL_PATH; $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $allowed=@($sid,'S-1-5-18','S-1-5-32-544'); $bad=@($acl.Access | Where-Object { $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -notin $allowed }); $owner=$acl.GetOwner([Security.Principal.SecurityIdentifier]).Value; if($bad.Count -ne 0 -or $owner -ne $sid -or -not $acl.AreAccessRulesProtected){exit 2}; $kinds=@($acl.Access | Where-Object {$_.AccessControlType -eq 'Allow'} | ForEach-Object {$id=$_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value; if($id -eq $sid){'current-user'}elseif($id -eq 'S-1-5-18'){'SYSTEM'}elseif($id -eq 'S-1-5-32-544'){'Administrators'}}); if($kinds.Count -ne 3){exit 2}; @{method='windows-private-dacl-at-creation';verified=$true;ownerIsCurrentUser=$true;inheritanceProtected=$true;allowPrincipalKinds=@($kinds|Sort-Object);unexpectedAllowCount=$bad.Count;existingAclChanged=$false}|ConvertTo-Json -Compress";
 return JSON.parse(powershell('verify-directory',script,root,'review_root_permissions_required'));
}
export function createPrivateDirectory(root){
 if(typeof root!=='string'||!path.isAbsolute(root)||path.resolve(root)!==root)fail('review_root_invalid');const parent=directory(path.dirname(root));
 if(process.platform!=='win32'){mkdirSync(root,{mode:0o700});return privateRoot(root);}
 // CreateDirectoryW applies the descriptor only when a new directory is created.
 // ERROR_ALREADY_EXISTS fails; no existing parent or directory ACL is changed.
 // CodeDOM compiles the fixed P/Invoke helper. Keep its temp files in the checked fixture parent.
 const script=String.raw`
$ErrorActionPreference = 'Stop'
try {
 [Console]::WriteLine('review_acl_stage=compile')
 Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class ReviewDirectory { [StructLayout(LayoutKind.Sequential)] public struct SA { public int Length; public IntPtr Descriptor; [MarshalAs(UnmanagedType.Bool)] public bool Inherit; } [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] [return:MarshalAs(UnmanagedType.Bool)] public static extern bool CreateDirectory(string name,ref SA security); }'
 [Console]::WriteLine('review_acl_stage=descriptor')
 $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
 $security = New-Object Security.AccessControl.DirectorySecurity
 $security.SetSecurityDescriptorSddlForm('O:'+$sid+'D:P(A;OICI;FA;;;'+$sid+')(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)')
 $bytes = $security.GetSecurityDescriptorBinaryForm()
 $pointer = [Runtime.InteropServices.Marshal]::AllocHGlobal($bytes.Length)
 try {
  [Runtime.InteropServices.Marshal]::Copy($bytes,0,$pointer,$bytes.Length)
  $attributes = New-Object ReviewDirectory+SA
  $attributes.Length = [Runtime.InteropServices.Marshal]::SizeOf($attributes)
  $attributes.Descriptor = $pointer
  [Console]::WriteLine('review_acl_stage=create')
  if (-not [ReviewDirectory]::CreateDirectory($env:EREMITE_REVIEW_ACL_PATH,[ref]$attributes)) {
   [Console]::WriteLine('review_acl_win32=' + [Runtime.InteropServices.Marshal]::GetLastWin32Error())
   exit 2
  }
 } finally {
  [Runtime.InteropServices.Marshal]::FreeHGlobal($pointer)
 }
} catch {
 [Console]::WriteLine('review_acl_hresult=' + $_.Exception.HResult)
 exit 3
}
`;
 powershell('create-directory',script,root,'review_private_directory_creation_failed',{temp:parent,timeout:aclCreateTimeoutMs});
 return privateRoot(root);
}
export function rootAclDigest(root){if(process.platform!=='win32'){const stat=lstatSync(root);return createHash('sha256').update([stat.mode,stat.uid,stat.gid].join(':')).digest('hex');}const sddl=powershell('read-descriptor','(Get-Acl -LiteralPath $env:EREMITE_REVIEW_ACL_PATH).Sddl',root,'review_root_permissions_required');return createHash('sha256').update(sddl.trim()).digest('hex');}
export function inspectReviewPrivateDirectory(root){return privateRoot(directory(root));}
