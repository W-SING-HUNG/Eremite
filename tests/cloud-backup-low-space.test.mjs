import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {statfsSync,readdirSync,realpathSync,lstatSync} from 'node:fs';
import path from 'node:path';
import {fileFixture} from './cloud-files-fixture.mjs';
import {verifyCloudArtifact} from '../scripts/cloud-start.mjs';

// Explicit Linux integration entry. The caller supplies an empty 64 MiB tmpfs
// inside a private mount namespace; this test never mounts or fills a disk.
if(process.platform!=='linux')throw Error('linux_private_mount_test_required');
const backupRoot=process.argv[2];
if(typeof backupRoot!=='string'||!path.isAbsolute(backupRoot)||backupRoot!==realpathSync(backupRoot)||lstatSync(backupRoot).isSymbolicLink()||!path.basename(backupRoot).startsWith('low-space-'))throw Error('explicit_low_space_root_required');
const disk=statfsSync(backupRoot,{bigint:true}),totalBytes=disk.blocks*disk.bsize,availableBytes=disk.bavail*disk.bsize;
assert.equal(disk.type,0x01021994n,'actual Linux tmpfs');assert.ok(totalBytes>0n&&totalBytes<=64n*1024n*1024n);assert.ok(availableBytes<1073741824n);assert.deepEqual(readdirSync(backupRoot),[]);
const artifactRoot=path.resolve(import.meta.dirname,'../.next-cloud'),artifact=verifyCloudArtifact(artifactRoot);
assert.equal(artifact.platform,'linux');assert.ok(artifact.files['cloud/migrations/0007_search_pagination.sql'],'test uses the final P3 seven-migration Linux artifact');
const verifiedApplication=verifyCloudArtifact(path.resolve(import.meta.dirname,'../.next-cloud'));
const applicationIdentity=Object.fromEntries(['artifactSha256','sourceSha256','cloudLockSha256','node','openssl','sqlite'].map(key=>[key,verifiedApplication[key]]));
const fixture=await fileFixture({applicationIdentity});const {createCloudBackups,initializeCloudBackupStore}=await import('../cloud/ops/backup.mjs');let checks=7;
const hash=value=>createHash('sha256').update(value).digest('hex');
try{
 const [a,b]=fixture.sessions;const payload=Buffer.from('isolated low-space source bytes');
 const upload=service=>service.files.upload({idempotencyKey:randomUUID(),fileName:'retained.txt',byteSize:payload.length},(async function*(){yield payload;})());
 const first=await upload(a),second=await upload(b);
 const beforeItems=fixture.db.prepare('SELECT workspace_id,id,title,revision FROM content_items ORDER BY workspace_id,id').all();
 const beforeVersions=fixture.db.prepare('SELECT workspace_id,id,asset_id,blob_id FROM file_versions ORDER BY workspace_id,id').all();
 const beforeQuota=[a.files.quota(),b.files.quota()];
 initializeCloudBackupStore(fixture.runtime,backupRoot);const backups=createCloudBackups(fixture.runtime,{backupRoot,artifactRoot});
 let observed;
 await assert.rejects(()=>backups.snapshot(),error=>{observed={code:error.code,status:error.status};return error.code==='backup_disk_space_low'&&error.status===507;});checks++;
 assert.deepEqual(observed,{code:'backup_disk_space_low',status:507});checks++;
 assert.equal(fixture.db.prepare('SELECT COUNT(*) AS n FROM cloud_backup_operations').get().n,0);checks++;
 assert.equal(fixture.db.prepare('SELECT COUNT(*) AS n FROM cloud_writer_lease').get().n,0);checks++;
 assert.equal(backups.status().activeHold,false);checks++;
 assert.deepEqual(readdirSync(path.join(backupRoot,'snapshots')),[]);checks++;
 assert.deepEqual(readdirSync(path.join(backupRoot,'staging')),[]);checks++;
 assert.deepEqual(fixture.db.prepare('SELECT workspace_id,id,title,revision FROM content_items ORDER BY workspace_id,id').all(),beforeItems);checks++;
 assert.deepEqual(fixture.db.prepare('SELECT workspace_id,id,asset_id,blob_id FROM file_versions ORDER BY workspace_id,id').all(),beforeVersions);checks++;
 assert.deepEqual([a.files.quota(),b.files.quota()],beforeQuota);checks++;
 for(const[service,file]of [[a,first],[b,second]]){
  const opened=await service.files.openRead({contentId:file.contentId});try{const actual=Buffer.alloc(payload.length);await opened.handle.read(actual,0,actual.length,0);assert.equal(hash(actual),hash(payload));checks++;}finally{await opened.release();}
 }
 assert.deepEqual(fixture.db.prepare('PRAGMA foreign_key_check').all(),[]);checks++;
 assert.equal(fixture.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');checks++;
 console.log(JSON.stringify({event:'cloud_backup_actual_low_space_pass',checks,platform:process.platform,realSQLite:process.versions.sqlite,actualFilesystem:'Linux tmpfs in private mount namespace',totalBytes:String(totalBytes),availableBytes:String(availableBytes),error:observed,holdRows:0,publishedSnapshots:0,retainedSourceSha256:hash(payload),sourceWorkspaces:2,artifactSha256:artifact.artifactSha256,noMock:true,noRealData:true}));
}finally{fixture.cleanup();}
