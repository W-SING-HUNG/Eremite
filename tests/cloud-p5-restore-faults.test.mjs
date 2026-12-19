import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import {fork,spawnSync} from 'node:child_process';import {randomUUID,randomBytes,createHash} from 'node:crypto';
import {createResticFixture} from './cloud-restic-fixture.mjs';
if(process.platform!=='linux'||process.getuid?.()!==0)throw Error('actual_linux_root_private_namespace_required');
const args={};for(let i=2;i<process.argv.length;i+=2){const key=process.argv[i],value=process.argv[i+1];if(!['--artifact','--restic-binary','--evidence-dir','--mount-root'].includes(key)||!value||!path.isAbsolute(value)||Object.hasOwn(args,key))throw Error('p5_restore_fault_arguments');args[key]=value;}
for(const key of ['--artifact','--restic-binary','--evidence-dir'])if(!args[key])throw Error('p5_restore_fault_arguments');
const evidence=path.resolve(args['--evidence-dir']);fs.mkdirSync(evidence,{mode:0o700});
const fixture=await createResticFixture({artifactRoot:args['--artifact'],resticBinary:args['--restic-binary']});
const {initializeCloudBackupStore,createCloudBackups}=await fixture.load('cloud/ops/backup.mjs'),{createCloudRestic}=await fixture.load('cloud/ops/restic.mjs'),{restoreCloudSnapshot,verifyCloudRestorationProof}=await fixture.load('cloud/ops/restore.mjs');
let operator,success=false,checks=0;const rows=[],children=[];const equal=(a,b,note)=>{assert.deepEqual(a,b,note);checks++;};
const hash=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function record(row){rows.push(row);fs.writeFileSync(path.join(evidence,'result.json'),JSON.stringify({success,checks,rows,artifactSha256:fixture.identity.artifactSha256,sourceSha256:fixture.identity.sourceSha256,realSQLite:true,realFilesystem:true,sourceFixture:fixture.temporary,secretValuesIncluded:false},null,2)+'\n',{mode:0o600});console.log(JSON.stringify(row));}
function child(pause,targetDirectory,backupId){
 const name='kill-'+pause,job=path.join(fixture.temporary,name+'.json');fs.writeFileSync(job,JSON.stringify({dataDirectory:fixture.directory,datasetId:fixture.datasetId,backupRoot:fixture.backupRoot,artifactRoot:fixture.artifact,backupId,targetDirectory,pause}),{mode:0o600});
 const out=fs.openSync(path.join(evidence,name+'.stdout.log'),'wx',0o600),err=fs.openSync(path.join(evidence,name+'.stderr.log'),'wx',0o600);
 const worker=fork(new URL('./cloud-p5-restore-faults-child.mjs',import.meta.url),[job],{execPath:process.execPath,execArgv:[],env:{PATH:'/usr/bin:/bin',HOME:fixture.temporary,TMPDIR:fixture.temporary},stdio:['ignore',out,err,'ipc'],windowsHide:true});
 const closed=new Promise(resolve=>worker.once('close',(exitCode,signal)=>{fs.closeSync(out);fs.closeSync(err);resolve({exitCode,signal});}));
 const paused=new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('actual_restore_pause_timeout_'+pause)),45000);worker.on('message',message=>{if(message.paused){clearTimeout(timer);resolve(message);}else if(message.error){clearTimeout(timer);reject(Object.assign(Error('actual_restore_failed_before_pause'),message.error));}});worker.once('error',error=>{clearTimeout(timer);reject(error);});worker.once('exit',()=>{clearTimeout(timer);reject(Error('actual_restore_exited_before_pause_'+pause));});});
 children.push({worker,closed});return{worker,closed,paused};
}
try{
 const a=fixture.sessions[0],upload=await a.files.upload({idempotencyKey:randomUUID(),fileName:'restore-space-random.bin',byteSize:32*1048576},(async function*(){for(let i=0;i<32;i++)yield randomBytes(1048576);})());
 initializeCloudBackupStore(fixture.runtime,fixture.backupRoot);const backup=createCloudBackups(fixture.runtime,{backupRoot:fixture.backupRoot,artifactRoot:fixture.artifact}),point=await backup.snapshot();
 operator=fixture.data.openCloudOperationalConnection({purpose:'restore-inspect'});const readers=createCloudRestic(operator,{backupRoot:fixture.backupRoot,artifactRoot:fixture.artifact,configurationFile:fixture.profiles.transfer});
 const snapshot=path.join(fixture.backupRoot,'snapshots',point.backupId),database=path.join(snapshot,'cloud.sqlite'),originalDatabaseSha256=hash(database),blob=path.join(fixture.directory,'files/workspaces',a.workspaceId,'blobs',upload.sha256),originalBlobSha256=hash(blob);
 const trustedTarget=path.join(fixture.temporary,'trusted-restored');const trusted=await restoreCloudSnapshot(operator,{backupRoot:fixture.backupRoot,backupId:point.backupId,targetDirectory:trustedTarget,artifactRoot:fixture.artifact,keyring:fixture.keyring});
 const catalog=()=>({...operator.database.prepare('SELECT data_as_of_ms,trusted,restored_ms,restore_instance_id,restore_evidence_sha256 FROM cloud_backup_catalog WHERE id=?').get(point.backupId)}),trustedCatalog=catalog();equal(trustedCatalog.trusted,1,'completed actual replica establishes prior local restore evidence');
 const proof=path.join(fixture.backupRoot,'restore-proofs',trusted.restoreInstanceId+'.json'),proofSha256=hash(proof);
 for(const pause of ['source-verified','bytes-copied','replica-opened','before-publication','published']){
  const target=path.join(fixture.temporary,'interrupted-'+pause),started=Date.now(),actor=child(pause,target,point.backupId),observed=await actor.paused;equal(observed.paused.phase,pause);equal(operator.ownerState(observed.owner),'live','pause observer proves actual live owner');
  equal(actor.worker.kill('SIGKILL'),true,'actual process receives SIGKILL');const result=await actor.closed;equal(result.signal,'SIGKILL');equal(result.exitCode,null);equal(operator.ownerState(observed.owner),'dead','boot/PID/start evidence proves actual child death');
  equal(catalog(),trustedCatalog,'interrupted restoration cannot refresh prior trust/freshness');equal(hash(database),originalDatabaseSha256,'original completed snapshot database unchanged');equal(hash(blob),originalBlobSha256,'source Blob unchanged');equal(hash(proof),proofSha256,'prior completed proof unchanged');
  equal(fs.existsSync(path.join(target,'.eremite-root.json')),pause==='published','only fully copied/validated publication can expose marker');equal(fs.readdirSync(path.join(fixture.backupRoot,'restore-proofs')).length,1,'killed attempt cannot create a new successful proof');
  const active=operator.database.prepare("SELECT id,state,reserved_bytes,owner_json FROM cloud_backup_readers WHERE state IN ('active','uncertain')").all();equal(active.length,1,'killed reader remains durable until proven-dead recovery');
  const recovered=await readers.recoverReaders();equal(recovered.outcomes.find(row=>row.readerId===active[0].id)?.state,'abandoned','formal recovery releases only proven-dead file-copy owner');
  equal(operator.database.prepare("SELECT COUNT(*) AS n FROM cloud_backup_readers WHERE state IN ('active','uncertain')").get().n,0);
  verifyCloudRestorationProof(operator,{backupRoot:fixture.backupRoot,backupId:point.backupId,restoreInstanceId:trusted.restoreInstanceId,expectedProofSha256:proofSha256,artifactRoot:fixture.artifact});checks++;
  record({case:'actual SIGKILL '+pause,status:'PASS',...result,elapsedMs:Date.now()-started,stageRetained:fs.existsSync(path.join(fixture.temporary,'.eremite-cloud-restore-'+observed.paused.restoreId)),finalMarkerPublished:pause==='published',newRestoreProof:false,priorTrustedReceiptPreserved:true,sourceDatabaseSha256:originalDatabaseSha256,sourceBlobSha256:originalBlobSha256});
 }
 if(args['--mount-root']){
  const mount=path.resolve(args['--mount-root']),namespace=fs.readlinkSync('/proc/self/ns/mnt');equal(namespace===fs.readlinkSync('/proc/1/ns/mnt'),false,'private mount namespace required');
  const initial=fs.statfsSync(mount);equal(initial.type,0x01021994);equal(initial.blocks*initial.bsize>=2*1073741824,true);equal(fs.lstatSync(mount).mode&0o077,0);
  const entry=fs.readFileSync('/proc/self/mountinfo','utf8').split('\n').find(line=>line.includes(' '+mount+' ')&&line.includes(' - tmpfs '));equal(Boolean(entry),true);equal(/\b(?:shared|master|propagate_from):/u.test(entry.split(' - ')[0]),false,'private mount only');
  const target=path.join(mount,'write-failed-target');let injected=false,failure;const started=Date.now();
  try{await restoreCloudSnapshot(operator,{backupRoot:fixture.backupRoot,backupId:point.backupId,targetDirectory:target,artifactRoot:fixture.artifact,keyring:fixture.keyring,onPhase:event=>{if(event.phase!=='source-verified'||injected)return;injected=true;const command=spawnSync('/usr/bin/mount',['-o','remount,size=16777216',mount],{env:{PATH:'/usr/bin:/bin'},encoding:'utf8',timeout:10000});fs.writeFileSync(path.join(evidence,'remount.stdout.log'),command.stdout);fs.writeFileSync(path.join(evidence,'remount.stderr.log'),command.stderr);equal(command.status,0,'actual private remount after successful admission');}});}catch(error){failure=error;}
  equal(injected,true,'real 2GiB admission passed before shrink');equal(failure?.code,'ENOSPC','real filesystem write exhausted 16MiB tmpfs');equal(fs.existsSync(target),false,'partial restore is never published');equal(catalog(),trustedCatalog);equal(hash(database),originalDatabaseSha256);equal(hash(blob),originalBlobSha256);equal(hash(proof),proofSha256);equal(operator.database.prepare("SELECT COUNT(*) AS n FROM cloud_backup_readers WHERE state IN ('active','uncertain')").get().n,0,'failed copy releases settled reader');
  record({case:'actual restore write ENOSPC',status:'PASS',elapsedMs:Date.now()-started,errorCode:failure.code,nativeErrno:failure.errno,initialVolumeBytes:initial.blocks*initial.bsize,failedVolumeBytes:fs.statfsSync(mount).blocks*fs.statfsSync(mount).bsize,privateNamespace:namespace,priorTrustedReceiptPreserved:true,newRestoreProof:false});
  let admission;try{await restoreCloudSnapshot(operator,{backupRoot:fixture.backupRoot,backupId:point.backupId,targetDirectory:path.join(mount,'admission-refused-target'),artifactRoot:fixture.artifact,keyring:fixture.keyring});}catch(error){admission=error;}
  equal(admission?.code,'backup_disk_space_low','actual low-space admission fails closed');equal(fs.existsSync(path.join(mount,'admission-refused-target')),false);equal(catalog(),trustedCatalog);
  record({case:'actual restore low-space admission',status:'PASS',errorCode:admission.code,priorTrustedReceiptPreserved:true});
 }
 success=true;record({event:'cloud_p5_restore_faults_pass',checks,realProcessKills:5,realWriteEnospc:Boolean(args['--mount-root']),realSQLite:process.versions.sqlite,realStorage:true,independentFailureDomain:'NOT VERIFIED'});
}finally{
 for(const actor of children){if(actor.worker.exitCode===null&&actor.worker.signalCode===null)actor.worker.kill('SIGKILL');await actor.closed;}
 await operator?.closeWhenIdle();if(success)fixture.cleanup();else{fixture.close();record({event:'cloud_p5_restore_faults_fixture_retained',directory:fixture.temporary});}
}
