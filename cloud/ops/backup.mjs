import {constants,closeSync,existsSync,fsyncSync,lstatSync,mkdirSync,openSync,readFileSync,readdirSync,readSync,realpathSync,renameSync,statSync,statfsSync,writeFileSync} from 'node:fs';
import {open} from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {snapshotCloudDatabase,openCloudSnapshotDatabase} from '../runtime/data.mjs';
import {createCloudFileSnapshotReader} from '../modules/files.mjs';
import {assertStorageUuid,assertStorageSha} from '../runtime/file-storage.mjs';
import {validateCloudConfiguration} from '../../src/platform/runtime/target.mjs';
import {verifyCloudArtifact} from '../../scripts/cloud-start.mjs';

const STORE='.eremite-cloud-backups.json',FORMAT='eremite-cloud-backup-v1';
const fail=(code,status=503)=>{throw Object.assign(new Error(code),{code,status});};
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const same=(a,b)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
const inside=(root,target)=>{const relative=path.relative(root,target);return relative===''||(!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative));};
const fingerprint=stat=>[stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs,stat.nlink].join(':');
function directory(filename){const absolute=path.resolve(filename);for(let current=absolute;;current=path.dirname(current)){const stat=lstatSync(current);if(!stat.isDirectory()||stat.isSymbolicLink())fail('backup_unsafe_directory');if(path.dirname(current)===current)break;}if(!same(realpathSync(absolute),absolute))fail('backup_unsafe_directory');return absolute;}
function regular(filename){directory(path.dirname(filename));const stat=lstatSync(filename);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1)fail('backup_unsafe_file');return stat;}
function externalDirectory(filename,runtime){if(typeof filename!=='string'||!path.isAbsolute(filename)||filename.split(/[\\/]/u).some(p=>p==='.'||p==='..')||filename.includes('\0'))fail('backup_path_invalid');const absolute=directory(filename);const config=validateCloudConfiguration();for(const protectedRoot of [...config.protectedLocalRoots,runtime.dataDirectory])if(inside(protectedRoot,absolute)||inside(absolute,protectedRoot))fail('backup_root_overlap');return absolute;}
function syncDirectory(filename){let fd;try{fd=openSync(filename,'r');fsyncSync(fd);return true;}catch(error){if(process.platform==='win32'&&['EPERM','EISDIR','EACCES','EINVAL'].includes(error.code))return false;throw error;}finally{if(fd!==undefined)closeSync(fd);}}
function writeJson(filename,value){const fd=openSync(filename,'wx',0o600);try{writeFileSync(fd,JSON.stringify(value,null,2)+'\n');fsyncSync(fd);}finally{closeSync(fd);}}
function readJson(filename,limit=64*1024*1024){if(regular(filename).size>limit)fail('backup_metadata_too_large');try{return JSON.parse(readFileSync(filename,'utf8'));}catch(error){if(error.code?.startsWith('backup_'))throw error;fail('backup_metadata_invalid');}}
function hashFile(filename){const before=regular(filename),fd=openSync(filename,constants.O_RDONLY|(constants.O_NOFOLLOW??0)),hash=createHash('sha256'),buffer=Buffer.allocUnsafe(1024*1024);let size=0;try{for(;;){const bytes=readSync(fd,buffer,0,buffer.length,null);if(!bytes)break;hash.update(buffer.subarray(0,bytes));size+=bytes;}}finally{closeSync(fd);}if(fingerprint(before)!==fingerprint(regular(filename)))fail('backup_source_changed');return{sha256:hash.digest('hex'),byteSize:size};}
function transaction(db,callback){if(db.prepare('PRAGMA foreign_keys').get().foreign_keys!==1||db.isTransaction)fail('backup_connection_invalid');db.exec('BEGIN IMMEDIATE');try{const result=callback();db.exec('COMMIT');return result;}catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}}
function canonicalBlob(row){
  assertStorageUuid(row.workspace_id);assertStorageUuid(row.blob_id);assertStorageSha(row.sha256);
  if(row.storage_key!==row.sha256||!Number.isSafeInteger(row.byte_size)||row.byte_size<0||row.byte_size>536870912)fail('backup_blob_identity_invalid');
  const relative='files/workspaces/'+row.workspace_id+'/blobs/'+row.sha256;if(row.relative_path!==relative)fail('backup_blob_path_invalid');
  return{workspace_id:row.workspace_id,blob_id:row.blob_id,storage_key:row.storage_key,sha256:row.sha256,byte_size:row.byte_size,relative_path:relative};
}
const rowKey=row=>row.workspace_id+':'+row.blob_id+':'+row.storage_key;
function sortedBlobs(rows){if(!Array.isArray(rows)||rows.length>100000)fail('backup_blob_inventory_invalid');const result=rows.map(canonicalBlob).sort((a,b)=>rowKey(a).localeCompare(rowKey(b)));if(new Set(result.map(rowKey)).size!==result.length||new Set(result.map(row=>row.relative_path)).size!==result.length)fail('backup_blob_inventory_invalid');return result;}
function child(root,relative){const target=path.join(root,...relative.split('/'));if(!inside(root,target))fail('backup_blob_path_invalid');return target;}
function createParents(root,target){const relative=path.relative(root,path.dirname(target));let current=root;for(const part of relative.split(path.sep).filter(Boolean)){current=path.join(current,part);if(!existsSync(current)){mkdirSync(current,{mode:0o700});syncDirectory(current);syncDirectory(path.dirname(current));}directory(current);}}
// Bound background snapshot dirty data instead of letting a 512-MiB Blob's
// final fsync stall unrelated durable session writes on the same volume.
// Restore/import keep their existing copy path; EOF sync and full verification
// remain mandatory for every caller.
const SNAPSHOT_SYNC_BYTES=8*1024*1024;
async function copyBlob(source,target,expected,{signal,checkpoint,backgroundSnapshot=false}={}){
  const before=regular(source);if(before.size!==expected.byte_size)fail('backup_blob_size_mismatch');
  let input,output,failure;let size=0,syncedBytes=0;const hash=createHash('sha256'),buffer=Buffer.allocUnsafe(1024*1024);
  try{input=await open(source,constants.O_RDONLY|(constants.O_NOFOLLOW??0));output=await open(target,'wx',0o600);for(;;){if(signal?.aborted)fail('backup_cancelled');const read=await input.read(buffer,0,buffer.length,null);if(!read.bytesRead)break;const bytes=buffer.subarray(0,read.bytesRead);hash.update(bytes);size+=bytes.length;if(size>expected.byte_size)fail('backup_blob_size_mismatch');let offset=0;while(offset<bytes.length){const written=await output.write(bytes,offset,bytes.length-offset,null);if(!written.bytesWritten)fail('backup_write_failed');offset+=written.bytesWritten;}if(checkpoint)await checkpoint(size);if(backgroundSnapshot&&size<expected.byte_size&&size-syncedBytes>=SNAPSHOT_SYNC_BYTES){if(signal?.aborted)fail('backup_cancelled');await output.sync();syncedBytes=size;}}if(size!==expected.byte_size||hash.digest('hex')!==expected.sha256)fail('backup_blob_hash_mismatch');await output.sync();}
  catch(error){failure=error;throw error;}
  finally{const closed=await Promise.allSettled([input,output].filter(Boolean).map(handle=>handle.close()));if(!failure&&closed.some(result=>result.status==='rejected'))fail('backup_handle_close_failed');}
  if(fingerprint(before)!==fingerprint(regular(source)))fail('backup_source_changed');syncDirectory(path.dirname(target));
}
function schema(db){return db.prepare('SELECT version,checksum FROM cloud_schema_migrations ORDER BY version').all().map(row=>({version:row.version,checksum:row.checksum}));}
function workspaces(db){return db.prepare('SELECT id FROM workspaces ORDER BY id').all().map(row=>assertStorageUuid(row.id));}
function keyVersions(db){return db.prepare("SELECT DISTINCT json_extract(mfa_cipher,'$.key') AS version FROM accounts WHERE mfa_cipher IS NOT NULL UNION SELECT DISTINCT json_extract(mfa_cipher,'$.key') FROM identity_enrollments WHERE mfa_cipher IS NOT NULL UNION SELECT DISTINCT key_version FROM identity_sessions ORDER BY version").all().map(row=>row.version).filter(Boolean);}
function requiredTree(manifest){const files=new Set(['manifest.json','complete.json','cloud.sqlite']),dirs=new Set();for(const row of manifest.blobs){files.add(row.relative_path);const parts=row.relative_path.split('/');for(let i=1;i<parts.length;i++)dirs.add(parts.slice(0,i).join('/'));}return{files,dirs};}
function assertExactTree(root,manifest){const expected=requiredTree(manifest),seen=[];function walk(current,prefix=''){for(const entry of readdirSync(current)){const relative=prefix?prefix+'/'+entry:entry,filename=path.join(current,entry),stat=lstatSync(filename);if(stat.isSymbolicLink())fail('backup_unsafe_file');if(stat.isDirectory()){if(!expected.dirs.has(relative))fail('backup_extra_directory');directory(filename);walk(filename,relative);}else{regular(filename);if(!expected.files.has(relative))fail('backup_extra_file');seen.push(relative);}}}walk(root);if(JSON.stringify(seen.sort())!==JSON.stringify([...expected.files].sort()))fail('backup_missing_file');}

