// Offline disaster recovery: no primary database or Local source is an input.
// Environment identity is set before importing any Cloud composition module.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
const fail=code=>{throw Object.assign(new Error(code),{code});};
const fields=['--control-root','--dataset-id','--backup-id','--snapshot-id','--backup-root','--target','--artifact','--profile','--keys-file'];
const pathFields=['--control-root','--backup-root','--target','--artifact','--profile','--keys-file'];
const same=(a,b)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
const inside=(root,target)=>{const value=path.relative(root,target);return value===''||value!=='..'&&!value.startsWith('..'+path.sep)&&!path.isAbsolute(value);};
function parse(argv){
 if(argv[0]!=='restore')fail('backup_recovery_command_invalid');const options={};
 for(let index=1;index<argv.length;index+=2){const key=argv[index],value=argv[index+1];if(!fields.includes(key)||Object.hasOwn(options,key)||typeof value!=='string'||!value||value.startsWith('--'))fail('backup_recovery_argument_invalid');options[key]=value;}
 if(fields.some(key=>!options[key]))fail('backup_recovery_argument_invalid');
 for(const key of pathFields){const value=options[key];if(!path.isAbsolute(value)||/[\u0000-\u001f]/u.test(value)||/^[\\/]{2}/u.test(value)||value.split(/[\\/]/u).some(part=>part==='.'||part==='..')||same(path.resolve(value),path.parse(path.resolve(value)).root))fail('backup_recovery_path_invalid');options[key]=path.resolve(value);}
 for(const key of ['--dataset-id','--backup-id'])if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(options[key]))fail('backup_recovery_identity_invalid');
 if(!/^[0-9a-f]{64}$/u.test(options['--snapshot-id']))fail('backup_recovery_identity_invalid');
 return options;
}
function directory(filename){
 for(let current=filename;;current=path.dirname(current)){const stat=fs.lstatSync(current);if(!stat.isDirectory()||stat.isSymbolicLink())fail('backup_recovery_unsafe_directory');if(path.dirname(current)===current)break;}
 if(!same(fs.realpathSync(filename),filename))fail('backup_recovery_unsafe_directory');return filename;
}
function privateFile(filename){directory(path.dirname(filename));const stat=fs.lstatSync(filename);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size<1||stat.size>65536||process.platform!=='win32'&&(stat.mode&0o077)!==0)fail('backup_recovery_private_file_required');}
function newRoot(filename,{absent=false}={}){
 const parent=directory(path.dirname(filename));if(process.platform!=='win32'&&(fs.lstatSync(parent).mode&0o077)!==0)fail('backup_recovery_private_parent_required');
 for(let current=parent;;current=path.dirname(current)){if(['app.sqlite','cloud.sqlite','.eremite-root.json'].some(name=>fs.existsSync(path.join(current,name))))fail('backup_recovery_root_overlap');if(path.dirname(current)===current)break;}
 if(fs.existsSync(filename)){if(absent)fail('backup_recovery_target_exists');directory(filename);if(fs.readdirSync(filename).length||process.platform!=='win32'&&(fs.lstatSync(filename).mode&0o077)!==0)fail('backup_recovery_requires_new_root');}
}
export async function cloudRecoveryMain(argv=process.argv.slice(2),{signal}={}){
 const options=parse(argv),startedAtMs=Date.now(),recoveryId=randomUUID();if(process.platform!=='linux'||process.arch!=='x64')fail('backup_restic_platform_unverified');if(signal?.aborted)fail('backup_recovery_cancelled');
 const release=directory(options['--artifact']);if(!same(release,path.resolve(import.meta.dirname,'..')))fail('backup_recovery_release_entry_required');
 const roots=[options['--control-root'],options['--backup-root'],options['--target'],release];
 for(let first=0;first<roots.length;first++)for(let second=first+1;second<roots.length;second++)if(inside(roots[first],roots[second])||inside(roots[second],roots[first]))fail('backup_recovery_root_overlap');
 for(const filename of [options['--profile'],options['--keys-file']])for(const root of roots)if(inside(root,filename))fail('backup_recovery_credential_overlap');
 // No old EREMITE_DATA_DIR survives this explicit offline control identity.
 Object.assign(process.env,{EREMITE_RUNTIME_TARGET:'cloud',EREMITE_DATA_DIR:options['--control-root'],EREMITE_DATASET_ID:options['--dataset-id']});
 const {validateCloudConfiguration}=await import('../src/platform/runtime/target.mjs');const configuration=validateCloudConfiguration();
 for(const selected of [...roots.slice(0,3),options['--profile'],options['--keys-file']])for(const protectedRoot of configuration.protectedLocalRoots)if(inside(protectedRoot,selected)||inside(selected,protectedRoot))fail('backup_recovery_protected_root');
 newRoot(options['--control-root']);newRoot(options['--backup-root']);newRoot(options['--target'],{absent:true});privateFile(options['--profile']);privateFile(options['--keys-file']);
 const {verifyCloudArtifact}=await import('./cloud-start.mjs');const artifact=verifyCloudArtifact(release);
 if(!artifact.files['cloud/migrations/0009_restic_exports.sql']||!artifact.files['scripts/cloud-recovery.mjs'])fail('backup_recovery_artifact_incompatible');
 const {provisionCloudRoot,initializeCloudRoot,openCloudOperationalConnection}=await import('../cloud/runtime/data.mjs');
 const {initializeCloudBackupStore}=await import('../cloud/ops/backup.mjs');const {createCloudRestic}=await import('../cloud/ops/restic.mjs');const {restoreCloudSnapshot}=await import('../cloud/ops/restore.mjs');const {loadCloudKeyring}=await import('../cloud/runtime/secrets.mjs');
 for(const root of roots.slice(0,2))if(!fs.existsSync(root))fs.mkdirSync(root,{mode:0o700});
 provisionCloudRoot();initializeCloudRoot();const runtime=openCloudOperationalConnection({purpose:'restore-inspect'});
 try{
  initializeCloudBackupStore(runtime,options['--backup-root']);
  const restic=createCloudRestic(runtime,{backupRoot:options['--backup-root'],artifactRoot:release,configurationFile:options['--profile']});
  if(typeof restic.confirmRestoration!=='function')fail('backup_restoration_settlement_unavailable');
  const imported=await restic.importSnapshot({backupId:options['--backup-id'],resticSnapshotId:options['--snapshot-id'],snapshotStoreRoot:options['--backup-root'],bootstrap:true,signal});
  const checked=await restic.checkFullData({signal});
  const keyring=loadCloudKeyring(options['--keys-file'],{dataRoot:runtime.dataDirectory,artifactRoot:release});
  const restored=await restoreCloudSnapshot(runtime,{backupRoot:options['--backup-root'],backupId:options['--backup-id'],targetDirectory:options['--target'],artifactRoot:release,keyring,signal});
  const proof=await restic.confirmRestoration({exportId:imported.exportId,snapshotStoreRoot:options['--backup-root'],restoreInstanceId:restored.restoreInstanceId});
  const repositoryStatus=restic.status(),exportState=repositoryStatus.exports.find(row=>row.id===imported.exportId);
  const completedAtMs=Date.now();return{recoveryComplete:true,recoveryId,backupId:options['--backup-id'],datasetId:options['--dataset-id'],resticSnapshotId:options['--snapshot-id'],artifactSha256:artifact.artifactSha256,restoreInstanceId:restored.restoreInstanceId,sourceDataAsOfMs:restored.sourceDataAsOfMs,startedAtMs,completedAtMs,recoveryDurationMs:completedAtMs-startedAtMs,rpoAtRecoveryStartMs:Math.max(0,startedAtMs-restored.sourceDataAsOfMs),snapshotImported:imported.snapshotImported,fullReadDataVerified:checked.fullReadDataVerified,restoreVerified:restored.restoreVerified,proofSha256:restored.proofSha256,exportTrusted:exportState?.state==='complete'&&exportState.trusted===1&&exportState.read_data_verified_ms!==null&&exportState.restored_ms!==null,businessSha256:restored.businessSha256,retainedBlobCount:restored.retainedBlobCount,primaryDatabaseRead:false,localSourceRead:false,backupBackend:repositoryStatus.backend,independentFailureDomain:repositoryStatus.independentFailureDomain,productionPermissionIsolation:repositoryStatus.productionPermissionIsolation};
 }finally{await runtime.closeWhenIdle();}
}
if(process.argv[1]&&path.resolve(process.argv[1])===import.meta.filename){
 const cancelled=new AbortController();let stopCode=0;const interrupt=()=>{stopCode=130;cancelled.abort();},terminate=()=>{stopCode=143;cancelled.abort();};process.once('SIGINT',interrupt);process.once('SIGTERM',terminate);
 cloudRecoveryMain(undefined,{signal:cancelled.signal}).then(result=>{console.log(JSON.stringify(result));if(stopCode)process.exitCode=stopCode;}).catch(error=>{console.error(JSON.stringify({error:/^(?:backup|cloud|file|identity)_[a-z0-9_]+$/u.test(error.code??'')?error.code:'backup_recovery_failed'}));process.exitCode=stopCode||1;}).finally(()=>{process.removeListener('SIGINT',interrupt);process.removeListener('SIGTERM',terminate);});
}
