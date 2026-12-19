import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fork} from 'node:child_process';
import {mkdirSync,readdirSync,copyFileSync,writeFileSync,readFileSync} from 'node:fs';
import path from 'node:path';
import {fileFixture} from './cloud-files-fixture.mjs';
let checks=0;const equal=(a,b,label)=>{assert.deepEqual(a,b,label);checks++;};
const throws=(work,code)=>{assert.throws(work,error=>error.code===code);checks++;};
const fixture=await fileFixture();let operation,child;
function spawn(mode,env=process.env){
 const task=fork(new URL('./cloud-operations-child.mjs',import.meta.url),[mode],{execPath:process.execPath,env,stdio:['ignore','pipe','pipe','ipc'],windowsHide:true});let output='';task.stdout.on('data',bytes=>output+=bytes);task.stderr.on('data',bytes=>output+=bytes);
 const exit=new Promise(resolve=>task.once('exit',(code,signal)=>{console.log(JSON.stringify({event:'operational_child_exit',mode,code,signal,output}));resolve({code,signal});}));
 const ready=new Promise((resolve,reject)=>{const timer=setTimeout(()=>{task.kill('SIGKILL');reject(Error('operational child timeout'));},20000);task.once('message',message=>{clearTimeout(timer);resolve(message);});task.once('error',failure=>{clearTimeout(timer);reject(failure);});task.once('exit',code=>{clearTimeout(timer);if(code!==0)reject(Error('operational child early exit '+code));});});
 return{task,exit,ready};
}
try{
 const data=await import('../cloud/runtime/data.mjs');equal(fixture.runtime.owner.role,'application');
 operation=data.openCloudOperationalConnection({purpose:'gc'});equal(operation.owner.role,'operational');
 const row=fixture.db.prepare("SELECT * FROM cloud_operational_connections WHERE state='active'").get();equal(row.dataset_id,fixture.datasetId);equal(row.application_owner_token,fixture.runtime.owner.token);equal(JSON.parse(row.owner_json).token,operation.owner.token);
 // Root lease identity is checked inside the same transaction that registers
 // the connection. A maintenance lease cannot be mistaken for a live app.
 const leaseFile=path.join(fixture.directory,'.eremite-cloud-lease.json'),leaseBytes=readFileSync(leaseFile);const maintenance={...JSON.parse(leaseBytes),role:'maintenance'};
 writeFileSync(leaseFile,JSON.stringify(maintenance));try{throws(()=>data.openCloudOperationalConnection({purpose:'inspect'}),'cloud_root_not_application');}finally{writeFileSync(leaseFile,leaseBytes);}
 equal(fixture.db.prepare("SELECT COUNT(*) AS n FROM cloud_operational_connections WHERE state='active'").get().n,1);
 fixture.db.prepare('UPDATE cloud_runtime_control SET maintenance=1').run();throws(()=>data.openCloudOperationalConnection({purpose:'inspect'}),'cloud_maintenance_active');fixture.db.prepare('UPDATE cloud_runtime_control SET maintenance=0').run();
 fixture.close();throws(()=>data.migrateCloudRoot(),'cloud_operational_connections_active');throws(()=>data.openCloudRuntime(),'cloud_operational_connections_active');
 operation.withWriterLease(()=>operation.database.prepare('UPDATE cloud_runtime_control SET changed_at_ms=?').run(Date.now()));checks++;
 operation.close();operation=null;fixture.open();equal(fixture.db.prepare('SELECT state FROM cloud_operational_connections WHERE id=?').get(row.id).state,'closed');
 // A real killed child leaves its registration durable; no clock/TTL path
 // releases it. Root-exclusive maintenance proves process-start identity dead.
 child=spawn('hold');const ready=await child.ready;equal(ready.ready,true);equal(fixture.db.prepare("SELECT COUNT(*) AS n FROM cloud_operational_connections WHERE state='active'").get().n,1);
 child.task.kill('SIGKILL');await child.exit;child=null;fixture.close();const migrated=data.migrateCloudRoot();equal(migrated.initialized,true);fixture.open();const retired=fixture.db.prepare("SELECT * FROM cloud_operational_connections WHERE state='retired'").get();equal(JSON.parse(retired.owner_json).token,ready.owner.token);equal(JSON.parse(retired.retired_by_json).role,'maintenance');
 // Re-run the original reproducer with a genuine pending additive schema.
 // The live old connection must stop migration; closing it permits migration.
 operation=data.openCloudOperationalConnection({purpose:'inspect'});const migrations=path.join(fixture.temporary,'migrations');mkdirSync(migrations);const source=new URL('../cloud/migrations/',import.meta.url);const names=readdirSync(source);for(const name of names)copyFileSync(new URL(name,source),path.join(migrations,name));const version=names.length+1;writeFileSync(path.join(migrations,String(version).padStart(4,'0')+'_synthetic_exclusivity.sql'),'CREATE TABLE synthetic_exclusivity(id TEXT PRIMARY KEY) STRICT;\n');
 fixture.close();throws(()=>data.migrateCloudRoot({migrationDirectory:migrations}),'cloud_operational_connections_active');operation.close();throws(()=>operation.database,'cloud_runtime_closed');operation=null;equal(data.migrateCloudRoot({migrationDirectory:migrations}).appliedMigrations,version);
 const unknown=spawn('unknown');const outcome=await unknown.exit;equal(outcome.code,0);
 console.log(JSON.stringify({event:'cloud_operational_connections_pass',checks,realSQLite:process.versions.sqlite,realChildKill:true,liveOwnerBlocks:true,unknownOwnerBlocks:true,deadStartIdentityRetired:true,pendingMigrationBlockedUntilClose:true}));
}finally{child?.task.kill('SIGKILL');operation?.close();fixture.cleanup();}
