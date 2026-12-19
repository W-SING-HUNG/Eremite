import {existsSync,mkdirSync,lstatSync,statSync,statfsSync,renameSync,linkSync,unlinkSync,rmdirSync} from 'node:fs';
import path from 'node:path';import {randomUUID,createHash} from 'node:crypto';
import {openCloudSnapshotDatabase,openCloudRestorationDatabase,fingerprintCloudDatabase,inspectRestoredCloudRuntime} from '../runtime/data.mjs';
import {createIdentityRestoration,identityRestorationTables,inspectRestoredCloudIdentity} from '../identity/identity.mjs';
import {restorationCapabilityTables,settleRestoredCapabilities,inspectRestoredCapabilities} from '../identity/restoration.mjs';
import {settleRestoredCloudFiles,fileRestorationTables,createCloudFileSnapshotReader,cloudFileReservedBytes} from '../modules/files.mjs';
import {verifyCloudArtifact} from '../../scripts/cloud-start.mjs';
import {validateCloudConfiguration} from '../../src/platform/runtime/target.mjs';
import {cloudBackupIO as io,verifyCloudSnapshot} from './backup.mjs';
const fail=code=>{throw Object.assign(new Error(code),{code,status:code==='backup_disk_space_low'?507:503});};
const operationalTables=['cloud_schema_migrations','cloud_writer_lease','cloud_writer_retirements','cloud_backup_operations','cloud_backup_catalog','cloud_backup_readers','cloud_operational_connections','cloud_runtime_control','cloud_restoration_identity','cloud_backup_repository_health','cloud_backup_exports','cloud_backup_repository_status','cloud_backup_repository_imports'];
const excluded=Object.freeze([...operationalTables,...identityRestorationTables,...fileRestorationTables,...restorationCapabilityTables]);
// Access release separately compares current account credentials, access and
// revocation state. Its TOTP forward fence can legitimately change after a snapshot.
const cutoverExcluded = Object.freeze([...excluded, 'accounts', 'identity_primary_retirements']);

