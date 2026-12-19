import fs from 'node:fs';import path from 'node:path';import {pathToFileURL} from 'node:url';
const job=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));Object.assign(process.env,{EREMITE_RUNTIME_TARGET:'cloud',EREMITE_DATA_DIR:job.dataDirectory,EREMITE_DATASET_ID:job.datasetId});
const {openCloudOperationalConnection}=await import(pathToFileURL(path.join(job.artifact,'cloud/runtime/data.mjs')).href),{createCloudRestic}=await import(pathToFileURL(path.join(job.artifact,'cloud/ops/restic.mjs')).href);
const runtime=openCloudOperationalConnection({purpose:'backup-export'});let completed=false;
try{
 const service=createCloudRestic(runtime,{backupRoot:job.backupRoot,artifactRoot:job.artifact,configurationFile:job.configurationFile});
 const result=await service.transfer({backupId:job.backupId,onPhase:async event=>{if(event.phase==='child-started'&&event.verb===job.pauseVerb){process.send?.({paused:true,pid:event.pid,readerId:event.readerId,owner:runtime.owner});await new Promise(()=>{});}}});completed=true;process.send?.({result});
}catch(error){process.send?.({error:{code:error.code??'test_worker_failed',name:error.name,message:error.message}});throw error;}
finally{await runtime.closeWhenIdle();if(completed)process.disconnect?.();}
