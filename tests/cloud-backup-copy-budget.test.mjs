import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {closeSync,existsSync,lstatSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {open} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {cloudBackupIO} from '../cloud/ops/backup.mjs';

// All copy/read/write/hash work below uses real files and the production helper.
// The sync observer delegates to the native FileHandle method. Fault cases close
// only the synthetic target descriptor before that native method, causing EBADF.
const MiB=1024*1024,bytes=17*MiB,temporary=mkdtempSync(path.join(tmpdir(),'eremite-cloud-copy-budget-'));
const source=path.join(temporary,'source.blob'),data=Buffer.allocUnsafe(bytes);
for(let index=0;index<data.length;index++)data[index]=(index*31+(index>>>16))&255;
writeFileSync(source,data,{flag:'wx',mode:0o600});
const digest=filename=>createHash('sha256').update(readFileSync(filename)).digest('hex');
const fingerprint=filename=>{const info=lstatSync(filename);return[info.dev,info.ino,info.size,info.mtimeMs,info.ctimeMs,info.nlink];};
const sourceHash=digest(source),sourceBefore=fingerprint(source),expected={byte_size:bytes,sha256:sourceHash};
const probe=await open(path.join(temporary,'observer-probe'),'wx',0o600),prototype=Object.getPrototypeOf(probe),nativeSync=prototype.sync;
await probe.close();
let active,checks=0,success=false;
const equal=(actual,wanted,label)=>{assert.deepEqual(actual,wanted,label);checks++;};
const unchanged=()=>{equal(digest(source),sourceHash,'source bytes remain unchanged');equal(fingerprint(source),sourceBefore,'source identity and modification times remain unchanged');};
prototype.sync=async function(...args){
  const state=active,info=await this.stat();
  equal(info.ino,lstatSync(state.target).ino,'observed sync handle belongs to synthetic target');
  const event={bytes:info.size,afterProgressBytes:state.progress.at(-1)??0,nativeSucceeded:false,faultInjected:state.faultAt===state.syncs.length+1};
  state.syncs.push(event);
  // Deliberately invalidate this synthetic target FD, then invoke the real native
  // fsync. This is fault injection, not an observed storage-device failure.
  if(event.faultInjected)closeSync(this.fd);
  try{const result=await nativeSync.apply(this,args);event.nativeSucceeded=true;return result;}
  catch(error){event.nativeErrorCode=error.code??null;throw error;}
};
async function run(name,{backgroundSnapshot,cancelAt,wrongHash=false,faultAt,expectedCode,expectedProgress,expectedSyncBytes}){
  const controller=new AbortController(),target=path.join(temporary,name+'.blob');
  active={target,progress:[],syncs:[],faultAt};const state=active;
  let completed=false,failure;
  try{
    await cloudBackupIO.copyBlob(source,target,wrongHash?{...expected,sha256:'0'.repeat(64)}:expected,{signal:controller.signal,...(backgroundSnapshot===undefined?{}:{backgroundSnapshot}),checkpoint:size=>{state.progress.push(size);if(size===cancelAt)controller.abort();}});
    completed=true;
  }catch(error){failure=error;}
  equal(completed,expectedCode===undefined,name+' success must match the expected outcome');
  equal(failure?.code,expectedCode,name+' preserves the actual failure code');
  equal(state.progress,expectedProgress,name+' retains each real 1MiB progress checkpoint');
  equal(state.syncs.map(row=>row.bytes),expectedSyncBytes,name+' native sync occurs only at expected copy budgets and EOF');
  equal(state.syncs.map(row=>row.afterProgressBytes),expectedSyncBytes,name+' sync follows its progress checkpoint');
  if(faultAt){equal(state.syncs.at(-1).faultInjected,true,name+' reaches the requested fault injection');equal(state.syncs.at(-1).nativeErrorCode,'EBADF',name+' real native fsync rejects an invalid target descriptor');equal(state.syncs.filter(row=>row.nativeSucceeded).length,faultAt-1,name+' all earlier syncs use native passthrough');}
  else equal(state.syncs.every(row=>row.nativeSucceeded),true,name+' all observed syncs use native passthrough');
  equal(existsSync(target),true,name+' real target exists for byte verification');
  const targetBytes=readFileSync(target);
  equal(targetBytes.length,expectedProgress.at(-1),name+' target length matches copied progress');
  equal(createHash('sha256').update(targetBytes).digest('hex'),createHash('sha256').update(data.subarray(0,targetBytes.length)).digest('hex'),name+' target is the exact real source prefix');
  if(completed)equal(digest(target),sourceHash,name+' complete target hash matches source');
  unchanged();
  console.log(JSON.stringify({event:'cloud_backup_copy_budget_case',name,node:process.versions.node,sourceBytes:bytes,sourceSha256:sourceHash,targetBytes:targetBytes.length,completed,failureCode:failure?.code??null,progressBytes:state.progress,syncs:state.syncs,realFileIO:true,nativeSyncPassthrough:true,faultInjection:faultAt?'close synthetic target descriptor before real native fsync; EBADF expected':null,sourceUnchanged:true}));
}
try{
  const progress=Array.from({length:17},(_,index)=>(index+1)*MiB);
  await run('default-copy',{expectedProgress:progress,expectedSyncBytes:[17*MiB]});
  await run('snapshot-copy',{backgroundSnapshot:true,expectedProgress:progress,expectedSyncBytes:[8*MiB,16*MiB,17*MiB]});
  await run('cancelled-copy',{backgroundSnapshot:true,cancelAt:8*MiB,expectedCode:'backup_cancelled',expectedProgress:progress.slice(0,8),expectedSyncBytes:[]});
  await run('wrong-hash-copy',{backgroundSnapshot:true,wrongHash:true,expectedCode:'backup_blob_hash_mismatch',expectedProgress:progress,expectedSyncBytes:[8*MiB,16*MiB]});
  await run('snapshot-fence-sync-error',{backgroundSnapshot:true,faultAt:1,expectedCode:'EBADF',expectedProgress:progress.slice(0,8),expectedSyncBytes:[8*MiB]});
  await run('snapshot-eof-sync-error',{backgroundSnapshot:true,faultAt:3,expectedCode:'EBADF',expectedProgress:progress,expectedSyncBytes:[8*MiB,16*MiB,17*MiB]});
  unchanged();success=true;
  console.log(JSON.stringify({event:'cloud_backup_copy_budget_pass',checks,node:process.versions.node,sourceBytes:bytes,defaultNativeSyncs:1,snapshotNativeSyncs:3,checkpointBytes:MiB,snapshotFenceBytes:8*MiB,cases:6,realFileIO:true,sourceUnchanged:true,storageDeviceFailure:'NOT VERIFIED; sync failures are explicit descriptor fault injection',largeCapacityGate:'NOT EXECUTED'}));
}finally{
  prototype.sync=nativeSync;
  if(success){const parent=path.resolve(tmpdir()),target=path.resolve(temporary);assert.equal(path.dirname(target),parent);assert.ok(path.basename(target).startsWith('eremite-cloud-copy-budget-'));assert.notEqual(target,parent);rmSync(target,{recursive:true,force:false});}
  else console.log(JSON.stringify({event:'cloud_backup_copy_budget_fixture_retained',temporary}));
}
