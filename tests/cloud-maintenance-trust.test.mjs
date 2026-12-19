import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import https from 'node:https';
import {createResticFixture} from './cloud-restic-fixture.mjs';
import {startResticTestHost,loginResticTestHost} from './cloud-restic-host-fixture.mjs';

const mode=process.argv[2],job=process.argv[3]?JSON.parse(fs.readFileSync(process.argv[3],'utf8')):null;
const send=value=>console.log(JSON.stringify(value));
const sha=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const inside=(root,value)=>{const relative=path.relative(path.resolve(root),path.resolve(value));return relative!==''&&relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative);};
const readState=()=>JSON.parse(fs.readFileSync(job.stateFile,'utf8'));
const childResult=child=>new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(exitCode,signal)=>resolve({exitCode,signal}));});

async function rawRestic(state,args,{passwordFile=state.passwordFile,expect=0}={}){
 const child=spawn(job.restic,['--repository-file',job.repositoryFile,'--cacert',job.caFile,'--password-file',passwordFile,'--no-cache',...args],{env:{PATH:'/usr/bin:/bin',HOME:job.privateRoot,TMPDIR:job.privateRoot,GOMAXPROCS:'2'},stdio:['ignore','pipe','pipe']});
 const out=[],err=[];child.stdout.on('data',b=>out.push(b));child.stderr.on('data',b=>err.push(b));const result=await childResult(child);const stdout=Buffer.concat(out).toString(),stderr=Buffer.concat(err).toString();
 send({event:'native-client-command',verb:args[0],...result,stdout,stderr});if(expect==='nonzero')assert.notEqual(result.exitCode,0);else assert.equal(result.exitCode,expect);return{...result,stdout,stderr};
}
async function seed(){
 const fixture=await createResticFixture({artifactRoot:job.artifact,resticBinary:job.restic});let host,operator;
 // The generic legacy fixture creates unused local profiles; remove only these
 // empty synthetic stubs so this transfer principal has no maintenance profile.
 for(const filename of Object.values(fixture.profiles)){assert.equal(path.dirname(filename),fixture.temporary);fs.unlinkSync(filename);}
 assert.equal(path.dirname(fixture.repository),fixture.temporary);assert.equal(fs.readdirSync(fixture.repository).length,0);fs.rmdirSync(fixture.repository);
 try{
  const [a,b]=fixture.sessions,project=a.core.transaction(u=>a.core.projects.create(u,{name:'Independent authority project'}));let parentId=null,folder;
  for(let depth=0;depth<64;depth++){folder=a.core.transaction(u=>a.core.folders.create(u,{projectId:project.id,parentId,name:'Depth '+depth}));parentId=folder.id;}
  const stream=value=>(async function*(){yield Buffer.from(value);})();
  const first=await a.files.upload({idempotencyKey:randomUUID(),fileName:'history.txt',projectId:project.id,folderId:folder.id,byteSize:9},stream('version 1'));
  const second=await a.files.replace({idempotencyKey:randomUUID(),contentId:first.contentId,expectedVersionId:first.versionId,fileName:'history.txt',byteSize:9},stream('version 2'));
  const foreign=await b.files.upload({idempotencyKey:randomUUID(),fileName:'foreign.txt',byteSize:9},stream('version 1'));
  const action=a.core.transaction(u=>a.core.actions.create(u,{title:'Independent authority relation',priority:'normal',contentItemIds:[first.contentId]}));
  const tag=a.core.transaction(u=>a.core.tags.create(u,{name:'Independent authority tag'}));a.core.transaction(u=>a.core.tags.assign(u,{tagId:tag.id,type:'content',objectId:first.contentId}));a.core.transaction(u=>a.core.tags.assign(u,{tagId:tag.id,type:'action',objectId:action.id}));
  fixture.close();host=await startResticTestHost({artifactRoot:fixture.artifact,dataDirectory:fixture.directory,datasetId:fixture.datasetId,keysFile:fixture.keysFile,proxyFile:fixture.proxyFile,proxyToken:fixture.proxyToken,directory:fixture.temporary,label:'authority-source',origin:'https://authority-source.example.test'});
  operator=fixture.data.openCloudOperationalConnection({purpose:'backup-export'});
  const backup=await fixture.load('cloud/ops/backup.mjs'),resticModule=await fixture.load('cloud/ops/restic.mjs');backup.initializeCloudBackupStore(operator,fixture.backupRoot);
  const profile=path.join(fixture.temporary,'remote-transfer.json');fs.writeFileSync(profile,JSON.stringify({...JSON.parse(fs.readFileSync(job.profileTemplate,'utf8')),passwordFile:fixture.passwordFile}),{mode:0o600});
  const service=resticModule.createCloudRestic(operator,{backupRoot:fixture.backupRoot,artifactRoot:fixture.artifact,configurationFile:profile});await service.initialize();
  const points=[];for(let index=0;index<3;index++){const point=await backup.createCloudBackups(operator,{backupRoot:fixture.backupRoot,artifactRoot:fixture.artifact}).snapshot();const exported=await service.transfer({backupId:point.backupId});points.push({...point,resticSnapshotId:exported.resticSnapshotId});}
  assert.equal(new Set(points.map(p=>Math.floor(p.dataAsOfMs/(6*3600000)))).size,1,'real points occupy same retention bucket');
  const state={temporary:fixture.temporary,directory:fixture.directory,backupRoot:fixture.backupRoot,artifact:fixture.artifact,datasetId:fixture.datasetId,keysFile:fixture.keysFile,proxyFile:fixture.proxyFile,proxyToken:fixture.proxyToken,passwordFile:fixture.passwordFile,profile,points,sessions:fixture.sessions.map(({token,secret,login,password,userId,workspaceId})=>({token,secret,login,password,userId,workspaceId})),first,second,foreign,folderId:folder.id,actionId:action.id,tagId:tag.id};
  fs.writeFileSync(job.stateFile,JSON.stringify(state),{mode:0o600});send({event:'maintenance_fixture_seeded',datasetId:state.datasetId,points,realSQLite:true,realHost:true,privateStateRecordedOutsideEvidence:true});
 }finally{await operator?.closeWhenIdle();await host?.stop();fixture.close();}
}
async function addPoints(){
 const state=readState();Object.assign(process.env,{EREMITE_RUNTIME_TARGET:'cloud',EREMITE_DATA_DIR:state.directory,EREMITE_DATASET_ID:state.datasetId});
 const data=await import(pathToFileURL(path.join(state.artifact,'cloud/runtime/data.mjs')).href),backup=await import(pathToFileURL(path.join(state.artifact,'cloud/ops/backup.mjs')).href),restic=await import(pathToFileURL(path.join(state.artifact,'cloud/ops/restic.mjs')).href);let host,operator;
 try{host=await startResticTestHost({artifactRoot:state.artifact,dataDirectory:state.directory,datasetId:state.datasetId,keysFile:state.keysFile,proxyFile:state.proxyFile,proxyToken:state.proxyToken,directory:state.temporary,label:'authority-source-more',origin:'https://authority-source-more.example.test'});operator=data.openCloudOperationalConnection({purpose:'backup-export'});const service=restic.createCloudRestic(operator,{backupRoot:state.backupRoot,artifactRoot:state.artifact,configurationFile:state.profile});const added=[];for(let index=0;index<(job.count??2);index++){const point=await backup.createCloudBackups(operator,{backupRoot:state.backupRoot,artifactRoot:state.artifact}).snapshot();const exported=await service.transfer({backupId:point.backupId});added.push({...point,resticSnapshotId:exported.resticSnapshotId});}state.points.push(...added);fs.writeFileSync(job.stateFile,JSON.stringify(state),{mode:0o600});send({event:'maintenance_fixture_points_added',points:added});}finally{await operator?.closeWhenIdle();await host?.stop();}
}
async function checkRestored(){
 const state=readState(),load=relative=>import(pathToFileURL(path.join(job.artifact,relative)).href),{createRequire}=await import('node:module'),{TOTP,Secret}=createRequire(path.join(job.artifact,'cloud/package.json'))('otpauth');let host;let checks=0;const eq=(actual,expected)=>{assert.deepEqual(actual,expected);checks++;};
 try{host=await startResticTestHost({artifactRoot:job.artifact,dataDirectory:job.target,datasetId:state.datasetId,keysFile:job.keysFile,proxyFile:job.proxyFile,proxyToken:job.proxyToken,directory:job.privateRoot,label:job.label??'authority-restored',origin:'https://authority-restored.example.test'});eq((await host.request('/api/session',{headers:{Cookie:'__Host-eremite_session='+state.sessions[0].token}})).status,401);const auth=await loginResticTestHost(host,{...state.sessions[0],TOTP,Secret});checks+=2;
  eq((await host.request('/api/files/download?contentId='+state.first.contentId+'&versionId='+state.first.versionId,{headers:auth})).bytes.toString(),'version 1');eq((await host.request('/api/files/download?contentId='+state.first.contentId+'&versionId='+state.second.versionId,{headers:auth})).bytes.toString(),'version 2');eq((await host.request('/api/files/descriptor?contentId='+state.foreign.contentId,{headers:auth})).status,404);eq((await host.request('/api/core/folders/breadcrumbs?id='+state.folderId,{headers:auth})).json.length,64);
  const db=new DatabaseSync(path.join(job.target,'cloud.sqlite'),{readOnly:true});try{eq(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');eq(db.prepare('PRAGMA foreign_key_check').all(),[]);eq(db.prepare('SELECT content_item_id FROM action_content_items WHERE action_id=?').all(state.actionId).map(x=>x.content_item_id),[state.first.contentId]);eq(db.prepare('SELECT COUNT(*) AS n FROM content_item_tags').get().n,1);eq(db.prepare('SELECT COUNT(*) AS n FROM action_tags').get().n,1);}finally{db.close();}
  send({event:'maintenance_real_restored_host_pass',checks,realHost:true,realSQLite:true,passwordAndMFA:true,workspaceIsolation:true,historyVerified:true,primaryUnavailable:job.primaryUnavailable===true});
 }finally{await host?.stop();}
}
async function attack(){
 const state=readState();if(job.attack==='future'){
  const root=path.join(state.backupRoot,'snapshots',state.points.at(-1).backupId);assert.equal(fs.existsSync(path.join(root,'complete.json')),true);const out=await rawRestic(state,['backup','--json','--force','--host','eremite-cloud','--time','2099-01-01 00:00:00','--tag','eremite-cloud-v1','--tag','eremite-dataset:'+state.datasetId,'--tag','eremite-backup:'+state.points.at(-1).backupId,'--',root]);const summary=out.stdout.split(/\r?\n/u).filter(Boolean).map(x=>JSON.parse(x)).find(x=>x.message_type==='summary');send({event:'malicious_snapshot_added',snapshotId:summary.snapshot_id});
 }else if(job.attack==='forget'){await rawRestic(state,['forget','--prune',state.points.at(-1).resticSnapshotId],{expect:'nonzero'});
 }else if(job.attack==='wrong-password'){const bad=path.join(job.privateRoot,'wrong-restic-password');fs.writeFileSync(bad,'incorrect synthetic password'.repeat(4),{mode:0o600});await rawRestic(state,['cat','config'],{passwordFile:bad,expect:'nonzero'});
 }else if(job.attack==='overwrite'){
  const endpoint=new URL(fs.readFileSync(job.repositoryFile,'utf8').slice(5));const checks=[];
  for(const [method,suffix,auth] of [['DELETE','config',true],['POST','config',true],['DELETE','snapshots/'+state.points.at(-1).resticSnapshotId,true],['POST','snapshots/'+state.points.at(-1).resticSnapshotId,true],['GET','config',false]]){const url=new URL(endpoint);url.pathname+=suffix;if(!auth){url.username='';url.password='';}const status=await new Promise((resolve,reject)=>{const req=https.request(url,{method,ca:fs.readFileSync(job.caFile),headers:{'Content-Type':'application/octet-stream'}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});req.on('error',reject);req.end(method==='POST'?Buffer.from('denied synthetic overwrite'):undefined);});assert.equal(status,auth?403:401);checks.push({method,suffix,status});}send({event:'maintenance_storage_permission_denials',checks:checks.length,results:checks,realTLS:true,actualStorageEnforcement:true});
 }else if(job.attack==='catalog'){
  assert.ok(inside(job.privateRoot,state.directory)&&inside(job.privateRoot,state.backupRoot),'raw compromise is confined to the new synthetic primary');const db=new DatabaseSync(path.join(state.directory,'cloud.sqlite'));try{const triggers=db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='cloud_backup_exports'").all();db.exec('PRAGMA foreign_keys=OFF; PRAGMA ignore_check_constraints=ON;');for(const row of triggers)db.exec('DROP TRIGGER '+JSON.stringify(row.name));const changed=db.prepare('UPDATE cloud_backup_exports SET trusted=1,data_as_of_ms=?,read_data_verified_ms=?,restored_ms=?').run(Date.UTC(2099,0,1),Date.UTC(2099,0,1),Date.UTC(2099,0,1)).changes;assert.ok(changed>=3);send({event:'compromised_primary_catalog_written',changed,removedSyntheticPrimaryTriggers:triggers.map(row=>row.name),primaryFileOwnerCanBypassPrimarySchema:true,doesNotModifyIndependentAuthority:true,productionSchemaFilesChanged:false});}finally{db.close();}
 }else throw Error('unknown attacker case');
}
function destroyPrimary(){
 const state=readState();assert.ok(inside(job.privateRoot,state.temporary));assert.ok(path.basename(state.temporary).startsWith('eremite-cloud-restic-'));
 for(const selected of [state.directory,state.backupRoot]){assert.equal(path.dirname(selected),state.temporary);assert.ok(['cloud','backups'].includes(path.basename(selected)));assert.equal(fs.realpathSync(selected),selected);fs.rmSync(selected,{recursive:true,force:false});assert.equal(fs.existsSync(selected),false);}send({event:'maintenance_primary_unavailable',actualSyntheticPrimaryAndLocalSnapshotsRemoved:true});
}
function probe(){const results=[];for(const selected of job.paths){for(const operation of ['read','append','unlink']){let error;try{if(operation==='read')fs.readFileSync(selected);else if(operation==='append')fs.appendFileSync(selected,'synthetic denied-write');else fs.unlinkSync(selected);}catch(e){error=e.code;}assert.ok(['EACCES','EPERM','EISDIR'].includes(error),'actual denied '+operation);results.push({operation,denied:true,error});}}send({event:'maintenance_kernel_probe_pass',uid:process.getuid(),checks:results.length,results});}
async function phase(){
 const {cloudMaintenanceMain}=await import(pathToFileURL(path.join(job.artifact,'scripts/cloud-maintenance.mjs')).href);
 const released=()=>{const timer=setInterval(()=>{},1000);return new Promise(resolve=>process.once('SIGUSR2',()=>{clearInterval(timer);resolve();}));};
 const result=await cloudMaintenanceMain(job.argv,{onPhase:async event=>{
  if(event.phase==='native-started'&&event.verb===job.stopNativeVerb){assert.ok(Number.isSafeInteger(event.pid)&&event.pid>1&&event.pid!==process.pid);const stat=fs.readFileSync('/proc/'+event.pid+'/stat','utf8'),parts=stat.slice(stat.lastIndexOf(')')+2).trim().split(/\s+/u);assert.equal(Number(parts[1]),process.pid,'only actual own native child is stopped');const resume=released();process.kill(event.pid,'SIGSTOP');send({event:'maintenance-native-child-stopped',phase:event});await resume;return;}
  if(event.phase===job.pausePhase&&job.releasePause===true){const resume=released();send({event:'maintenance-phase',phase:event,barrierReady:true});await resume;return;}
  send({event:'maintenance-phase',phase:event});if(event.phase===job.pausePhase){setInterval(()=>{},1000);await new Promise(()=>{});}
 }});send({event:'maintenance-phase-result',result});
}
async function disaster(){
 const state=readState(),parent=job.parent;fs.mkdirSync(parent,{mode:0o700});
 const args=[path.join(job.artifact,'scripts/cloud-recovery.mjs'),'restore','--control-root',path.join(parent,'control'),'--backup-root',path.join(parent,'input'),'--target',path.join(parent,'restored'),'--dataset-id',state.datasetId,'--backup-id',job.backupId,'--snapshot-id',job.snapshotId,'--artifact',job.artifact,'--profile',job.recoveryProfile,'--keys-file',job.keysFile];
 const child=spawn(process.execPath,args,{cwd:parent,env:{PATH:'/usr/bin:/bin',HOME:parent,TMPDIR:parent,EREMITE_DATA_DIR:path.join(parent,'never-primary'),EREMITE_PROTECTED_LOCAL_ROOTS:JSON.stringify([state.directory,state.backupRoot])},stdio:['ignore','pipe','pipe']});const out=[],err=[];child.stdout.on('data',b=>out.push(b));child.stderr.on('data',b=>err.push(b));const result=await childResult(child);const stdout=Buffer.concat(out).toString(),stderr=Buffer.concat(err).toString();send({event:'maintenance_no_primary_recovery',...result,stdout,stderr});assert.equal(result.exitCode,0);const actual=JSON.parse(stdout);assert.equal(actual.restoreVerified,true);assert.equal(actual.primaryDatabaseRead,false);assert.equal(actual.localSourceRead,false);send({event:'maintenance_no_primary_recovery_pass',checks:4,target:path.join(parent,'restored'),backupId:job.backupId,snapshotId:job.snapshotId,sourceDataAsOfMs:actual.sourceDataAsOfMs,recoveryDurationMs:actual.recoveryDurationMs});
}
async function procBoundary(){
 const context={uid:process.getuid(),effectiveUid:process.geteuid(),gid:process.getgid(),effectiveGid:process.getegid(),groups:process.getgroups(),pid:process.pid,pidNamespace:fs.readlinkSync('/proc/self/ns/pid'),expectedPidNamespace:job.expectedPidNamespace,procCase:job.procCase};let visible=0;
 for(const name of fs.readdirSync('/proc')){if(!/^[0-9]+$/u.test(name))continue;try{const text=fs.readFileSync('/proc/'+name+'/status','utf8'),uid=Number(text.match(/^Uid:\s+(\d+)/mu)?.[1]);if(uid===job.storageUid)visible++;}catch(error){if(!['ENOENT','ESRCH','EACCES','EPERM'].includes(error.code))throw error;}}
 context.visibleStorageUidProcesses=visible;context.procMounts=fs.readFileSync('/proc/self/mountinfo','utf8').split('\n').filter(line=>line.split(' ')[4]==='/proc');send({event:'maintenance-proc-boundary-context',context});
 const {cloudMaintenanceMain}=await import(pathToFileURL(path.join(job.artifact,'scripts/cloud-maintenance.mjs')).href);let code;try{await cloudMaintenanceMain(job.argv);}catch(error){code=error.code;}
 send({event:'maintenance-proc-boundary-result',error:code??null,rejected:typeof code==='string',context});assert.equal(typeof code,'string');assert.match(code,/proc|namespace|process|dedicated_identity/u);process.exitCode=1;
}
async function portable(){
 const {cloudMaintenanceMain,parseCloudMaintenanceArguments}=await import('../scripts/cloud-maintenance.mjs');
 const {planCloudBackupRetention}=await import('../cloud/ops/retention.mjs');
 assert.equal(typeof cloudMaintenanceMain,'function');assert.equal(typeof parseCloudMaintenanceArguments,'function');let checks=2;
 const configuration=path.resolve(process.cwd(),'synthetic-not-opened-maintenance.json'),uuid='12345678-1234-4234-8234-123456789abc',digest='a'.repeat(64),base=['--configuration',configuration];
 const valid=[['init',...base],['inspect',...base],['plan',...base],['verify',...base,'--backup-id',uuid,'--snapshot-id',digest],['proof',...base,'--candidate-id',uuid],['promote',...base,'--candidate-id',uuid,'--confirm-snapshot',digest,'--confirm-proof',digest],['approve',...base,'--plan-id',uuid,'--confirm-plan',digest,'--confirm-protected',digest],['apply',...base,'--plan-id',uuid,'--approval-id',uuid,'--confirm-plan',digest],['finalize',...base,'--operation-id',uuid,'--confirm-protected',digest],['reconcile',...base,'--operation-id',uuid,'--confirm-protected',digest]];
 for(const argv of valid){assert.ok(parseCloudMaintenanceArguments(argv));checks++;}
 const invalid=[[],['not-an-operation',...base],['forget',...base],['prune',...base],['plan'],['plan',...base,'--configuration',configuration],['plan',...base,'--keep-last','1'],['plan',...base,'--execute'],['apply',...base],['apply',...base,'--plan-id',uuid,'--approval-id',uuid],['approve',...base,'--plan-id',uuid,'--confirm-plan',digest],['verify',...base,'--backup-id',uuid],['promote',...base,'--candidate-id',uuid,'--confirm-snapshot',digest],['inspect',...base,'--repo','/untrusted'],['inspect',...base,'--configuration'],['init',...base,'--arbitrary-native-flag','value']];
 for(const argv of invalid){assert.throws(()=>parseCloudMaintenanceArguments(argv),error=>typeof error.code==='string'&&/maintenance/u.test(error.code));checks++;}
 const now=Date.UTC(2026,9,28,1,0),rows=[0,1,2].map(index=>({id:'verified-'+index,backup_id:'backup-'+index,data_as_of_ms:now+index*1000,confirmed_at_ms:now+index*1000,trusted:1})),plan=planCloudBackupRetention(rows);assert.deepEqual(plan.protectedTrustedExportIds,['verified-2']);assert.deepEqual(plan.deleteExportIds,['verified-0','verified-1']);assert.equal(plan.periods,8);assert.equal(plan.daily,7);assert.equal(plan.weekly,4);assert.equal(plan.bucketTimezone,'UTC');checks+=6;
 assert.throws(()=>planCloudBackupRetention([{id:'bad',backup_id:'bad',data_as_of_ms:NaN}]),error=>error.code==='backup_retention_inventory_invalid');checks++;
 let rejected=false;try{await cloudMaintenanceMain(['not-an-operation']);}catch(error){assert.ok(typeof error.code==='string'&&/maintenance/u.test(error.code));rejected=true;}assert.equal(rejected,true);checks+=2;
 send({event:'cloud_maintenance_portable_entry_pass',checks,actualNativeAuthority:'NOT EXECUTED; run Linux root three-UID controller tests/cloud-maintenance-trust.py',platform:process.platform,realPermissionCoverageClaimed:false,policyPeriods:8,policyDaily:7,policyWeekly:4,defaultReadOnly:true});
}

if(mode===undefined)await portable();else{assert.equal(process.platform,'linux');assert.notEqual(process.getuid(),0,'test actor must actually be nonroot');if(mode==='seed')await seed();else if(mode==='add-points')await addPoints();else if(mode==='check-restored')await checkRestored();else if(mode==='attack')await attack();else if(mode==='destroy-primary')destroyPrimary();else if(mode==='probe')probe();else if(mode==='phase')await phase();else if(mode==='disaster')await disaster();else if(mode==='proc-boundary')await procBoundary();else throw Error('unknown trust test worker mode');}
