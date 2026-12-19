import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {assertRestoredAccessReady} from '../cloud/identity/restoration.mjs';
import assert from 'node:assert/strict';import {mkdirSync,readFileSync,writeFileSync,existsSync,readdirSync} from 'node:fs';
import path from 'node:path';import {createCipheriv,randomBytes,randomUUID} from 'node:crypto';
import {fileFixture} from './cloud-files-fixture.mjs';import {verifyCloudArtifact} from '../scripts/cloud-start.mjs';
const artifactRoot=path.resolve(import.meta.dirname,'../.next-cloud'),artifact=verifyCloudArtifact(artifactRoot),applicationIdentity=Object.fromEntries(['artifactSha256','sourceSha256','cloudLockSha256','node','openssl','sqlite'].map(key=>[key,artifact[key]]));
const fixture=await fileFixture({applicationIdentity});
const {initializeCloudBackupStore,createCloudBackups,cloudBackupIO:io}=await import('../cloud/ops/backup.mjs');
const {restoreCloudSnapshot}=await import('../cloud/ops/restore.mjs');
const {openCloudSnapshotDatabase,openCloudOperationalConnection,openStoppedPrimaryRuntime,openRestoredAccessTarget}=await import('../cloud/runtime/data.mjs');
let inspector,checks=0,success=false;const equal=(actual,expected,label)=>{assert.deepEqual(actual,expected,label);checks++;};
const rejects=async(work,code)=>{await assert.rejects(work,error=>error.code===code);checks++;};
const keyring={activeKeyId:'v1',keys:{v1:Buffer.alloc(32,19)}};const root=path.join(fixture.temporary,'backups');mkdirSync(root,{mode:0o700});
const stream=text=>(async function*(){yield Buffer.from(text);})();
try{
 for(const row of fixture.db.prepare('SELECT id FROM accounts').all()){const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',Buffer.alloc(32,19),nonce);cipher.setAAD(Buffer.from('eremite-cloud-totp-v1:'+row.id));const data=Buffer.concat([cipher.update('SYNTHETICBACKUPTOTPSECRET'),cipher.final()]);fixture.db.prepare('UPDATE accounts SET mfa_cipher=? WHERE id=?').run(JSON.stringify({version:1,key:'v1',nonce:nonce.toString('base64url'),data:data.toString('base64url'),tag:cipher.getAuthTag().toString('base64url')}),row.id);}
 initializeCloudBackupStore(fixture.runtime,root);const backups=createCloudBackups(fixture.runtime,{backupRoot:root,artifactRoot});
 const [a,b]=fixture.sessions;const project=a.core.transaction(unit=>a.core.projects.create(unit,{name:'Restored private project'}));
 const folder=a.core.transaction(unit=>a.core.folders.create(unit,{projectId:project.id,parentId:null,name:'Root'}));
 const child=a.core.transaction(unit=>a.core.folders.create(unit,{projectId:project.id,parentId:folder.id,name:'Child'}));
 const first=await a.files.upload({idempotencyKey:randomUUID(),fileName:'history.txt',projectId:project.id,folderId:child.id,byteSize:9},stream('version 1'));
 const second=await a.files.replace({idempotencyKey:randomUUID(),contentId:first.contentId,expectedVersionId:first.versionId,fileName:'history.txt',byteSize:9},stream('version 2'));
 const foreign=await b.files.upload({idempotencyKey:randomUUID(),fileName:'separate-space.txt',byteSize:9},stream('version 1'));
 const action=a.core.transaction(unit=>a.core.actions.create(unit,{title:'Restored action',priority:'normal',contentItemIds:[first.contentId]}));
 const tag=a.core.transaction(unit=>a.core.tags.create(unit,{name:'Restored tag'}));
 a.core.transaction(unit=>a.core.tags.assign(unit,{tagId:tag.id,type:'content',objectId:first.contentId}));
 a.core.transaction(unit=>a.core.tags.assign(unit,{tagId:tag.id,type:'action',objectId:action.id}));
 const item=a.core.inbox.get({id:first.contentId});a.core.transaction(unit=>a.core.inbox.trash(unit,{id:item.id,expectedRevision:item.revision}));
 const initial=await backups.snapshot();const oldReader=randomUUID();fixture.db.prepare("INSERT INTO cloud_backup_readers(id,backup_id,owner_json,state,started_at_ms) VALUES(?,?,?,'active',?)").run(oldReader,initial.backupId,JSON.stringify(fixture.runtime.owner),Date.now());
 const newWrite=await a.files.upload({idempotencyKey:randomUUID(),fileName:'new-write.txt',byteSize:13},stream('after backup!'));
 const staleTarget=path.join(fixture.temporary,'restored-stale');
 const stalePoint=await restoreCloudSnapshot(fixture.runtime,{backupRoot:root,backupId:initial.backupId,targetDirectory:staleTarget,artifactRoot,keyring});
 inspector=openCloudOperationalConnection({purpose:'inspect'});
 // Copy a valid journal as an in-flight synthetic request with a still-live
 // source process. The restored replica must abandon it without a PID check.
 const operation=fixture.db.prepare('SELECT * FROM file_operations LIMIT 1').get(),fields=Object.keys(operation),pending={...operation,id:randomUUID(),idempotency_key:randomUUID(),state:'receiving',reserved_bytes:1,received_bytes:0,result_json:null,error_code:null};fixture.db.prepare('INSERT INTO file_operations('+fields.join(',')+') VALUES('+fields.map(()=>'?').join(',')+')').run(...fields.map(name=>pending[name]));
 const point=await backups.snapshot(),snapshot=path.join(root,'snapshots',point.backupId),sourceDatabase=readFileSync(path.join(snapshot,'cloud.sqlite'));
 const target=path.join(fixture.temporary,'restored');const result=await restoreCloudSnapshot(fixture.runtime,{backupRoot:root,backupId:point.backupId,targetDirectory:target,artifactRoot,keyring});
 equal(result.restoreVerified,true);equal(result.restoreInstanceId!==fixture.runtime.instanceId,true);equal(result.retainedBlobCount,4);equal(result.restoreDurationMs>=0,true);equal(result.rpoAtExerciseMs>=0,true);
 equal(readFileSync(path.join(snapshot,'cloud.sqlite')),sourceDatabase,'original finished database is byte-identical');equal(backups.verify({backupId:point.backupId}).manifestSha256,point.manifestSha256);
 equal(fixture.db.prepare('SELECT state FROM file_operations WHERE workspace_id=? AND id=?').get(pending.workspace_id,pending.id).state,'receiving','source live task is unchanged');equal(fixture.db.prepare('SELECT state FROM cloud_backup_readers WHERE id=?').get(oldReader).state,'active','source reader is unchanged');
 const db=openCloudSnapshotDatabase(path.join(target,'cloud.sqlite'),{datasetId:fixture.datasetId});try{
  equal(db.prepare('SELECT COUNT(*) AS n FROM identity_sessions WHERE revoked_at IS NULL').get().n,0);equal(db.prepare('SELECT COUNT(*) AS n FROM cloud_backup_operations WHERE hold_active=1').get().n,0);equal(db.prepare("SELECT COUNT(*) AS n FROM cloud_backup_readers WHERE state IN ('active','uncertain')").get().n,0);equal(db.prepare("SELECT COUNT(*) AS n FROM cloud_operational_connections WHERE state='active'").get().n,0);
  equal({...db.prepare('SELECT state,reserved_bytes,error_code FROM file_operations WHERE workspace_id=? AND id=?').get(pending.workspace_id,pending.id)},{state:'reconciled',reserved_bytes:0,error_code:'file_restored_abandoned'});
  equal(db.prepare('SELECT id FROM projects WHERE workspace_id=?').all(a.context.workspaceId).map(row=>row.id),[project.id]);equal(db.prepare('SELECT parent_id FROM folders WHERE workspace_id=? AND id=?').get(a.context.workspaceId,child.id).parent_id,folder.id);
  equal(db.prepare('SELECT content_item_id FROM action_content_items WHERE workspace_id=? AND action_id=?').all(a.context.workspaceId,action.id).map(row=>row.content_item_id),[first.contentId]);equal(db.prepare('SELECT COUNT(*) AS n FROM content_item_tags').get().n,1);equal(db.prepare('SELECT COUNT(*) AS n FROM action_tags').get().n,1);
  equal(db.prepare('SELECT current_version_id FROM file_assets WHERE workspace_id=? AND id=?').get(a.context.workspaceId,first.assetId).current_version_id,second.versionId);equal(db.prepare('SELECT COUNT(*) AS n FROM file_versions').get().n,4);equal(db.prepare('PRAGMA foreign_key_check').all(),[]);equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
 }finally{db.close();}
 equal(readFileSync(path.join(target,'files/workspaces',a.context.workspaceId,'blobs',first.sha256)).toString(),'version 1');equal(readFileSync(path.join(target,'files/workspaces',b.context.workspaceId,'blobs',foreign.sha256)).toString(),'version 1');
 equal({...fixture.db.prepare('SELECT trusted,restore_instance_id FROM cloud_backup_catalog WHERE id=?').get(point.backupId)},{trusted:1,restore_instance_id:result.restoreInstanceId});
 await rejects(()=>restoreCloudSnapshot(fixture.runtime,{backupRoot:root,backupId:point.backupId,targetDirectory:target,artifactRoot,keyring}),'backup_restore_target_exists');
 const badKeys=path.join(fixture.temporary,'wrong-key-target');await rejects(()=>restoreCloudSnapshot(fixture.runtime,{backupRoot:root,backupId:point.backupId,targetDirectory:badKeys,artifactRoot,keyring:{activeKeyId:'v1',keys:{v1:Buffer.alloc(32,20)}}}),'identity_mfa_unavailable');equal(existsSync(badKeys),false);
 const failed=path.join(fixture.temporary,'cancelled-target'),cancel=new AbortController();await rejects(()=>restoreCloudSnapshot(fixture.runtime,{backupRoot:root,backupId:point.backupId,targetDirectory:failed,artifactRoot,keyring,signal:cancel.signal,onPhase:event=>{if(event.phase==='bytes-copied')cancel.abort();}}),'backup_restore_cancelled');equal(existsSync(failed),false);
 const raced=path.join(fixture.temporary,'raced-target');await rejects(()=>restoreCloudSnapshot(fixture.runtime,{backupRoot:root,backupId:point.backupId,targetDirectory:raced,artifactRoot,keyring,onPhase:event=>{if(event.phase==='before-publication'){mkdirSync(raced,{mode:0o700});writeFileSync(path.join(raced,'foreign.txt'),'preserve');}}}),'backup_restore_target_exists');equal(readFileSync(path.join(raced,'foreign.txt'),'utf8'),'preserve');
 assert.throws(()=>openCloudSnapshotDatabase(path.join(snapshot,'cloud.sqlite'),{datasetId:fixture.datasetId,readOnly:false}),error=>error.code==='cloud_snapshot_read_only_required');checks++;
 equal(fixture.db.prepare("SELECT COUNT(*) AS n FROM cloud_backup_readers WHERE state IN ('active','uncertain') AND id<>?").get(oldReader).n,0,'all settled restore readers released');equal(readFileSync(path.join(snapshot,'cloud.sqlite')),sourceDatabase);
 // Exercise the actual stopped-Host cutover command after all existing source
 // preservation assertions. No account/session fixture bypass releases the replica.
 const keysFile=path.join(fixture.temporary,'release-keys.json'),inputFile=path.join(fixture.temporary,'release-input.json');
 writeFileSync(keysFile,JSON.stringify({activeKeyId:'v1',keys:{v1:Buffer.alloc(32,19).toString('hex')}}),{mode:0o600,flag:'wx'});
 writeFileSync(inputFile,JSON.stringify({targetDirectory:target,restoreId:result.restoreInstanceId,reason:'Synthetic controlled restoration release',retirePrimaryAcknowledged:true,backupRoot:root,backupId:point.backupId,expectedProofSha256:result.proofSha256}),{mode:0o600,flag:'wx'});
 const blocked=openCloudSnapshotDatabase(path.join(target,'cloud.sqlite'),{datasetId:fixture.datasetId});try{assert.throws(()=>assertRestoredAccessReady(blocked,keyring));checks++;}finally{blocked.close();}
 const releaseCommand=()=>spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/cloud-restore-access.mjs',import.meta.url)),'release','--input',inputFile],{env:{...process.env,EREMITE_CLOUD_KEYS_FILE:keysFile},encoding:'utf8',windowsHide:true});
 const deniedRelease=(result,code)=>{equal(result.status,1);equal(JSON.parse(result.stderr.trim()).code,code);};
 const sealedBytes=readFileSync(path.join(target,'cloud.sqlite'));
 // The actual command must refuse a still-running original Host. No lease file
 // is removed by the test, and no access certificate may be published.
 deniedRelease(releaseCommand(),'cloud_root_busy');
 equal(fixture.db.prepare('SELECT COUNT(*) n FROM identity_primary_retirements').get().n,0);
 equal(readFileSync(path.join(target,'cloud.sqlite')),sealedBytes,'live-primary rejection preserves the sealed replica');
 await inspector?.closeWhenIdle();inspector=null;fixture.close();
 const proofFile=path.join(root,'restore-proofs',result.restoreInstanceId+'.json'),proof=JSON.parse(readFileSync(proofFile,'utf8'));
 // Hold the target through the real runtime API. Both roots' existing lease
 // mechanisms must remain authoritative; the cutover cannot ignore this owner.
 const targetOwner=openRestoredAccessTarget({targetDirectory:target,expectedDatabaseSha256:proof.restoredDatabaseSha256});
 try{
  assert.throws(()=>openRestoredAccessTarget({targetDirectory:target,expectedDatabaseSha256:proof.restoredDatabaseSha256}),error=>error.code==='cloud_root_busy');checks++;
  deniedRelease(releaseCommand(),'backup_restored_target_changed');
  equal(targetOwner.database.prepare('SELECT COUNT(*) n FROM identity_restore_releases').get().n,0);
 }finally{targetOwner.close();}
 equal(readFileSync(path.join(target,'cloud.sqlite')),sealedBytes,'lease-only rejected attempts preserve the sealed replica');
 const validInput=readFileSync(inputFile,'utf8');
 writeFileSync(inputFile,JSON.stringify({...JSON.parse(validInput),expectedProofSha256:'0'.repeat(64)}));
 deniedRelease(releaseCommand(),'backup_restore_proof_mismatch');
 writeFileSync(inputFile,validInput);
 writeFileSync(inputFile,JSON.stringify({...JSON.parse(validInput),targetDirectory:staleTarget,restoreId:stalePoint.restoreInstanceId,
  backupId:initial.backupId,expectedProofSha256:stalePoint.proofSha256}));
 deniedRelease(releaseCommand(),'backup_restore_stale_business');
 writeFileSync(inputFile,validInput);
 const unretired=openStoppedPrimaryRuntime();try{equal(unretired.database.prepare('SELECT COUNT(*) n FROM identity_primary_retirements').get().n,0);}finally{unretired.close();}
 const release=releaseCommand();
 assert.equal(release.status,0,release.stdout+release.stderr);checks++;
 equal(readFileSync(path.join(target,'files/workspaces',a.context.workspaceId,'blobs',newWrite.sha256)).toString(),'after backup!');
 const released=openCloudSnapshotDatabase(path.join(target,'cloud.sqlite'),{datasetId:fixture.datasetId});try{assertRestoredAccessReady(released,keyring);checks++;equal(released.prepare('SELECT COUNT(*) n FROM identity_sessions WHERE revoked_at IS NULL').get().n,0);}finally{released.close();}
 const retired=openStoppedPrimaryRuntime();try{assert.throws(()=>assertRestoredAccessReady(retired.database,keyring),error=>error.code==='identity_primary_retired');checks++;}finally{retired.close();}
 const recovery=spawnSync(process.execPath,[fileURLToPath(new URL('./cloud-post-cutover-recovery.mjs',import.meta.url)),target,a.context.workspaceId,a.context.userId,fixture.directory],
  {env:{...process.env},cwd:process.cwd(),encoding:'utf8',timeout:120000,windowsHide:true});
 assert.equal(recovery.status,0,recovery.stdout+recovery.stderr);checks++;
 console.log(recovery.stdout.trim());
 console.log(JSON.stringify({event:'cloud_restore_pass',checks,realSQLite:true,realFilesystem:true,oldLiveOwnerAbandonedOnlyInReplica:true,originalSnapshotUnchanged:true,businessRelationships:true,rpoAtExerciseMs:result.rpoAtExerciseMs,restoreDurationMs:result.restoreDurationMs,independentFailureDomain:'NOT VERIFIED',browser:'separate real Host integration gate'}));success=true;
}finally{await inspector?.closeWhenIdle();if(success)fixture.cleanup();else{fixture.close();console.log(JSON.stringify({event:'cloud_restore_fixture_retained',directory:fixture.directory}));}}
