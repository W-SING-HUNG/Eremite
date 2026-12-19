import assert from 'node:assert/strict';
import {randomUUID,randomBytes,createHash} from 'node:crypto';
import {writeSync,readFileSync,writeFileSync,existsSync,readdirSync,linkSync,unlinkSync,utimesSync,statfsSync,renameSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {fileFixture} from './cloud-files-fixture.mjs';
import {createCloudFiles,createCloudFileMetadataReader} from '../cloud/modules/files.mjs';
const sha=value=>createHash('sha256').update(value).digest('hex');
const body=value=>(async function*(){yield Buffer.from(value);})();
const input=(name,bytes)=>({idempotencyKey:randomUUID(),fileName:name,byteSize:Buffer.byteLength(bytes),expectedSha256:sha(bytes)});
let checks=0;
const eq=(a,b,message)=>{assert.deepEqual(a,b,message);checks++;};
const ok=(value,message)=>{assert.ok(value,message);checks++;};
const reject=async(work,code)=>{await assert.rejects(work,error=>error.code===code);checks++;};
const throws=(work,code)=>{assert.throws(work,error=>error.code===code);checks++;};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
async function until(test){const deadline=Date.now()+10000;while(Date.now()<deadline){if(test())return;await new Promise(resolve=>setTimeout(resolve,5));}throw Error('test checkpoint not reached');}

if(process.argv.includes('--crash-child')){
 const fixture=await fileFixture({existingAuth:process.env.CLOUD_FILES_FIXTURE_AUTH_FILE});
 const intent=JSON.parse(readFileSync(process.env.CLOUD_FILES_CRASH_INTENT,'utf8'));
 fixture.fault=(phase,operation)=>{if(phase===intent.phase){writeSync(1,JSON.stringify({event:'file_crash_checkpoint',phase,operationId:operation.operationId})+'\n');process.kill(process.pid,'SIGKILL');}};
 await fixture.sessions[intent.accountIndex??0].files.upload(intent.input,body(intent.bytes));
 throw Error('crash checkpoint was not reached');
}
else{
 const f=await fileFixture();let success=false;
 try{
  eq(f.maintenance.reconcile(),{abandoned:0,blocked:0,integrityErrors:0,unknownEntries:0});
  const [a,b,c]=f.sessions;const workspace=a.context.workspaceId;
  const blobPath=(space,hash)=>path.join(f.directory,'files','workspaces',space,'blobs',hash);
  const bytes=Buffer.from('safety file\r\n');const first=await a.files.upload(input('safe.txt',bytes),body(bytes));
  // Metadata-only owner reads do not open bytes, including after real FS loss.
  const physical=blobPath(workspace,first.sha256),saved=path.join(f.temporary,'held-original');
  renameSync(physical,saved);try{eq(createCloudFileMetadataReader(f.db,a.context).metadata({contentId:first.contentId}).sha256,first.sha256);await reject(()=>a.files.openRead({contentId:first.contentId}),'file_missing');}finally{renameSync(saved,physical);}
  throws(()=>createCloudFileMetadataReader(f.db,b.context).metadata({contentId:first.contentId}),'not_found');
  const row=f.db.prepare('SELECT * FROM file_versions WHERE workspace_id=? AND id=?').get(workspace,first.versionId);
  assert.throws(()=>f.db.prepare('UPDATE file_assets SET current_version_id=? WHERE workspace_id=? AND id=?').run(randomUUID(),workspace,first.assetId),/FOREIGN KEY/);checks++;
  assert.throws(()=>f.db.prepare('INSERT INTO file_blobs(workspace_id,id,storage_key,sha256,byte_size,created_at) VALUES(NULL,?,?,?,?,?)').run(randomUUID(),'a'.repeat(64),'a'.repeat(64),1,Date.now()),/NOT NULL/);checks++;
  assert.throws(()=>f.db.prepare('UPDATE file_blobs SET workspace_id=? WHERE workspace_id=? AND id=?').run(b.context.workspaceId,workspace,row.blob_id),/immutable/);checks++;
  const other=await a.files.upload(input('other.txt','other'),body('other'));
  assert.throws(()=>f.db.prepare('UPDATE file_assets SET current_version_id=? WHERE workspace_id=? AND id=?').run(other.versionId,workspace,first.assetId),/FOREIGN KEY/);checks++;
  assert.throws(()=>f.db.prepare('INSERT INTO file_versions(workspace_id,id,asset_id,blob_id,version_number,source_version_id,file_name,mime_type,created_at) VALUES(?,?,?,?,99,?,?,?,?)').run(workspace,randomUUID(),other.assetId,row.blob_id,first.versionId,'x.txt','text/plain','now'),/FOREIGN KEY/);checks++;
  // Same-Workspace dedup cannot accept a hardlink as final storage.
  const alias=path.join(f.temporary,'hardlink');linkSync(physical,alias);try{await reject(()=>a.files.openRead({contentId:first.contentId}),'file_unsafe_object');}finally{unlinkSync(alias);}
  const heldReads=[];for(let i=0;i<4;i++)heldReads.push(await a.files.openRead({contentId:first.contentId}));try{await reject(()=>a.files.openRead({contentId:first.contentId}),'file_read_busy');}finally{await Promise.all(heldReads.map(opened=>opened.release()));}
  const normal=await a.files.openRead({contentId:first.contentId});await normal.release();
  // An unknown-length body durably reserves512MiB before the first byte read.
  let pullsA=0,pullsB=0;let resolveA,resolveB;const holdA=new Promise(resolve=>{resolveA=resolve;}),holdB=new Promise(resolve=>{resolveB=resolve;});
  const cancelA=new AbortController(),cancelB=new AbortController();
  const pa=a.files.upload({idempotencyKey:randomUUID(),fileName:'unknown-a.txt'},(async function*(){pullsA++;await holdA;yield Buffer.from('a');})(),{signal:cancelA.signal}).catch(error=>error.code);
  await until(()=>pullsA===1);eq(a.files.quota().reservedBytes,536870912);
  let rejectedBodyReads=0;const unread=(async function*(){rejectedBodyReads++;yield Buffer.from('x');})();
  await reject(()=>a.files.upload(input('blocked.txt','x'),unread),'file_upload_busy');eq(rejectedBodyReads,0);
  const pb=b.files.upload({idempotencyKey:randomUUID(),fileName:'unknown-b.txt'},(async function*(){pullsB++;await holdB;yield Buffer.from('b');})(),{signal:cancelB.signal}).catch(error=>error.code);
  await until(()=>pullsB===1);await reject(()=>c.files.upload(input('instance-blocked.txt','x'),unread),'file_upload_busy');eq(rejectedBodyReads,0);
  cancelA.abort();cancelB.abort();eq(await pa,'file_cancelled');eq(await pb,'file_cancelled');resolveA();resolveB();await tick();eq(a.files.quota().reservedBytes,0);eq(b.files.quota().reservedBytes,0);
  // Quota exhaustion and a stricter physical headroom policy reject before IO.
  const used=a.files.quota().usedBytes;f.maintenance.configureQuota({workspaceId:workspace,quotaBytes:used});await reject(()=>a.files.upload(input('quota.txt','x'),unread),'file_quota_exceeded');eq(rejectedBodyReads,0);f.maintenance.configureQuota({workspaceId:workspace,quotaBytes:10737418240});
  const disk=statfsSync(f.directory,{bigint:true});const strictRuntime={...f.runtime,minimumFileHeadroomBytes:Number(disk.bavail*disk.bsize)+1};await reject(()=>createCloudFiles(strictRuntime,a.context,{identity:f.identity}).upload(input('disk.txt','x'),unread),'file_insufficient_space');eq(rejectedBodyReads,0);
  f.maintenance.configureQuota({workspaceId:c.context.workspaceId,quotaBytes:21474836480});eq(c.files.quota().limitBytes,21474836480);eq(a.files.quota().limitBytes,10737418240);
  // Session revoked after receive cannot publish; staged bytes are cleaned.
  const revocationToken=randomBytes(32).toString('base64url');f.db.prepare('INSERT INTO identity_sessions(id,user_id,membership_id,token_digest,csrf_salt,key_version,created_at,last_seen,absolute_expires,verified_at) SELECT ?,user_id,membership_id,?,csrf_salt,key_version,created_at,last_seen,absolute_expires,verified_at FROM identity_sessions WHERE user_id=? LIMIT 1').run(randomUUID(),sha(revocationToken),a.context.userId);
  const revocationContext=f.identity.resolveSession(revocationToken),revocationRuntime={...f.runtime,fileFault:phase=>{if(phase==='after_staging_sync')f.identity.logout(revocationContext);}};
  await reject(()=>createCloudFiles(revocationRuntime,revocationContext,{identity:f.identity}).upload(input('revoked.txt','revoked'),body('revoked')),'identity_required');f.fault=null;eq(f.db.prepare("SELECT COUNT(*) AS n FROM content_items WHERE workspace_id=? AND title='revoked.txt'").get(workspace).n,0);eq(f.db.prepare('SELECT SUM(reserved_bytes) AS n FROM file_operations WHERE workspace_id=?').get(workspace).n,0);
  // Continue mutation tests in a second isolated Workspace.
  const active=b;const activeWorkspace=b.context.workspaceId;
  const textFile=await active.files.upload(input('ticket.txt','text'),body('text'));
  const textController=new AbortController();const prepared=active.files.beginTextSave({contentId:textFile.contentId,expectedVersionId:textFile.versionId,idempotencyKey:randomUUID()},{signal:textController.signal});textController.abort();await active.files.cancelTextSave(prepared.ticket,{code:'file_cancelled'});await reject(()=>active.files.finishTextSave(prepared.ticket,'changed'),'file_text_ticket_invalid');eq(active.files.descriptor({contentId:textFile.contentId}).versionId,textFile.versionId);eq(active.files.quota().reservedBytes,0);
  const cancelling=new AbortController();f.fault=phase=>{if(phase==='before_publish')cancelling.abort();};await reject(()=>active.files.upload(input('cancel-before-publish.txt','abort'),body('abort'),{signal:cancelling.signal}),'file_cancelled');f.fault=null;eq(f.db.prepare("SELECT COUNT(*) AS n FROM content_items WHERE workspace_id=? AND title='cancel-before-publish.txt'").get(activeWorkspace).n,0);
  // Old orphan mtime cannot shorten first-observation grace; new publication
  // cancels eligibility even when the publication later fails.
  const orphanBytes=Buffer.from('unregistered orphan'),orphanSha=sha(orphanBytes),orphanPath=blobPath(activeWorkspace,orphanSha);writeFileSync(orphanPath,orphanBytes,{flag:'wx'});utimesSync(orphanPath,new Date(0),new Date(0));
  const firstScan=await f.maintenance.gc();ok(firstScan.observedOrphans>=1);eq(existsSync(orphanPath),true);const observed=f.db.prepare('SELECT first_observed_at FROM file_gc_orphans WHERE workspace_id=? AND storage_key=?').get(activeWorkspace,orphanSha).first_observed_at;
  f.clock=observed+86400001;f.fault=phase=>{if(phase==='after_staged')throw Object.assign(new Error('staged fault'),{code:'file_injected_failure'});};await reject(()=>active.files.upload(input('orphan.txt',orphanBytes),body(orphanBytes)),'file_injected_failure');f.fault=null;const newObservation=f.db.prepare('SELECT first_observed_at FROM file_gc_orphans WHERE workspace_id=? AND storage_key=?').get(activeWorkspace,orphanSha).first_observed_at;eq(newObservation,f.clock);await f.maintenance.gc();eq(existsSync(orphanPath),true,'failed new publication restarts full grace');f.clock+=86400001;await f.maintenance.gc();eq(existsSync(orphanPath),false);
  // Real hard-kill matrix. The next actual factory, not a mock, retires only
  // a proven-dead owner and preserves WAL/recovery groups before reconciliation.
  f.close();
  const phases=['before_receive','after_chunk','after_staging_sync','after_staged','before_publish','after_blob_link','after_publish','before_database_commit','after_database_commit','before_response'];
  for(const phase of phases){
   // Use account B to retain independent Workspace coverage.
   const intent={phase,accountIndex:1,input:input('crash-'+phase+'.txt','crash '+phase),bytes:'crash '+phase};const intentPath=path.join(f.temporary,'intent.json');writeFileSync(intentPath,JSON.stringify(intent),{mode:0o600});
   const child=spawnSync(process.execPath,[fileURLToPath(import.meta.url),'--crash-child'],{env:{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,ComSpec:process.env.ComSpec,TEMP:tmpdir(),TMP:tmpdir(),CLOUD_FILES_FIXTURE_AUTH_FILE:f.authFile,CLOUD_FILES_CRASH_INTENT:intentPath},encoding:'utf8',windowsHide:true,timeout:30000});
   ok(child.status!==0,'child must terminate at '+phase);ok(child.stdout.includes('file_crash_checkpoint'),'actual checkpoint must be reached '+phase+': '+child.stderr);
   f.open();const report=f.maintenance.reconcile();eq(report.blocked,0);eq(report.integrityErrors,0);const op=f.db.prepare('SELECT * FROM file_operations WHERE workspace_id=? AND idempotency_key=?').get(f.sessions[1].context.workspaceId,intent.input.idempotencyKey);ok(op,'durable operation survives '+phase);
   const committed=['after_database_commit','before_response'].includes(phase);eq(op.state,committed?'committed':'reconciled');eq(op.reserved_bytes,0);
   const count=f.db.prepare('SELECT COUNT(*) AS n FROM content_items WHERE workspace_id=? AND id=?').get(op.workspace_id,op.content_id).n;eq(count,committed?1:0);
   if(committed){let replayReads=0;const replay=await f.sessions[1].files.upload(intent.input,(async function*(){replayReads++;yield Buffer.from('different ignored body');})());eq(replay.versionId,JSON.parse(op.result_json).versionId);eq(replayReads,0);}
   eq(f.db.prepare('PRAGMA foreign_key_check').all(),[]);eq(f.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
   console.log(JSON.stringify({event:'cloud_file_crash_phase_pass',phase,operationState:op.state,metadataVisible:count,realChildKilled:true,sqlite:process.versions.sqlite}));f.close();
  }
  f.open();eq(f.maintenance.reconcile().blocked,0);
  success=true;console.log(JSON.stringify({event:'cloud_files_safety_pass',checks,crashPhases:phases.length,sqlite:process.versions.sqlite,realFilesystem:true,realProcessKills:true,physicalPowerLoss:'NOT VERIFIED',linux:process.platform==='linux'?'component tests executed':'NOT VERIFIED'}));
 }finally{if(success)f.cleanup();else{f.close();console.log(JSON.stringify({event:'cloud_files_failure_fixture_retained',directory:f.directory}));}}
}
