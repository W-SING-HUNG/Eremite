// Independent maintenance authority. Never imported by business HTTP composition.
// The root-pinned OS identity and real storage permissions are the trust boundary.
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {planCloudBackupRetention} from './retention.mjs';

const RESTIC_SHA='20d4142678d0d95ec11a4759def1b73fd9190abc9ca19e4b62d067c0b387e639';
const fail=(code,status=503)=>{throw Object.assign(new Error(code),{code,status});};
const hash=value=>createHash('sha256').update(value).digest('hex');
const inside=(a,b)=>{const r=path.relative(a,b);return r===''||r!=='..'&&!r.startsWith('..'+path.sep)&&!path.isAbsolute(r);};
const uuid=value=>{if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value??''))fail('maintenance_identity_invalid');return value;};
const digest=value=>{if(!/^[0-9a-f]{64}$/u.test(value??''))fail('maintenance_identity_invalid');return value;};
const fp=s=>[s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs,s.mode,s.uid,s.gid,s.nlink].join(':');
function canonical(value){if(Array.isArray(value))return'['+value.map(canonical).join(',')+']';if(value&&typeof value==='object')return'{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';return JSON.stringify(value);}
function absolute(value){if(typeof value!=='string'||!path.isAbsolute(value)||path.resolve(value)!==value||/[\u0000-\u001f]/u.test(value)||value.split(/[\\/]/u).some(p=>p==='.'||p==='..')||value===path.parse(value).root)fail('maintenance_path_invalid');return value;}
function directory(value){for(let p=value;;p=path.dirname(p)){const s=fs.lstatSync(p);if(!s.isDirectory()||s.isSymbolicLink())fail('maintenance_unsafe_path');if(p===path.dirname(p))break;}if(fs.realpathSync(value)!==value)fail('maintenance_unsafe_path');return value;}
function trustedParents(value,owners){for(let p=path.dirname(value);;p=path.dirname(p)){const s=fs.lstatSync(p),sticky=s.uid===0&&(s.mode&0o1000)!==0;if(!s.isDirectory()||s.isSymbolicLink()||!owners.includes(s.uid)||((s.mode&0o022)!==0&&!sticky))fail('maintenance_untrusted_parent');if(p===path.dirname(p))break;}}
function plain(value,{owner,privateMode=false,rootManaged=false,minimum=1,maximum=1048576}={}){directory(path.dirname(value));const s=fs.lstatSync(value);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||s.size<minimum||s.size>maximum||owner!==undefined&&s.uid!==owner||privateMode&&(s.mode&0o077)!==0||rootManaged&&((s.mode&0o027)!==0||s.uid!==0))fail('maintenance_file_permissions');return s;}
function readJson(value,options={}){const before=plain(value,options),fd=fs.openSync(value,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);try{if(fp(fs.fstatSync(fd))!==fp(before))fail('maintenance_file_changed');const bytes=fs.readFileSync(fd);if(fp(fs.fstatSync(fd))!==fp(before))fail('maintenance_file_changed');let data;try{data=JSON.parse(bytes);}catch{fail('maintenance_json_invalid');}return{data,sha256:hash(bytes),fingerprint:fp(before)};}finally{fs.closeSync(fd);}}
function syncDirectory(value){const fd=fs.openSync(value,'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
function exclusiveJson(value,data){const fd=fs.openSync(value,'wx',0o600);try{fs.writeFileSync(fd,JSON.stringify(data,null,2)+'\n');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}syncDirectory(path.dirname(value));}
function protectedOverlap(value){for(let p=value;;p=path.dirname(p)){if(['app.sqlite','cloud.sqlite','.eremite-root.json'].some(n=>fs.existsSync(path.join(p,n))))fail('maintenance_data_root_overlap');if(p===path.dirname(p))break;}}
const specs=Object.freeze({
 init:[],inspect:[],plan:[],
 verify:['--backup-id','--snapshot-id'],
 proof:['--candidate-id'],
 promote:['--candidate-id','--confirm-snapshot','--confirm-proof'],
 approve:['--plan-id','--confirm-plan','--confirm-protected'],
 apply:['--plan-id','--approval-id','--confirm-plan'],
 finalize:['--operation-id','--confirm-protected'],
 reconcile:['--operation-id','--confirm-protected'],
});
export function parseCloudMaintenanceArguments(argv){
 if(!Array.isArray(argv))fail('maintenance_argument_invalid');let [command,...args]=argv;if(!command||command.startsWith('--')){command='inspect';args=argv;}
 if(!Object.hasOwn(specs,command))fail('maintenance_command_invalid');const allowed=['--configuration',...specs[command]],options={};
 for(let i=0;i<args.length;i+=2){const key=args[i],value=args[i+1];if(!allowed.includes(key)||Object.hasOwn(options,key)||typeof value!=='string'||!value||value.startsWith('--')||/[\u0000-\u001f]/u.test(value))fail('maintenance_argument_invalid');options[key]=value;}
 if(allowed.some(key=>!options[key]))fail('maintenance_argument_invalid');absolute(options['--configuration']);
 for(const key of ['--backup-id','--candidate-id','--plan-id','--approval-id','--operation-id'])if(options[key])uuid(options[key]);
 for(const key of ['--snapshot-id','--confirm-snapshot','--confirm-proof','--confirm-plan','--confirm-protected'])if(options[key])digest(options[key]);
 return{command,options};
}
let hostProcConfiguration=null;
function assertHostProc(c=hostProcConfiguration){
 if(!c||!/^pid:\[\d+\]$/u.test(c.pidNamespace??''))fail('maintenance_process_visibility_required');
 try{
  if(fs.readlinkSync('/proc/self/ns/pid')!==c.pidNamespace)fail('maintenance_pid_namespace_mismatch');
  for(const name of ['uid_map','gid_map']){const lines=fs.readFileSync('/proc/self/'+name,'utf8').trim().split(/\n/u).map(line=>line.trim().split(/\s+/u));if(lines.length!==1||lines[0].join(' ')!=='0 0 4294967295')fail('maintenance_user_namespace_unverified');}
  const mounts=fs.readFileSync('/proc/self/mountinfo','utf8').trim().split(/\n/u).map(line=>{const f=line.split(' '),i=f.indexOf('-');if(i<6||f.length<i+4)fail('maintenance_process_visibility_required');return{root:f[3],point:f[4],type:f[i+1],options:[...f[5].split(','),...f[i+3].split(',')]};});
  const proc=mounts.filter(m=>m.point==='/proc');if(proc.length!==1||proc[0].type!=='proc'||proc[0].root!=='/'||Number(fs.statfsSync('/proc').type)!==0x9fa0)fail('maintenance_process_visibility_required');
  if(proc[0].options.some(option=>option.startsWith('hidepid=')&&!['hidepid=0','hidepid=off'].includes(option)||option.startsWith('subset=')))fail('maintenance_process_visibility_required');
  if(mounts.some(m=>/^\/proc\/(?:[0-9]+|self|thread-self)(?:\/|$)/u.test(m.point)))fail('maintenance_process_visibility_required');
  const status=fs.readFileSync('/proc/1/status','utf8'),uids=status.match(/^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/mu),stat=fs.readFileSync('/proc/1/stat','utf8'),parts=stat.slice(stat.lastIndexOf(')')+2).trim().split(/\s+/u);
  if(!uids||uids.slice(1).some(value=>value!=='0')||!/^1 \(/u.test(stat)||parts.length<20||!/^\d+$/u.test(parts[19]))fail('maintenance_process_visibility_required');
 }catch(error){if(/^maintenance_/u.test(error.code??''))throw error;fail('maintenance_process_visibility_required');}
}
function trustedProgram(c){
 trustedParents(c.artifactRoot,[0]);const root=fs.lstatSync(c.artifactRoot);if(root.uid!==0||root.isSymbolicLink()||!root.isDirectory()||(root.mode&0o022)!==0)fail('maintenance_artifact_permissions');
 trustedParents(process.execPath,[0]);const node=plain(process.execPath,{owner:0,maximum:1024*1048576});if((node.mode&0o6022)!==0)fail('maintenance_node_identity_invalid');
}
function trustedReleaseTree(root){
 // verifyCloudArtifact already hashes every included file. This pass checks only
 // OS ownership/modes, including build-info.json and empty directories.
 let count=0;function visit(filename){if(++count>100000)fail('maintenance_artifact_entry_limit');const s=fs.lstatSync(filename);if(s.uid!==0||(s.mode&0o6022)!==0||s.isSymbolicLink()||!(s.isDirectory()||s.isFile())||s.isFile()&&s.nlink!==1)fail('maintenance_artifact_permissions');if(s.isDirectory())for(const name of fs.readdirSync(filename))visit(path.join(filename,name));}visit(root);
}

function configuration(filename){
 if(process.platform!=='linux'||process.arch!=='x64')fail('maintenance_platform_unverified');if(process.getuid()===0||process.getuid()!==process.geteuid()||process.getgid()===0||process.getgid()!==process.getegid()||process.getgroups().some(group=>group!==process.getgid()))fail('maintenance_dedicated_identity_required');
 const status=fs.readFileSync('/proc/self/status','utf8');for(const name of ['CapEff','CapPrm','CapInh','CapAmb']){const value=status.match(new RegExp('^'+name+':\\s*([0-9a-f]+)$','mu'))?.[1];if(!value||BigInt('0x'+value)!==0n)fail('maintenance_capabilities_forbidden');}if(status.match(/^NoNewPrivs:\s*(\d+)$/mu)?.[1]!=='1')fail('maintenance_no_new_privileges_required');
 trustedParents(filename,[0]);const read=readJson(filename,{rootManaged:true,maximum:65536}),c=read.data;
 const fields=['formatVersion','kind','authorityUid','storageUid','transferUid','authorityRoot','repositoryDirectory','repositoryId','datasetId','executable','executableSha256','passwordFile','recoveryProfileFile','keysFile','artifactRoot','storageWindowFile','pidNamespace'];
 if(c.formatVersion!==1||c.kind!=='eremite-cloud-maintenance'||Object.keys(c).some(k=>!fields.includes(k))||fields.some(k=>c[k]===undefined)||![c.authorityUid,c.storageUid,c.transferUid].every(n=>Number.isSafeInteger(n)&&n>0)||new Set([c.authorityUid,c.storageUid,c.transferUid]).size!==3||c.authorityUid!==process.getuid()||c.executableSha256!==RESTIC_SHA)fail('maintenance_configuration_invalid');
 const uids=status.match(/^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/mu),gids=status.match(/^Gid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/mu);if(!uids||!gids||uids.slice(1).some(value=>Number(value)!==c.authorityUid)||gids.slice(1).some(value=>Number(value)!==process.getgid()))fail('maintenance_dedicated_identity_required');
 digest(c.repositoryId);uuid(c.datasetId);if(!/^pid:\[\d+\]$/u.test(c.pidNamespace??''))fail('maintenance_configuration_invalid');assertHostProc(c);hostProcConfiguration=c;
 for(const k of ['authorityRoot','repositoryDirectory','executable','passwordFile','recoveryProfileFile','keysFile','artifactRoot','storageWindowFile'])absolute(c[k]);
 for(const p of [c.authorityRoot,c.repositoryDirectory,c.artifactRoot])directory(p);
 if(path.resolve(import.meta.dirname,'../..')!==c.artifactRoot)fail('maintenance_release_entry_required');trustedProgram(c);
 const roots=[c.authorityRoot,c.repositoryDirectory,c.artifactRoot];for(let a=0;a<roots.length;a++)for(let b=a+1;b<roots.length;b++)if(inside(roots[a],roots[b])||inside(roots[b],roots[a]))fail('maintenance_root_overlap');
 for(const p of [c.authorityRoot,c.repositoryDirectory])protectedOverlap(p);
 for(const p of [filename,c.passwordFile,c.recoveryProfileFile,c.keysFile,c.storageWindowFile])for(const root of roots)if(inside(root,p))fail('maintenance_credential_overlap');
 const selectedRoots=process.env.EREMITE_PROTECTED_LOCAL_ROOTS;if(selectedRoots){let values;try{values=JSON.parse(selectedRoots);}catch{fail('maintenance_protected_roots_invalid');}if(!Array.isArray(values))fail('maintenance_protected_roots_invalid');for(const root of values){absolute(root);for(const p of [...roots,filename,c.passwordFile,c.recoveryProfileFile,c.keysFile,c.storageWindowFile])if(inside(root,p)||inside(p,root))fail('maintenance_protected_root');}}
 trustedParents(c.authorityRoot,[0,c.authorityUid]);const ar=fs.lstatSync(c.authorityRoot);if(ar.uid!==c.authorityUid||(ar.mode&0o077)!==0)fail('maintenance_authority_permissions');
 for(const p of [c.passwordFile,c.recoveryProfileFile,c.keysFile]){trustedParents(p,[0,c.authorityUid]);const s=plain(p,{privateMode:true,maximum:65536});if(![0,c.authorityUid].includes(s.uid))fail('maintenance_credential_permissions');}
 const recovery=readJson(c.recoveryProfileFile,{privateMode:true,maximum:65536}).data;if(recovery.backend!=='rest-append-only'||recovery.role!=='transfer'||recovery.executableSha256!==RESTIC_SHA||recovery.executable!==c.executable)fail('maintenance_recovery_profile_invalid');
 const executable=plain(c.executable,{owner:0,maximum:1024*1048576});trustedParents(c.executable,[0]);if((executable.mode&0o6022)!==0||hash(fs.readFileSync(c.executable))!==RESTIC_SHA)fail('maintenance_executable_identity_mismatch');
 trustedParents(c.storageWindowFile,[0]);
 return Object.freeze({...c,configurationFile:filename,configurationSha256:read.sha256,executableFingerprint:fp(executable)});
}
function rootIdentity(){return fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();}
function processOwner(pid,group=false){const text=fs.readFileSync('/proc/'+pid+'/stat','utf8'),parts=text.slice(text.lastIndexOf(')')+2).trim().split(/\s+/u);return{kind:group?'process-group':'process',bootId:rootIdentity(),pid,startTicks:parts[19],pgid:Number(parts[2])};}
function processGroupGone(owner){
 assertHostProc();
 if(owner?.kind==='settled')return true;if(owner?.bootId&&owner.bootId!==rootIdentity())return true;
 if(owner?.kind==='process'){try{const actual=processOwner(owner.pid);return actual.startTicks!==owner.startTicks;}catch(error){if(error.code==='ENOENT'||error.code==='ESRCH')return true;fail('maintenance_process_visibility_required');}}
 if(owner?.kind!=='process-group'||!Number.isSafeInteger(owner.pid)||owner.pgid!==owner.pid)fail('maintenance_process_identity_unknown');
 for(const name of fs.readdirSync('/proc')){if(!/^\d+$/u.test(name))continue;try{const text=fs.readFileSync('/proc/'+name+'/stat','utf8'),parts=text.slice(text.lastIndexOf(')')+2).trim().split(/\s+/u);if(Number(parts[2])===owner.pgid)return false;}catch(error){if(error.code!=='ENOENT'&&error.code!=='ESRCH')fail('maintenance_process_visibility_required');}}
 return true;
}
function noStorageProcesses(c){assertHostProc(c);for(const name of fs.readdirSync('/proc')){if(!/^\d+$/u.test(name))continue;try{const text=fs.readFileSync('/proc/'+name+'/status','utf8'),uids=text.match(/^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/mu);if(!uids)fail('maintenance_process_visibility_required');if(uids.slice(1).map(Number).includes(c.storageUid))fail('maintenance_storage_process_active');}catch(error){if(error.code!=='ENOENT'&&error.code!=='ESRCH')throw error;}}}
function repositoryTree(c,write){
 directory(c.repositoryDirectory);if(write)trustedParents(c.repositoryDirectory,[0,c.authorityUid]);let entries=0;
 function walk(p){if(++entries>100000)fail('maintenance_repository_entry_limit');const s=fs.lstatSync(p);if(s.isSymbolicLink()||!(s.isFile()||s.isDirectory())||s.isFile()&&s.nlink!==1)fail('maintenance_repository_unsafe');
  if(write){if(s.uid!==c.authorityUid||(s.mode&0o077)!==0||(s.mode&(s.isDirectory()?0o700:0o600))!==(s.isDirectory()?0o700:0o600))fail('maintenance_storage_write_switch_required');}
  else if(s.uid!==c.storageUid||s.gid!==process.getgid()||(s.mode&0o027)!==0||(s.mode&(s.isDirectory()?0o050:0o040))!==(s.isDirectory()?0o050:0o040))fail('maintenance_storage_read_only_required');
  if(s.isDirectory())for(const name of fs.readdirSync(p))walk(path.join(p,name));
 }
 walk(c.repositoryDirectory);return{entries,mode:write?'exclusive-maintenance':'read-only-maintenance'};
}
function openLedger(c,{initialize=false,readOnly=false}={}){
 const filename=path.join(c.authorityRoot,'authority.sqlite');if(initialize){if(fs.readdirSync(c.authorityRoot).length)fail('maintenance_init_requires_empty_root');fs.mkdirSync(path.join(c.authorityRoot,'commands'),{mode:0o700});fs.mkdirSync(path.join(c.authorityRoot,'exercises'),{mode:0o700});}else plain(filename,{owner:c.authorityUid,privateMode:true,maximum:256*1048576});
 for(const suffix of ['-wal','-shm'])if(fs.existsSync(filename+suffix))plain(filename+suffix,{owner:c.authorityUid,privateMode:true,minimum:0,maximum:256*1048576});
 const db=new DatabaseSync(filename,{readOnly,enableForeignKeyConstraints:true});
 try{db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');if(initialize){fs.chmodSync(filename,0o600);db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
 CREATE TABLE maintenance_metadata(singleton INTEGER PRIMARY KEY CHECK(singleton=1),format_version INTEGER NOT NULL,repository_id TEXT NOT NULL,dataset_id TEXT NOT NULL,revision INTEGER NOT NULL,last_observed_ms INTEGER NOT NULL,anchor_candidate_id TEXT);
 CREATE TABLE maintenance_candidates(id TEXT PRIMARY KEY,snapshot_id TEXT NOT NULL UNIQUE,backup_id TEXT NOT NULL,verified_at_ms INTEGER NOT NULL,promoted_at_ms INTEGER,deleted_at_ms INTEGER,snapshot_json TEXT NOT NULL,restoration_json TEXT NOT NULL,proof_sha256 TEXT NOT NULL,manifest_sha256 TEXT NOT NULL,database_sha256 TEXT NOT NULL,business_sha256 TEXT NOT NULL,data_as_of_ms INTEGER NOT NULL,control_root TEXT NOT NULL,input_root TEXT NOT NULL,target_root TEXT NOT NULL,restore_instance_id TEXT NOT NULL,state TEXT NOT NULL);
 CREATE TABLE maintenance_plans(id TEXT PRIMARY KEY,created_at_ms INTEGER NOT NULL,revision INTEGER NOT NULL,inventory_sha256 TEXT NOT NULL,anchor_candidate_id TEXT,anchor_snapshot_id TEXT,plan_sha256 TEXT NOT NULL,json TEXT NOT NULL,state TEXT NOT NULL);
 CREATE TABLE maintenance_approvals(id TEXT PRIMARY KEY,plan_id TEXT NOT NULL UNIQUE REFERENCES maintenance_plans(id),approved_at_ms INTEGER NOT NULL,expires_at_ms INTEGER NOT NULL,used_at_ms INTEGER,plan_sha256 TEXT NOT NULL);
 CREATE TABLE maintenance_operations(id TEXT PRIMARY KEY,purpose TEXT NOT NULL,state TEXT NOT NULL,started_at_ms INTEGER NOT NULL,finished_at_ms INTEGER,owner_json TEXT NOT NULL,child_owner_json TEXT NOT NULL,json TEXT NOT NULL,error_code TEXT);`);db.prepare('INSERT INTO maintenance_metadata VALUES(1,1,?,?,0,?,NULL)').run(c.repositoryId,c.datasetId,Date.now());syncDirectory(c.authorityRoot);}
  else if(!readOnly)db.exec('PRAGMA synchronous=FULL;');
  const m=db.prepare('SELECT * FROM maintenance_metadata WHERE singleton=1').get();if(!m||m.format_version!==1||m.repository_id!==c.repositoryId||m.dataset_id!==c.datasetId)fail('maintenance_ledger_identity_mismatch');if(!Number.isSafeInteger(m.last_observed_ms)||Date.now()+1000<m.last_observed_ms)fail('maintenance_clock_suspicious');return db;
 }catch(error){db.close();throw error;}
}
function transaction(db,work){if(db.isTransaction)fail('maintenance_transaction_invalid');db.exec('BEGIN IMMEDIATE');try{const value=work();db.exec('COMMIT');return value;}catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}}
const meta=db=>db.prepare('SELECT * FROM maintenance_metadata WHERE singleton=1').get();
const active=db=>db.prepare("SELECT * FROM maintenance_operations WHERE state IN ('running','applying','awaiting-revoke','interrupted') ORDER BY started_at_ms").all();
function idle(db,ignored){if(active(db).some(row=>row.id!==ignored))fail('maintenance_operation_pending',423);}
function advance(db){db.prepare('UPDATE maintenance_metadata SET revision=revision+1,last_observed_ms=? WHERE singleton=1').run(Date.now());}
function beginOperation(db,purpose,data,state='running'){return transaction(db,()=>{idle(db);const id=randomUUID();db.prepare('INSERT INTO maintenance_operations(id,purpose,state,started_at_ms,owner_json,child_owner_json,json) VALUES(?,?,?,?,?,?,?)').run(id,purpose,state,Date.now(),JSON.stringify(processOwner(process.pid)),JSON.stringify({kind:'settled'}),JSON.stringify(data));return id;});}
function claimOperation(db,operation){
 // OS death checks precede this transaction. Compare the exact observed owner
 // and child record so another finalizer cannot steal a newly claimed reader.
 transaction(db,()=>{
  idle(db,operation.id);
  const current=db.prepare('SELECT owner_json,child_owner_json,state FROM maintenance_operations WHERE id=?').get(operation.id);
  if(!current||current.owner_json!==operation.owner_json||current.child_owner_json!==operation.child_owner_json||current.state!==operation.state)fail('maintenance_operation_owner_changed',423);
  const changed=db.prepare("UPDATE maintenance_operations SET owner_json=?,child_owner_json=?,state='interrupted' WHERE id=? AND owner_json=? AND child_owner_json=? AND state=?").run(JSON.stringify(processOwner(process.pid)),JSON.stringify({kind:'settled'}),operation.id,operation.owner_json,operation.child_owner_json,operation.state);
  if(changed.changes!==1)fail('maintenance_operation_owner_changed',423);
 });
}
function childSettled(db,id){const row=db.prepare('SELECT child_owner_json FROM maintenance_operations WHERE id=?').get(id);if(!row)return false;try{return JSON.parse(row.child_owner_json).kind==='settled';}catch{return false;}}
function requireChildSettled(db,id){if(!childSettled(db,id))fail('maintenance_previous_child_unsettled',423);}
function operationState(db,id,state,errorCode=null){transaction(db,()=>db.prepare('UPDATE maintenance_operations SET state=?,finished_at_ms=?,error_code=? WHERE id=?').run(state,['complete','failed','settled-interrupted'].includes(state)?Date.now():null,errorCode,id));}
function decoded(row){return row?JSON.parse(row.json):null;}
function candidateView(row){return{candidateId:row.id,resticSnapshotId:row.snapshot_id,backupId:row.backup_id,proofSha256:row.proof_sha256,dataAsOfMs:row.data_as_of_ms,promoted:row.promoted_at_ms!==null,deleted:row.deleted_at_ms!==null,state:row.state,controlRoot:row.control_root,inputRoot:row.input_root,targetDirectory:row.target_root,restoreInstanceId:row.restore_instance_id};}
function inspectState(c,db){const m=meta(db),rows=db.prepare('SELECT * FROM maintenance_candidates ORDER BY verified_at_ms,id').all(),anchor=rows.find(r=>r.id===m.anchor_candidate_id);return{repositoryId:c.repositoryId,datasetId:c.datasetId,revision:m.revision,protectedSnapshotId:anchor?.snapshot_id??null,candidates:rows.map(candidateView),pendingOperations:active(db).map(r=>({operationId:r.id,purpose:r.purpose,state:r.state,owner:JSON.parse(r.owner_json),childOwner:JSON.parse(r.child_owner_json)})),productionReady:false,independentFailureDomain:'BLOCKER; requires independently administered physical devices and evidence'};}
function assertConfigurationUnchanged(c){if(readJson(c.configurationFile,{rootManaged:true,maximum:65536}).sha256!==c.configurationSha256)fail('maintenance_configuration_changed');}
async function childRun(c,db,executable,args,{operationId,signal,onPhase,verb,node=false,maximumOutputBytes=32*1048576,timeoutMs=1800000}={}){
 assertConfigurationUnchanged(c);if(signal?.aborted)fail('maintenance_cancelled');const commandId=randomUUID(),logFile=path.join(c.authorityRoot,'commands',commandId+'.json'),started=Date.now(),out=[],err=[];let fd,child,result,closed,forced=null,stdoutBytes=0,stderrBytes=0,timer,killTimer;
 const env={PATH:'/usr/bin:/bin',HOME:c.authorityRoot,TMPDIR:c.authorityRoot,TMP:c.authorityRoot,TEMP:c.authorityRoot,GOMAXPROCS:'2',GOGC:'50',GOMEMLIMIT:'256MiB',RESTIC_READ_CONCURRENCY:'1',TZ:'UTC',LANG:'C.UTF-8'};
 const stop=code=>{forced??=code;if(child&&Number.isSafeInteger(child.pid)&&child.pid>0&&child.exitCode===null){try{process.kill(-child.pid,'SIGTERM');}catch(error){if(error.code!=='ESRCH')throw error;}killTimer??=setTimeout(()=>{try{process.kill(-child.pid,'SIGKILL');}catch(error){if(error.code!=='ESRCH')throw error;}},1000);}};
 const abort=()=>stop('maintenance_cancelled');
 try{
  if(!operationId)fail('maintenance_operation_identity_required');
  transaction(db,()=>{
   const operation=db.prepare('SELECT owner_json,child_owner_json,state FROM maintenance_operations WHERE id=?').get(operationId);
   if(!operation||operation.owner_json!==JSON.stringify(processOwner(process.pid))||!['running','applying','awaiting-revoke','interrupted'].includes(operation.state))fail('maintenance_operation_owner_changed',423);
   if(JSON.parse(operation.child_owner_json).kind!=='settled')fail('maintenance_previous_child_unsettled',423);
   const changed=db.prepare('UPDATE maintenance_operations SET child_owner_json=? WHERE id=? AND owner_json=? AND child_owner_json=? AND state=?').run(JSON.stringify({kind:'unknown',bootId:rootIdentity()}),operationId,operation.owner_json,operation.child_owner_json,operation.state);
   if(changed.changes!==1)fail('maintenance_operation_owner_changed',423);
  });
  if(node){const s=plain(executable,{owner:0,maximum:1024*1048576});if((s.mode&0o6022)!==0)fail('maintenance_node_identity_invalid');fd=fs.openSync(executable,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);}
  else{fd=fs.openSync(c.executable,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);if(fp(fs.fstatSync(fd))!==c.executableFingerprint)fail('maintenance_executable_identity_mismatch');}
  child=spawn('/proc/self/fd/3',args,{env,cwd:c.authorityRoot,stdio:['ignore','pipe','pipe',fd],detached:true,windowsHide:true});fs.closeSync(fd);fd=undefined;
  closed=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(exitCode,signal)=>resolve({exitCode,signal}));});closed.catch(()=>{});
  child.stdout.on('data',bytes=>{stdoutBytes+=bytes.length;if(stdoutBytes>maximumOutputBytes){stop('maintenance_output_limit');return;}out.push(bytes);});child.stderr.on('data',bytes=>{stderrBytes+=bytes.length;if(stderrBytes>1048576){stop('maintenance_output_limit');return;}err.push(bytes);});
  signal?.addEventListener('abort',abort,{once:true});timer=setTimeout(()=>stop('maintenance_timeout'),timeoutMs);if(signal?.aborted)abort();
  let owner;try{owner=processOwner(child.pid,true);if(owner.pgid!==child.pid)fail('maintenance_process_identity_unknown');}catch(error){if(error.code==='ENOENT'||error.code==='ESRCH'){if(!Number.isSafeInteger(child.pid)||child.pid<1)fail('maintenance_process_identity_unknown');owner={kind:'process-group',bootId:rootIdentity(),pid:child.pid,pgid:child.pid,startTicks:null,leaderExitedBeforeCapture:true};if(operationId)transaction(db,()=>db.prepare('UPDATE maintenance_operations SET child_owner_json=? WHERE id=?').run(JSON.stringify(owner),operationId));result=await closed;}else{stop('maintenance_process_identity_unknown');await closed;throw error;}}
  if(operationId)transaction(db,()=>db.prepare('UPDATE maintenance_operations SET child_owner_json=? WHERE id=?').run(JSON.stringify(owner),operationId));
  if(!result&&onPhase)await onPhase({phase:'native-started',verb,operationId:operationId??null,pid:child.pid,commandId});
  result??=await closed;clearTimeout(timer);clearTimeout(killTimer);signal?.removeEventListener('abort',abort);
  if(owner.kind!=='settled'&&!processGroupGone(owner)){
   try{process.kill(-owner.pgid,'SIGTERM');}catch(error){if(error.code!=='ESRCH')throw error;}
   for(let attempt=0;attempt<10&&!processGroupGone(owner);attempt++)await new Promise(resolve=>setTimeout(resolve,100));
   if(!processGroupGone(owner)){try{process.kill(-owner.pgid,'SIGKILL');}catch(error){if(error.code!=='ESRCH')throw error;}for(let attempt=0;attempt<10&&!processGroupGone(owner);attempt++)await new Promise(resolve=>setTimeout(resolve,100));}
   if(!processGroupGone(owner))fail('maintenance_child_group_unsettled');forced??='maintenance_child_group_unsettled';
  }
  if(operationId)transaction(db,()=>db.prepare('UPDATE maintenance_operations SET child_owner_json=? WHERE id=?').run(JSON.stringify({kind:'settled'}),operationId));
  if(forced)fail(forced);if(result.exitCode!==0)throw Object.assign(new Error('maintenance_native_failed'),{code:'maintenance_native_failed',exitCode:result.exitCode,signal:result.signal});
  return{...result,stdout:Buffer.concat(out),commandId};
 }catch(error){if(child&&child.exitCode===null&&child.signalCode===null){stop('maintenance_native_failed');await closed?.catch(()=>{});}throw error;}
 finally{if(fd!==undefined)fs.closeSync(fd);clearTimeout(timer);clearTimeout(killTimer);signal?.removeEventListener('abort',abort);let stderr=Buffer.concat(err).toString('utf8').slice(0,1048576);try{const secret=fs.readFileSync(c.passwordFile,'utf8').trim();if(secret)stderr=stderr.split(secret).join('[REDACTED]');}catch{}
  exclusiveJson(logFile,{formatVersion:1,kind:'independent-maintenance-command',commandId,operationId:operationId??null,verb,startedAtMs:started,completedAtMs:Date.now(),exitCode:result?.exitCode??null,signal:result?.signal??null,resourceFailure:forced,stdoutBytes,stdoutSha256:hash(Buffer.concat(out)),stderr,bodyOutputRecorded:false});
 }
}
const native=(c,db,verb,args=[],options={})=>childRun(c,db,c.executable,['--repo',c.repositoryDirectory,'--password-file',c.passwordFile,'--no-cache',...(options.write?[]:['--no-lock']),verb,...args],{...options,verb});
function json(bytes){try{return JSON.parse(bytes.toString('utf8'));}catch{fail('maintenance_native_output_invalid');}}
async function inventory(c,db,options={}){
 const config=json((await native(c,db,'cat',['config'],options)).stdout);if(config.version!==2||config.id!==c.repositoryId)fail('maintenance_repository_identity_mismatch');
 let rows=json((await native(c,db,'snapshots',['--json'],options)).stdout);if(rows===null)rows=[];if(!Array.isArray(rows)||rows.length>100000)fail('maintenance_inventory_invalid');const ids=new Set();
 for(const r of rows){digest(r.id);if(ids.has(r.id)||r.paths!==undefined&&(!Array.isArray(r.paths)||r.paths.some(v=>typeof v!=='string'))||r.tags!==undefined&&(!Array.isArray(r.tags)||r.tags.some(v=>typeof v!=='string')))fail('maintenance_inventory_invalid');ids.add(r.id);}
 rows.sort((a,b)=>a.id.localeCompare(b.id));return{rows,sha256:hash(canonical(rows))};
}
async function fullCheck(c,db,options={}){const output=(await native(c,db,'check',['--read-data','--json'],options)).stdout;let rows;try{rows=output.toString('utf8').split(/\r?\n/u).filter(Boolean).map(line=>JSON.parse(line));}catch{fail('maintenance_native_output_invalid');}const summaries=rows.filter(r=>r.message_type==='summary');if(summaries.length!==1||summaries[0].num_errors!==0||summaries[0].broken_packs?.length)fail('maintenance_repository_check_failed');return{fullReadDataVerified:true};}
function snapshotIdentity(c,row,backupId){if(!row||!Array.isArray(row.paths)||!Array.isArray(row.tags)||row.paths.length!==1||typeof row.paths[0]!=='string'||!row.paths[0].startsWith('/')||path.posix.normalize(row.paths[0])!==row.paths[0]||!row.paths[0].endsWith('/snapshots/'+backupId)||!row.tags.includes('eremite-cloud-v1')||!row.tags.includes('eremite-dataset:'+c.datasetId)||!row.tags.includes('eremite-backup:'+backupId))fail('maintenance_snapshot_identity_mismatch');if(Date.parse(row.time)>Date.now()+300000)fail('maintenance_snapshot_time_suspicious');}
function selected(db,id){const r=db.prepare('SELECT * FROM maintenance_candidates WHERE id=?').get(id);if(!r||r.state!=='verified'||r.deleted_at_ms!==null)fail('maintenance_candidate_unavailable');return r;}
function anchor(db){const id=meta(db).anchor_candidate_id;if(!id)fail('maintenance_trusted_anchor_required');return selected(db,id);}
async function proof(c,db,row){
 Object.assign(process.env,{EREMITE_RUNTIME_TARGET:'cloud',EREMITE_DATA_DIR:row.control_root,EREMITE_DATASET_ID:c.datasetId});
 const {openCloudOperationalConnection}=await import('../runtime/data.mjs');const {verifyCloudRestorationProof}=await import('./restore.mjs');const {createCloudRestic}=await import('./restic.mjs');
 const runtime=openCloudOperationalConnection({purpose:'restore-inspect'});
 try{const checked=verifyCloudRestorationProof(runtime,{backupRoot:row.input_root,backupId:row.backup_id,restoreInstanceId:row.restore_instance_id,expectedProofSha256:row.proof_sha256,artifactRoot:c.artifactRoot});
  const operator=createCloudRestic(runtime,{backupRoot:row.input_root,artifactRoot:c.artifactRoot,configurationFile:c.recoveryProfileFile});const exports=operator.status().exports;
  if(!exports.some(e=>e.repository_id===c.repositoryId&&e.restic_snapshot_id===row.snapshot_id&&e.backup_id===row.backup_id&&e.trusted===1&&e.state==='complete'))fail('maintenance_recovery_repository_mismatch');
  const body=readJson(path.join(row.input_root,'restore-proofs',row.restore_instance_id+'.json'),{privateMode:true,maximum:1048576}).data;
  if(checked.manifestSha256!==row.manifest_sha256||checked.databaseSha256!==row.database_sha256||checked.evidenceSha256!==row.proof_sha256||body.targetDirectory!==row.target_root||body.business?.sha256!==row.business_sha256||body.sourceDataAsOfMs!==row.data_as_of_ms)fail('maintenance_evidence_mismatch');
  return{candidateId:row.id,proofSha256:checked.evidenceSha256,manifestSha256:checked.manifestSha256,databaseSha256:checked.databaseSha256,businessSha256:body.business.sha256,dataAsOfMs:body.sourceDataAsOfMs,proofVerified:true,repositoryId:c.repositoryId};
 }finally{await runtime.closeWhenIdle();}
}
async function proofChild(c,db,row,options={}){const result=await childRun(c,db,process.execPath,[path.join(c.artifactRoot,'scripts/cloud-maintenance.mjs'),'proof','--configuration',c.configurationFile,'--candidate-id',row.id],{...options,node:true,verb:'proof'});const p=json(result.stdout);if(!p.proofVerified||p.candidateId!==row.id||p.proofSha256!==row.proof_sha256||p.repositoryId!==c.repositoryId)fail('maintenance_evidence_mismatch');return p;}
async function restore(c,db,backupId,snapshotId,options={}){
 const id=randomUUID(),base=path.join(c.authorityRoot,'exercises',id);fs.mkdirSync(base,{mode:0o700});syncDirectory(path.dirname(base));const roots={controlRoot:path.join(base,'control'),inputRoot:path.join(base,'input'),targetDirectory:path.join(base,'restored')};
 const args=[path.join(c.artifactRoot,'scripts/cloud-recovery.mjs'),'restore','--control-root',roots.controlRoot,'--dataset-id',c.datasetId,'--backup-id',backupId,'--snapshot-id',snapshotId,'--backup-root',roots.inputRoot,'--target',roots.targetDirectory,'--artifact',c.artifactRoot,'--profile',c.recoveryProfileFile,'--keys-file',c.keysFile];
 const result=json((await childRun(c,db,process.execPath,args,{...options,node:true,verb:'recovery',maximumOutputBytes:1048576})).stdout);
 if(!result.recoveryComplete||!result.fullReadDataVerified||!result.restoreVerified||!result.exportTrusted||result.primaryDatabaseRead!==false||result.localSourceRead!==false||result.backupId!==backupId||result.resticSnapshotId!==snapshotId||!Number.isSafeInteger(result.sourceDataAsOfMs)||result.sourceDataAsOfMs>Date.now()+300000)fail('maintenance_actual_recovery_required');
 const raw=readJson(path.join(roots.inputRoot,'restore-proofs',uuid(result.restoreInstanceId)+'.json'),{privateMode:true,maximum:1048576});if(raw.sha256!==result.proofSha256)fail('maintenance_evidence_mismatch');
 return{roots,result,raw:raw.data};
}
async function verifyCandidate(c,db,backupId,snapshotId,options){
 idle(db);repositoryTree(c,false);if(db.prepare('SELECT 1 FROM maintenance_candidates WHERE snapshot_id=?').get(snapshotId))fail('maintenance_candidate_exists');
 const operationId=beginOperation(db,'verify',{backupId,snapshotId});
 try{const before=await inventory(c,db,{...options,operationId}),header=before.rows.find(r=>r.id===snapshotId);snapshotIdentity(c,header,backupId);const recovered=await restore(c,db,backupId,snapshotId,{...options,operationId});
  const after=await inventory(c,db,{...options,operationId});if(canonical(after.rows.find(r=>r.id===snapshotId))!==canonical(header))fail('maintenance_snapshot_changed');
  const candidateId=randomUUID(),p=recovered.raw;
  transaction(db,()=>db.prepare("INSERT INTO maintenance_candidates VALUES(?,?,?,?,NULL,NULL,?,?,?,?,?,?,?,?,?,?,?,'unverified')").run(candidateId,snapshotId,backupId,Date.now(),canonical(header),JSON.stringify(recovered.result),digest(recovered.result.proofSha256),digest(p.sourceManifestSha256),digest(p.sourceDatabaseSha256),digest(p.business?.sha256),p.sourceDataAsOfMs,recovered.roots.controlRoot,recovered.roots.inputRoot,recovered.roots.targetDirectory,uuid(recovered.result.restoreInstanceId)));
  const row=db.prepare('SELECT * FROM maintenance_candidates WHERE id=?').get(candidateId);await proofChild(c,db,row,{...options,operationId});
  transaction(db,()=>{db.prepare("UPDATE maintenance_candidates SET state='verified' WHERE id=? AND state='unverified'").run(candidateId);advance(db);db.prepare("UPDATE maintenance_operations SET state='complete',finished_at_ms=? WHERE id=?").run(Date.now(),operationId);});return{...candidateView(selected(db,candidateId)),technicallyRestoreVerified:true,businessTrusted:false,operationId};
 }catch(error){readFailure(db,operationId,error,'maintenance_verification_failed');throw error;}
}
async function promote(c,db,candidateId,snapshotId,proofSha,options){
 idle(db,options.operationId);repositoryTree(c,false);const row=selected(db,candidateId);if(row.snapshot_id!==snapshotId||row.proof_sha256!==proofSha)fail('maintenance_confirmation_mismatch');const revision=meta(db).revision,old=meta(db).anchor_candidate_id?anchor(db):null;
 if(row.data_as_of_ms>Date.now()+300000||old&&row.data_as_of_ms<=old.data_as_of_ms)fail('maintenance_trusted_time_invalid');await proofChild(c,db,row,options);const inv=await inventory(c,db,options);if(canonical(inv.rows.find(r=>r.id===snapshotId))!==row.snapshot_json)fail('maintenance_snapshot_changed');
 transaction(db,()=>{idle(db,options.operationId);if(meta(db).revision!==revision)fail('maintenance_ledger_changed');db.prepare('UPDATE maintenance_candidates SET promoted_at_ms=? WHERE id=?').run(Date.now(),candidateId);db.prepare('UPDATE maintenance_metadata SET anchor_candidate_id=? WHERE singleton=1').run(candidateId);advance(db);});return{trustedPointPromoted:true,...candidateView(selected(db,candidateId)),protectedSnapshotId:snapshotId,revision:meta(db).revision,automaticPromotion:false};
}
async function plannedState(c,db,options){
 const m=meta(db),reasons=[],rows=db.prepare('SELECT * FROM maintenance_candidates WHERE deleted_at_ms IS NULL').all(),a=rows.find(r=>r.id===m.anchor_candidate_id);let inv;
 try{repositoryTree(c,false);inv=await inventory(c,db,options);await fullCheck(c,db,options);const after=await inventory(c,db,options);if(after.sha256!==inv.sha256)reasons.push('inventory-changed-during-check');}catch(error){if(!childSettled(db,options.operationId)||error.code==='maintenance_cancelled'||error.code==='maintenance_timeout')throw error;reasons.push(error.code??'repository-check-failed');inv??={rows:[],sha256:hash('[]')};}
 if(!a||a.state!=='verified'||a.promoted_at_ms===null)reasons.push('trusted-anchor-required');
 if(active(db).some(row=>row.id!==options.operationId))reasons.push('unsettled-maintenance-operation');
 const known=new Map(rows.map(r=>[r.snapshot_id,r]));for(const h of inv.rows){const r=known.get(h.id);if(!r)reasons.push('unknown-repository-snapshot');else{if(r.state!=='verified'||r.promoted_at_ms===null)reasons.push('snapshot-not-human-promoted');if(r.snapshot_json!==canonical(h))reasons.push('registered-snapshot-changed');}if(!Number.isFinite(Date.parse(h.time)))reasons.push('invalid-repository-snapshot-time');else if(Date.parse(h.time)>Date.now()+300000)reasons.push('future-repository-snapshot');}
 const ids=new Set(inv.rows.map(r=>r.id));for(const r of rows)if(!ids.has(r.snapshot_id))reasons.push('registered-snapshot-missing');
 const promoted=rows.filter(r=>r.state==='verified'&&r.promoted_at_ms!==null);if(!promoted.length||Date.now()-Math.max(...promoted.map(r=>r.data_as_of_ms))>12*3600000||promoted.some(r=>r.data_as_of_ms>Date.now()+300000))reasons.push('fresh-independent-trusted-point-required');
 if(a){try{await proofChild(c,db,a,options);}catch(error){if(!childSettled(db,options.operationId)||error.code==='maintenance_cancelled'||error.code==='maintenance_timeout')throw error;reasons.push('trusted-restore-evidence-invalid');}}
 const policy=planCloudBackupRetention(promoted.map(r=>({id:r.id,backup_id:r.backup_id,data_as_of_ms:r.data_as_of_ms,confirmed_at_ms:r.verified_at_ms,trusted:r.id===a?.id?1:0}))),deleting=new Set(policy.deleteExportIds);if(a)deleting.delete(a.id);
 return{formatVersion:1,repositoryId:c.repositoryId,datasetId:c.datasetId,revision:m.revision,inventorySha256:inv.sha256,protectedCandidateId:a?.id??null,protectedSnapshotId:a?.snapshot_id??null,deleteSnapshotIds:promoted.filter(r=>deleting.has(r.id)).map(r=>r.snapshot_id).sort(),keepSnapshotIds:inv.rows.filter(r=>!promoted.some(p=>deleting.has(p.id)&&p.snapshot_id===r.id)).map(r=>r.id).sort(),canExecute:reasons.length===0,reasons:[...new Set(reasons)].sort(),policy:{periods:8,daily:7,weekly:4},dryRun:true};
}
async function plan(c,db,options){const body=await plannedState(c,db,options),id=randomUUID(),planSha256=hash(canonical(body));transaction(db,()=>{if(meta(db).revision!==body.revision)fail('maintenance_ledger_changed');db.prepare('INSERT INTO maintenance_plans VALUES(?,?,?,?,?,?,?,?,?)').run(id,Date.now(),body.revision,body.inventorySha256,body.protectedCandidateId,body.protectedSnapshotId,planSha256,JSON.stringify(body),body.canExecute?'planned':'blocked');});return{...body,planId:id,planSha256};}
function storedPlan(db,id){const row=db.prepare('SELECT * FROM maintenance_plans WHERE id=?').get(id);if(!row||row.plan_sha256!==hash(canonical(decoded(row))))fail('maintenance_plan_invalid');return{row,body:decoded(row)};}
async function approve(c,db,id,sha,protectedId,options){idle(db,options.operationId);const {row,body}=storedPlan(db,id);if(row.state!=='planned'||row.plan_sha256!==sha||body.protectedSnapshotId!==protectedId||body.revision!==meta(db).revision||!body.canExecute)fail('maintenance_approval_invalid');const fresh=await plannedState(c,db,options);if(!fresh.canExecute||hash(canonical(fresh))!==sha)fail('maintenance_plan_changed');const approvalId=randomUUID(),now=Date.now(),expiresAtMs=now+300000;transaction(db,()=>{idle(db,options.operationId);if(meta(db).revision!==body.revision)fail('maintenance_ledger_changed');db.prepare('INSERT INTO maintenance_approvals VALUES(?,?,?,?,NULL,?)').run(approvalId,id,now,expiresAtMs,sha);db.prepare("UPDATE maintenance_plans SET state='approved' WHERE id=?").run(id);});return{approvalId,planId:id,planSha256:sha,protectedSnapshotId:protectedId,expiresAtMs,explicitOperatorApproval:true};}
function window(c,approval,body,sha){
 trustedParents(c.storageWindowFile,[0]);const s=plain(c.storageWindowFile,{rootManaged:true,maximum:65536});if(s.gid!==process.getgid())fail('maintenance_storage_window_invalid');const w=readJson(c.storageWindowFile,{rootManaged:true,maximum:65536}).data,now=Date.now();
 if(w.formatVersion!==1||w.kind!=='eremite-cloud-maintenance-window'||w.repositoryId!==c.repositoryId||w.approvalId!==approval.id||w.planSha256!==sha||w.inventorySha256!==body.inventorySha256||!Number.isSafeInteger(w.issuedAtMs)||!Number.isSafeInteger(w.expiresAtMs)||w.issuedAtMs>now+1000||w.expiresAtMs<=now||approval.expires_at_ms<=now||w.expiresAtMs>approval.expires_at_ms||w.expiresAtMs-w.issuedAtMs>300000||w.issuedAtMs<approval.approved_at_ms)fail('maintenance_storage_window_invalid');
 noStorageProcesses(c);repositoryTree(c,true);return{windowSha256:hash(fs.readFileSync(c.storageWindowFile)),verifiedAtMs:now};
}
async function apply(c,db,planId,approvalId,sha,options){
 idle(db);const {row,body}=storedPlan(db,planId),approval=db.prepare('SELECT * FROM maintenance_approvals WHERE id=? AND plan_id=?').get(approvalId,planId),now=Date.now();
 if(!approval||row.state!=='approved'||approval.plan_sha256!==sha||row.plan_sha256!==sha||approval.used_at_ms!==null||approval.expires_at_ms<=now||approval.approved_at_ms>now+1000||body.revision!==meta(db).revision||!body.canExecute||body.deleteSnapshotIds.includes(body.protectedSnapshotId))fail('maintenance_approval_invalid');
 const permission=window(c,approval,body,sha);if(options.signal?.aborted)fail('maintenance_cancelled');let operationId;
 transaction(db,()=>{idle(db);if(meta(db).revision!==body.revision||db.prepare('SELECT used_at_ms FROM maintenance_approvals WHERE id=?').get(approvalId).used_at_ms!==null)fail('maintenance_approval_invalid');operationId=randomUUID();db.prepare('INSERT INTO maintenance_operations(id,purpose,state,started_at_ms,owner_json,child_owner_json,json) VALUES(?,?,?,?,?,?,?)').run(operationId,'apply','applying',Date.now(),JSON.stringify(processOwner(process.pid)),JSON.stringify({kind:'settled'}),JSON.stringify({planId,approvalId,planSha256:sha,plan:body,permission}));db.prepare('UPDATE maintenance_approvals SET used_at_ms=? WHERE id=?').run(Date.now(),approvalId);});
 try{const runOptions={...options,operationId,write:true};await options.onPhase?.({phase:'apply-prepared',operationId});window(c,approval,body,sha);const before=await inventory(c,db,runOptions);if(before.sha256!==body.inventorySha256)fail('maintenance_plan_changed');await fullCheck(c,db,runOptions);await proofChild(c,db,selected(db,body.protectedCandidateId),{...options,operationId});
  if((await inventory(c,db,runOptions)).sha256!==body.inventorySha256)fail('maintenance_plan_changed');window(c,approval,body,sha);
  if(body.deleteSnapshotIds.length){await native(c,db,'forget',['--json','--',...body.deleteSnapshotIds.map(digest)],runOptions);await options.onPhase?.({phase:'forget-complete',operationId});const afterForget=await inventory(c,db,runOptions);const remaining=new Set(afterForget.rows.map(r=>r.id));if(body.keepSnapshotIds.some(id=>!remaining.has(id))||body.deleteSnapshotIds.some(id=>remaining.has(id)))fail('maintenance_forget_incomplete');window(c,approval,body,sha);await native(c,db,'prune',['--json'],runOptions);await options.onPhase?.({phase:'prune-complete',operationId});}
  await fullCheck(c,db,runOptions);const after=await inventory(c,db,runOptions),kept=new Set(after.rows.map(r=>r.id));if(body.keepSnapshotIds.some(id=>!kept.has(id)))fail('maintenance_protected_snapshot_missing');operationState(db,operationId,'awaiting-revoke');await options.onPhase?.({phase:'awaiting-revoke',operationId});return{operationId,state:'awaiting-revoke',deletedSnapshotIds:body.deleteSnapshotIds,protectedSnapshotId:body.protectedSnapshotId,readOnlyReconciliationRequired:true,storagePermissionRevocationRequired:true};
 }catch(error){operationState(db,operationId,'interrupted',/^maintenance_[a-z0-9_]+$/u.test(error.code??'')?error.code:'maintenance_apply_failed');throw error;}
}
async function finish(c,db,id,protectedId,options){
 const operation=db.prepare('SELECT * FROM maintenance_operations WHERE id=?').get(id);if(operation&&operation.purpose!=='apply')return reconcileRead(c,db,operation,protectedId,options);if(!operation||!['applying','awaiting-revoke','interrupted'].includes(operation.state))fail('maintenance_operation_unavailable');const details=decoded(operation),body=details.plan;if(body.protectedSnapshotId!==protectedId||meta(db).anchor_candidate_id!==body.protectedCandidateId)fail('maintenance_confirmation_mismatch');
 if(fs.existsSync(c.storageWindowFile))fail('maintenance_storage_permission_revocation_required');repositoryTree(c,false);if(!processGroupGone(JSON.parse(operation.child_owner_json)))fail('maintenance_native_process_active');const owner=JSON.parse(operation.owner_json);if(owner.pid!==process.pid&&!processGroupGone(owner))fail('maintenance_operation_owner_active');
 // Mark the new reconciler owner before running verification. No destructive verb is resumed.
 await options.onPhase?.({phase:'before-finalizer-claim',operationId:id});
 claimOperation(db,operation);
 const before=await inventory(c,db,{...options,operationId:id});const ids=new Set(before.rows.map(r=>r.id));if(body.keepSnapshotIds.some(v=>!ids.has(v)))fail('maintenance_protected_snapshot_missing');for(const row of db.prepare('SELECT * FROM maintenance_candidates WHERE deleted_at_ms IS NULL').all())if(!ids.has(row.snapshot_id)&&!body.deleteSnapshotIds.includes(row.snapshot_id))fail('maintenance_unapproved_snapshot_missing');
 await fullCheck(c,db,{...options,operationId:id});const a=selected(db,body.protectedCandidateId);await proofChild(c,db,a,{...options,operationId:id});const actual=await restore(c,db,a.backup_id,a.snapshot_id,{...options,operationId:id});if(actual.raw.sourceManifestSha256!==a.manifest_sha256||actual.raw.sourceDatabaseSha256!==a.database_sha256||actual.raw.business?.sha256!==a.business_sha256)fail('maintenance_anchor_recovery_mismatch');
 const after=await inventory(c,db,{...options,operationId:id});if(body.keepSnapshotIds.some(v=>!after.rows.some(r=>r.id===v)))fail('maintenance_protected_snapshot_missing');
 transaction(db,()=>{const now=Date.now();for(const removed of body.deleteSnapshotIds)if(!after.rows.some(r=>r.id===removed))db.prepare('UPDATE maintenance_candidates SET deleted_at_ms=? WHERE snapshot_id=?').run(now,removed);advance(db);db.prepare("UPDATE maintenance_plans SET state='settled' WHERE id=?").run(details.planId);db.prepare("UPDATE maintenance_operations SET state=?,finished_at_ms=?,child_owner_json=?,json=? WHERE id=?").run(operation.state==='awaiting-revoke'?'complete':'settled-interrupted',now,JSON.stringify({kind:'settled'}),JSON.stringify({...details,finalRecovery:actual.result,finalRecoveryRoots:actual.roots,finalInventorySha256:after.sha256}),id);});
 return{operationId:id,state:operation.state==='awaiting-revoke'?'complete':'settled-interrupted',protectedSnapshotId:protectedId,actualRecoveryVerified:true,pruneRetried:false,nativeUnlockPerformed:false,unexpectedSnapshotIds:after.rows.filter(r=>!body.keepSnapshotIds.includes(r.id)&&!body.deleteSnapshotIds.includes(r.id)).map(r=>r.id)};
}

function readFailure(db,id,error,fallback){const row=db.prepare('SELECT child_owner_json FROM maintenance_operations WHERE id=?').get(id),child=row?JSON.parse(row.child_owner_json):null;operationState(db,id,child?.kind==='settled'?'failed':'interrupted',/^maintenance_[a-z0-9_]+$/u.test(error.code??'')?error.code:fallback);}
async function serialRead(c,db,purpose,options,work){const operationId=beginOperation(db,purpose,{});try{const result=await work({...options,operationId});requireChildSettled(db,operationId);operationState(db,operationId,'complete');return{...result,operationId};}catch(error){readFailure(db,operationId,error,'maintenance_read_failed');throw error;}}
async function reconcileRead(c,db,operation,protectedId,options){
 if(!['init','verify','promote','plan','approve'].includes(operation.purpose)||!['running','interrupted'].includes(operation.state))fail('maintenance_operation_unavailable');
 if(fs.existsSync(c.storageWindowFile))fail('maintenance_storage_permission_revocation_required');repositoryTree(c,false);
 if(!processGroupGone(JSON.parse(operation.owner_json))||!processGroupGone(JSON.parse(operation.child_owner_json)))fail('maintenance_native_process_active');
 const m=meta(db),a=m.anchor_candidate_id?anchor(db):null;if(a&&a.snapshot_id!==protectedId)fail('maintenance_confirmation_mismatch');
 await options.onPhase?.({phase:'before-finalizer-claim',operationId:operation.id});
 claimOperation(db,operation);
 const opts={...options,operationId:operation.id};await fullCheck(c,db,opts);const inv=await inventory(c,db,opts);for(const row of db.prepare('SELECT * FROM maintenance_candidates WHERE promoted_at_ms IS NOT NULL AND deleted_at_ms IS NULL').all())if(!inv.rows.some(r=>r.id===row.snapshot_id))fail('maintenance_protected_snapshot_missing');
 if(a){await proofChild(c,db,a,opts);const actual=await restore(c,db,a.backup_id,a.snapshot_id,opts);if(actual.raw.sourceManifestSha256!==a.manifest_sha256||actual.raw.sourceDatabaseSha256!==a.database_sha256||actual.raw.business?.sha256!==a.business_sha256)fail('maintenance_anchor_recovery_mismatch');}
 operationState(db,operation.id,'settled-interrupted');return{operationId:operation.id,state:'settled-interrupted',readOnlyOperationAbandoned:true,protectedSnapshotId:a?.snapshot_id??null,actualRecoveryVerified:!!a,pruneRetried:false,nativeUnlockPerformed:false};
}

let invoked=false;
export async function cloudMaintenanceMain(argv=process.argv.slice(2),{signal,onPhase}={}){
 if(invoked)fail('maintenance_one_command_per_process');invoked=true;const {command,options}=parseCloudMaintenanceArguments(argv),c=configuration(options['--configuration']);process.umask(0o077);
 const {verifyCloudArtifact}=await import('../../scripts/cloud-start.mjs');const release=verifyCloudArtifact(c.artifactRoot);trustedReleaseTree(c.artifactRoot);if(release.node!==process.versions.node||!release.files['scripts/cloud-maintenance.mjs'])fail('maintenance_artifact_incompatible');
 const db=openLedger(c,{initialize:command==='init',readOnly:command==='inspect'||command==='proof'}),runOptions={signal,onPhase};
 try{if(command==='init')return await serialRead(c,db,'init',runOptions,async opts=>{repositoryTree(c,false);await inventory(c,db,opts);return{authorityInitialized:true,repositoryId:c.repositoryId,datasetId:c.datasetId,productionReady:false};});
  if(command==='inspect')return inspectState(c,db);
  if(command==='proof'){const row=db.prepare('SELECT * FROM maintenance_candidates WHERE id=?').get(options['--candidate-id']);if(!row||row.deleted_at_ms!==null||!['unverified','verified'].includes(row.state))fail('maintenance_candidate_unavailable');return await proof(c,db,row);}
  if(command==='verify')return await verifyCandidate(c,db,options['--backup-id'],options['--snapshot-id'],runOptions);
  if(command==='promote')return await serialRead(c,db,'promote',runOptions,opts=>promote(c,db,options['--candidate-id'],options['--confirm-snapshot'],options['--confirm-proof'],opts));
  if(command==='plan')return await serialRead(c,db,'plan',runOptions,opts=>plan(c,db,opts));
  if(command==='approve')return await serialRead(c,db,'approve',runOptions,opts=>approve(c,db,options['--plan-id'],options['--confirm-plan'],options['--confirm-protected'],opts));
  if(command==='apply')return await apply(c,db,options['--plan-id'],options['--approval-id'],options['--confirm-plan'],runOptions);
  return await finish(c,db,options['--operation-id'],options['--confirm-protected'],runOptions);
 }finally{db.close();}
}
