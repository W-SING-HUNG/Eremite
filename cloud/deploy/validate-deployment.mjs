// Read-only deployment admission, before credential materialization or data open.
import fs from 'node:fs';import path from 'node:path';import {fileURLToPath} from 'node:url';
import {verifyCloudArtifact} from '../../scripts/cloud-start.mjs';
const fail=code=>{throw Object.assign(Error(code),{code});};
function entry(filename,{directory=false,owner=0,privateMode=false}={}){
 if(!path.isAbsolute(filename)||fs.realpathSync(filename)!==filename)fail('cloud_deployment_path_invalid');
 for(let current=filename;;current=path.dirname(current)){if(fs.lstatSync(current).isSymbolicLink())fail('cloud_deployment_path_invalid');if(path.dirname(current)===current)break;}
 const info=fs.lstatSync(filename);if((directory?!info.isDirectory():!info.isFile()||info.nlink!==1)||info.uid!==owner||(info.mode&(privateMode?0o077:0o022))!==0)fail('cloud_deployment_permissions_invalid');
 return info;
}
export function validateDeployment({environment=process.env,artifactRoot=path.resolve(import.meta.dirname,'../..')}={}){
 if(process.platform!=='linux'||process.arch!=='x64'||process.version!=='v24.23.0'||process.getuid?.()===0)fail('cloud_deployment_runtime_invalid');
 const uid=process.getuid();entry(artifactRoot,{directory:true});entry(process.execPath);
 const artifact=verifyCloudArtifact(artifactRoot);
 const directories=new Set();for(const name of Object.keys(artifact.files)){const filename=path.join(artifactRoot,name);entry(filename);for(let current=path.dirname(filename);current!==artifactRoot;current=path.dirname(current))directories.add(current);}for(const directory of directories)entry(directory,{directory:true});
 entry(environment.EREMITE_DATA_DIR,{directory:true,owner:uid,privateMode:true});
 let origin;try{origin=new URL(environment.PUBLIC_ORIGIN);}catch{fail('cloud_deployment_origin_invalid');}
 if(origin.protocol!=='https:'||origin.origin!==environment.PUBLIC_ORIGIN||origin.username||origin.password||!/^\d+$/u.test(environment.PORT??'')||Number(environment.PORT)<1024||Number(environment.PORT)>65535)fail('cloud_deployment_origin_invalid');
 // Identity/lease owner checks require cross-UID stat visibility. Do not hide /proc.
 fs.readFileSync('/proc/1/stat');if(!/^[a-f0-9-]{36}$/u.test(fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim()))fail('cloud_deployment_process_identity_unavailable');
 return{event:'cloud_deployment_admitted',artifactSha256:artifact.artifactSha256,sourceSha256:artifact.sourceSha256,uid,credentialsRead:false,databaseOpened:false};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 try{if(process.argv.length!==2)fail('cloud_deployment_arguments_invalid');console.log(JSON.stringify(validateDeployment()));}
 catch(error){console.error(JSON.stringify({event:'cloud_deployment_refused',code:/^cloud_deployment_[a-z_]+$/u.test(error.code??'')?error.code:'cloud_deployment_check_failed'}));process.exitCode=1;}
}
