// systemd's read-only credential files may be 0440. Preserve the application's
// strict 0600/0400 loader by preparing fixed files in its private tmpfs runtime.
import {constants,closeSync,existsSync,fstatSync,fsyncSync,lstatSync,openSync,readSync,readdirSync,realpathSync,renameSync,unlinkSync,writeFileSync,statfsSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const fail=code=>{throw Object.assign(new Error(code),{code});};
function directory(value){
 if(typeof value!=='string'||!path.isAbsolute(value)||value.includes('\0')||value.split('/').some(part=>part==='.'||part==='..'))fail('cloud_credential_directory_invalid');
 const absolute=path.resolve(value);if(realpathSync(absolute)!==absolute)fail('cloud_credential_directory_invalid');
 for(let current=absolute;;current=path.dirname(current)){const stat=lstatSync(current);if(!stat.isDirectory()||stat.isSymbolicLink())fail('cloud_credential_directory_invalid');if(path.dirname(current)===current)break;}
 return absolute;
}
function existingTarget(filename,uid){const stat=lstatSync(filename);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.uid!==uid||(stat.mode&0o077)!==0)fail('cloud_credential_target_invalid');return stat;}
export function prepareSystemdCredentials(environment=process.env){
 if(process.platform!=='linux'||typeof process.getuid!=='function'||process.getuid()===0)fail('cloud_credential_nonroot_required');
 const uid=process.getuid(),source=directory(environment.CREDENTIALS_DIRECTORY),target=directory(environment.RUNTIME_DIRECTORY);
 if(!source.startsWith('/run/credentials/')||path.dirname(target)!=='/run'||!/^eremite-cloud(?:-[a-z0-9-]+)?$/u.test(path.basename(target)))fail('cloud_credential_directory_invalid');
 const targetStat=lstatSync(target);if(targetStat.uid!==uid||(targetStat.mode&0o077)!==0||statfsSync(target).type!==0x01021994)fail('cloud_credential_runtime_not_private_tmpfs');
 const names=['cloud-keys','proxy-token'];
 for(const name of readdirSync(target)){if(!names.includes(name)&&!/^\.credential-[0-9a-f-]{36}\.part$/u.test(name))fail('cloud_credential_target_invalid');existingTarget(path.join(target,name),uid);}
 for(const name of names){
  const input=path.join(source,name),info=lstatSync(input);if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||(info.mode&0o022)!==0||(info.uid!==uid&&info.uid!==0)||info.size<1||info.size>65536)fail('cloud_credential_source_invalid');
  let inputFd,outputFd,bytes;const temporary=path.join(target,'.credential-'+randomUUID()+'.part'),destination=path.join(target,name);
  try{
   inputFd=openSync(input,constants.O_RDONLY|(constants.O_NOFOLLOW??0));const before=fstatSync(inputFd);if(before.dev!==info.dev||before.ino!==info.ino||before.size!==info.size||before.nlink!==1)fail('cloud_credential_source_changed');const buffer=Buffer.alloc(65537);let length=0;for(;;){const count=readSync(inputFd,buffer,length,buffer.length-length,null);length+=count;if(length>65536)fail('cloud_credential_source_invalid');if(count===0)break;}bytes=buffer.subarray(0,length);const after=fstatSync(inputFd);
   if(before.dev!==after.dev||before.ino!==after.ino||before.size!==after.size||before.mtimeMs!==after.mtimeMs||before.ctimeMs!==after.ctimeMs||bytes.length!==info.size)fail('cloud_credential_source_changed');
   if(existsSync(destination))existingTarget(destination,uid);
   outputFd=openSync(temporary,'wx',0o600);writeFileSync(outputFd,bytes);fsyncSync(outputFd);closeSync(outputFd);outputFd=undefined;existingTarget(temporary,uid);
   renameSync(temporary,destination);existingTarget(destination,uid);
  }finally{bytes?.fill(0);if(inputFd!==undefined)closeSync(inputFd);if(outputFd!==undefined)closeSync(outputFd);if(existsSync(temporary)){existingTarget(temporary,uid);unlinkSync(temporary);}}
 }
 const fd=openSync(target,'r');try{fsyncSync(fd);}finally{closeSync(fd);}
 return{event:'cloud_credentials_prepared',files:2,privateMode:'0600',runtimeFilesystem:'tmpfs'};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 try{if(process.argv.length!==2)fail('cloud_credential_arguments_invalid');console.log(JSON.stringify(prepareSystemdCredentials()));}
 catch(error){console.error(JSON.stringify({event:'cloud_credentials_prepare_failed',code:/^cloud_[a-z_]+$/u.test(error.code??'')?error.code:'cloud_credential_prepare_failed'}));process.exitCode=1;}
}
