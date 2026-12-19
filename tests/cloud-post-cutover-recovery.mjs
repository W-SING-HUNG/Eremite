import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash,randomUUID,randomBytes } from 'node:crypto';
import { mkdirSync,readFileSync,existsSync,lstatSync,realpathSync } from 'node:fs';
import { verifyCloudArtifact } from '../scripts/cloud-start.mjs';

const [target,workspace,user,retired] = process.argv.slice(2);
const temporary=path.dirname(retired??'');
assert.ok(path.isAbsolute(temporary) && path.basename(temporary).startsWith('eremite-cloud-files-safety-'));
assert.equal(path.resolve(process.env.EREMITE_DATA_DIR),retired);
assert.equal(target,path.join(temporary,'restored'));
assert.ok(!lstatSync(target).isSymbolicLink() && realpathSync(target)===target);
const recovery=path.join(temporary,'post-cutover-recovery');
assert.equal(existsSync(recovery),false);
process.env.EREMITE_DATA_DIR=target;

const artifactRoot=path.resolve(import.meta.dirname,'../.next-cloud');
const artifact=verifyCloudArtifact(artifactRoot);
const applicationIdentity=Object.fromEntries(['artifactSha256','sourceSha256','cloudLockSha256','node','openssl','sqlite'].map(key=>[key,artifact[key]]));
const {openCloudRuntime,openCloudSnapshotDatabase}=await import('../cloud/runtime/data.mjs');
const {createIdentity}=await import('../cloud/identity/identity.mjs');
const {createCoreServices}=await import('../cloud/modules/core.mjs');
const {createCloudFiles}=await import('../cloud/modules/files.mjs');
const {initializeCloudBackupStore,createCloudBackups}=await import('../cloud/ops/backup.mjs');
const {restoreCloudSnapshot}=await import('../cloud/ops/restore.mjs');

const credential=Buffer.alloc(32,19);
const keyring={activeKeyId:'v1',keys:{v1:credential}};
const predecessorDigest=()=>createHash('sha256').update(readFileSync(path.join(retired,'cloud.sqlite'))).digest('hex');
const before=predecessorDigest();
const runtime=openCloudRuntime({applicationIdentity});
let checks=0;
const equal=(a,b,label)=>{assert.deepEqual(a,b,label);checks++;};
try{
  const db=runtime.database;
  const membership=db.prepare('SELECT id FROM memberships WHERE user_id=? AND workspace_id=? AND active=1').get(user,workspace);
  assert.ok(membership);
  // The synthetic Cloud backup fixture uses disposable credentials. Give the
  // already released database a new fixture session, never reactivate a token
  // from the retired source or make authentication changes in product code.
  const token=randomBytes(32).toString('base64url'), now=Date.now();
  db.prepare('INSERT INTO identity_sessions(id,user_id,membership_id,token_digest,csrf_salt,key_version,created_at,last_seen,absolute_expires,verified_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(randomUUID(),user,membership.id,createHash('sha256').update(token).digest('hex'),'synthetic-after-cutover','v1',now,now,now+3600000,now);
  const identity=createIdentity(db,keyring), context=identity.resolveSession(token);
  equal(context.workspaceId,workspace);
  const core=createCoreServices(db,context), files=createCloudFiles(runtime,context,{identity});
  const bytes=Buffer.from('Synthetic committed post-cutover data\n');
  const file=await files.upload({idempotencyKey:randomUUID(),fileName:'post-cutover.txt',byteSize:bytes.length},
    (async function*(){yield bytes;})());
  const action=core.transaction(unit=>core.actions.create(unit,{title:'Action committed after cutover',priority:'normal',contentItemIds:[file.contentId]}));
  const tag=core.transaction(unit=>core.tags.create(unit,{name:'Post-cutover evidence'}));
  core.transaction(unit=>core.tags.assign(unit,{type:'action',objectId:action.id,tagId:tag.id}));
  const store=path.join(temporary,'post-cutover-export');
  mkdirSync(store,{mode:0o700});
  initializeCloudBackupStore(runtime,store);
  const backups=createCloudBackups(runtime,{backupRoot:store,artifactRoot});
  const snapshot=await backups.snapshot();
  equal(backups.verify({backupId:snapshot.backupId}).manifestSha256,snapshot.manifestSha256);
  const restore=await restoreCloudSnapshot(runtime,{backupRoot:store,backupId:snapshot.backupId,targetDirectory:recovery,artifactRoot,keyring});
  equal(restore.restoreVerified,true);
  const reopened=openCloudSnapshotDatabase(path.join(recovery,'cloud.sqlite'),{datasetId:runtime.datasetId});
  try{
    equal(reopened.prepare('SELECT workspace_id FROM content_items WHERE id=?').get(file.contentId).workspace_id,workspace);
    equal(reopened.prepare('SELECT current_version_id FROM file_assets WHERE workspace_id=? AND id=?').get(workspace,file.assetId).current_version_id,file.versionId);
    equal(reopened.prepare('SELECT content_item_id FROM action_content_items WHERE workspace_id=? AND action_id=?').get(workspace,action.id).content_item_id,file.contentId);
    equal(reopened.prepare('SELECT tag_id FROM action_tags WHERE workspace_id=? AND action_id=?').get(workspace,action.id).tag_id,tag.id);
    equal(reopened.prepare('SELECT count(*) n FROM identity_sessions WHERE revoked_at IS NULL').get().n,0);
    equal(reopened.prepare('PRAGMA foreign_key_check').all(),[]);
  }finally{reopened.close();}
  equal(readFileSync(path.join(recovery,'files','workspaces',workspace,'blobs',file.sha256)),bytes);
  equal(predecessorDigest(),before,'retired predecessor stays byte identical');
  console.log(JSON.stringify({test:'synthetic-post-cutover-recovery',checks,
    officialExport:true,postCutoverWritesRecovered:true,originalRetiredPrimaryUnchanged:true,
    freshRecoveryRoot:true,production:false}));
}finally{runtime.close();}
