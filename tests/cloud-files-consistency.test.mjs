import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync,renameSync,unlinkSync,lstatSync,mkdirSync,rmdirSync} from 'node:fs';
import path from 'node:path';
import {fileFixture} from './cloud-files-fixture.mjs';
import {createCloudFileStorage} from '../cloud/runtime/file-storage.mjs';
const sha=value=>createHash('sha256').update(value).digest('hex');
const body=value=>(async function*(){yield Buffer.from(value);})();
const intent=(fileName,value)=>({fileName,byteSize:Buffer.byteLength(value),expectedSha256:sha(value),idempotencyKey:randomUUID()});
let checks=0;
const eq=(actual,expected,message)=>{assert.deepEqual(actual,expected,message);checks++;};
const reject=async(work,code)=>{await assert.rejects(work,error=>error.code===code);checks++;};
async function until(test){const deadline=Date.now()+10000;while(Date.now()<deadline){if(test())return;await new Promise(resolve=>setTimeout(resolve,5));}throw Error('IO checkpoint not reached');}
const f=await fileFixture();let success=false;
try{
 const[a,b]=f.sessions;f.maintenance.reconcile();
 const physical=(space,hash)=>path.join(f.directory,'files','workspaces',space,'blobs',hash);
 const first=await a.files.upload(intent('base.txt','base'),body('base'));
 let release,pulled=0;const blocked=new Promise(resolve=>{release=resolve;});const replacing=intent('base.txt','replacement');
 const pending=a.files.replace({...replacing,contentId:first.contentId,expectedVersionId:first.versionId},(async function*(){pulled++;await blocked;yield Buffer.from('replacement');})()).then(result=>({result}),error=>({error}));
 await until(()=>pulled===1);
 let rejectedReads=0;const unopened=()=>({async *[Symbol.asyncIterator](){rejectedReads++;yield Buffer.from('replacement');}});
 await reject(()=>a.files.replace({...replacing,contentId:first.contentId,expectedVersionId:first.versionId},unopened()),'file_operation_conflict');eq(rejectedReads,0);
 const restored=await a.files.restoreVersion({contentId:first.contentId,versionId:first.versionId,expectedVersionId:first.versionId,idempotencyKey:randomUUID()});
 eq(restored.versionNumber,2);release();eq((await pending).error.code,'revision_conflict');eq(a.files.descriptor({contentId:first.contentId}).versionId,restored.versionId);eq(a.files.history({contentId:first.contentId}).total,2);eq(a.files.quota().reservedBytes,0);
 eq((await a.files.readText({contentId:first.contentId})).text,'base');
 // A live or unknowable operation owner cannot be retired by maintenance.
 let releaseOwner,ownerPulled=0;const ownerBlock=new Promise(resolve=>{releaseOwner=resolve;});const ownerInput=intent('owner.txt','owner');
 const ownerPending=a.files.upload(ownerInput,(async function*(){ownerPulled++;await ownerBlock;yield Buffer.from('owner');})());
 await until(()=>ownerPulled===1);eq(f.maintenance.reconcile().blocked,1);
 const operation=f.db.prepare('SELECT * FROM file_operations WHERE workspace_id=? AND idempotency_key=?').get(a.context.workspaceId,ownerInput.idempotencyKey);
 f.runtime.withWriterLease(()=>f.db.prepare('UPDATE file_operations SET owner_identity=? WHERE workspace_id=? AND id=?').run('unresolvable-owner',operation.workspace_id,operation.id));
 eq(f.maintenance.reconcile().blocked,1);eq(f.db.prepare('SELECT state FROM file_operations WHERE workspace_id=? AND id=?').get(operation.workspace_id,operation.id).state,'receiving');
 f.runtime.withWriterLease(()=>f.db.prepare('UPDATE file_operations SET owner_identity=? WHERE workspace_id=? AND id=?').run(operation.owner_identity,operation.workspace_id,operation.id));releaseOwner();await ownerPending;
 // Same-SHA spaces have different inodes; deleting one never changes the other.
 const same='identical bytes in separate spaces';const [sharedA,sharedB]=await Promise.all([a.files.upload(intent('shared.txt',same),body(same)),b.files.upload(intent('shared.txt',same),body(same))]);
 eq(sharedA.sha256,sharedB.sha256);eq(lstatSync(physical(a.context.workspaceId,sharedA.sha256)).ino===lstatSync(physical(b.context.workspaceId,sharedB.sha256)).ino,false);
 const row=a.core.inbox.get({id:sharedA.contentId}),trash=a.core.transaction(unit=>a.core.inbox.trash(unit,{id:row.id,expectedRevision:row.revision}));
 a.files.permanentDelete({contentId:row.id,expectedRevision:trash.revision});f.clock+=86400001;
 const backup=randomUUID();f.runtime.withWriterLease(()=>f.db.prepare("INSERT INTO cloud_backup_operations(id,dataset_id,owner_json,state,hold_active,reserved_bytes,volume_id,started_at_ms) VALUES(?,?,?,'holding',1,0,?,?)").run(backup,f.datasetId,JSON.stringify(f.runtime.owner),f.runtime.volumeId,f.clock));
 const held=await f.maintenance.gc();eq(held.held>0,true);eq(existsSync(physical(a.context.workspaceId,sharedA.sha256)),true);eq(existsSync(physical(b.context.workspaceId,sharedB.sha256)),true);
 f.runtime.withWriterLease(()=>f.db.prepare("UPDATE cloud_backup_operations SET state='abandoned',hold_active=0 WHERE id=?").run(backup));
 const deleted=await f.maintenance.gc();eq(deleted.deletedRegistered>=1,true);eq(existsSync(physical(a.context.workspaceId,sharedA.sha256)),false);eq(existsSync(physical(b.context.workspaceId,sharedB.sha256)),true);eq((await b.files.readText({contentId:sharedB.contentId})).text,same);
 const repeated=await f.maintenance.gc();eq(repeated.deletedRegistered,0);eq(repeated.deletedOrphans,0);
 // A retained version with missing/corrupt bytes is never treated as garbage.
 const kept=await a.files.upload(intent('kept.txt','safe'),body('safe')),keptPath=physical(a.context.workspaceId,kept.sha256),heldPath=path.join(f.temporary,'held-kept');
 renameSync(keptPath,heldPath);try{eq(f.maintenance.reconcile().integrityErrors,1);await reject(()=>a.files.openRead({contentId:kept.contentId}),'file_missing');await f.maintenance.gc();eq(f.db.prepare('SELECT COUNT(*) AS n FROM file_versions WHERE workspace_id=? AND id=?').get(a.context.workspaceId,kept.versionId).n,1);}finally{renameSync(heldPath,keptPath);}
 writeFileSync(keptPath,'evil');try{await reject(()=>a.files.openRead({contentId:kept.contentId}),'file_integrity_error');eq(existsSync(keptPath),true);}finally{writeFileSync(keptPath,'safe');}
 eq((await a.files.readText({contentId:kept.contentId})).text,'safe');
 // A final path appearing after the commit check cannot be overwritten.
 const collision='new collision bytes',collisionPath=physical(a.context.workspaceId,sha(collision));f.fault=phase=>{if(phase==='before_publish')writeFileSync(collisionPath,'existing object',{flag:'wx'});};
 try{await reject(()=>a.files.upload(intent('collision.txt',collision),body(collision)),'file_publication_conflict');eq(readFileSync(collisionPath,'utf8'),'existing object');eq(f.db.prepare("SELECT COUNT(*) AS n FROM content_items WHERE workspace_id=? AND title='collision.txt'").get(a.context.workspaceId).n,0);}finally{f.fault=null;unlinkSync(collisionPath);}
 // Actual filesystem faults after sync or verification cannot publish bad bytes.
 for(const [phase,code] of [['after_staging_sync','file_integrity_error'],['after_staged','file_object_changed']]){const bad=intent('staging-'+phase+'.txt','staged bytes');f.fault=(where,operation)=>{if(where===phase)writeFileSync(path.join(f.directory,'files','workspaces',operation.workspaceId,'staging',operation.operationId+'.part'),'changed disk bytes');};try{await reject(()=>a.files.upload(bad,body('staged bytes')),code);eq(f.db.prepare('SELECT COUNT(*) AS n FROM content_items WHERE workspace_id=? AND title=?').get(a.context.workspaceId,bad.fileName).n,0);eq(a.files.quota().reservedBytes,0);}finally{f.fault=null;}}
 // Filesystem capability itself rejects an unleased final unlink.
 assert.throws(()=>createCloudFileStorage(f.runtime).removeBlob(a.context.workspaceId,kept.sha256),error=>error.code==='cloud_writer_lease_required');checks++;eq(existsSync(keptPath),true);
 const webmBytes=Buffer.from([0x1a,0x45,0xdf,0xa3,0,0,0,0]);const webm=await a.files.upload(intent('video.webm',webmBytes),body(webmBytes));eq(webm.mimeType,'video/webm');const spoof=await a.files.upload(intent('spoof.webm','not media'),body('not media'));eq(spoof.mimeType,'application/octet-stream');
 // Unknown roots/names and unjournaled staging are diagnostics, never cleanup targets.
 const unknownRoot=path.join(f.directory,'files','workspaces',randomUUID()),unknownName=path.join(f.directory,'files','unexpected'),unknownStage=path.join(f.directory,'files','workspaces',a.context.workspaceId,'staging',randomUUID()+'.part');mkdirSync(unknownRoot);writeFileSync(unknownName,'unknown');writeFileSync(unknownStage,'unknown stage');try{eq(f.maintenance.reconcile().unknownEntries,3);eq((await f.maintenance.gc()).unknownEntries,2);eq(existsSync(unknownRoot),true);eq(existsSync(unknownName),true);eq(existsSync(unknownStage),true);}finally{rmdirSync(unknownRoot);unlinkSync(unknownName);unlinkSync(unknownStage);}
 eq(f.db.prepare('PRAGMA foreign_key_check').all(),[]);eq(f.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
 success=true;console.log(JSON.stringify({event:'cloud_files_consistency_pass',checks,realDatabase:true,realFilesystem:true,concurrentReplaceRestore:true,liveUnknownOwnersBlocked:true,sameShaWorkspaceIsolation:true,referencedCorruptionRejected:true,noOverwritePublication:true}));
}finally{if(success)f.cleanup();else{f.close();console.log(JSON.stringify({event:'cloud_files_consistency_failure_fixture_retained',directory:f.directory}));}}
