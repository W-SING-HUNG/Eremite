// Synthetic acceptance bridge only. This creates a fresh Identity, never restores one.
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {constants,createReadStream} from 'node:fs';
import {copyFile,lstat,mkdir,readFile,readdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {planUnifiedImport} from './unified-import-plan.mjs';
import {businessTables,insertLocalHistory,verifyLocalHistory,assertTransferable} from '../cloud/modules/import-history.mjs';
export const syntheticRuntimeRoot=path.resolve(import.meta.dirname,'..','..','synthetic');
const cloudTables=['projects','folders','tags','file_blobs','content_items','file_assets','file_versions','actions','action_content_items','content_item_tags','action_tags','database_tool_runs'];
const q=name=>`"${name.replaceAll('"','""')}"`;
const uuid=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);
const fail=code=>{throw Object.assign(new Error(code),{code});};
async function stat(file){try{return await lstat(file);}catch(error){if(error.code==='ENOENT')return null;throw error;}}
function within(root,file){const rel=path.relative(root,path.resolve(file));return rel&&rel!=='..'&&!rel.startsWith(`..${path.sep}`)&&!path.isAbsolute(rel);}
async function guardNew(directory){
 if(typeof directory!=='string'||!path.isAbsolute(directory)||!within(syntheticRuntimeRoot,directory))fail('synthetic_runtime_destination_required');
 if(await stat(directory))fail('synthetic_runtime_destination_exists');
 let current=path.parse(directory).root;for(const part of path.dirname(path.resolve(directory)).slice(current.length).split(path.sep)){current=path.join(current,part);const entry=await stat(current);if(entry&&(!entry.isDirectory()||entry.isSymbolicLink()))fail('synthetic_runtime_path_unsafe');}
}
async function hash(file){const digest=createHash('sha256');for await(const part of createReadStream(file))digest.update(part);return digest.digest('hex');}
function readonly(file){const db=new DatabaseSync(file,{readOnly:true,allowExtension:false});db.exec('PRAGMA query_only=ON');return db;}
function admissible(plan){const allowed=new Set(['dry_run_only','target_binding_and_conflicts_not_checked','lossless_mapping_required','cloud_identity_secrets_and_operational_history_require_explicit_preservation']);if(plan.blockers.some(row=>!allowed.has(row.code)))fail('synthetic_import_source_blocked');}
function checkRuntimeIds(database,tables,workspaceId){
 for(const table of tables){const cols=database.prepare(`PRAGMA table_info(${q(table)})`).all();if(!cols.some(col=>col.name==='id'))continue;const scoped=cols.some(col=>col.name==='workspace_id');for(const {id}of database.prepare(`SELECT id FROM ${q(table)}${scoped?' WHERE workspace_id=?':''}`).iterate(...(scoped?[workspaceId]:[])))if(!uuid(id))fail(table==='file_blobs'?'legacy_blob_identifier_requires_explicit_map':'legacy_entity_identifier_requires_explicit_map');}
}
function verifyCloudBusiness(source,target,sourceWorkspace,targetWorkspace){
 for(const table of cloudTables){const columns=source.prepare(`PRAGMA table_info(${q(table)})`).all(),keys=columns.filter(col=>col.pk&&col.name!=='workspace_id').sort((a,b)=>a.pk-b.pk).map(col=>col.name);
 for(const row of source.prepare(`SELECT * FROM ${q(table)} WHERE workspace_id=?`).iterate(sourceWorkspace)){const found=target.prepare(`SELECT * FROM ${q(table)} WHERE workspace_id=? AND ${keys.map(key=>`${q(key)} IS ?`).join(' AND ')}`).get(targetWorkspace,...keys.map(key=>row[key]));if(!found||columns.some(col=>col.name!=='workspace_id'&&found[col.name]!==row[col.name]))fail('synthetic_import_cloud_mapping_mismatch');}}
}
/** Run once per dedicated process: Cloud configuration is intentionally frozen on import. */
export async function createSyntheticImportRuntime({cloudSource,localSource,sourceWorkspaceId,destination}){
 await guardNew(destination);const credentialsDirectory=destination+'.credentials';await guardNew(credentialsDirectory);
 const cloudPlan=await planUnifiedImport({source:cloudSource,workspaceId:sourceWorkspaceId,sourceWorkspaceId});if(cloudPlan.sourceLineage!=='cloud')fail('synthetic_cloud_source_required');admissible(cloudPlan);
 const localPlan=localSource?await planUnifiedImport({source:localSource,workspaceId:sourceWorkspaceId}):null;if(localPlan){if(localPlan.sourceLineage!=='local')fail('synthetic_local_source_required');admissible(localPlan);}
 const sourceCloud=readonly(path.join(cloudSource,'cloud.sqlite')),sourceLocal=localSource?readonly(path.join(localSource,'app.sqlite')):null;
 let runtime;const datasetId=randomUUID(),receiptId=randomUUID();let complete=false;
 try{
  checkRuntimeIds(sourceCloud,cloudTables,sourceWorkspaceId);if(sourceLocal)checkRuntimeIds(sourceLocal,businessTables);
  await mkdir(path.dirname(destination),{recursive:true});await guardNew(destination);await mkdir(destination,{mode:0o700});await mkdir(credentialsDirectory,{mode:0o700});
  Object.assign(process.env,{EREMITE_RUNTIME_TARGET:'cloud',EREMITE_DATA_DIR:destination,EREMITE_DATASET_ID:datasetId});
  const data=await import('../cloud/runtime/data.mjs');const {createIdentity,createOwnerMaintenance,assertCloudContext}=await import('../cloud/identity/identity.mjs');
  const {TOTP,Secret}=await import('../cloud/node_modules/otpauth/dist/otpauth.node.mjs');
  const {createCloudFileStorage}=await import('../cloud/runtime/file-storage.mjs');
  const key=randomBytes(32),keyring={activeKeyId:'synthetic-v1',keys:{'synthetic-v1':key}},login='synthetic-import-owner',password='Synthetic-'+randomBytes(24).toString('base64url');let clock=Date.now()-31000;const now=()=>clock;
  const otp=secret=>new TOTP({algorithm:'SHA1',digits:6,period:30,secret:Secret.fromBase32(secret)}).generate({timestamp:clock});
  data.provisionCloudRoot();data.initializeCloudRoot();runtime=data.openStoppedPrimaryRuntime();
  const db=runtime.database;runtime.withWriterLease(()=>db.prepare("UPDATE cloud_runtime_control SET maintenance=1,reason='synthetic-import-incomplete',changed_at_ms=? WHERE singleton=1").run(clock));
  const ownerMaintenance=createOwnerMaintenance(db,keyring,{now});const owner=await ownerMaintenance.provisionOwner({login,password,workspaceName:'Synthetic imported private Workspace'});
  ownerMaintenance.activateOwner({activationToken:owner.activationToken,totp:otp(owner.secret),recoveryAcknowledged:true});
  const identity=createIdentity(db,keyring,{now});clock+=31000;const challenge=await identity.beginLogin({login,password,ip:'192.0.2.171'});const session=identity.completeChallenge({...challenge,totp:otp(owner.secret),ip:'192.0.2.171'});const context=identity.resolveSession(session.sessionToken);assertCloudContext(context,db);
  if(context.workspaceId!==owner.workspaceId||db.prepare('SELECT count(*) n FROM accounts').get().n!==1)fail('synthetic_target_identity_invalid');
  const storage=createCloudFileStorage(runtime),layout=storage.ensureWorkspace(owner.workspaceId);
  // Verified byte copies precede business visibility. Failed candidates remain in maintenance.
  const copyBlob=async(from,sha,size)=>{const dest=path.join(layout.blobs,sha);if(await stat(dest)){if(await hash(dest)!==sha)fail('synthetic_import_blob_collision');}else await copyFile(from,dest,constants.COPYFILE_EXCL);await storage.verifyBlob(owner.workspaceId,sha,size);};
  for(const blob of cloudPlan.blobs.workspaces.find(row=>row.workspaceId===sourceWorkspaceId).blobs)await copyBlob(path.join(cloudSource,'files','workspaces',sourceWorkspaceId,'blobs',blob.sha256),blob.sha256,blob.byteSize);
  if(sourceLocal)for(const blob of sourceLocal.prepare('SELECT storage_key,sha256,byte_size FROM file_blobs').all())await copyBlob(path.join(localSource,'files',blob.storage_key),blob.sha256,blob.byte_size);
  const mapping={sourceDatasetId:cloudPlan.sourceDatasetId,sourceWorkspaceId,targetDatasetId:datasetId,targetWorkspaceId:owner.workspaceId,targetUserId:owner.userId,explicitSyntheticRebinding:true};
  let imported;
  runtime.withWriterLease(()=>{
   assertCloudContext(context,db);identity.requireRecent(context);db.exec('BEGIN IMMEDIATE; PRAGMA defer_foreign_keys=ON');try{
    if(cloudTables.some(table=>db.prepare(`SELECT count(*) n FROM ${q(table)} WHERE workspace_id=?`).get(owner.workspaceId).n))fail('synthetic_target_not_empty');
    db.prepare('INSERT INTO unified_import_receipts(id,workspace_id,cloud_source_sha256,local_source_sha256,created_at,verification_json) VALUES(?,?,?,?,?,?)').run(receiptId,owner.workspaceId,cloudPlan.sourceDatabaseSha256,localPlan?.sourceDatabaseSha256??null,new Date().toISOString(),JSON.stringify(mapping));
    for(const table of cloudTables)for(const row of sourceCloud.prepare(`SELECT * FROM ${q(table)} WHERE workspace_id=?`).iterate(sourceWorkspaceId)){
     const mapped={...row,workspace_id:owner.workspaceId};assertTransferable(mapped);
     // Embedded Workspace references cannot be silently rebound.
     if(Object.entries(row).some(([name,value])=>name.endsWith('_json')&&typeof value==='string'&&/"(?:workspaceId|workspace_id)"\s*:/u.test(value)))fail('synthetic_embedded_workspace_requires_explicit_map');
     const fields=Object.keys(mapped);db.prepare(`INSERT INTO ${q(table)}(${fields.map(q).join(',')}) VALUES(${fields.map(()=>'?').join(',')})`).run(...fields.map(field=>mapped[field]));
    }
    imported=sourceLocal?insertLocalHistory(sourceLocal,db,{workspaceId:owner.workspaceId,receiptId}):[];
    verifyCloudBusiness(sourceCloud,db,sourceWorkspaceId,owner.workspaceId);if(sourceLocal)verifyLocalHistory(sourceLocal,db,{workspaceId:owner.workspaceId,receiptId});
    if(db.prepare('PRAGMA foreign_key_check').all().length||db.prepare('PRAGMA integrity_check').get().integrity_check!=='ok')fail('synthetic_import_integrity_failed');
    db.exec('COMMIT');
   }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
  });
  const afterCloud=await planUnifiedImport({source:cloudSource,workspaceId:sourceWorkspaceId,sourceWorkspaceId});if(afterCloud.sourceDatabaseSha256!==cloudPlan.sourceDatabaseSha256)fail('synthetic_source_changed');if(localSource&&(await planUnifiedImport({source:localSource,workspaceId:sourceWorkspaceId})).sourceDatabaseSha256!==localPlan.sourceDatabaseSha256)fail('synthetic_source_changed');
  identity.logoutAll(context);
  const credentialsFile=path.join(credentialsDirectory,'fresh-owner.json');await writeFile(credentialsFile,JSON.stringify({datasetId,workspaceId:owner.workspaceId,userId:owner.userId,login,password,secret:owner.secret,keyring:{activeKeyId:'synthetic-v1',keys:{'synthetic-v1':key.toString('hex')}},loginNotBeforeMs:clock+30000}),{mode:0o600,flag:'wx'});
  const report={format:'eremite-synthetic-runtime-import-v1',destination,mapping,receiptId,imported,sourceIdentityCopied:false,sourceFileOperationsCopied:false,sourceOperationalAuthorityCopied:false,freshMfaVerified:true,officialRootInitialized:true,historyExecution:false,credentialsFile,sourceOnlyHistory:['Cloud file_operations/GC/quota/Identity/maintenance histories remain in unchanged source; not activated'],productionCutoverVerified:false};
  await writeFile(path.join(credentialsDirectory,'verification.json'),JSON.stringify(report,null,2),{flag:'wx'});
  runtime.withWriterLease(()=>db.prepare("UPDATE cloud_runtime_control SET maintenance=0,reason='synthetic-import-complete',changed_at_ms=? WHERE singleton=1").run(Date.now()));runtime.close();runtime=null;
  // Reopen using official checks, including marker, WAL, ledger, authority and lease.
  runtime=data.openStoppedPrimaryRuntime();if(runtime.database.prepare('SELECT maintenance FROM cloud_runtime_control WHERE singleton=1').get().maintenance!==0)fail('synthetic_runtime_reopen_failed');runtime.close();runtime=null;complete=true;return report;
 }finally{runtime?.close();sourceCloud.close();sourceLocal?.close();if(!complete&&await stat(destination))await writeFile(path.join(credentialsDirectory,'failed.json'),JSON.stringify({failed:true,requiresExplicitDiscard:true,sourceUnmodified:true}),{flag:'wx'}).catch(()=>{});}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 try{const [flag,input,...extra]=process.argv.slice(2);if(flag!=='--input'||extra.length||!input||!path.isAbsolute(input)||!within(syntheticRuntimeRoot,input))fail('synthetic_import_input_required');const row=await stat(input);if(!row?.isFile()||row.isSymbolicLink()||row.size>16384)fail('synthetic_import_input_unsafe');const spec=JSON.parse(await readFile(input,'utf8'));if(Object.keys(spec).some(key=>!['cloudSource','localSource','sourceWorkspaceId','destination'].includes(key)))fail('synthetic_import_input_invalid');console.log(JSON.stringify(await createSyntheticImportRuntime(spec)));}catch(error){console.error(error.code??error.message);process.exitCode=1;}
}
