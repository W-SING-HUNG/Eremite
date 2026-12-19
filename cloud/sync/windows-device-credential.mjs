import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

const dpapiTimeoutMs = 45000;
const command = Buffer.from(`
$ErrorActionPreference='Stop'
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
[Console]::Error.WriteLine('dpapi_stage=assembly')
[void](Add-Type -AssemblyName System.Security)
[Console]::Error.WriteLine('dpapi_stage=decode')
$record=[Console]::In.ReadToEnd() | ConvertFrom-Json
$bytes=[Convert]::FromBase64String($record.value)
$entropy=[Convert]::FromBase64String($record.entropy)
$scope=[System.Security.Cryptography.DataProtectionScope]::CurrentUser
[Console]::Error.WriteLine('dpapi_stage=protect')
if($record.operation -eq 'seal'){
  $result=[System.Security.Cryptography.ProtectedData]::Protect($bytes,$entropy,$scope)
}elseif($record.operation -eq 'unseal'){
  $result=[System.Security.Cryptography.ProtectedData]::Unprotect($bytes,$entropy,$scope)
}else{exit 2}
[Console]::Write([Convert]::ToBase64String($result))
`,'utf16le').toString('base64');

function fail(code){throw Object.assign(new Error(code),{code});}

function scopeEntropy({accountId,workspaceId,deviceId,serverOrigin}){
  if(![accountId,workspaceId,deviceId].every(id=>typeof id==='string'&&uuid.test(id)))
    fail('native_credential_scope_invalid');
  let origin;
  try{origin=new URL(serverOrigin);}catch{fail('native_credential_scope_invalid');}
  if(origin.protocol!=='https:' || origin.href!==origin.origin+'/' || origin.username || origin.password)
    fail('native_credential_scope_invalid');
  return createHash('sha256').update(JSON.stringify(['eremite-workspace-device-credential-v1',origin.origin,accountId,workspaceId,deviceId])).digest('base64');
}
function protect(operation,value,scope){
  if(process.platform!=='win32')fail('native_credential_store_unavailable');
  const root=process.env.SystemRoot;
  if(typeof root!=='string'||!path.isAbsolute(root))fail('native_credential_store_unavailable');
  const executable=path.join(root,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const entropy=scopeEntropy(scope);
  const started=performance.now();
  const result=spawnSync(executable,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',command],{
    input:JSON.stringify({operation,entropy,value}),windowsHide:true,shell:false,timeout:dpapiTimeoutMs,maxBuffer:32768,encoding:'utf8',
    env:{SystemRoot:root,WINDIR:root},
  });
  if(result.status!==0||result.error||typeof result.stdout!=='string'||!result.stdout.trim()||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(result.stdout.trim()))
    throw Object.assign(new Error('native_credential_store_failed'),{code:'native_credential_store_failed',dpapiDiagnostic:{
      operation,status:result.status,signal:result.signal,timedOut:result.error?.code==='ETIMEDOUT',
      timeoutMs:dpapiTimeoutMs,elapsedMs:Math.round(performance.now()-started),
      stage:[...(result.stderr??'').matchAll(/^dpapi_stage=(assembly|decode|protect)\r?$/gmu)].at(-1)?.[1]??null,
      spawnError:result.error ? (['ETIMEDOUT','EACCES','EPERM','ENOENT','ENOBUFS'].includes(result.error.code) ? result.error.code : 'OTHER') : null,
    }});
  return result.stdout.trim();
}
export function sealWindowsDeviceCredential(value,scope){
  const bytes=Buffer.from(JSON.stringify(value),'utf8');
  try {
    if(bytes.byteLength>8192)fail('native_credential_value_invalid');
    return protect('seal',bytes.toString('base64'),scope);
  } finally {bytes.fill(0);}
}
export function openWindowsDeviceCredential(sealed,scope){
  if(typeof sealed!=='string'||sealed.length>16384||!(/^[A-Za-z0-9+/]+={0,2}$/u).test(sealed))fail('native_credential_value_invalid');
  const bytes=Buffer.from(protect('unseal',sealed,scope),'base64');
  try{return JSON.parse(bytes.toString('utf8'));}
  catch{fail('native_credential_value_invalid');}
  finally{bytes.fill(0);}
}