export function assertCurrentRestoreData(primary, target, datasetId) {
 if (!primary.isTransaction || !target.isTransaction) fail('backup_restore_cutover_transaction_required');
 const schema = db => db.prepare('SELECT version,checksum FROM cloud_schema_migrations ORDER BY version').all();
 if (JSON.stringify(schema(primary)) !== JSON.stringify(schema(target))) fail('backup_restore_schema_unsupported');
 const current = fingerprintCloudDatabase(primary, { excludeTables: cutoverExcluded });
 const restored = fingerprintCloudDatabase(target, { excludeTables: cutoverExcluded });
 const retained = db => createCloudFileSnapshotReader(db,{datasetId}).retainedBlobs();
 if (current.sha256 !== restored.sha256 || JSON.stringify(retained(primary)) !== JSON.stringify(retained(target))) fail('backup_restore_stale_business');
 return current.sha256;
}
function transaction(db,work){if(db.isTransaction||db.prepare('PRAGMA foreign_keys').get().foreign_keys!==1)fail('backup_connection_invalid');db.exec('BEGIN IMMEDIATE');try{const value=work();db.exec('COMMIT');return value;}catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}}
const writer=(runtime,work)=>runtime.withWriterLeaseYielding(()=>transaction(runtime.database,work));
export async function restoreCloudSnapshot(runtime,{backupRoot,backupId,targetDirectory,artifactRoot,keyring,signal,onPhase,maximumDurationMs=1800000}={}){
 if(!/^[0-9a-f-]{36}$/u.test(backupId??'')||!Number.isSafeInteger(maximumDurationMs)||maximumDurationMs<1||maximumDurationMs>1800000)fail('backup_restore_arguments');
 if(typeof targetDirectory!=='string'||!path.isAbsolute(targetDirectory)||targetDirectory.includes('\0')||targetDirectory.split(/[\\/]/u).some(part=>part==='.'||part==='..'))fail('backup_restore_target_invalid');
 const root=io.storeRoot(runtime,backupRoot),target=path.resolve(targetDirectory),configuration=validateCloudConfiguration();
 for(const protectedRoot of [...configuration.protectedLocalRoots,runtime.dataDirectory])if(io.inside(protectedRoot,target)||io.inside(target,protectedRoot))fail('backup_restore_target_overlap');
 const parent=io.directory(path.dirname(target));
 if(io.inside(root,target)||io.inside(target,root)||existsSync(target))fail('backup_restore_target_exists');
 for(let current=parent;;current=path.dirname(current)){if(['.eremite-root.json','cloud.sqlite','app.sqlite'].some(name=>existsSync(path.join(current,name))))fail('backup_restore_target_overlap');if(path.dirname(current)===current)break;}
 if(process.platform!=='win32'&&(lstatSync(parent).mode&0o077)!==0)fail('backup_private_permissions_required');
 const artifact=verifyCloudArtifact(artifactRoot),applicationIdentity=Object.fromEntries(['artifactSha256','sourceSha256','cloudLockSha256','node','openssl','sqlite'].map(key=>[key,artifact[key]]));
 const restoreId=randomUUID(),readerId=randomUUID(),stage=path.join(parent,'.eremite-cloud-restore-'+restoreId),db=runtime.database,started=Date.now(),snapshot=path.join(root,'snapshots',backupId);
 let reader=false,replica,claimedTarget=false,published=false,original,sourceFingerprint,restoredFingerprint,settlement;
 const check=()=>{if(signal?.aborted)fail('backup_restore_cancelled');if(Date.now()-started>maximumDurationMs)fail('backup_restore_timeout');};
 const phase=async name=>{check();if(onPhase)await onPhase({phase:name,restoreId});check();};
 try{
  await writer(runtime,()=>{const row=db.prepare("SELECT * FROM cloud_backup_catalog WHERE id=? AND dataset_id=? AND state='complete'").get(backupId,runtime.datasetId);if(!row)fail('backup_snapshot_unavailable');db.prepare("INSERT INTO cloud_backup_readers(id,backup_id,owner_json,state,started_at_ms) VALUES(?,?,?,'active',?)").run(readerId,backupId,JSON.stringify(runtime.owner),started);});reader=true;
  original=verifyCloudSnapshot(runtime,snapshot,{expectedId:backupId});
  const catalog=db.prepare('SELECT manifest_sha256,database_sha256 FROM cloud_backup_catalog WHERE id=?').get(backupId);if(catalog.manifest_sha256!==original.manifestSha256||catalog.database_sha256!==original.databaseSha256)fail('backup_catalog_identity_mismatch');
  const source=openCloudSnapshotDatabase(path.join(snapshot,'cloud.sqlite'),{datasetId:runtime.datasetId});try{
   // Do not compare different schemas by dropping tables/columns from evidence.
   // Cross-version import needs its own reviewed normalization contract.
   const schema=database=>database.prepare('SELECT version,checksum FROM cloud_schema_migrations ORDER BY version').all().map(row=>({...row}));
   if(JSON.stringify(schema(source))!==JSON.stringify(schema(db)))fail('backup_restore_schema_unsupported');
   sourceFingerprint=fingerprintCloudDatabase(source,{excludeTables:excluded});
  }finally{source.close();}
  const estimate=io.regular(path.join(snapshot,'cloud.sqlite')).size*2+original.totalBlobBytes+64*1048576,volume=String(statSync(parent).dev);
  await writer(runtime,()=>{const disk=statfsSync(parent),floor=Math.max(1073741824,Math.ceil(disk.blocks*disk.bsize*.1));const held=db.prepare("SELECT COALESCE(SUM(reserved_bytes),0) AS n FROM cloud_backup_readers WHERE state IN ('active','uncertain') AND volume_id=?").get(volume).n+db.prepare('SELECT COALESCE(SUM(reserved_bytes),0) AS n FROM cloud_backup_operations WHERE hold_active=1 AND volume_id=?').get(volume).n+(volume===runtime.volumeId?cloudFileReservedBytes(db):0);if(!Number.isSafeInteger(estimate)||disk.bavail*disk.bsize-held-estimate<floor)fail('backup_disk_space_low');db.prepare('UPDATE cloud_backup_readers SET reserved_bytes=?,volume_id=? WHERE id=? AND state=\'active\'').run(estimate,volume,readerId);});
  mkdirSync(stage,{mode:0o700});await phase('source-verified');
  await io.copyBlob(path.join(snapshot,'cloud.sqlite'),path.join(stage,'cloud.sqlite'),{byte_size:io.regular(path.join(snapshot,'cloud.sqlite')).size,sha256:original.databaseSha256},{signal});
  for(const blob of original.manifest.blobs){check();const destination=io.child(stage,blob.relative_path);io.createParents(stage,destination);await io.copyBlob(io.child(snapshot,blob.relative_path),destination,blob,{signal});}
  await phase('bytes-copied');
  replica=openCloudRestorationDatabase(path.join(stage,'cloud.sqlite'),{datasetId:runtime.datasetId,restoreId,backupId,manifestSha256:original.manifestSha256,expectedDatabaseSha256:original.databaseSha256,artifactIdentity:applicationIdentity});
  await phase('replica-opened');replica.database.exec('BEGIN IMMEDIATE');try{settlement={identity:createIdentityRestoration(replica.database,keyring).settleRestoration(),capabilities:settleRestoredCapabilities(replica.database,{restoreId,backupId}),files:settleRestoredCloudFiles(replica.database),runtime:replica.settleRuntime()};replica.database.exec('COMMIT');}catch(error){if(replica.database.isTransaction)replica.database.exec('ROLLBACK');throw error;}
  inspectRestoredCapabilities(replica.database,{restoreId,backupId});
  restoredFingerprint=fingerprintCloudDatabase(replica.database,{excludeTables:excluded});if(restoredFingerprint.sha256!==sourceFingerprint.sha256)fail('backup_restored_business_mismatch');
  const retained=createCloudFileSnapshotReader(replica.database,{datasetId:runtime.datasetId}).retainedBlobs();if(JSON.stringify(retained)!==JSON.stringify(original.manifest.blobs)){
    const key=row=>row.workspace_id+':'+row.blob_id+':'+row.storage_key;
    if(JSON.stringify(retained.sort((a,b)=>key(a).localeCompare(key(b))))!==JSON.stringify(original.manifest.blobs))fail('backup_restored_inventory_mismatch');
  }
  for(const blob of retained){check();const bytes=io.hashFile(io.child(stage,blob.relative_path));if(bytes.sha256!==blob.sha256||bytes.byteSize!==blob.byte_size)fail('backup_restored_blob_mismatch');}
  const appliedMigrations=[...replica.appliedMigrations];replica.close();replica=null;
  const unchanged=verifyCloudSnapshot(runtime,snapshot,{expectedId:backupId});if(unchanged.manifestSha256!==original.manifestSha256||unchanged.databaseSha256!==original.databaseSha256)fail('backup_source_changed');
  await phase('before-publication');if(existsSync(target))fail('backup_restore_target_exists');
  // An exclusive directory claim plus the final exclusive marker makes the
  // root invisible to startup until every verified file is in place.
  mkdirSync(target,{mode:0o700});claimedTarget=true;
  renameSync(path.join(stage,'cloud.sqlite'),path.join(target,'cloud.sqlite'));if(existsSync(path.join(stage,'files')))renameSync(path.join(stage,'files'),path.join(target,'files'));io.syncDirectory(target);
  linkSync(path.join(stage,'.eremite-root.json'),path.join(target,'.eremite-root.json'));unlinkSync(path.join(stage,'.eremite-root.json'));io.syncDirectory(target);io.syncDirectory(parent);published=true;rmdirSync(stage);
  await phase('published');
  const completed=Date.now(),proof={formatVersion:settlement.capabilities.version===1?2:1,kind:'eremite-cloud-restoration-proof',restoreId,datasetId:runtime.datasetId,backupId,targetDirectory:target,sourceStoreId:io.readJson(path.join(root,'.eremite-cloud-backups.json'),65536).storeId,sourceStoreLocationSha256:createHash('sha256').update(root).digest('hex'),sourceManifestSha256:original.manifestSha256,sourceDatabaseSha256:original.databaseSha256,restoredDatabaseSha256:io.hashFile(path.join(target,'cloud.sqlite')).sha256,sourceDataAsOfMs:original.manifest.dataAsOfMs,completedAtMs:completed,restoreDurationMs:completed-started,rpoAtExerciseMs:Math.max(0,started-original.manifest.dataAsOfMs),business:restoredFingerprint,retainedBlobCount:retained.length,totalBlobBytes:original.totalBlobBytes,appliedMigrations,settlement,securitySettlementVersion:settlement.capabilities.version,accessState:settlement.capabilities.version===1?'quarantined':'legacy',productionTakeover:'BLOCKED',artifactSha256:artifact.artifactSha256,startupVerification:'separate real Host integration gate',failureDomain:'local isolated replica; independent-device recovery NOT VERIFIED'};
  const proofs=path.join(root,'restore-proofs');if(!existsSync(proofs))mkdirSync(proofs,{mode:0o700});io.directory(proofs);const proofFile=path.join(proofs,restoreId+'.json');io.writeJson(proofFile,proof);io.syncDirectory(proofs);const proofSha=io.hashFile(proofFile).sha256;
  await writer(runtime,()=>{const row=db.prepare("SELECT * FROM cloud_backup_catalog WHERE id=? AND state='complete'").get(backupId);if(!row||row.manifest_sha256!==original.manifestSha256||row.database_sha256!==original.databaseSha256)fail('backup_catalog_identity_mismatch');db.prepare('UPDATE cloud_backup_catalog SET restored_ms=?,restore_manifest_sha256=?,trusted=1,restore_instance_id=?,restore_duration_ms=?,restore_evidence_sha256=? WHERE id=?').run(completed,original.manifestSha256,restoreId,completed-started,proofSha,backupId);db.prepare("UPDATE cloud_backup_readers SET state='complete',finished_at_ms=?,reserved_bytes=0 WHERE id=? AND state='active'").run(completed,readerId);});reader=false;
  return{restoreComplete:true,restoreVerified:true,backupId,restoreInstanceId:restoreId,proofSha256:proofSha,sourceManifestSha256:original.manifestSha256,sourceDataAsOfMs:original.manifest.dataAsOfMs,completedAtMs:completed,restoreDurationMs:completed-started,rpoAtExerciseMs:proof.rpoAtExerciseMs,businessSha256:restoredFingerprint.sha256,retainedBlobCount:retained.length,independentFailureDomain:'NOT VERIFIED'};
 }catch(error){
  replica?.abort();if(reader){try{await writer(runtime,()=>db.prepare("UPDATE cloud_backup_readers SET state='failed',finished_at_ms=?,reserved_bytes=0 WHERE id=? AND state='active'").run(Date.now(),readerId));}catch{/* Durable reader remains blocking until proven-dead recovery. */}}
  if(published)throw Object.assign(new Error('backup_restore_settlement_pending'),{code:'backup_restore_settlement_pending',cause:error,restoreId});
  throw Object.assign(error,{restoreId,incompleteTarget:claimedTarget,evidencePreserved:true});
 }
}

