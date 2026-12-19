import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';import path from 'node:path';import https from 'node:https';import assert from 'node:assert/strict';import {randomUUID,createHash} from 'node:crypto';import {spawn} from 'node:child_process';
import {createResticFixture} from './cloud-restic-fixture.mjs';
import {startResticTestHost,loginResticTestHost} from './cloud-restic-host-fixture.mjs';
if(process.platform!=='linux'||process.getuid()===0)throw Error('real nonroot Linux client required');
const job=JSON.parse(fs.readFileSync(process.argv[2],'utf8')),fixture=await createResticFixture({artifactRoot:job.artifact,resticBinary:job.restic}),records=[];
let checks=0,operator,host,success=false;const eq=(a,b,label)=>{assert.deepEqual(a,b,label);checks++;};
const log=row=>{records.push(row);console.log(JSON.stringify(row));};
async function scenario(name,work){const start=Date.now();try{await work();log({case:name,status:'PASS',elapsedMs:Date.now()-start});}catch(error){log({case:name,status:'FAIL',code:error.code??null,message:error.message});throw error;}}
async function native(label,args,{passwordFile=fixture.passwordFile,expect=0}={}){
 const child=spawn(job.restic,['--repository-file',job.repositoryFile,'--cacert',job.caFile,'--password-file',passwordFile,'--no-cache',...args],{cwd:fixture.temporary,env:{PATH:'/usr/bin:/bin',HOME:fixture.temporary,TMPDIR:fixture.temporary,GOMAXPROCS:'2'},stdio:['ignore','pipe','pipe']});const stdout=[],stderr=[];child.stdout.on('data',b=>stdout.push(b));child.stderr.on('data',b=>stderr.push(b));
 const result=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',(exitCode,signal)=>resolve({exitCode,signal}));});const output=Buffer.concat(stdout).toString(),error=Buffer.concat(stderr).toString();
 log({event:'native-restic',label,verb:args[0],...result,stderr:error,stdout:output});if(expect==='nonzero')assert.notEqual(result.exitCode,0,label);else eq(result.exitCode,expect,label);checks++;return{...result,stdout:output,stderr:error};
}
async function http(method,suffix,{auth=true,body=Buffer.from('attacker data')}={}){
 const target=new URL(fs.readFileSync(job.repositoryFile,'utf8').slice(5));if(!auth){target.username='';target.password='';}target.pathname+=suffix;
 return new Promise((resolve,reject)=>{const request=https.request(target,{method,ca:fs.readFileSync(job.caFile),headers:{'Content-Type':'application/octet-stream'}},response=>{response.resume();response.on('end',()=>resolve(response.statusCode));});request.on('error',reject);request.end(['POST','PUT'].includes(method)?body:undefined);});
}
const sha=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const appOptions=()=>({artifactRoot:fixture.artifact,datasetId:fixture.datasetId,keysFile:fixture.keysFile,proxyFile:fixture.proxyFile,proxyToken:fixture.proxyToken,directory:fixture.temporary,runtimeExecutable:fixture.runtimeExecutable});
let point,exported,first,second,foreign,folder,project,tag,action,primaryHash,partialSnapshotId;
async function recovery(label,{datasetId=fixture.datasetId,keysFile=fixture.keysFile,profileFile=job.profileFile,backupId=point.backupId,snapshotId=exported.resticSnapshotId}={}){
 const parent=path.join(fixture.temporary,'disaster-'+label);fs.mkdirSync(parent,{mode:0o700});const target=path.join(parent,'restored'),args=[path.join(fixture.artifact,'scripts/cloud-recovery.mjs'),'restore','--control-root',path.join(parent,'control'),'--backup-root',path.join(parent,'input'),'--target',target,'--dataset-id',datasetId,'--backup-id',backupId,'--snapshot-id',snapshotId,'--artifact',fixture.artifact,'--profile',profileFile,'--keys-file',keysFile];
 const child=spawn(process.execPath,args,{cwd:parent,env:{PATH:'/usr/bin:/bin',HOME:parent,TMPDIR:parent,EREMITE_PROTECTED_LOCAL_ROOTS:JSON.stringify([fixture.directory,fixture.backupRoot])},stdio:['ignore','pipe','pipe']});const out=[],err=[];child.stdout.on('data',b=>out.push(b));child.stderr.on('data',b=>err.push(b));const result=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',(exitCode,signal)=>resolve({exitCode,signal}));});const stdout=Buffer.concat(out).toString(),stderr=Buffer.concat(err).toString();let json;try{json=JSON.parse(stdout);}catch{}
 log({event:'disaster-cli',label,...result,stdout,stderr,targetPublished:fs.existsSync(path.join(target,'.eremite-root.json'))});return{...result,target,json};
}
try{
 await scenario('actual different-UID client cannot read storage or maintenance secrets',async()=>{
  for(const selected of [job.storageDirectory,job.maintenanceCanary]){assert.throws(()=>fs.readdirSync(selected),error=>['EACCES','ENOTDIR'].includes(error.code));checks++;}
  eq(await http('GET','config',{auth:false}),401,'no backend credential');eq(await http('GET','../another-dataset/config'),404,'foreign dataset path');
 });
 const backup=await fixture.load('cloud/ops/backup.mjs'),resticModule=await fixture.load('cloud/ops/restic.mjs');
 await scenario('real Cloud SQLite files versions and business relations',async()=>{
  const [a,b]=fixture.sessions;project=a.core.transaction(u=>a.core.projects.create(u,{name:'Remote disaster project'}));let parentId=null;for(let depth=0;depth<64;depth++){folder=a.core.transaction(u=>a.core.folders.create(u,{projectId:project.id,parentId,name:'Depth '+depth}));parentId=folder.id;}
  const stream=value=>(async function*(){yield Buffer.from(value);})();first=await a.files.upload({idempotencyKey:randomUUID(),fileName:'history.txt',projectId:project.id,folderId:folder.id,byteSize:9},stream('version 1'));second=await a.files.replace({idempotencyKey:randomUUID(),contentId:first.contentId,expectedVersionId:first.versionId,fileName:'history.txt',byteSize:9},stream('version 2'));foreign=await b.files.upload({idempotencyKey:randomUUID(),fileName:'foreign.txt',byteSize:9},stream('version 1'));
  action=a.core.transaction(u=>a.core.actions.create(u,{title:'Remote source relation',priority:'normal',contentItemIds:[first.contentId]}));tag=a.core.transaction(u=>a.core.tags.create(u,{name:'Remote recovery tag'}));a.core.transaction(u=>a.core.tags.assign(u,{tagId:tag.id,type:'content',objectId:first.contentId}));a.core.transaction(u=>a.core.tags.assign(u,{tagId:tag.id,type:'action',objectId:action.id}));
  backup.initializeCloudBackupStore(fixture.runtime,fixture.backupRoot);fixture.close();host=await startResticTestHost({...appOptions(),dataDirectory:fixture.directory,label:'remote-source',origin:'https://remote-source.example.test'});operator=fixture.data.openCloudOperationalConnection({purpose:'backup-export'});point=await backup.createCloudBackups(operator,{backupRoot:fixture.backupRoot,artifactRoot:fixture.artifact}).snapshot();
 });
 const profile=path.join(fixture.temporary,'remote-profile.json');fs.writeFileSync(profile,JSON.stringify({...JSON.parse(fs.readFileSync(job.profileFile)),passwordFile:fixture.passwordFile}),{mode:0o600});job.profileFile=profile;
 const service=resticModule.createCloudRestic(operator,{backupRoot:fixture.backupRoot,artifactRoot:fixture.artifact,configurationFile:profile});
 await scenario('native TLS append-only export full-data check and actual trusted restore',async()=>{
  await service.initialize();exported=await service.transfer({backupId:point.backupId});eq(exported.transferComplete,true);await service.checkFullData();const input=path.join(fixture.temporary,'trusted-input');fs.mkdirSync(input,{mode:0o700});const privateParent=path.join(fixture.temporary,'trusted-exercise');fs.mkdirSync(privateParent,{mode:0o700});const result=await service.restoreFromRepository({backupId:point.backupId,resticSnapshotId:exported.resticSnapshotId,snapshotStoreRoot:input,targetDirectory:path.join(privateParent,'restored'),keyring:fixture.keyring});eq(result.restoreVerified,true);eq(service.status().exports[0].trusted,1);
  // The root controller seals this receipt independently from the client.
  log({event:'trusted-point',datasetId:fixture.datasetId,backupId:point.backupId,snapshotId:exported.resticSnapshotId,dataAsOfMs:point.dataAsOfMs,manifestSha256:point.manifestSha256});
 });
 await scenario('attacker bypasses Host and native forget prune receives real storage denial',async()=>{
  const failed=await native('attacker-forget-prune',['forget','--prune',exported.resticSnapshotId],{expect:'nonzero'});assert.match(failed.stderr,/403|Forbidden/);checks++;
  const inventory=JSON.parse((await native('original-still-listed',['snapshots','--json'])).stdout);eq(inventory.some(row=>row.id===exported.resticSnapshotId),true);
  for(const kind of ['config','snapshots/'+exported.resticSnapshotId]){
   eq(await http('DELETE',kind),403,'storage DELETE '+kind);eq(await http('POST',kind),403,'storage overwrite '+kind);eq(await http('PUT',kind),405,'storage unsupported PUT '+kind);
  }
  for(const kind of ['data','index','keys']){const rows=(await native('list-'+kind,['list',kind==='data'?'packs':kind])).stdout.trim().split(/\s+/u);assert.ok(rows.length);checks++;const selected=rows[0];eq(await http('DELETE',kind+'/'+selected),403,'immutable '+kind);eq(await http('POST',kind+'/'+selected),403,'cannot replace '+kind);}
  eq(await http('DELETE',''),405,'repository DELETE is unsupported');await service.checkFullData();eq(service.status().exports[0].trusted,1,'trusted restore remains valid after attack');
 });
 await scenario('compromised client can add junk but cannot replace the independently recorded point',async()=>{
  const junk=path.join(fixture.temporary,'attacker-junk');fs.mkdirSync(junk,{mode:0o700});fs.writeFileSync(path.join(junk,'junk.txt'),'attacker controlled future snapshot');await native('append-junk',['backup','--json','--time','2099-01-01 00:00:00','--',junk]);
  const inventory=JSON.parse((await native('trusted-after-junk',['snapshots','--json'])).stdout);eq(inventory.some(row=>row.id===exported.resticSnapshotId),true);await service.checkFullData();eq(service.status().effectiveDataAsOfMs,point.dataAsOfMs,'junk never refreshes trusted data time');
  const partial=path.join(fixture.temporary,'attacker-partial');fs.mkdirSync(partial,{mode:0o700});fs.writeFileSync(path.join(partial,'manifest.json'),'{}');const raw=await native('append-partial',['backup','--json','--tag','eremite-dataset:'+fixture.datasetId,'--tag','eremite-backup:'+point.backupId,'--',partial]);partialSnapshotId=raw.stdout.split(/\r?\n/u).filter(Boolean).map(line=>JSON.parse(line)).find(row=>row.message_type==='summary').snapshot_id;

 });
 await scenario('complete synthetic primary and local snapshots loss',async()=>{
  await operator.closeWhenIdle();operator=null;await host.stop();host=null;primaryHash=sha(path.join(fixture.directory,'cloud.sqlite'));
  for(const selected of [fixture.directory,fixture.backupRoot]){assert.equal(path.dirname(selected),fixture.temporary);fs.rmSync(selected,{recursive:true});eq(fs.existsSync(selected),false);}
  log({event:'primary-destroyed',syntheticPrimarySha256:primaryHash,primaryUnavailable:true,localSnapshotsUnavailable:true});
 });
 await scenario('wrong MFA keys and wrong dataset never publish a root',async()=>{
  const bad=path.join(fixture.temporary,'bad-keys.json');fs.writeFileSync(bad,JSON.stringify({activeKeyId:'v1',keys:{v1:Buffer.alloc(32,77).toString('hex')}}),{mode:0o600});
  for(const [label,args]of [['wrong-keys',{keysFile:bad}],['wrong-dataset',{datasetId:randomUUID()}],['incomplete-remote-point',{snapshotId:partialSnapshotId}]]){const result=await recovery(label,args);eq(result.exitCode,1);eq(fs.existsSync(path.join(result.target,'.eremite-root.json')),false);}
  const wrongPassword=path.join(fixture.temporary,'bad-password');fs.writeFileSync(wrongPassword,'x'.repeat(64),{mode:0o600});await native('wrong-restic-password',['cat','config'],{passwordFile:wrongPassword,expect:'nonzero'});
 });
 await scenario('artifact-only HTTPS recovery then actual Host password MFA Workspace and immutable history',async()=>{
  const result=await recovery('success');eq(result.exitCode,0);eq(result.json.backupBackend,'rest-append-only');eq(result.json.primaryDatabaseRead,false);eq(result.json.localSourceRead,false);eq(result.json.fullReadDataVerified,true);eq(result.json.restoreVerified,true);eq(result.json.exportTrusted,true);eq(result.json.sourceDataAsOfMs,point.dataAsOfMs);
  const hostStart=Date.now();host=await startResticTestHost({...appOptions(),dataDirectory:result.target,label:'remote-restored',origin:'https://remote-restored.example.test'});eq((await host.request('/api/session',{headers:{Cookie:'__Host-eremite_session='+fixture.sessions[0].token}})).status,401);const auth=await loginResticTestHost(host,{...fixture.sessions[0],TOTP:fixture.TOTP,Secret:fixture.Secret});
  eq((await host.request('/api/files/download?contentId='+first.contentId+'&versionId='+first.versionId,{headers:auth})).bytes.toString(),'version 1');eq((await host.request('/api/files/download?contentId='+first.contentId+'&versionId='+second.versionId,{headers:auth})).bytes.toString(),'version 2');eq((await host.request('/api/files/descriptor?contentId='+foreign.contentId,{headers:auth})).status,404);eq((await host.request('/api/core/folders/breadcrumbs?id='+folder.id,{headers:auth})).json.length,64);
  const restored=new DatabaseSync(path.join(result.target,'cloud.sqlite'),{readOnly:true});try{eq(restored.prepare('SELECT content_item_id FROM action_content_items WHERE action_id=?').all(action.id).map(x=>x.content_item_id),[first.contentId]);eq(restored.prepare('SELECT COUNT(*) AS n FROM content_item_tags').get().n,1);eq(restored.prepare('SELECT COUNT(*) AS n FROM action_tags').get().n,1);eq(restored.prepare('PRAGMA foreign_key_check').all(),[]);}finally{restored.close();}
  log({event:'remote-disaster-metrics',sourceDataAsOfMs:result.json.sourceDataAsOfMs,dataAgeAtStartMs:result.json.rpoAtRecoveryStartMs,dataRecoveryMs:result.json.recoveryDurationMs,hostLoginAndReadsMs:Date.now()-hostStart,failureDomain:'different UID/HTTPS service, same WSL host and storage; production independent domain BLOCKER'});
 });
 success=true;
}finally{
 await operator?.closeWhenIdle();await host?.stop();
 const result={event:'p5-remote-result',success,checks,records,clientUid:process.getuid(),realRestic:true,realSQLite:true,realStoragePermissions:true,productionReady:false,independentFailureDomain:'BLOCKER'};fs.writeFileSync(job.resultFile,JSON.stringify(result,null,2),{mode:0o600});console.log(JSON.stringify({event:'p5-remote-finished',success,checks,fixture:fixture.temporary}));fixture.close();
}