export function initializeCloudBackupStore(runtime,root){
  const absolute=externalDirectory(root,runtime);if(readdirSync(absolute).length)fail('backup_store_requires_empty_directory');
  if(process.platform!=='win32'&&(lstatSync(absolute).mode&0o077)!==0)fail('backup_private_permissions_required');
  writeJson(path.join(absolute,STORE),{formatVersion:1,kind:'eremite-cloud-backup-store',datasetId:runtime.datasetId,storeId:randomUUID()});
  for(const name of ['staging','snapshots']){mkdirSync(path.join(absolute,name),{mode:0o700});syncDirectory(path.join(absolute,name));}syncDirectory(absolute);return{initialized:true};
}
function storeRoot(runtime,root){const absolute=externalDirectory(root,runtime),marker=readJson(path.join(absolute,STORE),65536);if(marker.formatVersion!==1||marker.kind!=='eremite-cloud-backup-store'||marker.datasetId!==runtime.datasetId)fail('backup_store_identity_mismatch');assertStorageUuid(marker.storeId);for(const name of ['staging','snapshots'])directory(path.join(absolute,name));return absolute;}

/** Full verification reads the retained set only from the finished SQLite copy. */
export function verifyCloudSnapshot(runtime,snapshotDirectory,{expectedId}={}){
  const root=externalDirectory(snapshotDirectory,runtime),manifestFile=path.join(root,'manifest.json'),manifest=readJson(manifestFile),complete=readJson(path.join(root,'complete.json'),65536);
  if(manifest.format!==FORMAT||manifest.formatVersion!==1||complete.formatVersion!==1||manifest.datasetId!==runtime.datasetId||manifest.schemaLineage!=='eremite-cloud-v1'||manifest.backupId!==complete.backupId||complete.datasetId!==manifest.datasetId||complete.manifestSha256!==hashFile(manifestFile).sha256)fail('backup_identity_mismatch');
  assertStorageUuid(manifest.backupId);if(expectedId&&manifest.backupId!==expectedId)fail('backup_identity_mismatch');
  const app=manifest.application;
  if(!app||['artifactSha256','sourceSha256','cloudLockSha256'].some(key=>!/^([0-9a-f]{64})$/u.test(app[key]??''))||['node','openssl','sqlite'].some(key=>typeof app[key]!=='string'||!/^\d+\.\d+\.\d+/u.test(app[key])))fail('backup_application_identity_invalid');
  if(!Array.isArray(manifest.workspaces)||!manifest.workspaces.length||new Set(manifest.workspaces).size!==manifest.workspaces.length||!Array.isArray(manifest.keyVersions)||new Set(manifest.keyVersions).size!==manifest.keyVersions.length||manifest.keyVersions.some(key=>typeof key!=='string'||!/^[-_a-zA-Z0-9]{1,40}$/u.test(key)))fail('backup_identity_mismatch');
  if(manifest.restoreCompatibility?.schemaLineage!=='eremite-cloud-v1'||JSON.stringify(manifest.restoreCompatibility.schema)!==JSON.stringify(manifest.schema))fail('backup_restore_compatibility_invalid');
  if(!Number.isSafeInteger(manifest.dataAsOfMs)||!Number.isSafeInteger(manifest.completedAtMs)||manifest.dataAsOfMs>manifest.completedAtMs)fail('backup_time_invalid');
  const declared=sortedBlobs(manifest.blobs);assertExactTree(root,{...manifest,blobs:declared});
  const databaseFile=path.join(root,'cloud.sqlite'),databaseHash=hashFile(databaseFile);if(databaseHash.sha256!==manifest.databaseSha256)fail('backup_database_hash_mismatch');
  const db=openCloudSnapshotDatabase(databaseFile,{datasetId:runtime.datasetId});
  try{
    const retained=sortedBlobs(createCloudFileSnapshotReader(db,{datasetId:runtime.datasetId}).retainedBlobs());
    if(JSON.stringify(retained)!==JSON.stringify(declared)||JSON.stringify(workspaces(db))!==JSON.stringify(manifest.workspaces)||JSON.stringify(schema(db))!==JSON.stringify(manifest.schema)||JSON.stringify(keyVersions(db))!==JSON.stringify(manifest.keyVersions))fail('backup_snapshot_manifest_mismatch');
  }finally{db.close();}
  for(const row of declared){const actual=hashFile(child(root,row.relative_path));if(actual.sha256!==row.sha256||actual.byteSize!==row.byte_size)fail('backup_blob_hash_mismatch');}
  return Object.freeze({manifest,manifestSha256:hashFile(manifestFile).sha256,databaseSha256:databaseHash.sha256,verifiedAtMs:Date.now(),retainedBlobCount:declared.length,totalBlobBytes:declared.reduce((sum,row)=>sum+row.byte_size,0)});
}

