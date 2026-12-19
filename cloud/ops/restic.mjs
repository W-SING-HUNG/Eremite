import {planCloudBackupRetention} from './retention.mjs';
export {planCloudBackupRetention} from './retention.mjs';
import {createResticTransport} from './restic-transport.mjs';
import {constants,copyFileSync,fsyncSync,existsSync,openSync,closeSync,fstatSync,readSync,readFileSync,mkdirSync,statSync,statfsSync,lstatSync,readdirSync,renameSync,linkSync,unlinkSync,rmdirSync} from 'node:fs';
import path from 'node:path';import {spawn} from 'node:child_process';import {createHash,randomUUID} from 'node:crypto';
import {cloudBackupIO as io,verifyCloudSnapshot,initializeCloudBackupStore} from './backup.mjs';
import {restoreCloudSnapshot,verifyCloudRestorationProof} from './restore.mjs';
import {fingerprintCloudDatabase} from '../runtime/data.mjs';
import {cloudFileReservedBytes} from '../modules/files.mjs';
const RESTIC_VERSION='0.19.1',RESTIC_SHA='20d4142678d0d95ec11a4759def1b73fd9190abc9ca19e4b62d067c0b387e639';
const fail=(code,status=503)=>{throw Object.assign(new Error(code),{code,status});};
const sha=value=>createHash('sha256').update(value).digest('hex');
const id=value=>{if(!/^[0-9a-f]{64}$/u.test(value??''))fail('backup_restic_identity_invalid');return value;};
const uuid=value=>{if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value??''))fail('backup_identity_invalid');return value;};
const fingerprint=stat=>[stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs,stat.nlink,stat.mode].join(':');
function transaction(db,work){if(db.isTransaction||db.prepare('PRAGMA foreign_keys').get().foreign_keys!==1)fail('backup_connection_invalid');db.exec('BEGIN IMMEDIATE');try{const result=work();db.exec('COMMIT');return result;}catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}}
const writer=(runtime,work)=>runtime.withWriterLeaseYielding(()=>transaction(runtime.database,work));
function jsonLines(bytes){try{return bytes.toString('utf8').split(/\r?\n/u).filter(Boolean).map(line=>{if(Buffer.byteLength(line)>1048576)fail('backup_restic_output_invalid');return JSON.parse(line);});}catch(error){if(error.code)throw error;fail('backup_restic_output_invalid');}}
function privateFile(filename,minimum=1){if(typeof filename!=='string'||!path.isAbsolute(filename))fail('backup_profile_invalid');const stat=io.regular(filename);if(stat.size<minimum||stat.size>65536||process.platform!=='win32'&&(stat.mode&0o077)!==0)fail('backup_private_permissions_required');return stat;}
function profile(runtime,backupRoot,configurationFile){
 if(process.platform!=='linux'||process.arch!=='x64')fail('backup_restic_platform_unverified');
 privateFile(configurationFile);const config=io.readJson(configurationFile,65536);
 const allowed=['formatVersion','backend','repositoryDirectory','repositoryFile','caFile','passwordFile','executable','executableSha256','role'];
 if(config.formatVersion!==1||!['local-isolated','rest-append-only'].includes(config.backend)||!['transfer','maintenance'].includes(config.role)||Object.keys(config).some(key=>!allowed.includes(key))||config.executableSha256!==RESTIC_SHA)fail('backup_profile_invalid');
 const root=io.storeRoot(runtime,backupRoot),remote=config.backend==='rest-append-only';let repository,repositoryFingerprint,remoteRepositoryUrl,remoteSecrets=[];
 const credentialFiles=[configurationFile,config.passwordFile];
 if(remote){
  // A profile never proves server permissions. The independently operated server
  // must enforce append-only, authenticated TLS, and inaccessible maintenance.
  if(config.role!=='transfer'||config.repositoryDirectory!==undefined)fail('backup_remote_maintenance_requires_independent_host');
  const stat=privateFile(config.repositoryFile,32);privateFile(config.caFile);credentialFiles.push(config.repositoryFile,config.caFile);
  const value=readFileSync(config.repositoryFile,'utf8');if(value.trim()!==value||!value.startsWith('rest:https://')||/[\u0000-\u0020]/u.test(value))fail('backup_remote_url_invalid');
  let url;try{url=new URL(value.slice(5));}catch{fail('backup_remote_url_invalid');}
  if(url.protocol!=='https:'||!url.username||!url.password||url.search||url.hash||!/^\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+\/$/u.test(url.pathname)||url.pathname.split('/')[1]!==url.username)fail('backup_remote_url_invalid');
  try{remoteSecrets=[value,url.password,decodeURIComponent(url.password),url.username+':'+decodeURIComponent(url.password),Buffer.from(decodeURIComponent(url.username)+':'+decodeURIComponent(url.password)).toString('base64')];}catch{fail('backup_remote_url_invalid');}
  remoteRepositoryUrl=value;url.username='';url.password='';repository='rest:'+url.href;repositoryFingerprint=fingerprint(stat);
 }else{
  if(config.repositoryFile!==undefined||config.caFile!==undefined)fail('backup_profile_invalid');
  repository=io.externalDirectory(config.repositoryDirectory,runtime);
  if(io.inside(repository,root)||io.inside(root,repository))fail('backup_root_overlap');
  if((lstatSync(repository).mode&0o077)!==0)fail('backup_private_permissions_required');
 }
 if(remote)for(const filename of [...credentialFiles]){const details=privateFile(filename),parent=io.directory(path.dirname(filename)),owner=lstatSync(parent);if(![0,process.getuid()].includes(details.uid)||![0,process.getuid()].includes(owner.uid)||(owner.mode&0o077)!==0)fail('backup_private_permissions_required');}
 privateFile(config.passwordFile,32);for(const file of credentialFiles)for(const directory of [runtime.dataDirectory,root,...(remote?[]:[repository]),path.resolve(import.meta.dirname,'../..')])if(io.inside(directory,path.resolve(file)))fail('backup_credential_overlap');
 const executable=path.resolve(config.executable);if(config.executable!==executable||!path.isAbsolute(config.executable))fail('backup_executable_invalid');const stat=io.regular(executable);if((stat.mode&0o022)!==0||io.hashFile(executable).sha256!==RESTIC_SHA)fail('backup_executable_identity_mismatch');
 const work=path.join(root,'operations');if(!existsSync(work))mkdirSync(work,{mode:0o700});io.directory(work);
 return Object.freeze({...config,repositoryDirectory:remote?null:repository,repository,remote,repositoryFingerprint,remoteRepositoryUrl,remoteSecrets,executable,executableFingerprint:fingerprint(stat),workDirectory:work,locationSha256:sha(repository)});
}

