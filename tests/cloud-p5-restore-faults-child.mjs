// Observer-only fault control around actual SQLite/filesystem restoration.
import fs from 'node:fs';import {pathToFileURL} from 'node:url';
const job=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
Object.assign(process.env,{EREMITE_RUNTIME_TARGET:'cloud',EREMITE_DATA_DIR:job.dataDirectory,EREMITE_DATASET_ID:job.datasetId});
process.on('message',()=>{});
const {openCloudOperationalConnection}=await import(pathToFileURL(job.artifactRoot+'/cloud/runtime/data.mjs'));
const {restoreCloudSnapshot}=await import(pathToFileURL(job.artifactRoot+'/cloud/ops/restore.mjs'));
const runtime=openCloudOperationalConnection({purpose:'restore-inspect'});
try{
 const result=await restoreCloudSnapshot(runtime,{backupRoot:job.backupRoot,backupId:job.backupId,targetDirectory:job.targetDirectory,artifactRoot:job.artifactRoot,keyring:{activeKeyId:'v1',keys:{v1:Buffer.alloc(32,19)}},onPhase:async event=>{if(event.phase===job.pause){process.send?.({paused:event,owner:runtime.owner});await new Promise(()=>{});}}});
 process.send?.({result});
}catch(error){process.send?.({error:{code:error.code??null,name:error.name}});process.exitCode=1;}
finally{await runtime.closeWhenIdle();process.disconnect?.();}