/** Verify the durable proof and the still-unmodified actual restored replica. */
export function verifyCloudRestorationProof(runtime,{backupRoot,backupId,restoreInstanceId,expectedProofSha256,artifactRoot}={}){
 if(!/^[0-9a-f-]{36}$/u.test(restoreInstanceId??'')||!/^[0-9a-f]{64}$/u.test(expectedProofSha256??''))fail('backup_restore_proof_invalid');
 const root=io.storeRoot(runtime,backupRoot),file=path.join(root,'restore-proofs',restoreInstanceId+'.json');
 if(io.hashFile(file).sha256!==expectedProofSha256)fail('backup_restore_proof_mismatch');const proof=io.readJson(file,1048576);if(proof.sourceStoreId!==io.readJson(path.join(root,'.eremite-cloud-backups.json'),65536).storeId||proof.sourceStoreLocationSha256!==createHash('sha256').update(root).digest('hex'))fail('backup_restore_proof_mismatch');
 const source=verifyCloudSnapshot(runtime,path.join(root,'snapshots',backupId),{expectedId:backupId}),artifact=verifyCloudArtifact(artifactRoot);
 if(![1,2].includes(proof.formatVersion)||proof.kind!=='eremite-cloud-restoration-proof'||proof.restoreId!==restoreInstanceId||proof.backupId!==backupId||proof.datasetId!==runtime.datasetId||proof.sourceManifestSha256!==source.manifestSha256||proof.sourceDatabaseSha256!==source.databaseSha256||proof.sourceDataAsOfMs!==source.manifest.dataAsOfMs||proof.artifactSha256!==artifact.artifactSha256||!Number.isSafeInteger(proof.completedAtMs)||!Number.isSafeInteger(proof.restoreDurationMs)||proof.restoreDurationMs<0||proof.completedAtMs>Date.now()+300000||!/^[0-9a-f]{64}$/u.test(proof.restoredDatabaseSha256??'')||!/^[0-9a-f]{64}$/u.test(proof.business?.sha256??''))fail('backup_restore_proof_mismatch');
 const target=proof.targetDirectory,configuration=validateCloudConfiguration();if(typeof target!=='string'||!path.isAbsolute(target)||path.resolve(target)!==target||target.includes('\0'))fail('backup_restore_proof_invalid');
 for(const protectedRoot of [...configuration.protectedLocalRoots,runtime.dataDirectory,root])if(io.inside(protectedRoot,target)||io.inside(target,protectedRoot))fail('backup_restore_target_overlap');
 io.directory(target);const marker=io.readJson(path.join(target,'.eremite-root.json'),65536);if(marker.formatVersion!==1||marker.target!=='cloud'||marker.datasetId!==runtime.datasetId||marker.schemaLineage!=='eremite-cloud-v1')fail('backup_restore_proof_mismatch');
 if(existsSync(path.join(target,'.eremite-cloud-lease.json'))||io.hashFile(path.join(target,'cloud.sqlite')).sha256!==proof.restoredDatabaseSha256)fail('backup_restored_target_changed');
 const database=openCloudSnapshotDatabase(path.join(target,'cloud.sqlite'),{datasetId:runtime.datasetId});let retained;
 try{inspectRestoredCloudRuntime(database,restoreInstanceId);inspectRestoredCloudIdentity(database);if(database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='identity_private_spaces'").get()){if(proof.formatVersion!==2||proof.securitySettlementVersion!==1||proof.accessState!=='quarantined'||proof.productionTakeover!=='BLOCKED')fail('backup_restore_proof_mismatch');inspectRestoredCapabilities(database,{restoreId:restoreInstanceId,backupId});}const files=createCloudFileSnapshotReader(database,{datasetId:runtime.datasetId});files.assertRestoredOperationsSettled();retained=files.retainedBlobs();const business=fingerprintCloudDatabase(database,{excludeTables:excluded});if(business.sha256!==proof.business.sha256)fail('backup_restored_business_mismatch');}finally{database.close();}
 const key=row=>row.workspace_id+':'+row.blob_id+':'+row.storage_key;retained.sort((a,b)=>key(a).localeCompare(key(b)));if(JSON.stringify(retained)!==JSON.stringify(source.manifest.blobs))fail('backup_restored_inventory_mismatch');
 for(const blob of retained){const actual=io.hashFile(io.child(target,blob.relative_path));if(actual.sha256!==blob.sha256||actual.byteSize!==blob.byte_size)fail('backup_restored_blob_mismatch');}
 if(io.hashFile(file).sha256!==expectedProofSha256||io.hashFile(path.join(target,'cloud.sqlite')).sha256!==proof.restoredDatabaseSha256)fail('backup_restore_proof_changed');
 return{restoreInstanceId,backupId,datasetId:runtime.datasetId,manifestSha256:source.manifestSha256,databaseSha256:source.databaseSha256,evidenceSha256:expectedProofSha256,completedAtMs:proof.completedAtMs,restoreDurationMs:proof.restoreDurationMs};
}
