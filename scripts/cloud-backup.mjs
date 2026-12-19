import path from 'node:path';
import {mkdirSync,lstatSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {openCloudOperationalConnection} from '../cloud/runtime/data.mjs';
import {restoreCloudSnapshot} from '../cloud/ops/restore.mjs';
import {createCloudRestic} from '../cloud/ops/restic.mjs';
import {loadCloudKeyring} from '../cloud/runtime/secrets.mjs';
import {initializeCloudBackupStore,createCloudBackups,cloudBackupIO} from '../cloud/ops/backup.mjs';
const fail=code=>{throw Object.assign(new Error(code),{code});};
const commands=Object.freeze({
 init:{allowed:['--root'],required:['--root']},
 snapshot:{allowed:['--root','--artifact'],required:['--root']},
 verify:{allowed:['--root','--artifact','--backup-id'],required:['--root','--backup-id']},
 recover:{allowed:['--root','--artifact'],required:['--root']},
 status:{allowed:['--root','--artifact','--profile'],required:['--root']},
 restore:{allowed:['--root','--backup-id','--target','--artifact','--keys-file'],required:['--root','--backup-id','--target','--artifact','--keys-file']},
 'repo-init':{allowed:['--root','--artifact','--profile'],required:['--root','--artifact','--profile']},
 export:{allowed:['--root','--artifact','--profile','--backup-id'],required:['--root','--artifact','--profile','--backup-id']},
 'export-latest':{allowed:['--root','--artifact','--profile'],required:['--root','--artifact','--profile']},
 'exercise-latest':{allowed:['--root','--artifact','--profile','--keys-file','--exercise-root'],required:['--root','--artifact','--profile','--keys-file','--exercise-root']},
 'check-full':{allowed:['--root','--artifact','--profile'],required:['--root','--artifact','--profile']},
 'repo-restore':{allowed:['--root','--artifact','--profile','--backup-id','--snapshot-id','--snapshot-store-root','--target','--keys-file'],required:['--root','--artifact','--profile','--backup-id','--snapshot-id','--snapshot-store-root','--target','--keys-file']},
 'reader-recover':{allowed:['--root','--artifact','--profile'],required:['--root','--artifact','--profile']},
 'repo-unlock':{allowed:['--root','--artifact','--profile'],required:['--root','--artifact','--profile']},
 retention:{allowed:['--root','--artifact','--profile','--execute'],required:['--root','--artifact','--profile']},
});
function parse(argv){
 const [command,...args]=argv,spec=commands[command];if(!Object.hasOwn(commands,command))fail('backup_command_invalid');
 const options={};for(let index=0;index<args.length;index++){
  const key=args[index];if(!spec.allowed.includes(key)||Object.hasOwn(options,key))fail('backup_argument_invalid');
  if(key==='--execute'){options[key]=true;continue;}
  const value=args[++index];if(typeof value!=='string'||!value||value.startsWith('--'))fail('backup_argument_invalid');options[key]=value;
 }
 if(spec.required.some(key=>!options[key]))fail('backup_argument_invalid');
 for(const key of ['--root','--artifact','--profile','--target','--keys-file','--snapshot-store-root','--exercise-root'])if(options[key]&&(!path.isAbsolute(options[key])||/[\u0000-\u001f]/u.test(options[key])||options[key].split(/[\\/]/u).some(part=>part==='.'||part==='..')))fail('backup_argument_invalid');
 if(options['--backup-id']&&!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(options['--backup-id']))fail('backup_argument_invalid');
 if(options['--snapshot-id']&&!/^[0-9a-f]{64}$/u.test(options['--snapshot-id']))fail('backup_argument_invalid');
 return{command,options};
}
function latestComplete(rows){
 const complete=rows.filter(row=>row.state==='complete'&&Number.isSafeInteger(row.data_as_of_ms));complete.sort((a,b)=>b.data_as_of_ms-a.data_as_of_ms||(b.confirmed_at_ms??b.snapshot_completed_ms??0)-(a.confirmed_at_ms??a.snapshot_completed_ms??0)||String(a.id).localeCompare(String(b.id)));return complete[0]??null;
}
async function exerciseLatest(runtime,restic,options,{signal}={}){
 const startedAtMs=Date.now(),selected=latestComplete(restic.status().exports);if(!selected)fail('backup_export_unavailable');
 const parent=cloudBackupIO.externalDirectory(options['--exercise-root'],runtime),store=cloudBackupIO.storeRoot(runtime,options['--root']),profile=cloudBackupIO.readJson(options['--profile'],65536),repository=cloudBackupIO.directory(profile.repositoryDirectory);
 if(process.platform!=='win32'&&(lstatSync(parent).mode&0o077)!==0)fail('backup_private_permissions_required');
 for(const protectedRoot of [store,repository])if(cloudBackupIO.inside(protectedRoot,parent)||cloudBackupIO.inside(parent,protectedRoot))fail('backup_root_overlap');
 if(cloudBackupIO.inside(parent,path.resolve(options['--keys-file'])))fail('backup_credential_overlap');
 const keyring=loadCloudKeyring(options['--keys-file'],{dataRoot:runtime.dataDirectory,artifactRoot:options['--artifact']});
 const checked=await restic.checkFullData({signal});if(checked.fullReadDataVerified!==true)fail('backup_repository_check_failed');
 const exerciseId=randomUUID(),directory=path.join(parent,'exercise-'+exerciseId),input=path.join(directory,'input'),target=path.join(directory,'restored');mkdirSync(directory,{mode:0o700});mkdirSync(input,{mode:0o700});
 try{
  const restored=await restic.restoreFromRepository({backupId:selected.backup_id,resticSnapshotId:selected.restic_snapshot_id,snapshotStoreRoot:input,targetDirectory:target,keyring,signal});
  const state=restic.status().exports.find(row=>row.id===restored.exportId);if(restored.restoreVerified!==true||state?.state!=='complete'||state.trusted!==1||state.read_data_verified_ms===null||state.restored_ms===null)fail('backup_exercise_untrusted');
  const completedAtMs=Date.now(),result={...restored,exerciseComplete:true,selector:'latest-complete-export',exerciseId,fullReadDataVerified:true,exportTrusted:true,startedAtMs,completedAtMs,exerciseDurationMs:completedAtMs-startedAtMs,rpoAtExerciseStartMs:Math.max(0,startedAtMs-restored.sourceDataAsOfMs)};cloudBackupIO.writeJson(path.join(directory,'result.json'),result);cloudBackupIO.syncDirectory(directory);return result;
 }catch(error){try{cloudBackupIO.writeJson(path.join(directory,'result.json'),{exerciseComplete:false,exerciseId,backupId:selected.backup_id,sourceDataAsOfMs:selected.data_as_of_ms,startedAtMs,completedAtMs:Date.now(),error:/^[a-z_]+$/u.test(error.code??'')?error.code:'backup_exercise_failed'});cloudBackupIO.syncDirectory(directory);}catch{}throw error;}
}
export async function cloudBackupMain(argv=process.argv.slice(2),{signal}={}){
 const {command,options}=parse(argv);if(signal?.aborted)fail('backup_operation_cancelled');
 const repoCommand=['repo-init','export','export-latest','exercise-latest','check-full','repo-restore','reader-recover','repo-unlock','retention'].includes(command);
 const purpose=['recover','reader-recover'].includes(command)?'backup-recover':repoCommand?'backup-export':command==='restore'?'restore-inspect':'snapshot';
 const runtime=openCloudOperationalConnection({purpose});
 try{
  if(command==='init')return initializeCloudBackupStore(runtime,options['--root']);
  if(command==='restore'){const keyring=loadCloudKeyring(options['--keys-file'],{dataRoot:runtime.dataDirectory,artifactRoot:options['--artifact']});return await restoreCloudSnapshot(runtime,{backupRoot:options['--root'],backupId:options['--backup-id'],targetDirectory:options['--target'],artifactRoot:options['--artifact'],keyring,signal});}
  const restic=repoCommand||options['--profile']?createCloudRestic(runtime,{backupRoot:options['--root'],artifactRoot:options['--artifact'],configurationFile:options['--profile']}):null;
  if(command==='repo-init')return await restic.initialize({signal});
  if(command==='export')return await restic.transfer({backupId:options['--backup-id'],signal});
  if(command==='export-latest'){const selected=latestComplete(createCloudBackups(runtime,{backupRoot:options['--root'],artifactRoot:options['--artifact']}).status().snapshots);if(!selected)fail('backup_snapshot_unavailable');return{...await restic.transfer({backupId:selected.id,signal}),backupId:selected.id,selector:'latest-complete-snapshot'};}
  if(command==='exercise-latest')return await exerciseLatest(runtime,restic,options,{signal});
  if(command==='check-full')return await restic.checkFullData({signal});
  if(command==='reader-recover')return await restic.recoverReaders();
  if(command==='repo-unlock')return await restic.unlockNativeLocks({signal});
  if(command==='retention')return await restic.retention({execute:options['--execute']===true,signal});
  if(command==='repo-restore'){
   const keyring=loadCloudKeyring(options['--keys-file'],{dataRoot:runtime.dataDirectory,artifactRoot:options['--artifact']});
   await restic.checkFullData({signal});
   return await restic.restoreFromRepository({backupId:options['--backup-id'],resticSnapshotId:options['--snapshot-id'],snapshotStoreRoot:options['--snapshot-store-root'],targetDirectory:options['--target'],keyring,signal});
  }
  const backups=createCloudBackups(runtime,{backupRoot:options['--root'],artifactRoot:options['--artifact']});
  if(command==='snapshot')return await backups.snapshot({signal});
  if(command==='recover')return backups.recover();
  if(command==='status')return{...backups.status(),...(restic?{repository:restic.status()}:{})};
  const verified=backups.verify({backupId:options['--backup-id']});return{backupId:verified.manifest.backupId,snapshotComplete:true,integrityVerified:true,restoreVerified:false,manifestSha256:verified.manifestSha256,databaseSha256:verified.databaseSha256,verifiedAtMs:verified.verifiedAtMs};
 }finally{await runtime.closeWhenIdle();}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const cancelled=new AbortController();let stopCode=0;const interrupt=()=>{stopCode=130;cancelled.abort();},terminate=()=>{stopCode=143;cancelled.abort();};process.once('SIGINT',interrupt);process.once('SIGTERM',terminate);
 cloudBackupMain(undefined,{signal:cancelled.signal}).then(result=>{console.log(JSON.stringify(result));if(stopCode)process.exitCode=stopCode;}).catch(error=>{console.error(JSON.stringify({error:/^(?:backup|cloud|file|identity)_[a-z0-9_]+$/u.test(error.code??'')?error.code:'backup_operation_failed'}));process.exitCode=stopCode||1;}).finally(()=>{process.removeListener('SIGINT',interrupt);process.removeListener('SIGTERM',terminate);});
}
