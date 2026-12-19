import {createHash,randomUUID} from 'node:crypto';
import {constants,createReadStream} from 'node:fs';
import {copyFile,cp,lstat,mkdir,readFile,readdir,rename,rm,rmdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {planUnifiedImport,migrationSources,syntheticImportRoot} from './unified-import-plan.mjs';
import {businessTables,historyTables,insertLocalHistory,verifyLocalHistory,assertTransferable} from '../cloud/modules/import-history.mjs';
export const importResultsRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..','..','import-results');
const q=name=>`"${name.replaceAll('"','""')}"`;
const fail=code=>{throw new Error(code);};
async function exists(file){try{return await lstat(file);}catch(error){if(error.code==='ENOENT')return null;throw error;}}
async function hash(file){const h=createHash('sha256');for await(const part of createReadStream(file))h.update(part);return h.digest('hex');}
function contained(root,file){const rel=path.relative(root,file);return rel && rel!=='..'&&!rel.startsWith(`..${path.sep}`)&&!path.isAbsolute(rel);}
async function safeDestination(destination){
 if(!path.isAbsolute(destination)||!contained(importResultsRoot,path.resolve(destination)))fail('import_destination_not_isolated');
 if(await exists(destination))fail('import_destination_exists');
 let current=path.parse(destination).root;
 for(const part of path.dirname(path.resolve(destination)).slice(current.length).split(path.sep)){current=path.join(current,part);const stat=await exists(current);if(stat&&(!stat.isDirectory()||stat.isSymbolicLink()))fail('import_destination_unsafe');}
}
function sourceDb(file){const db=new DatabaseSync(file,{readOnly:true,allowExtension:false});db.exec('PRAGMA query_only=ON');db.function('eremite_normalize_key',{deterministic:true},value=>String(value??'').normalize('NFKC').trim().replace(/\s+/gu,' ').toLowerCase());return db;}
function verifyCloudRows(source,target){
 for(const {name} of source.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()){
  const cols=source.prepare(`PRAGMA table_info(${q(name)})`).all(),pk=cols.filter(row=>row.pk).sort((a,b)=>a.pk-b.pk).map(row=>row.name);
  // Every original column/row survives; source operational tables are inert snapshots.
  for(const row of source.prepare(`SELECT * FROM ${q(name)}`).iterate()){
   const keys=pk.length?pk:cols.map(col=>col.name);
   const found=target.prepare(`SELECT ${cols.map(col=>q(col.name)).join(',')} FROM ${q(name)} WHERE ${keys.map(key=>`${q(key)} IS ?`).join(' AND ')}`).get(...keys.map(key=>row[key]));
   if(!found||cols.some(col=>found[col.name]!==row[col.name]))fail('import_cloud_history_changed');
  }
 }
}
async function copyCloudFiles(source,target,plan){
 await mkdir(path.join(target,'files','workspaces'),{recursive:true});
 for(const workspace of plan.blobs.workspaces){const root=path.join(target,'files','workspaces',workspace.workspaceId);await mkdir(path.join(root,'blobs'),{recursive:true});await mkdir(path.join(root,'staging'));for(const blob of workspace.blobs){const dest=path.join(root,'blobs',blob.sha256);await copyFile(path.join(source,'files','workspaces',workspace.workspaceId,'blobs',blob.sha256),dest,constants.COPYFILE_EXCL);if(await hash(dest)!==blob.sha256)fail('import_copied_blob_invalid');}}
}
function admissible(plan){const allowed=new Set(['dry_run_only','target_binding_and_conflicts_not_checked','lossless_mapping_required','cloud_identity_secrets_and_operational_history_require_explicit_preservation','unreferenced_blobs_require_preservation_policy']);if(plan.blockers.some(item=>!allowed.has(item.code)))fail('import_source_not_quiescent_or_mappable');}

/** Synthetic, offline, non-overwriting staging. Completion does not activate a Host. */
export async function stageUnifiedImport({cloudSource,localSource,workspaceId,sourceWorkspaceId,destination}){
 await safeDestination(destination);
 const cloudPlan=await planUnifiedImport({source:cloudSource,workspaceId,sourceWorkspaceId});if(cloudPlan.sourceLineage!=='cloud')fail('import_cloud_base_required');admissible(cloudPlan);
 const localPlan=localSource?await planUnifiedImport({source:localSource,workspaceId}):null;if(localPlan?.sourceLineage!=='local')if(localSource)fail('import_local_lineage_required');if(localPlan)admissible(localPlan);
 const sourceCloud=sourceDb(path.join(cloudSource,'cloud.sqlite')),sourceLocal=localSource?sourceDb(path.join(localSource,'app.sqlite')):null;
 const receiptId=randomUUID(),stage=`${destination}.incomplete-${receiptId}`;let target,published=false,reserved=false;
 try{
  await mkdir(path.dirname(destination),{recursive:true});await safeDestination(destination);await mkdir(stage);
  await copyFile(path.join(cloudSource,'cloud.sqlite'),path.join(stage,'cloud.sqlite'),constants.COPYFILE_EXCL);
  if(await hash(path.join(stage,'cloud.sqlite'))!==cloudPlan.sourceDatabaseSha256)fail('import_source_changed');
  await copyCloudFiles(cloudSource,stage,cloudPlan);
  await mkdir(path.join(stage,'source-evidence'));
  await copyFile(path.join(cloudSource,'cloud.sqlite'),path.join(stage,'source-evidence','cloud.sqlite'),constants.COPYFILE_EXCL);
  if(sourceLocal)await copyFile(path.join(localSource,'app.sqlite'),path.join(stage,'source-evidence','local.sqlite'),constants.COPYFILE_EXCL);
  target=new DatabaseSync(path.join(stage,'cloud.sqlite'),{allowExtension:false});target.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE');
  for(const migration of await migrationSources('cloud'))if(migration.name>'0013_restore_access.sql'){
   target.exec('BEGIN IMMEDIATE');try{target.exec(migration.sql);target.prepare('INSERT INTO cloud_schema_migrations(version,checksum,applied_at) VALUES(?,?,?)').run(migration.name,migration.checksum,new Date().toISOString());target.exec('COMMIT');}catch(error){target.exec('ROLLBACK');throw error;}
  }
  // Bound every existing Cloud business row as well as new Local rows before publication.
  for(const table of ['projects','folders','tags','content_items','actions','database_tool_runs','file_versions'])for(const row of sourceCloud.prepare(`SELECT * FROM ${q(table)}`).iterate())assertTransferable(row);
  target.exec('BEGIN IMMEDIATE; PRAGMA defer_foreign_keys=ON');
  target.prepare('INSERT INTO unified_import_receipts(id,workspace_id,cloud_source_sha256,local_source_sha256,created_at,verification_json) VALUES(?,?,?,?,?,?)').run(receiptId,workspaceId,cloudPlan.sourceDatabaseSha256,localPlan?.sourceDatabaseSha256??null,new Date().toISOString(),'{}');
  const imported=sourceLocal?insertLocalHistory(sourceLocal,target,{workspaceId,receiptId}):[];
  if(sourceLocal){
   for(const blob of sourceLocal.prepare('SELECT storage_key,sha256,byte_size FROM file_blobs').all()){
    const dest=path.join(stage,'files','workspaces',workspaceId,'blobs',blob.storage_key);if(await exists(dest)){if(await hash(dest)!==blob.sha256)fail('import_blob_conflict');}else await copyFile(path.join(localSource,'files',blob.storage_key),dest,constants.COPYFILE_EXCL);
    if(await hash(dest)!==blob.sha256)fail('import_copied_blob_invalid');
   }
   verifyLocalHistory(sourceLocal,target,{workspaceId,receiptId});
  }
  verifyCloudRows(sourceCloud,target);
  if(target.prepare('PRAGMA foreign_key_check').all().length||target.prepare('PRAGMA integrity_check').get().integrity_check!=='ok')fail('import_target_integrity_failed');
  const verification={format:'eremite-unified-import-v1',receiptId,workspaceId,cloudSourceSha256:cloudPlan.sourceDatabaseSha256,localSourceSha256:localPlan?.sourceDatabaseSha256??null,imported,historyExecution:false,hostActivated:false,sourceSettings:'retained-only-in-source-evidence',opaqueBusinessFallback:false};
  target.prepare('UPDATE unified_import_receipts SET verification_json=? WHERE id=?').run(JSON.stringify(verification),receiptId);target.exec('COMMIT');target.close();target=null;
  const checkedCloud=await planUnifiedImport({source:cloudSource,workspaceId,sourceWorkspaceId});if(checkedCloud.sourceDatabaseSha256!==cloudPlan.sourceDatabaseSha256)fail('import_source_changed');
  if(localSource&&(await planUnifiedImport({source:localSource,workspaceId})).sourceDatabaseSha256!==localPlan.sourceDatabaseSha256)fail('import_source_changed');
  for(const [name,expected] of [['cloud.sqlite',cloudPlan.sourceDatabaseSha256],...(localPlan?[['local.sqlite',localPlan.sourceDatabaseSha256]]:[])])if(await hash(path.join(stage,'source-evidence',name))!==expected)fail('import_evidence_changed');
  await writeFile(path.join(stage,'import-verification.json'),JSON.stringify(verification,null,2),{flag:'wx'});
  await safeDestination(destination);await mkdir(destination);reserved=true;await writeFile(path.join(destination,'.import-owner'),receiptId,{flag:'wx'});
  for(const entry of await readdir(stage))await rename(path.join(stage,entry),path.join(destination,entry));await rmdir(stage);
  await writeFile(path.join(destination,'.unified-import-complete.json'),JSON.stringify({...verification,databaseSha256:await hash(path.join(destination,'cloud.sqlite'))}),{flag:'wx'});published=true;
  return{...verification,destination};
 }finally{
  if(target){if(target.isTransaction)target.exec('ROLLBACK');target.close();}sourceCloud.close();sourceLocal?.close();
  if(!published){if(contained(importResultsRoot,stage)&&await exists(stage))await rm(stage,{recursive:true,force:true});if(reserved&&contained(importResultsRoot,destination)&&(await readFile(path.join(destination,'.import-owner'),'utf8').catch(()=>null))===receiptId)await rm(destination,{recursive:true,force:true});}
 }
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 try{const input={},keys={'--cloud-source':'cloudSource','--local-source':'localSource','--workspace':'workspaceId','--source-workspace':'sourceWorkspaceId','--destination':'destination'};for(let i=2;i<process.argv.length;i+=2){const key=keys[process.argv[i]];if(!key||!process.argv[i+1]||Object.hasOwn(input,key))fail('invalid_import_arguments');input[key]=process.argv[i+1];}process.stdout.write(`${JSON.stringify(await stageUnifiedImport(input),null,2)}\n`);}catch(error){process.stderr.write(`${error.message}\n`);process.exitCode=1;}
}
