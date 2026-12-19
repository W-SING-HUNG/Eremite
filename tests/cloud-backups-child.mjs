import {readFileSync} from 'node:fs';
import {createRequire,syncBuiltinESMExports} from 'node:module';
const job=JSON.parse(readFileSync(process.argv[2],'utf8'));
process.on('message',()=>{}); // Keep a deliberately paused child alive for kill tests.
Object.assign(process.env,{EREMITE_RUNTIME_TARGET:'cloud',EREMITE_DATA_DIR:job.directory,EREMITE_DATASET_ID:job.datasetId});
if(job.pause==='sqlite-backup-progress'){
 // Interpose only a progress observer around the real native online backup.
 // The SQLite source/target and backup implementation remain real. Blocking
 // this callback lets the parent kill an active native backup, before finish.
 const sqlite=createRequire(import.meta.url)('node:sqlite'),nativeBackup=sqlite.backup;let announced=false;
 sqlite.backup=function(database,target,options){return nativeBackup(database,target,{...options,rate:1,progress(value){const nextRate=options?.progress?.(value);if(!announced){announced=true;process.send?.({paused:{phase:'sqlite-backup-progress',nativeProgress:value}});Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,15000);}return nextRate??1;}});};
 syncBuiltinESMExports();
}
const {openCloudOperationalConnection}=await import('../cloud/runtime/data.mjs');
const {createCloudFileMaintenance}=await import('../cloud/modules/files.mjs');
const {createCloudBackups}=await import('../cloud/ops/backup.mjs');
const runtime=openCloudOperationalConnection({purpose:job.mode==='gc'?'gc':'snapshot'});
try{
 if(job.mode==='gc')process.send?.({result:await createCloudFileMaintenance({...runtime,fileClock:()=>job.clock}).gc()});
 else{
  const backups=createCloudBackups(runtime,{backupRoot:job.backupRoot,artifactRoot:job.artifactRoot});
  const result=await backups.snapshot({onPhase:async event=>{if(event.phase===job.pause){process.send?.({paused:event});await new Promise(()=>{});}}});
  process.send?.({result});
 }
}catch(error){process.send?.({error:{code:error.code,message:error.message}});process.exitCode=1;}
finally{runtime.close();process.disconnect?.();}