/** No business HTTP import can reach this bounded, pinned operational runner. */
export function createCloudRestic(runtime,{backupRoot,artifactRoot,configurationFile}={}){
 if(runtime.owner.role==='application')fail('backup_operational_authority_required');
 const config=profile(runtime,backupRoot,configurationFile),root=io.storeRoot(runtime,backupRoot),db=runtime.database;
 const markSettled=()=>({kind:'settled',closedAtMs:Date.now()});
 async function run(args,{readerId,signal,onPhase,digestOnly=false,auditBinding=null,maximumOutputBytes=32*1048576,timeoutMs=1800000}={}){
  if(!Array.isArray(args)||args.some(value=>typeof value!=='string'||value.includes('\0'))||!Number.isSafeInteger(maximumOutputBytes)||maximumOutputBytes<0||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>1800000)fail('backup_restic_arguments');
  const commandId=randomUUID(),logFile=path.join(config.workDirectory,commandId+'.json'),started=Date.now();let child,fd,repositoryFd,transport,forced,timer,killTimer,stdoutSize=0,stderrSize=0,resourceFailure=null;const chunks=[],errors=[],hash=createHash('sha256');
  const stop=code=>{resourceFailure??=code;if(child&&child.exitCode===null){child.kill('SIGTERM');killTimer??=setTimeout(()=>{if(child.exitCode===null)child.kill('SIGKILL');},1000);}};
  const abort=()=>stop('backup_restic_cancelled');
  let result,childOwner=null;
  try{
   if(signal?.aborted)fail('backup_restic_cancelled');
   if(readerId)await writer(runtime,()=>{const updated=db.prepare("UPDATE cloud_backup_readers SET state='uncertain',child_owner_json=NULL WHERE id=? AND owner_json=? AND state IN ('active','uncertain')").run(readerId,JSON.stringify(runtime.owner));if(updated.changes!==1)fail('backup_reader_changed');});
   if(signal?.aborted)fail('backup_restic_cancelled');fd=openSync(config.executable,constants.O_RDONLY|(constants.O_NOFOLLOW??0));if(fingerprint(fstatSync(fd))!==config.executableFingerprint)fail('backup_executable_identity_mismatch');
   const environment={PATH:'/usr/bin:/bin',HOME:config.workDirectory,TMPDIR:config.workDirectory,TMP:config.workDirectory,TEMP:config.workDirectory,GOMAXPROCS:'2',GOGC:'50',GOMEMLIMIT:'256MiB',RESTIC_READ_CONCURRENCY:'1',TZ:'UTC'};
   // Linux fd execution pins the already-verified inode, closing path replacement.
   const repositoryArgs=config.remote?['--repository-file','/proc/self/fd/4','--cacert',config.caFile]:['--repo',config.repositoryDirectory];
   if(config.remote){if(fingerprint(io.regular(config.repositoryFile))!==config.repositoryFingerprint)fail('backup_repository_credentials_changed');transport=await createResticTransport({repositoryUrl:config.remoteRepositoryUrl,caFile:config.caFile});repositoryFd=openSync(transport.repositoryFile,constants.O_RDONLY|constants.O_NOFOLLOW);}
   child=spawn('/proc/self/fd/3',[...repositoryArgs,'--password-file',config.passwordFile,'--no-cache',...args],{cwd:config.workDirectory,env:environment,stdio:['ignore','pipe','pipe',fd,...(config.remote?[repositoryFd]:[])],windowsHide:true});closeSync(fd);fd=undefined;if(repositoryFd!==undefined){closeSync(repositoryFd);repositoryFd=undefined;}
   const closed=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(exitCode,signal)=>resolve({exitCode,signal}));});closed.catch(()=>{});
   child.stdout.on('data',bytes=>{stdoutSize+=bytes.length;if(stdoutSize>maximumOutputBytes){stop('backup_restic_output_limit');return;}hash.update(bytes);if(!digestOnly)chunks.push(bytes);});
   child.stderr.on('data',bytes=>{stderrSize+=bytes.length;if(stderrSize>1048576){stop('backup_restic_output_limit');return;}errors.push(bytes);});
   signal?.addEventListener('abort',abort,{once:true});timer=setTimeout(()=>stop('backup_restic_timeout'),timeoutMs);
   if(signal?.aborted)abort();
   try{childOwner=runtime.captureProcessOwner(child.pid);if(readerId)await writer(runtime,()=>db.prepare("UPDATE cloud_backup_readers SET state='active',child_owner_json=? WHERE id=? AND owner_json=? AND state='uncertain'").run(JSON.stringify(childOwner),readerId,JSON.stringify(runtime.owner)));if(onPhase)await onPhase({phase:'child-started',verb:args[0],commandId,pid:child.pid,readerId});}catch(error){stop('backup_restic_owner_unavailable');await closed;throw error;}
   result=await closed;clearTimeout(timer);clearTimeout(killTimer);signal?.removeEventListener('abort',abort);
   if(readerId)await writer(runtime,()=>db.prepare("UPDATE cloud_backup_readers SET state='active',child_owner_json=? WHERE id=? AND owner_json=? AND state IN ('active','uncertain')").run(JSON.stringify(markSettled()),readerId,JSON.stringify(runtime.owner)));
   if(resourceFailure)fail(resourceFailure);if(result.exitCode!==0)throw Object.assign(new Error('backup_restic_failed'),{code:'backup_restic_failed',exitCode:result.exitCode,signal:result.signal});
   return{...result,stdout:Buffer.concat(chunks),stdoutSha256:hash.digest('hex'),stdoutBytes:stdoutSize,commandId};
  }finally{
   if(fd!==undefined)closeSync(fd);if(repositoryFd!==undefined)closeSync(repositoryFd);await transport?.close();clearTimeout(timer);clearTimeout(killTimer);signal?.removeEventListener('abort',abort);
   // No file bodies are written to diagnostics, including restic dump output.
   io.writeJson(logFile,{formatVersion:1,kind:'restic-command',commandId,version:RESTIC_VERSION,executableSha256:RESTIC_SHA,verb:args[0],startedAtMs:started,finishedAtMs:Date.now(),exitCode:result?.exitCode??null,signal:result?.signal??null,resourceFailure,stdoutBytes:stdoutSize,stderr:config.remoteSecrets.reduce((value,secret)=>value.split(secret).join('[REDACTED]'),Buffer.concat(errors).toString('utf8').slice(0,1048576)),bodyOutputRecorded:false,childOwner,auditBinding,...(transport?{transport:transport.counters()}:{})});
  }
 }
 async function repository(options={}){const result=await run(['cat','config'],options);let value;try{value=JSON.parse(result.stdout.toString('utf8'));}catch{fail('backup_repository_identity_invalid');}if(value.version!==2)fail('backup_repository_format_invalid');const repositoryId=id(value.id);if(options.readerId)await writer(runtime,()=>db.prepare('UPDATE cloud_backup_readers SET repository_id=?,location_sha256=? WHERE id=? AND owner_json=?').run(repositoryId,config.locationSha256,options.readerId,JSON.stringify(runtime.owner)));return repositoryId;}
 async function managedReader(backupId,work,{allowInvalid=false}={}){
  uuid(backupId);const readerId=randomUUID();await writer(runtime,()=>{const row=db.prepare('SELECT * FROM cloud_backup_catalog WHERE id=? AND dataset_id=?').get(backupId,runtime.datasetId);if(!row||!['complete',...(allowInvalid?['invalid']:[])].includes(row.state))fail('backup_snapshot_unavailable');db.prepare("INSERT INTO cloud_backup_readers(id,backup_id,owner_json,child_owner_json,state,started_at_ms,reader_kind,location_sha256) VALUES(?,?,?,?,'active',?,'restic',?)").run(readerId,backupId,JSON.stringify(runtime.owner),JSON.stringify(markSettled()),Date.now(),config.locationSha256);});
  try{const value=await work(readerId);await writer(runtime,()=>db.prepare("UPDATE cloud_backup_readers SET state='complete',finished_at_ms=?,reserved_bytes=0 WHERE id=? AND owner_json=? AND state IN ('active','uncertain')").run(Date.now(),readerId,JSON.stringify(runtime.owner)));return value;}
  catch(error){try{await writer(runtime,()=>db.prepare("UPDATE cloud_backup_readers SET state='failed',finished_at_ms=?,reserved_bytes=0 WHERE id=? AND owner_json=? AND state IN ('active','uncertain')").run(Date.now(),readerId,JSON.stringify(runtime.owner)));}catch{/* Preserved uncertain readers never become a TTL release. */}throw error;}
 }
 async function reserve(readerId,directory,bytes){const volume=String(statSync(directory).dev);await writer(runtime,()=>{const disk=statfsSync(directory),floor=Math.max(1073741824,Math.ceil(disk.blocks*disk.bsize*.1));const held=db.prepare("SELECT COALESCE(SUM(reserved_bytes),0) AS n FROM cloud_backup_readers WHERE state IN ('active','uncertain') AND volume_id=?").get(volume).n+db.prepare('SELECT COALESCE(SUM(reserved_bytes),0) AS n FROM cloud_backup_operations WHERE hold_active=1 AND volume_id=?').get(volume).n+(volume===runtime.volumeId?cloudFileReservedBytes(db):0);if(!Number.isSafeInteger(bytes)||bytes<0||disk.bavail*disk.bsize-held-bytes<floor)fail('backup_disk_space_low',507);db.prepare('UPDATE cloud_backup_readers SET reserved_bytes=?,volume_id=? WHERE id=?').run(bytes,volume,readerId);});}
 function expectedFiles(snapshot,manifest){const result=new Map();for(const name of ['manifest.json','complete.json','cloud.sqlite']){const actual=io.hashFile(path.join(snapshot,name));result.set(path.posix.join(snapshot,name),{size:actual.byteSize,sha256:actual.sha256});}for(const blob of io.sortedBlobs(manifest.blobs))result.set(path.posix.join(snapshot,blob.relative_path),{size:blob.byte_size,sha256:blob.sha256});return result;}
 async function validateExport(backupId,snapshotId,{readerId,signal,onPhase,sourceDirectory=path.join(root,'snapshots',backupId),expectedManifest}={}){
  id(snapshotId);const verified=expectedManifest??verifyCloudSnapshot(runtime,sourceDirectory,{expectedId:backupId});const expected=expectedFiles(sourceDirectory,verified.manifest),listing=jsonLines((await run(['ls','--json','--recursive',snapshotId],{readerId,signal,onPhase})).stdout);
  const headers=listing.filter(row=>row.struct_type==='snapshot');if(headers.length!==1||headers[0].id!==snapshotId||JSON.stringify(headers[0].paths)!==JSON.stringify([sourceDirectory])||!headers[0].tags?.includes('eremite-dataset:'+runtime.datasetId)||!headers[0].tags?.includes('eremite-backup:'+backupId))fail('backup_export_identity_mismatch');
  const files=listing.filter(row=>row.struct_type==='node'&&row.type==='file'),seen=new Set();
  for(const row of listing.filter(row=>row.struct_type==='node')){if(typeof row.path!=='string'||path.posix.normalize(row.path)!==row.path||row.path.includes('\0')||!['file','dir'].includes(row.type))fail('backup_export_path_invalid');if(row.type==='dir'&&![...expected.keys()].some(name=>name.startsWith(row.path+'/')))fail('backup_export_inventory_mismatch');}
  for(const file of files){if(seen.has(file.path)||!expected.has(file.path)||file.size!==expected.get(file.path).size)fail('backup_export_inventory_mismatch');seen.add(file.path);}if(seen.size!==expected.size)fail('backup_export_inventory_mismatch');
  for(const name of ['manifest.json','complete.json','cloud.sqlite']){const file=path.posix.join(sourceDirectory,name),expectedFile=expected.get(file);const dumped=await run(['dump',snapshotId,file],{readerId,signal,onPhase,digestOnly:true,maximumOutputBytes:expectedFile.size});if(dumped.stdoutBytes!==expectedFile.size||dumped.stdoutSha256!==expectedFile.sha256)fail('backup_export_digest_mismatch');}
  return{verified,header:headers[0],fileCount:expected.size,totalBytes:[...expected.values()].reduce((sum,file)=>sum+file.size,0)};
 }
 async function transfer({backupId,signal,onPhase}={}){return managedReader(backupId,async readerId=>{
  const repositoryId=await repository({readerId,signal,onPhase}),source=path.join(root,'snapshots',backupId),verified=verifyCloudSnapshot(runtime,source,{expectedId:backupId});
  const catalog=db.prepare("SELECT * FROM cloud_backup_catalog WHERE id=? AND state='complete'").get(backupId);if(catalog.manifest_sha256!==verified.manifestSha256||catalog.database_sha256!==verified.databaseSha256)fail('backup_catalog_identity_mismatch');
  const prior=db.prepare("SELECT * FROM cloud_backup_exports WHERE backup_id=? AND repository_id=? AND location_sha256=? AND state='complete' ORDER BY confirmed_at_ms DESC LIMIT 1").get(backupId,repositoryId,config.locationSha256);
  if(prior){try{await validateExport(backupId,prior.restic_snapshot_id,{readerId,signal,onPhase,expectedManifest:verified});}catch(error){await repositoryFailure(prior.repository_id,error);throw error;}return{transferComplete:true,exportId:prior.id,resticSnapshotId:prior.restic_snapshot_id,repositoryId,dataAsOfMs:prior.data_as_of_ms,confirmedAtMs:prior.confirmed_at_ms,revalidatedAtMs:Date.now(),reused:true,integrityVerified:prior.read_data_verified_ms!==null,restoreVerified:prior.restored_ms!==null};}
  const total=verified.totalBlobBytes+io.regular(path.join(source,'cloud.sqlite')).size+1048576;await reserve(readerId,config.remote?config.workDirectory:config.repositoryDirectory,total*2+64*1048576);
  const result=await run(['backup','--json','--force','--host','eremite-cloud','--tag','eremite-cloud-v1','--tag','eremite-dataset:'+runtime.datasetId,'--tag','eremite-backup:'+backupId,'--',source],{readerId,signal,onPhase});
  const records=jsonLines(result.stdout),summaries=records.filter(row=>row.message_type==='summary');if(summaries.length!==1||records.some(row=>row.message_type==='error'))fail('backup_restic_output_invalid');const summary=summaries[0],snapshotId=id(summary.snapshot_id);
  const included=await validateExport(backupId,snapshotId,{readerId,signal,onPhase,expectedManifest:verified});if(summary.total_files_processed!==included.fileCount||summary.total_bytes_processed!==included.totalBytes)fail('backup_export_inventory_mismatch');
  const unchanged=verifyCloudSnapshot(runtime,source,{expectedId:backupId});if(unchanged.manifestSha256!==verified.manifestSha256||unchanged.databaseSha256!==verified.databaseSha256)fail('backup_source_changed');
  const exportId=randomUUID(),confirmed=Date.now();await writer(runtime,()=>{db.prepare('INSERT INTO cloud_backup_exports(id,backup_id,dataset_id,repository_id,location_sha256,restic_snapshot_id,manifest_sha256,database_sha256,data_as_of_ms,confirmed_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?)').run(exportId,backupId,runtime.datasetId,repositoryId,config.locationSha256,snapshotId,verified.manifestSha256,verified.databaseSha256,verified.manifest.dataAsOfMs,confirmed);db.prepare('UPDATE cloud_backup_catalog SET transfer_completed_ms=?,repository_id=?,restic_snapshot_id=? WHERE id=? AND manifest_sha256=?').run(confirmed,repositoryId,snapshotId,backupId,verified.manifestSha256);});
  return{transferComplete:true,exportId,repositoryId,resticSnapshotId:snapshotId,dataAsOfMs:verified.manifest.dataAsOfMs,confirmedAtMs:confirmed,integrityVerified:false,restoreVerified:false};
 });}
 function parsedRepositoryInventory(bytes){let rows;try{rows=JSON.parse(bytes.toString('utf8'));}catch{fail('backup_repository_inventory_invalid');}if(rows===null)rows=[];if(!Array.isArray(rows)||rows.length>100000)fail('backup_repository_inventory_invalid');const inventory=new Map();for(const row of rows){id(row.id);if(inventory.has(row.id))fail('backup_repository_inventory_invalid');inventory.set(row.id,row);}return inventory;}
 async function repositoryInventory(options={}){return parsedRepositoryInventory((await run(['snapshots','--json'],options)).stdout);}
 function assertRepositoryExports(rows,inventory){for(const row of rows){const snapshot=inventory.get(id(row.restic_snapshot_id));if(!snapshot)fail('backup_repository_snapshot_missing');const source=snapshot.paths?.[0];if(!Array.isArray(snapshot.paths)||snapshot.paths.length!==1||typeof source!=='string'||!source.startsWith('/')||path.posix.normalize(source)!==source||source.length>4096||/[\u0000-\u001f]/u.test(source)||!source.endsWith('/snapshots/'+uuid(row.backup_id))||!snapshot.tags?.includes('eremite-cloud-v1')||!snapshot.tags?.includes('eremite-dataset:'+runtime.datasetId)||!snapshot.tags?.includes('eremite-backup:'+row.backup_id))fail('backup_repository_snapshot_identity_mismatch');}}
 async function repositoryFailure(repositoryId,error){await writer(runtime,()=>db.prepare("INSERT INTO cloud_backup_repository_status(repository_id,location_sha256,attempted_at_ms,state,error_code) VALUES(?,?,?,'failed',?) ON CONFLICT(repository_id,location_sha256) DO UPDATE SET attempted_at_ms=excluded.attempted_at_ms,state='failed',error_code=excluded.error_code").run(repositoryId,config.locationSha256,Date.now(),/^[a-z_]+$/u.test(error.code??'')?error.code:'backup_repository_check_failed'));}
 async function checkFullData({signal,onPhase}={}){
  const inspected=db.prepare("SELECT * FROM cloud_backup_exports WHERE dataset_id=? AND location_sha256=? AND state='complete' ORDER BY data_as_of_ms DESC").all(runtime.datasetId,config.locationSha256),latest=inspected[0];if(!latest)fail('backup_export_unavailable');
  return managedReader(latest.backup_id,async readerId=>{
   const attempted=Date.now();await writer(runtime,()=>db.prepare("INSERT INTO cloud_backup_repository_status(repository_id,location_sha256,attempted_at_ms,state) VALUES(?,?,?,'running') ON CONFLICT(repository_id,location_sha256) DO UPDATE SET attempted_at_ms=excluded.attempted_at_ms,state='running',error_code=NULL").run(latest.repository_id,config.locationSha256,attempted));
   try{
    const repositoryId=await repository({readerId,signal,onPhase});if(repositoryId!==latest.repository_id||inspected.some(row=>row.repository_id!==repositoryId))fail('backup_repository_identity_mismatch');
    assertRepositoryExports(inspected,await repositoryInventory({readerId,signal,onPhase}));
    const checked=await run(['check','--read-data','--json'],{readerId,signal,onPhase}),summaries=jsonLines(checked.stdout).filter(row=>row.message_type==='summary');if(summaries.length!==1||summaries[0].num_errors!==0||summaries[0].broken_packs?.length)fail('backup_repository_check_failed');
    assertRepositoryExports(inspected,await repositoryInventory({readerId,signal,onPhase}));
    const at=Date.now();await writer(runtime,()=>{
     db.prepare("UPDATE cloud_backup_repository_status SET state='verified',full_read_verified_ms=?,error_code=NULL WHERE repository_id=? AND location_sha256=?").run(at,repositoryId,config.locationSha256);
     // Only exports captured for this actual check may acquire its evidence.
     for(const row of inspected){const updated=db.prepare("UPDATE cloud_backup_exports SET read_data_verified_ms=?,trusted=CASE WHEN restored_ms IS NOT NULL AND restore_manifest_sha256=manifest_sha256 AND restore_evidence_sha256 IS NOT NULL AND restore_instance_id IS NOT NULL AND restore_import_id IS NOT NULL THEN 1 ELSE 0 END WHERE id=? AND repository_id=? AND location_sha256=? AND state='complete' AND manifest_sha256=? AND database_sha256=?").run(at,row.id,repositoryId,config.locationSha256,row.manifest_sha256,row.database_sha256);if(updated.changes!==1)fail('backup_export_changed');db.prepare('UPDATE cloud_backup_catalog SET integrity_verified_ms=? WHERE id=? AND manifest_sha256=? AND database_sha256=?').run(at,row.backup_id,row.manifest_sha256,row.database_sha256);}
    });return{repositoryId,fullReadDataVerified:true,verifiedAtMs:at,checkedExportIds:inspected.map(row=>row.id),restoreVerified:false};
   }catch(error){await repositoryFailure(latest.repository_id,error);throw error;}
  });
 }
 async function importSnapshot(input={}){
  const existing=db.prepare('SELECT id FROM cloud_backup_catalog WHERE id=? AND dataset_id=?').get(uuid(input.backupId),runtime.datasetId);
  if(existing)return managedReader(input.backupId,readerId=>importSnapshotInner(input,readerId),{allowInvalid:true});
  if(input.bootstrap!==true||runtime.applicationIdentity)fail('backup_snapshot_unavailable');
  const counts=fingerprintCloudDatabase(db).counts;if(counts.accounts!==0||counts.workspaces!==0)fail('backup_empty_control_root_required');
  return importSnapshotInner(input,null);
 }
 async function importSnapshotInner({backupId,resticSnapshotId,snapshotStoreRoot,signal,onPhase},protectingReaderId){
  uuid(backupId);id(resticSnapshotId);const destinationRoot=io.externalDirectory(snapshotStoreRoot,runtime);if(!existsSync(path.join(destinationRoot,'.eremite-cloud-backups.json')))initializeCloudBackupStore(runtime,destinationRoot);io.storeRoot(runtime,destinationRoot);
  const preflight={readerId:protectingReaderId,signal,onPhase};
  const repositoryId=await repository(preflight),listing=jsonLines((await run(['ls','--json','--recursive',resticSnapshotId],preflight)).stdout),headers=listing.filter(row=>row.struct_type==='snapshot');
  if(headers.length!==1||headers[0].id!==resticSnapshotId||headers[0].paths?.length!==1||!headers[0].tags?.includes('eremite-dataset:'+runtime.datasetId)||!headers[0].tags?.includes('eremite-backup:'+backupId))fail('backup_export_identity_mismatch');
  const remote=headers[0].paths[0];if(typeof remote!=='string'||!remote.startsWith('/')||path.posix.normalize(remote)!==remote||!remote.endsWith('/snapshots/'+backupId)||/[\u0000-\u001f]/u.test(remote)||remote.length>4096)fail('backup_export_path_invalid');
  const manifestBytes=(await run(['dump',resticSnapshotId,remote+'/manifest.json'],{...preflight,maximumOutputBytes:64*1048576})).stdout,completeBytes=(await run(['dump',resticSnapshotId,remote+'/complete.json'],{...preflight,maximumOutputBytes:65536})).stdout;
  let manifest,complete;try{manifest=JSON.parse(manifestBytes);complete=JSON.parse(completeBytes);}catch{fail('backup_export_identity_mismatch');}
  const manifestSha=sha(manifestBytes);if(manifest.backupId!==backupId||manifest.datasetId!==runtime.datasetId||complete.backupId!==backupId||complete.datasetId!==runtime.datasetId||complete.manifestSha256!==manifestSha)fail('backup_export_identity_mismatch');id(manifest.databaseSha256);
  const blobs=io.sortedBlobs(manifest.blobs),expected=new Map([[remote+'/manifest.json',manifestBytes.length],[remote+'/complete.json',completeBytes.length]]);for(const blob of blobs)expected.set(remote+'/'+blob.relative_path,blob.byte_size);
  const fileNodes=listing.filter(row=>row.struct_type==='node'&&row.type==='file'),databaseNode=fileNodes.find(row=>row.path===remote+'/cloud.sqlite');if(!databaseNode||!Number.isSafeInteger(databaseNode.size)||databaseNode.size<1||databaseNode.size>16*1024*1048576)fail('backup_export_inventory_mismatch');expected.set(remote+'/cloud.sqlite',databaseNode.size);
  const seen=new Set();for(const row of listing.filter(row=>row.struct_type==='node')){if(typeof row.path!=='string'||path.posix.normalize(row.path)!==row.path||row.path.includes('\0')||!['file','dir'].includes(row.type)||seen.has(row.path))fail('backup_export_path_invalid');seen.add(row.path);if((row.type==='file'&&expected.get(row.path)!==row.size)||(row.type==='dir'&&![...expected.keys()].some(name=>name.startsWith(row.path+'/'))))fail('backup_export_inventory_mismatch');}if(fileNodes.length!==expected.size)fail('backup_export_inventory_mismatch');
     const restoredDirectories=new Set();for(const name of expected.keys()){const relative=name.slice(remote.length+1),parts=relative.split('/');for(let index=1;index<parts.length;index++)restoredDirectories.add(parts.slice(0,index).join('/'));}const restoredNodeCount=expected.size+restoredDirectories.size;
const target=path.join(destinationRoot,'snapshots',backupId);if(existsSync(target))fail('backup_snapshot_target_exists');
  await writer(runtime,()=>{const prior=db.prepare('SELECT * FROM cloud_backup_catalog WHERE id=?').get(backupId);if(prior&&(prior.manifest_sha256!==manifestSha||prior.database_sha256!==manifest.databaseSha256))fail('backup_catalog_identity_mismatch');if(!prior)db.prepare("INSERT INTO cloud_backup_catalog(id,dataset_id,snapshot_path,state,manifest_sha256,database_sha256,data_as_of_ms,snapshot_completed_ms) VALUES(?,?,?,'invalid',?,?,?,?)").run(backupId,runtime.datasetId,target,manifestSha,manifest.databaseSha256,manifest.dataAsOfMs,manifest.completedAtMs);});
  const work=async readerId=>{
   const stage=path.join(destinationRoot,'staging',randomUUID());mkdirSync(stage,{mode:0o700});const total=[...expected.values()].reduce((sum,value)=>sum+value,0);await reserve(readerId,destinationRoot,total*2+64*1048576);
   const snapshotStoreId=uuid(io.readJson(path.join(destinationRoot,'.eremite-cloud-backups.json'),65536).storeId),snapshotStoreLocationSha256=sha(destinationRoot);const auditBinding=Object.freeze({datasetId:runtime.datasetId,backupId,repositoryId,resticSnapshotId,snapshotStoreId,snapshotStoreLocationSha256});
   const restored=await run(['restore',resticSnapshotId+':'+remote,'--target',stage,'--verify','--json'],{readerId,signal,onPhase,auditBinding});const summaries=jsonLines(restored.stdout).filter(row=>row.message_type==='summary');if(summaries.length!==1||summaries[0].total_files!==restoredNodeCount||summaries[0].files_restored!==restoredNodeCount||summaries[0].total_bytes!==total||summaries[0].bytes_restored!==total)fail('backup_restic_restore_incomplete');
   const verified=verifyCloudSnapshot(runtime,stage,{expectedId:backupId});if(verified.manifestSha256!==manifestSha||verified.databaseSha256!==manifest.databaseSha256)fail('backup_export_identity_mismatch');
   if(existsSync(target))fail('backup_snapshot_target_exists');mkdirSync(target,{mode:0o700});for(const name of ['cloud.sqlite','manifest.json','files'])if(existsSync(path.join(stage,name)))renameSync(path.join(stage,name),path.join(target,name));io.syncDirectory(target);linkSync(path.join(stage,'complete.json'),path.join(target,'complete.json'));unlinkSync(path.join(stage,'complete.json'));rmdirSync(stage);io.syncDirectory(target);io.syncDirectory(path.dirname(target));
   const exportId=randomUUID(),confirmed=Date.now();await writer(runtime,()=>{db.prepare("UPDATE cloud_backup_catalog SET state='complete' WHERE id=? AND manifest_sha256=? AND database_sha256=?").run(backupId,manifestSha,manifest.databaseSha256);db.prepare('INSERT INTO cloud_backup_exports(id,backup_id,dataset_id,repository_id,location_sha256,restic_snapshot_id,manifest_sha256,database_sha256,data_as_of_ms,confirmed_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(repository_id,location_sha256,restic_snapshot_id) DO NOTHING').run(exportId,backupId,runtime.datasetId,repositoryId,config.locationSha256,resticSnapshotId,manifestSha,manifest.databaseSha256,manifest.dataAsOfMs,confirmed);});
   const registered=db.prepare('SELECT id FROM cloud_backup_exports WHERE repository_id=? AND location_sha256=? AND restic_snapshot_id=?').get(repositoryId,config.locationSha256,resticSnapshotId);
   const importId=randomUUID(),commandLogSha=io.hashFile(path.join(config.workDirectory,restored.commandId+'.json')).sha256;await writer(runtime,()=>db.prepare("INSERT INTO cloud_backup_repository_imports(id,export_id,dataset_id,snapshot_store_id,snapshot_store_location_sha256,command_id,command_log_sha256,completed_at_ms,state) VALUES(?,?,?,?,?,?,?,?,'complete')").run(importId,registered.id,runtime.datasetId,snapshotStoreId,snapshotStoreLocationSha256,restored.commandId,commandLogSha,Date.now()));
   return{snapshotImported:true,backupId,exportId:registered.id,importId,repositoryId,resticSnapshotId,manifestSha256:manifestSha,dataAsOfMs:manifest.dataAsOfMs,integrityVerified:true,restoreVerified:false};
  };
  return protectingReaderId?work(protectingReaderId):managedReader(backupId,work,{allowInvalid:true});
 }
 async function restoreFromRepository({backupId,resticSnapshotId,snapshotStoreRoot,targetDirectory,keyring,signal,onPhase,bootstrap=false}={}){
  const imported=await importSnapshot({backupId,resticSnapshotId,snapshotStoreRoot,signal,onPhase,bootstrap});
  const result=await restoreCloudSnapshot(runtime,{backupRoot:snapshotStoreRoot,backupId,targetDirectory,artifactRoot,keyring,signal,onPhase});
  await confirmRestoration({exportId:imported.exportId,snapshotStoreRoot,restoreInstanceId:result.restoreInstanceId});
  return{...result,repositoryId:imported.repositoryId,resticSnapshotId,exportId:imported.exportId,encryptedRepositoryRestore:true};
 }

 async function recoverReaders(){const outcomes=[];for(const row of db.prepare("SELECT * FROM cloud_backup_readers WHERE state IN ('active','uncertain')").all()){
  let owner,child;try{owner=JSON.parse(row.owner_json);child=row.child_owner_json?JSON.parse(row.child_owner_json):null;}catch{outcomes.push({readerId:row.id,state:'blocked',reason:'owner-unknown'});continue;}
  const parentState=runtime.ownerState(owner),bootDead=owner.bootId&&runtime.owner.bootId&&owner.bootId!==runtime.owner.bootId;
  const settled=child?.kind==='settled'&&Number.isSafeInteger(child.closedAtMs)&&child.closedAtMs>=row.started_at_ms;
  const childState=row.reader_kind==='file-copy'||settled?'dead':child?runtime.ownerState(child):bootDead?'dead':'unknown';
  if(parentState!=='dead'||childState!=='dead'){outcomes.push({readerId:row.id,state:'blocked',parentState,childState});continue;}
  await writer(runtime,()=>{const current=db.prepare('SELECT * FROM cloud_backup_readers WHERE id=?').get(row.id);if(current.owner_json!==row.owner_json||current.child_owner_json!==row.child_owner_json||!['active','uncertain'].includes(current.state))fail('backup_reader_changed');db.prepare("UPDATE cloud_backup_readers SET state='abandoned',finished_at_ms=?,reserved_bytes=0 WHERE id=?").run(Date.now(),row.id);});outcomes.push({readerId:row.id,state:'abandoned',evidencePreserved:true});
 }return{outcomes};}
 function status(){
  const exports=db.prepare('SELECT id,backup_id,repository_id,restic_snapshot_id,data_as_of_ms,confirmed_at_ms,read_data_verified_ms,restored_ms,trusted,state FROM cloud_backup_exports WHERE dataset_id=? AND location_sha256=? ORDER BY data_as_of_ms DESC,confirmed_at_ms DESC').all(runtime.datasetId,config.locationSha256);
  const repositoryChecks=db.prepare('SELECT repository_id,attempted_at_ms,state,full_read_verified_ms,error_code FROM cloud_backup_repository_status WHERE location_sha256=? ORDER BY attempted_at_ms DESC').all(config.locationSha256),valid=exports.filter(row=>row.state==='complete'),lastConfirmed=valid[0]?.data_as_of_ms??null,now=Date.now(),repositoryFailed=repositoryChecks.some(row=>row.state==='failed'),clockSuspicious=valid.some(row=>row.data_as_of_ms>now+300000),effective=repositoryFailed||clockSuspicious?null:lastConfirmed,age=effective===null?null:Math.max(0,now-effective);
  return{exports,repositoryChecks,lastConfirmedDataAsOfMs:lastConfirmed,effectiveDataAsOfMs:effective,effectiveRpoAgeMs:age,warning:age===null||age>12*3600000,incident:age===null||age>24*3600000,repositoryFailed,clockSuspicious,deploymentProhibited:true,backend:config.backend,independentFailureDomain:'NOT VERIFIED; requires independent host and storage evidence',productionPermissionIsolation:config.remote?'NOT VERIFIED by client; server permission evidence and independent failure domain required':'BLOCKER: local filesystem backend does not enforce append-only transfer credentials',resticVersion:RESTIC_VERSION,executableSha256:RESTIC_SHA};
 }
 function verifyTrustedExportReceipt(row){
  uuid(row.restore_instance_id);uuid(row.restore_import_id);id(row.restore_evidence_sha256);
  const proofFile=path.join(root,'restore-proofs',row.restore_instance_id+'.json');if(io.hashFile(proofFile).sha256!==row.restore_evidence_sha256)fail('backup_trusted_receipt_mismatch');
  const proof=io.readJson(proofFile,1048576),imported=db.prepare("SELECT * FROM cloud_backup_repository_imports WHERE id=? AND export_id=? AND dataset_id=? AND state='complete'").get(row.restore_import_id,row.id,runtime.datasetId);if(!imported)fail('backup_repository_restore_required');
  if(proof.formatVersion!==1||proof.kind!=='eremite-cloud-restoration-proof'||proof.datasetId!==runtime.datasetId||proof.backupId!==row.backup_id||proof.restoreId!==row.restore_instance_id||proof.sourceManifestSha256!==row.manifest_sha256||proof.sourceDatabaseSha256!==row.database_sha256||proof.sourceDataAsOfMs!==row.data_as_of_ms||proof.sourceStoreId!==imported.snapshot_store_id||proof.sourceStoreLocationSha256!==imported.snapshot_store_location_sha256||proof.completedAtMs!==row.restored_ms)fail('backup_trusted_receipt_mismatch');
  const logFile=path.join(config.workDirectory,uuid(imported.command_id)+'.json');if(io.hashFile(logFile).sha256!==imported.command_log_sha256)fail('backup_import_receipt_mismatch');const command=io.readJson(logFile,1048576);
  if(command.kind!=='restic-command'||command.commandId!==imported.command_id||command.verb!=='restore'||command.executableSha256!==RESTIC_SHA||command.exitCode!==0||command.signal!==null||command.resourceFailure!==null||command.auditBinding?.datasetId!==runtime.datasetId||command.auditBinding?.backupId!==row.backup_id||command.auditBinding?.repositoryId!==row.repository_id||command.auditBinding?.resticSnapshotId!==row.restic_snapshot_id||command.auditBinding?.snapshotStoreId!==imported.snapshot_store_id||command.auditBinding?.snapshotStoreLocationSha256!==imported.snapshot_store_location_sha256)fail('backup_import_receipt_mismatch');
  const source=verifyCloudSnapshot(runtime,path.join(root,'snapshots',row.backup_id),{expectedId:row.backup_id});if(source.manifestSha256!==row.manifest_sha256||source.databaseSha256!==row.database_sha256)fail('backup_trusted_snapshot_mismatch');return true;
 }

 function retentionState(repositoryId){
  const now=Date.now(),rows=db.prepare('SELECT * FROM cloud_backup_exports WHERE dataset_id=? AND repository_id=? AND location_sha256=? ORDER BY data_as_of_ms DESC,confirmed_at_ms DESC').all(runtime.datasetId,repositoryId,config.locationSha256);
  if(rows.length>10000)fail('backup_retention_inventory_limit');const complete=rows.filter(row=>row.state==='complete'),plan=planCloudBackupRetention(complete),reasons=[];
  const health=db.prepare('SELECT * FROM cloud_backup_repository_status WHERE repository_id=? AND location_sha256=?').get(repositoryId,config.locationSha256);
  if(!health||health.state!=='verified'||!Number.isSafeInteger(health.full_read_verified_ms)||now-health.full_read_verified_ms>7*86400000)reasons.push('repository-full-data-check-required');
  if(!complete.length||now-complete[0].data_as_of_ms>12*3600000||complete.some(row=>row.data_as_of_ms>now+300000))reasons.push('fresh-valid-export-required');
  if(!complete.some(row=>row.trusted===1))reasons.push('trusted-restore-required');
  const restoredAt=db.prepare('SELECT restored_at_ms FROM cloud_restoration_identity WHERE singleton=1').get()?.restored_at_ms??-1;
  if(rows.some(row=>row.state==='deleting'||row.state==='invalid'&&row.confirmed_at_ms>restoredAt))reasons.push('suspicious-or-unsettled-snapshot');
  if(db.prepare("SELECT 1 FROM cloud_backup_readers WHERE state IN ('active','uncertain') AND (location_sha256=? OR reader_kind='restic' AND location_sha256 IS NULL)").get(config.locationSha256))reasons.push('active-repository-reader');
  const candidates=new Set(plan.deleteExportIds);for(const row of complete.filter(row=>candidates.has(row.id)))if(db.prepare("SELECT 1 FROM cloud_backup_readers WHERE backup_id=? AND state IN ('active','uncertain')").get(row.backup_id))reasons.push('active-snapshot-reader');
  return{rows:complete,plan,reasons:[...new Set(reasons)]};
 }
 function removeSnapshot(verified,directory){
  const files=['manifest.json','cloud.sqlite','complete.json',...verified.manifest.blobs.map(row=>row.relative_path)],directories=new Set();
  for(const relative of files){const parts=relative.split('/');for(let index=1;index<parts.length;index++)directories.add(parts.slice(0,index).join('/'));io.regular(io.child(directory,relative));}
  for(const relative of files)unlinkSync(io.child(directory,relative));for(const relative of [...directories].sort((a,b)=>b.split('/').length-a.split('/').length))rmdirSync(io.child(directory,relative));rmdirSync(directory);io.syncDirectory(path.dirname(directory));
 }
 async function retention({execute=false,signal,onPhase}={}){
  if(config.role!=='maintenance')fail('backup_maintenance_identity_required',403);
  const repositoryId=await repository({signal}),initial=retentionState(repositoryId);try{assertRepositoryExports(initial.rows,await repositoryInventory({signal,onPhase}));}catch(error){await repositoryFailure(repositoryId,error);if(!execute)return{dryRun:true,repositoryId,...initial.plan,canExecute:false,reasons:[...initial.reasons,'repository-snapshot-inventory-mismatch'],productionPermissionIsolation:config.remote?'BLOCKER: independent production host/storage and maintenance acceptance required':'BLOCKER: local backend'};throw error;}if(!execute)return{dryRun:true,repositoryId,...initial.plan,canExecute:initial.reasons.length===0,reasons:initial.reasons,productionPermissionIsolation:config.remote?'BLOCKER: independent production host/storage and maintenance acceptance required':'BLOCKER: local backend'};
  if(initial.reasons.length)fail('backup_retention_blocked',423);for(const exportId of initial.plan.protectedTrustedExportIds)verifyTrustedExportReceipt(initial.rows.find(row=>row.id===exportId));if(!initial.plan.deleteExportIds.length)return{deletedExports:0,deletedLocalSnapshots:0};
  const selected=initial.rows.filter(row=>initial.plan.deleteExportIds.includes(row.id)),points=[...new Set(selected.map(row=>row.backup_id))],readers=points.map(backupId=>({backupId,id:randomUUID()}));
  const local=new Map();for(const backupId of points){const directory=path.join(root,'snapshots',backupId);if(existsSync(directory))local.set(backupId,verifyCloudSnapshot(runtime,directory,{expectedId:backupId}));}
  await writer(runtime,()=>{const current=retentionState(repositoryId);if(current.reasons.length||JSON.stringify(current.plan.deleteExportIds)!==JSON.stringify(initial.plan.deleteExportIds))fail('backup_retention_plan_changed');
   for(const row of selected)db.prepare("UPDATE cloud_backup_exports SET state='deleting' WHERE id=? AND state='complete'").run(row.id);
   for(const row of readers){db.prepare("INSERT INTO cloud_backup_readers(id,backup_id,owner_json,child_owner_json,state,started_at_ms,reader_kind,repository_id,location_sha256) VALUES(?,?,?,?,'active',?,'retention',?,?)").run(row.id,row.backupId,JSON.stringify(runtime.owner),JSON.stringify(markSettled()),Date.now(),repositoryId,config.locationSha256);if(!db.prepare("SELECT 1 FROM cloud_backup_exports WHERE backup_id=? AND state='complete'").get(row.backupId))db.prepare("UPDATE cloud_backup_catalog SET state='deleting' WHERE id=? AND state='complete'").run(row.backupId);}
  });
  const leader=readers[0].id;
  try{
   await run(['forget','--prune','--json',...selected.map(row=>id(row.restic_snapshot_id))],{readerId:leader,signal,onPhase});
   const after=await repositoryInventory({readerId:leader,signal,onPhase});if(selected.some(row=>after.has(row.restic_snapshot_id)))fail('backup_retention_incomplete');assertRepositoryExports(initial.rows.filter(row=>!initial.plan.deleteExportIds.includes(row.id)),after);
   let deletedLocalSnapshots=0;for(const backupId of points){
    const point=db.prepare('SELECT state FROM cloud_backup_catalog WHERE id=?').get(backupId);if(point.state!=='deleting')continue;
    const own=new Set(readers.map(row=>row.id));if(db.prepare("SELECT id FROM cloud_backup_readers WHERE backup_id=? AND state IN ('active','uncertain')").all(backupId).some(row=>!own.has(row.id)))fail('backup_retention_reader_active',423);
    if(local.has(backupId)){const verified=verifyCloudSnapshot(runtime,path.join(root,'snapshots',backupId),{expectedId:backupId});if(verified.manifestSha256!==local.get(backupId).manifestSha256)fail('backup_source_changed');removeSnapshot(verified,path.join(root,'snapshots',backupId));deletedLocalSnapshots++;}
   }
   await writer(runtime,()=>{const at=Date.now();for(const row of selected)db.prepare("UPDATE cloud_backup_exports SET state='deleted',trusted=0,deleted_at_ms=? WHERE id=? AND state='deleting'").run(at,row.id);for(const row of readers){db.prepare("UPDATE cloud_backup_readers SET state='complete',finished_at_ms=?,reserved_bytes=0 WHERE id=?").run(at,row.id);db.prepare("UPDATE cloud_backup_catalog SET state='deleted',trusted=0,deleted_at_ms=? WHERE id=? AND state='deleting'").run(at,row.backupId);}});
   return{deletedExports:selected.length,deletedLocalSnapshots,retainedTrustedExportIds:initial.plan.protectedTrustedExportIds,productionPermissionIsolation:config.remote?'BLOCKER: independent production host/storage and maintenance acceptance required':'BLOCKER: local backend'};
  }catch(error){await writer(runtime,()=>{for(const row of readers)db.prepare("UPDATE cloud_backup_readers SET state='failed',finished_at_ms=?,reserved_bytes=0 WHERE id=?").run(Date.now(),row.id);db.prepare("UPDATE cloud_backup_repository_status SET state='failed',error_code='backup_retention_incomplete',attempted_at_ms=? WHERE repository_id=? AND location_sha256=?").run(Date.now(),repositoryId,config.locationSha256);});throw error;}
 }
 async function confirmRestoration({exportId,snapshotStoreRoot,restoreInstanceId}={}){
  uuid(exportId);uuid(restoreInstanceId);const row=db.prepare("SELECT * FROM cloud_backup_exports WHERE id=? AND dataset_id=? AND location_sha256=? AND state='complete'").get(exportId,runtime.datasetId,config.locationSha256);if(!row)fail('backup_export_unavailable');
  const catalog=db.prepare("SELECT * FROM cloud_backup_catalog WHERE id=? AND state='complete'").get(row.backup_id);if(!catalog||catalog.trusted!==1||catalog.restore_instance_id!==restoreInstanceId||catalog.restore_manifest_sha256!==row.manifest_sha256||!catalog.restore_evidence_sha256)fail('backup_restore_proof_unavailable');
  const sourceStore=io.storeRoot(runtime,snapshotStoreRoot),sourceStoreId=uuid(io.readJson(path.join(sourceStore,'.eremite-cloud-backups.json'),65536).storeId);const imported=db.prepare("SELECT * FROM cloud_backup_repository_imports WHERE export_id=? AND dataset_id=? AND snapshot_store_id=? AND snapshot_store_location_sha256=? AND state='complete' ORDER BY completed_at_ms DESC LIMIT 1").get(exportId,runtime.datasetId,sourceStoreId,sha(sourceStore));if(!imported)fail('backup_repository_restore_required');
  const proof=verifyCloudRestorationProof(runtime,{backupRoot:snapshotStoreRoot,backupId:row.backup_id,restoreInstanceId,expectedProofSha256:catalog.restore_evidence_sha256,artifactRoot});
  if(proof.manifestSha256!==row.manifest_sha256||proof.databaseSha256!==row.database_sha256)fail('backup_restore_proof_mismatch');
  const proofs=path.join(root,'restore-proofs');if(!existsSync(proofs))mkdirSync(proofs,{mode:0o700});io.directory(proofs);const from=path.join(sourceStore,'restore-proofs',restoreInstanceId+'.json'),to=path.join(proofs,restoreInstanceId+'.json');if(from!==to&&!existsSync(to))copyFileSync(from,to,constants.COPYFILE_EXCL);if(io.hashFile(to).sha256!==proof.evidenceSha256)fail('backup_restore_proof_mismatch');const proofFd=openSync(to,'r+');try{fsyncSync(proofFd);}finally{closeSync(proofFd);}io.syncDirectory(proofs);
  await writer(runtime,()=>{const current=db.prepare('SELECT restore_instance_id,restore_evidence_sha256 FROM cloud_backup_catalog WHERE id=?').get(row.backup_id);if(current.restore_instance_id!==restoreInstanceId||current.restore_evidence_sha256!==proof.evidenceSha256)fail('backup_restore_proof_changed');db.prepare("UPDATE cloud_backup_exports SET restored_ms=?,restore_manifest_sha256=?,restore_evidence_sha256=?,restore_instance_id=?,restore_import_id=?,trusted=CASE WHEN read_data_verified_ms IS NOT NULL THEN 1 ELSE 0 END WHERE id=? AND state='complete' AND manifest_sha256=? AND database_sha256=?").run(proof.completedAtMs,proof.manifestSha256,proof.evidenceSha256,restoreInstanceId,imported.id,exportId,proof.manifestSha256,proof.databaseSha256);});
  return{restoreVerified:true,exportId,restoreInstanceId,evidenceSha256:proof.evidenceSha256,dataAsOfMs:row.data_as_of_ms,restoreDurationMs:proof.restoreDurationMs};
 }
 async function unlockNativeLocks(){
  if(config.role!=='maintenance')fail('backup_maintenance_identity_required',403);
  if(db.prepare("SELECT 1 FROM cloud_backup_readers WHERE state IN ('active','uncertain') AND (location_sha256=? OR reader_kind IN ('restic','retention') AND location_sha256 IS NULL)").get(config.locationSha256))fail('backup_native_unlock_reader_active',423);
  await writer(runtime,()=>db.prepare("UPDATE cloud_backup_repository_status SET state='failed',attempted_at_ms=?,error_code='backup_native_unlock_requires_full_check' WHERE location_sha256=?").run(Date.now(),config.locationSha256));
  await run(['unlock','--json']);return{nativeUnlockCommandComplete:true,fullDataCheckRequired:true,integrityVerified:false,removeAll:false};
 }

 return Object.freeze({initialize:async({signal,onPhase}={})=>{if(!config.remote&&readdirSync(config.repositoryDirectory).length)fail('backup_repository_requires_empty');await run(['init','--json'],{signal,onPhase});return{repositoryInitialized:true,repositoryId:await repository({signal,onPhase}),encrypted:true,productionPermissionIsolation:config.remote?'BLOCKER: independent production host/storage and maintenance acceptance required':'BLOCKER: local backend'};},transfer,checkFullData,importSnapshot,restoreFromRepository,confirmRestoration,recoverReaders,unlockNativeLocks,retention,status,validateExport:async({backupId,resticSnapshotId})=>managedReader(backupId,async readerId=>{const result=await validateExport(backupId,resticSnapshotId,{readerId});return{included:true,files:result.fileCount};})});

}

