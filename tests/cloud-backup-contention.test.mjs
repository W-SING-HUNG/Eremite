import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';import path from 'node:path';
import {createCipheriv,randomBytes} from 'node:crypto';
import {fileFixture} from './cloud-files-fixture.mjs';
const {verifyCloudArtifact}=await import('../scripts/cloud-start.mjs');
const verifiedApplication=verifyCloudArtifact(path.resolve(import.meta.dirname,'../.next-cloud'));
const applicationIdentity=Object.fromEntries(['artifactSha256','sourceSha256','cloudLockSha256','node','openssl','sqlite'].map(key=>[key,verifiedApplication[key]]));
const fixture=await fileFixture({applicationIdentity});
const {openCloudOperationalConnection}=await import('../cloud/runtime/data.mjs');
const {createCloudBackups,initializeCloudBackupStore}=await import('../cloud/ops/backup.mjs');
const root=path.join(fixture.temporary,'backups');mkdirSync(root,{mode:0o700});
let second,checks=0,success=false;const pending=[];
try{
 for(const row of fixture.db.prepare('SELECT id FROM accounts').all()){const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',Buffer.alloc(32,19),nonce);cipher.setAAD(Buffer.from('eremite-cloud-totp-v1:'+row.id));const data=Buffer.concat([cipher.update('SYNTHETICBACKUPTOTPSECRET'),cipher.final()]);fixture.db.prepare('UPDATE accounts SET mfa_cipher=? WHERE id=?').run(JSON.stringify({version:1,key:'v1',nonce:nonce.toString('base64url'),data:data.toString('base64url'),tag:cipher.getAuthTag().toString('base64url')}),row.id);}
 second=openCloudOperationalConnection({purpose:'inspect'});initializeCloudBackupStore(fixture.runtime,root);
 const backups=createCloudBackups(fixture.runtime,{backupRoot:root,artifactRoot:path.resolve(import.meta.dirname,'../.next-cloud')});
 for(const phase of ['hold-persisted','database-finished','copy-starting','published']){
  let injected=false;const before=fixture.db.prepare('SELECT COUNT(*) AS n FROM cloud_backup_catalog').get().n;
  const result=await backups.snapshot({onPhase(event){if(event.phase!==phase||injected)return;injected=true;second.database.exec('BEGIN IMMEDIATE');pending.push(new Promise(resolve=>setTimeout(()=>{second.database.exec('ROLLBACK');resolve();},30)));}});
  await Promise.all(pending);assert.equal(injected,true);checks++;assert.equal(result.snapshotComplete,true);checks++;assert.equal(backups.status().activeHold,false);checks++;assert.equal(fixture.db.prepare('SELECT COUNT(*) AS n FROM cloud_backup_catalog').get().n,before+1,'only one catalog result despite transient contention');checks++;assert.equal(fixture.db.prepare('SELECT COUNT(*) AS n FROM cloud_writer_lease').get().n,0);checks++;
  console.log(JSON.stringify({event:'real_snapshot_lock_yield',phase,snapshotComplete:true,duplicateCatalog:false,holdReleased:true}));
 }
 assert.equal(fixture.db.prepare('PRAGMA busy_timeout').get().timeout,0);checks++;assert.deepEqual(fixture.db.prepare('PRAGMA foreign_key_check').all(),[]);checks++;
 success=true;console.log(JSON.stringify({event:'cloud_backup_contention_pass',checks,realDatabase:true,connections:2,globalBusyTimeoutChanged:false}));
}finally{await Promise.all(pending);if(second?.database.isTransaction)second.database.exec('ROLLBACK');second?.close();if(success)fixture.cleanup();else{fixture.close();console.log(JSON.stringify({event:'cloud_backup_contention_fixture_retained',directory:fixture.directory}));}}