/** Local snapshot construction is part of the P3 deletion/backup boundary.
 * Transfer/restic/retention/restore are separate P4 operations, never implied. */
export function createCloudBackups(runtime,{backupRoot,artifactRoot}={}){
  const root=storeRoot(runtime,backupRoot),db=runtime.database,volumeId=String(statSync(root).dev);
  const moduleRoot=path.resolve(fileURLToPath(new URL('../../',import.meta.url)));
  const releaseRoot=artifactRoot??(existsSync(path.join(moduleRoot,'build-info.json'))?moduleRoot:path.join(moduleRoot,'.next-cloud'));
  function application(){const identity=verifyCloudArtifact(releaseRoot);if(runtime.owner.role==='application'&&!runtime.applicationIdentity)fail('backup_application_unbound');if(runtime.applicationIdentity&&['artifactSha256','sourceSha256','cloudLockSha256','node','openssl','sqlite'].some(key=>identity[key]!==runtime.applicationIdentity[key]))fail('backup_application_identity_mismatch');if(!identity.files['cloud/migrations/0004_files.sql'])fail('backup_file_artifact_required');const ledger=schema(db);const declared=Object.keys(identity.files).filter(name=>/^cloud\/migrations\/[0-9]{4}_[a-z0-9_]+\.sql$/u.test(name)).sort();if(ledger.length!==declared.length||ledger.some((row,index)=>'cloud/migrations/'+row.version!==declared[index]||row.checksum!==identity.files[declared[index]]))fail('backup_artifact_schema_mismatch');return{artifactSha256:identity.artifactSha256,sourceSha256:identity.sourceSha256,cloudLockSha256:identity.cloudLockSha256,node:identity.node,openssl:identity.openssl,sqlite:identity.sqlite};}
  function fileReservations(){return volumeId===runtime.volumeId?db.prepare("SELECT COALESCE(SUM(reserved_bytes),0) AS bytes FROM file_operations WHERE state IN ('receiving','staged','publishing')").get().bytes:0;}
  function capacity(bytes){const disk=statfsSync(root),available=disk.bavail*disk.bsize,total=disk.blocks*disk.bsize,headroom=Math.max(1073741824,Math.ceil(total*0.1));let other=runtime.additionalReservedBytes();if(volumeId!==runtime.volumeId)other=db.prepare('SELECT COALESCE(SUM(reserved_bytes),0) AS bytes FROM cloud_backup_operations WHERE hold_active=1 AND volume_id=?').get(volumeId).bytes;if(!Number.isSafeInteger(available)||!Number.isSafeInteger(bytes)||available-other-fileReservations()-bytes<headroom)fail('backup_disk_space_low',507);}
  function catalog(verification,filename){const m=verification.manifest;db.prepare('INSERT INTO cloud_backup_catalog(id,dataset_id,snapshot_path,manifest_sha256,database_sha256,data_as_of_ms,snapshot_completed_ms) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING').run(m.backupId,runtime.datasetId,filename,verification.manifestSha256,verification.databaseSha256,m.dataAsOfMs,m.completedAtMs);const row=db.prepare('SELECT * FROM cloud_backup_catalog WHERE id=?').get(m.backupId);if(row.manifest_sha256!==verification.manifestSha256||row.database_sha256!==verification.databaseSha256||row.dataset_id!==runtime.datasetId)fail('backup_catalog_identity_mismatch');}
  async function snapshot({signal,onPhase,maximumDurationMs=1800000}={}){
    if(!Number.isSafeInteger(maximumDurationMs)||maximumDurationMs<1||maximumDurationMs>1800000)fail('backup_timeout_invalid');
    const app=application(),id=randomUUID(),part=path.join(root,'staging',id),completed=path.join(root,'snapshots',id),started=Date.now();
    const check=()=>{if(signal?.aborted)fail('backup_cancelled');if(Date.now()-started>maximumDurationMs)fail('backup_timeout');};
    const phase=async(name,extra={})=>{check();if(onPhase)await onPhase({phase:name,backupId:id,...extra});check();};
    await runtime.withWriterLeaseYielding(()=>transaction(db,()=>{
      if(db.prepare('SELECT 1 FROM cloud_backup_operations WHERE hold_active=1').get())fail('backup_already_active',409);
      const dbSize=db.prepare('PRAGMA page_count').get().page_count*db.prepare('PRAGMA page_size').get().page_size;
      const fileEstimate=db.prepare('SELECT COALESCE(SUM(byte_size),0) AS bytes FROM file_blobs').get().bytes;
      const initialReservation=dbSize+fileEstimate+1073741824;capacity(initialReservation);
      db.prepare("INSERT INTO cloud_backup_operations(id,dataset_id,owner_json,state,hold_active,reserved_bytes,volume_id,snapshot_path,started_at_ms,data_as_of_ms) VALUES(?,?,?,'holding',1,?,?,?,?,?)").run(id,runtime.datasetId,JSON.stringify(runtime.owner),initialReservation,volumeId,part,started,started);
    }));
    let published=false;
    try{
      mkdirSync(part,{mode:0o700});await phase('hold-persisted');
      await runtime.withWriterLeaseYielding(()=>transaction(db,()=>db.prepare("UPDATE cloud_backup_operations SET state='snapshotting' WHERE id=? AND hold_active=1").run(id)));
      await snapshotCloudDatabase(runtime,path.join(part,'cloud.sqlite'),{rate:100,progress:()=>check()});
      await phase('database-finished');
      const copy=openCloudSnapshotDatabase(path.join(part,'cloud.sqlite'),{datasetId:runtime.datasetId});let retained,workspaceIds,ledger,keyIds;
      try{retained=sortedBlobs(createCloudFileSnapshotReader(copy,{datasetId:runtime.datasetId}).retainedBlobs());workspaceIds=workspaces(copy);ledger=schema(copy);keyIds=keyVersions(copy);}finally{copy.close();}
      if(!workspaceIds.length)fail('backup_empty_dataset');
      const exactBytes=retained.reduce((sum,row)=>sum+row.byte_size,0)+regular(path.join(part,'cloud.sqlite')).size;
      await runtime.withWriterLeaseYielding(()=>transaction(db,()=>{const own=db.prepare('SELECT reserved_bytes FROM cloud_backup_operations WHERE id=? AND hold_active=1').get(id);if(!own)fail('backup_hold_changed');const disk=statfsSync(root),headroom=Math.max(1073741824,Math.ceil(disk.blocks*disk.bsize*0.1));if(disk.bavail*disk.bsize-fileReservations()-exactBytes<headroom)fail('backup_disk_space_low',507);db.prepare("UPDATE cloud_backup_operations SET state='copying',reserved_bytes=? WHERE id=?").run(exactBytes,id);}));
      await phase('copy-starting',{retainedBlobCount:retained.length});
      for(const row of retained){check();const target=child(part,row.relative_path);createParents(part,target);await copyBlob(child(runtime.dataDirectory,row.relative_path),target,row,{signal,backgroundSnapshot:true,checkpoint:async bytes=>{await phase('copy-progress',{workspaceId:row.workspace_id,blobId:row.blob_id,bytes});}});}
      await runtime.withWriterLeaseYielding(()=>transaction(db,()=>db.prepare("UPDATE cloud_backup_operations SET state='verifying' WHERE id=? AND hold_active=1").run(id)));
      const manifest={format:FORMAT,formatVersion:1,backupId:id,datasetId:runtime.datasetId,application:app,applicationWriter:runtime.applicationIdentity?{state:'bound',artifactSha256:runtime.applicationIdentity.artifactSha256}:{state:'absent'},schemaLineage:'eremite-cloud-v1',schema:ledger,workspaces:workspaceIds,keyVersions:keyIds,dataAsOfMs:started,completedAtMs:Date.now(),databaseSha256:hashFile(path.join(part,'cloud.sqlite')).sha256,blobs:retained,restoreCompatibility:{schemaLineage:'eremite-cloud-v1',schema:ledger}};
      writeJson(path.join(part,'manifest.json'),manifest);writeJson(path.join(part,'complete.json'),{formatVersion:1,backupId:id,datasetId:runtime.datasetId,manifestSha256:hashFile(path.join(part,'manifest.json')).sha256});syncDirectory(part);
      const verified=verifyCloudSnapshot(runtime,part,{expectedId:id});await phase('verified');renameSync(part,completed);syncDirectory(path.join(root,'snapshots'));syncDirectory(path.join(root,'staging'));published=true;
      await phase('published');
      await runtime.withWriterLeaseYielding(()=>transaction(db,()=>{const op=db.prepare('SELECT owner_json,hold_active FROM cloud_backup_operations WHERE id=?').get(id);if(!op?.hold_active||JSON.parse(op.owner_json).token!==runtime.owner.token)fail('backup_hold_changed');catalog(verified,completed);db.prepare("UPDATE cloud_backup_operations SET state='complete',hold_active=0,reserved_bytes=0,snapshot_path=?,completed_at_ms=?,manifest_sha256=?,database_sha256=? WHERE id=?").run(completed,Date.now(),verified.manifestSha256,verified.databaseSha256,id);}));
      return{backupId:id,snapshotComplete:true,transferComplete:false,integrityVerified:true,restoreVerified:false,dataAsOfMs:started,completedAtMs:Date.now(),manifestSha256:verified.manifestSha256,databaseSha256:verified.databaseSha256,retainedBlobCount:retained.length,totalBlobBytes:verified.totalBlobBytes};
    }catch(error){
      // Every awaited reader and file handle has settled before this release.
      // A published-but-unsettled snapshot remains held for explicit recovery.
      if(!published)await runtime.withWriterLeaseYielding(()=>transaction(db,()=>{db.prepare("UPDATE cloud_backup_operations SET state='failed',hold_active=0,reserved_bytes=0,completed_at_ms=?,error_code=? WHERE id=? AND owner_json=?").run(Date.now(),/^[a-z0-9_]+$/u.test(error.code??'')?error.code:'backup_failed',id,JSON.stringify(runtime.owner));}));
      throw error;
    }
  }
  function recover(){
    const active=db.prepare('SELECT * FROM cloud_backup_operations WHERE hold_active=1').all(),outcomes=[];
    for(const op of active){
      if(op.dataset_id!==runtime.datasetId)fail('backup_hold_identity_unknown');const owner=readOwner(op.owner_json),state=runtime.ownerState(owner);
      if(state!=='dead'){outcomes.push({backupId:op.id,state:'blocked',ownerState:state});continue;}
      assertStorageUuid(op.id);const part=path.join(root,'staging',op.id),completed=path.join(root,'snapshots',op.id);if(op.snapshot_path!==part&&op.snapshot_path!==completed)fail('backup_operation_path_unknown');
      let verified=null;if(existsSync(path.join(completed,'complete.json')))verified=verifyCloudSnapshot(runtime,completed,{expectedId:op.id});
      runtime.withWriterLease(()=>transaction(db,()=>{const current=db.prepare('SELECT * FROM cloud_backup_operations WHERE id=? AND hold_active=1').get(op.id);if(!current||current.owner_json!==op.owner_json||runtime.ownerState(owner)!=='dead')fail('backup_owner_changed');if(verified)catalog(verified,completed);db.prepare('UPDATE cloud_backup_operations SET state=?,hold_active=0,reserved_bytes=0,completed_at_ms=?,error_code=? WHERE id=?').run(verified?'complete':'abandoned',Date.now(),verified?null:'backup_owner_proven_dead',op.id);}));
      outcomes.push({backupId:op.id,state:verified?'accepted':'abandoned',evidencePreserved:true});
    }return{outcomes};
  }
  function status(){const rows=db.prepare('SELECT id,data_as_of_ms,snapshot_completed_ms,transfer_completed_ms,integrity_verified_ms,restored_ms,trusted,state FROM cloud_backup_catalog WHERE dataset_id=? ORDER BY data_as_of_ms DESC,id').all(runtime.datasetId);return{snapshots:rows,activeHold:Boolean(db.prepare('SELECT 1 FROM cloud_backup_operations WHERE hold_active=1').get())};}
  return Object.freeze({snapshot,recover,status,verify:({backupId})=>{assertStorageUuid(backupId);const result=verifyCloudSnapshot(runtime,path.join(root,'snapshots',backupId),{expectedId:backupId});const known=db.prepare('SELECT dataset_id,manifest_sha256,database_sha256 FROM cloud_backup_catalog WHERE id=?').get(backupId);if(known&&(known.dataset_id!==runtime.datasetId||known.manifest_sha256!==result.manifestSha256||known.database_sha256!==result.databaseSha256))fail('backup_catalog_identity_mismatch');return result;}});
}
function readOwner(value){try{return JSON.parse(value);}catch{return null;}}

/** Host-owned IO primitives shared only by controlled backup/restore modules. */
export const cloudBackupIO=Object.freeze({directory,regular,hashFile,externalDirectory,child,copyBlob,writeJson,syncDirectory,createParents,readJson,storeRoot,inside,sortedBlobs});
