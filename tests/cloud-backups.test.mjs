import assert from 'node:assert/strict';
import {createCipheriv,randomBytes,randomUUID,createHash} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,writeFileSync,cpSync,renameSync,unlinkSync,appendFileSync} from 'node:fs';
import path from 'node:path';
import {fork} from 'node:child_process';
import {fileFixture} from './cloud-files-fixture.mjs';
const {verifyCloudArtifact}=await import('../scripts/cloud-start.mjs');
const verifiedApplication=verifyCloudArtifact(path.resolve(import.meta.dirname,'../.next-cloud'));
const applicationIdentity=Object.fromEntries(['artifactSha256','sourceSha256','cloudLockSha256','node','openssl','sqlite'].map(key=>[key,verifiedApplication[key]]));
const fixture=await fileFixture({applicationIdentity});
const {createCloudBackups,initializeCloudBackupStore,verifyCloudSnapshot}=await import('../cloud/ops/backup.mjs');
let checks=0;
const equal=(actual,expected,note)=>{assert.deepEqual(actual,expected,note);checks++;};
const ok=(value,note)=>{assert.ok(value,note);checks++;};
const throws=(work,code)=>{assert.throws(work,error=>error.code===code);checks++;};
const rejects=async(work,code)=>{await assert.rejects(work,error=>error.code===code);checks++;};
const bytes=value=>(async function*(){yield Buffer.from(value);})();
const hash=value=>createHash('sha256').update(value).digest('hex');
const root=path.join(fixture.temporary,'backups');mkdirSync(root,{mode:0o700});
const artifactRoot=path.resolve(import.meta.dirname,'../.next-cloud');
const killed=[],children=[];
function child(mode,pause){
 const jobFile=path.join(fixture.temporary,randomUUID()+'.json');writeFileSync(jobFile,JSON.stringify({mode,pause,clock:fixture.clock,directory:fixture.directory,datasetId:fixture.datasetId,backupRoot:root,artifactRoot}));
 const process=fork(new URL('./cloud-backups-child.mjs',import.meta.url),[jobFile],{execPath:globalThis.process.execPath,stdio:['ignore','pipe','pipe','ipc'],windowsHide:true});
 let output='';process.stdout.on('data',chunk=>output+=chunk);process.stderr.on('data',chunk=>output+=chunk);
 const exit=new Promise(resolve=>process.once('exit',(code,signal)=>{console.log(JSON.stringify({event:'backup_child_exit',mode,pause,code,signal,output}));resolve({code,signal});}));
 const result=new Promise((resolve,reject)=>{const timer=setTimeout(()=>{process.kill('SIGKILL');reject(Error('backup child timeout '+mode+' '+pause));},90000);process.on('message',message=>{if(message.error){clearTimeout(timer);reject(Object.assign(Error(message.error.message),message.error));}else if(message.result||message.paused){clearTimeout(timer);resolve(message);}});process.once('error',error=>{clearTimeout(timer);reject(error);});process.once('exit',(code)=>{clearTimeout(timer);if(code!==0)reject(Error('unexpected child exit '+code));});});
 const handle={process,exit,result};children.push(handle);return handle;
}
try{
 // Synthetic sessions use encrypted envelopes so backup inspection
 // can resolve the original key versions.
 for(const row of fixture.db.prepare('SELECT id FROM accounts').all()){
  const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',Buffer.alloc(32,19),iv);cipher.setAAD(Buffer.from('eremite-cloud-totp-v1:'+row.id));const encrypted=Buffer.concat([cipher.update('SYNTHETICBACKUPTOTPSECRET'),cipher.final()]);
  fixture.db.prepare('UPDATE accounts SET mfa_cipher=? WHERE id=?').run(JSON.stringify({version:1,key:'v1',nonce:iv.toString('base64url'),data:encrypted.toString('base64url'),tag:cipher.getAuthTag().toString('base64url')}),row.id);
 }
 if(process.platform!=='win32'){const publicRoot=path.join(fixture.temporary,'unsafe-backups');mkdirSync(publicRoot,{mode:0o755});throws(()=>initializeCloudBackupStore(fixture.runtime,publicRoot),'backup_private_permissions_required');}
 initializeCloudBackupStore(fixture.runtime,root);const backups=createCloudBackups(fixture.runtime,{backupRoot:root,artifactRoot});
 throws(()=>initializeCloudBackupStore(fixture.runtime,root),'backup_store_requires_empty_directory');
 const [a,b]=fixture.sessions,project=a.core.transaction(unit=>a.core.projects.create(unit,{name:'Backup synthetic project'}));
 const first=await a.files.upload({idempotencyKey:randomUUID(),fileName:'retained.txt',projectId:project.id,byteSize:9},bytes('version 1'));
 const second=await a.files.replace({idempotencyKey:randomUUID(),contentId:first.contentId,expectedVersionId:first.versionId,fileName:'retained.txt',byteSize:9},bytes('version 2'));
 await b.files.upload({idempotencyKey:randomUUID(),fileName:'same.txt',byteSize:9},bytes('version 1'));
 const trash=a.core.inbox.get({id:first.contentId});a.core.transaction(unit=>a.core.inbox.trash(unit,{id:trash.id,expectedRevision:trash.revision}));
 const original=await backups.snapshot();equal(original.snapshotComplete,true);equal(original.transferComplete,false);equal(original.restoreVerified,false);equal(original.retainedBlobCount,3);
 const snapshot=path.join(root,'snapshots',original.backupId),verified=backups.verify({backupId:original.backupId});
 equal(verified.manifest.workspaces.length,3);equal(verified.manifest.keyVersions,['v1']);equal(verified.manifest.blobs.filter(row=>row.sha256===first.sha256).length,2);equal(verified.manifest.blobs.filter(row=>row.sha256===first.sha256).map(row=>row.relative_path).every((value,index,array)=>array.indexOf(value)===index),true);
 equal(backups.status().activeHold,false);equal(backups.status().snapshots[0].restored_ms,null);equal(backups.status().snapshots[0].transfer_completed_ms,null);
 const preservedTime=verified.manifest.dataAsOfMs;backups.verify({backupId:original.backupId});equal(backups.status().snapshots[0].data_as_of_ms,preservedTime);
 // Paused bounded Blob copying must not retain the business writer lease.
 let heldId;
 await backups.snapshot({onPhase:async event=>{if(event.phase!=='copy-starting')return;heldId=event.backupId;
  equal(fixture.db.prepare('SELECT COUNT(*) AS n FROM cloud_writer_lease').get().n,0);
  const link=a.core.transaction(unit=>a.core.inbox.create(unit,{title:'Write during snapshot',url:'https://example.test/during-backup'}));ok(link.id);
  const uploaded=await a.files.upload({idempotencyKey:randomUUID(),fileName:'while-copy.txt',byteSize:9},bytes('new bytes'));equal(uploaded.versionNumber,1);
  const restored=a.core.inbox.get({id:first.contentId});a.core.transaction(unit=>a.core.inbox.restore(unit,{id:restored.id,expectedRevision:restored.revision}));
  const version=await a.files.restoreVersion({idempotencyKey:randomUUID(),contentId:first.contentId,versionId:first.versionId,expectedVersionId:second.versionId});equal(version.versionNumber,3);
  const item=a.core.inbox.get({id:uploaded.contentId}),trashed=a.core.transaction(unit=>a.core.inbox.trash(unit,{id:item.id,expectedRevision:item.revision}));a.files.permanentDelete({contentId:item.id,expectedRevision:trashed.revision});fixture.clock+=86400001;
  const gc=child('gc');const message=await gc.result;await gc.exit;ok(message.result.held>0);equal(message.result.deletedRegistered,0);equal(message.result.deletedOrphans,0);
  ok(existsSync(path.join(fixture.directory,'files/workspaces',a.context.workspaceId,'blobs',uploaded.sha256)));
 }});ok(heldId);equal(backups.status().activeHold,false);
 // Cancel/error paths settle all readers before release and retain diagnostics.
 const aborted=new AbortController();await rejects(()=>backups.snapshot({signal:aborted.signal,onPhase:event=>{if(event.phase==='copy-progress')aborted.abort();}}),'backup_cancelled');equal(backups.status().activeHold,false);
 await rejects(()=>backups.snapshot({maximumDurationMs:0}),'backup_timeout_invalid');
 const sourceBlob=path.join(fixture.directory,'files/workspaces',a.context.workspaceId,'blobs',first.sha256),saved=readFileSync(sourceBlob);writeFileSync(sourceBlob,'bad bytes');await rejects(()=>backups.snapshot(),'backup_blob_hash_mismatch');equal(backups.status().activeHold,false);writeFileSync(sourceBlob,saved);
 // Exact inventories reject valid-looking extra/missing/swapped files and IDs.
 function clone(){const target=path.join(fixture.temporary,'bad-'+randomUUID());cpSync(snapshot,target,{recursive:true});return target;}
 let bad=clone();writeFileSync(path.join(bad,'extra.txt'),'extra');throws(()=>verifyCloudSnapshot(fixture.runtime,bad),'backup_extra_file');
 bad=clone();unlinkSync(path.join(bad,verified.manifest.blobs[0].relative_path));throws(()=>verifyCloudSnapshot(fixture.runtime,bad),'backup_missing_file');
 bad=clone();appendFileSync(path.join(bad,verified.manifest.blobs[0].relative_path),'x');throws(()=>verifyCloudSnapshot(fixture.runtime,bad),'backup_blob_hash_mismatch');
 function alter(change){const target=clone(),file=path.join(target,'manifest.json'),manifest=JSON.parse(readFileSync(file));change(manifest);writeFileSync(file,JSON.stringify(manifest));const complete=JSON.parse(readFileSync(path.join(target,'complete.json')));complete.manifestSha256=hash(readFileSync(file));writeFileSync(path.join(target,'complete.json'),JSON.stringify(complete));return target;}
 bad=alter(m=>m.blobs.push(m.blobs[0]));throws(()=>verifyCloudSnapshot(fixture.runtime,bad),'backup_blob_inventory_invalid');
 bad=alter(m=>m.blobs[0].relative_path='../../outside');throws(()=>verifyCloudSnapshot(fixture.runtime,bad),'backup_blob_path_invalid');
 bad=alter(m=>m.blobs[0].blob_id=randomUUID());throws(()=>verifyCloudSnapshot(fixture.runtime,bad),'backup_snapshot_manifest_mismatch');
 bad=alter(m=>m.datasetId=randomUUID());throws(()=>verifyCloudSnapshot(fixture.runtime,bad),'backup_identity_mismatch');
 bad=clone();writeFileSync(path.join(bad,'cloud.sqlite'),'incomplete');throws(()=>verifyCloudSnapshot(fixture.runtime,bad),'backup_database_hash_mismatch');
 // Real independent process termination at every C10 publication boundary.
 for(const pause of ['hold-persisted','sqlite-backup-progress','database-finished','copy-starting','copy-progress','verified','published']){
  const work=child('snapshot',pause),message=await work.result;ok(message.paused);equal(backups.status().activeHold,true);
  if(pause==='sqlite-backup-progress'){equal(fixture.db.prepare('SELECT state FROM cloud_backup_operations WHERE hold_active=1').get().state,'snapshotting','the real native backup is interrupted before database completion');ok(message.paused.nativeProgress.remainingPages>0,'native backup still has uncopied pages');console.log(JSON.stringify({event:'real_native_backup_progress_before_kill',...message.paused.nativeProgress}));}
  const live=backups.recover();equal(live.outcomes[0].ownerState,'live');equal(backups.status().activeHold,true);
  const blobBytes=readFileSync(sourceBlob);work.process.kill('SIGKILL');const ended=await work.exit;ok(ended.signal==='SIGKILL'||ended.code!==0);killed.push(pause);
  equal(readFileSync(sourceBlob),blobBytes);const recovered=backups.recover();equal(recovered.outcomes[0].state,pause==='published'?'accepted':'abandoned');equal(backups.status().activeHold,false);equal(fixture.db.prepare('PRAGMA foreign_key_check').all(),[]);
 }
 // Malformed/unknown identities never turn into an elapsed-time release.
 const unknownId=randomUUID();fixture.db.prepare("INSERT INTO cloud_backup_operations(id,dataset_id,owner_json,state,hold_active,reserved_bytes,volume_id,started_at_ms) VALUES(?,?,?,'holding',1,0,?,0)").run(unknownId,fixture.datasetId,JSON.stringify({pid:process.pid,token:randomUUID()}),fixture.runtime.volumeId);
 equal(backups.recover().outcomes[0].state,'blocked');equal(backups.status().activeHold,true);await rejects(()=>backups.snapshot(),'backup_already_active');fixture.db.prepare("UPDATE cloud_backup_operations SET hold_active=0,state='abandoned' WHERE id=?").run(unknownId);
 equal(fixture.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');equal(fixture.db.prepare('PRAGMA foreign_key_check').all(),[]);
 console.log(JSON.stringify({event:'cloud_backups_pass',checks,realSQLite:process.versions.sqlite,realFilesystem:true,independentProcessGC:true,killedPhases:killed,platform:process.platform,linux:process.platform==='linux'?'component suite executed':'NOT VERIFIED',powerLoss:'NOT VERIFIED',restic:'NOT EXECUTED IN P3',restore:'NOT EXECUTED IN P3'}));
}finally{for(const work of children){if(work.process.exitCode===null&&work.process.signalCode===null)work.process.kill('SIGKILL');await work.exit;}fixture.cleanup();}
