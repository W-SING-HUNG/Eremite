import assert from 'node:assert/strict';
import {createHash,randomUUID,randomBytes,createCipheriv} from 'node:crypto';
import {existsSync,lstatSync,readFileSync,writeFileSync,statfsSync} from 'node:fs';
import {cpus,totalmem,platform,release} from 'node:os';
import {getHeapStatistics} from 'node:v8';
import path from 'node:path';
import {fileFixture} from './cloud-files-fixture.mjs';
const MiB=1048576,GiB=1073741824,maximum=512*MiB;
const full=process.argv.includes('--full-capacity'),retain=process.argv.includes('--retain');
let checks=0,maxRss=process.memoryUsage().rss,chunkCount=0;const initialRss=maxRss;
const eq=(a,b,message)=>{assert.deepEqual(a,b,message);checks++;};
const reject=async(work,code)=>{await assert.rejects(work,error=>error.code===code);checks++;};
const memory=()=>{maxRss=Math.max(maxRss,process.memoryUsage().rss);};
const f=await fileFixture();let success=false;
try{
 const[a,b]=f.sessions;f.maintenance.reconcile();
 // Backups inspect the key versions in the synthetic account’s
 // TOTP envelopes.
 for(const row of f.db.prepare('SELECT id FROM accounts').all()){const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',Buffer.alloc(32,19),nonce);cipher.setAAD(Buffer.from('eremite-cloud-totp-v1:'+row.id));const encrypted=Buffer.concat([cipher.update('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ','utf8'),cipher.final()]);f.db.prepare('UPDATE accounts SET mfa_cipher=? WHERE id=?').run(JSON.stringify({version:1,key:'v1',nonce:nonce.toString('base64url'),tag:cipher.getAuthTag().toString('base64url'),data:encrypted.toString('base64url')}),row.id);}
 eq(a.files.quota().limitBytes,10*GiB);f.maintenance.configureQuota({workspaceId:b.context.workspaceId,quotaBytes:20*GiB});eq(b.files.quota().limitBytes,20*GiB);eq(a.files.quota().limitBytes,10*GiB);
 const defaultFile=await a.files.upload({idempotencyKey:randomUUID(),fileName:'default.txt',byteSize:1},(async function*(){yield Buffer.from('d');})());eq(a.files.quota().usedBytes,1);
 f.fault=phase=>{if(phase==='after_chunk'&&++chunkCount%16===0)memory();};
 async function uploadLarge(index,{unknown=false,extra=false}={}){const chunk=Buffer.alloc(MiB,index),idempotencyKey=randomUUID();let pulls=0;const bytes=(async function*(){eq(b.files.quota().reservedBytes,maximum,'durable capacity reserved before body pull');for(let i=0;i<512;i++){pulls++;yield chunk;}if(extra){pulls++;yield Buffer.from([index]);}})();const input={idempotencyKey,fileName:'capacity-'+index+'.bin',...(unknown?{}:{byteSize:maximum})};const started=performance.now();try{const result=await b.files.upload(input,bytes);eq(result.byteSize,maximum);eq(pulls,512);return result;}finally{memory();console.log(JSON.stringify({event:'cloud_file_capacity_stream',index,unknown,extra,pulls,elapsedMs:performance.now()-started,rss:process.memoryUsage().rss,usedBytes:b.files.quota().usedBytes,reservedBytes:b.files.quota().reservedBytes}));}}
 const first=await uploadLarge(1);eq(b.files.quota().usedBytes,maximum);eq(b.files.quota().reservedBytes,0);
 const hash=createHash('sha256'),firstChunk=Buffer.alloc(MiB,1);for(let i=0;i<512;i++)hash.update(firstChunk);eq(first.sha256,hash.digest('hex'));
 const opened=await b.files.openRead({contentId:first.contentId});try{const edge=Buffer.alloc(64);await opened.handle.read(edge,0,64,maximum-64);eq([...edge],Array(64).fill(1));}finally{await opened.release();}
 let overReads=0;await reject(()=>b.files.upload({idempotencyKey:randomUUID(),fileName:'declared-over.bin',byteSize:maximum+1},(async function*(){overReads++;yield firstChunk;})()),'file_too_large');eq(overReads,0);eq(b.files.quota().reservedBytes,0);
 await reject(()=>uploadLarge(2,{unknown:true,extra:true}),'file_too_large');eq(b.files.quota().usedBytes,maximum);eq(b.files.quota().reservedBytes,0);
 // A complete unknown-length receive and dedup still consume the actual body;
 // the verified same-Workspace Blob is then charged once.
 const duplicate=await uploadLarge(1,{unknown:true});eq(duplicate.sha256,first.sha256);eq(b.files.quota().usedBytes,maximum);
 const physical=path.join(f.directory,'files','workspaces',b.context.workspaceId,'blobs',first.sha256);eq(lstatSync(physical).size,maximum);eq(lstatSync(physical).nlink,1);
 const disk=statfsSync(f.directory,{bigint:true});
 const hardware={platform:platform(),osRelease:release(),cpuModel:cpus()[0]?.model,logicalCpus:cpus().length,totalMemoryBytes:totalmem(),volumeTotalBytes:String(disk.blocks*disk.bsize),volumeAvailableBytes:String(disk.bavail*disk.bsize),heapLimitBytes:getHeapStatistics().heap_size_limit};
 let sourceObjects=null,retainedVersions=null,folderDepth=null,serviceSamples=[];
 if(full){
  // Twenty independently hashed/written physical 512-MiB blobs = actual10GiB.
  // They are not sparse files, inflated metadata or cross-Workspace hardlinks.
  const large=[first];for(let index=2;index<=20;index++)large.push(await uploadLarge(index));eq(new Set(large.map(row=>row.sha256)).size,20);eq(b.files.quota().usedBytes,10*GiB);
  const tiny=await b.files.upload({idempotencyKey:randomUUID(),fileName:'capacity-text.txt',byteSize:1},(async function*(){yield Buffer.from('t');})());
  const project=b.core.transaction(unit=>b.core.projects.create(unit,{name:'Capacity folder Project'}));let parent=null;for(let depth=1;depth<=64;depth++){const folder=b.core.transaction(unit=>b.core.folders.create(unit,{projectId:project.id,parentId:parent,name:'Capacity '+depth}));parent=folder.id;}eq(b.core.folders.breadcrumbs({id:parent}).length,64);folderDepth=64;
  const source=b.core.inbox.get({id:tiny.contentId});b.core.transaction(unit=>b.core.inbox.move(unit,{ids:[{id:source.id,expectedRevision:source.revision}],projectId:project.id,folderId:parent}));
  // Bulk test-fixture SQL creates real metadata and immutable version rows
  // referencing an actual retained one-byte Blob. It measures dataset scale,
  // not application write latency and not any fake file-body size.
  f.runtime.withWriterLease(()=>{f.db.exec('BEGIN IMMEDIATE');try{
   const blob=f.db.prepare('SELECT blob_id FROM file_versions WHERE workspace_id=? AND id=?').get(b.context.workspaceId,tiny.versionId).blob_id;
   const insertVersion=f.db.prepare("INSERT INTO file_versions(workspace_id,id,asset_id,blob_id,version_number,source_version_id,file_name,mime_type,created_at) VALUES(?,?,?,?,?,?,'capacity-text.txt','text/plain',?)");let latest=tiny.versionId;for(let n=2;n<=9979;n++){latest=randomUUID();insertVersion.run(b.context.workspaceId,latest,tiny.assetId,blob,n,tiny.versionId,new Date(Date.now()+n).toISOString());}
   f.db.prepare('UPDATE file_assets SET current_version_id=?,revision=9979 WHERE workspace_id=? AND id=?').run(latest,b.context.workspaceId,tiny.assetId);
   const insertSource=f.db.prepare("INSERT INTO content_items(workspace_id,id,kind,title,source_url,status,created_at,updated_at) VALUES(?,?,'link',?,?,'inbox',?,?)");const timestamp=new Date().toISOString();for(let n=1;n<=99978;n++)insertSource.run(b.context.workspaceId,'capacity-source-'+String(n).padStart(6,'0'),'Capacity source '+n,'https://example.test/capacity/'+n,timestamp,timestamp);
   f.db.exec('COMMIT');}catch(error){if(f.db.isTransaction)f.db.exec('ROLLBACK');throw error;}});
  sourceObjects=f.db.prepare('SELECT COUNT(*) AS n FROM content_items WHERE workspace_id=?').get(b.context.workspaceId).n;retainedVersions=f.db.prepare('SELECT COUNT(*) AS n FROM file_versions WHERE workspace_id=?').get(b.context.workspaceId).n;eq(sourceObjects,100000);eq(retainedVersions,10000);eq(b.files.quota().usedBytes,10*GiB+1);eq(a.files.quota().limitBytes,10*GiB);eq(a.files.quota().usedBytes,1);
  // Measure the in-process service after creating the fixture,
  // with a warm operating-system cache.
  for(let sample=0;sample<10;sample++){let started=performance.now();const list=b.core.inbox.list({limit:50});serviceSamples.push({kind:'inbox-list',sample,elapsedMs:performance.now()-started,total:list.total});eq(list.total,100000);started=performance.now();const search=b.core.search.search({query:'Capacity source',types:['content'],limit:50});serviceSamples.push({kind:'search',sample,elapsedMs:performance.now()-started,total:search.total});eq(search.total,99978);memory();}
  console.log(JSON.stringify({event:'cloud_capacity_population',sourceObjects,retainedVersions,actualRetainedBytes:b.files.quota().usedBytes,folderDepth,serviceSamples,cacheState:'warm after generation',httpP95:'NOT VERIFIED',backupLoadP95:'NOT VERIFIED',linuxCapacity:'NOT VERIFIED'}));
 }
 memory();eq(maxRss<256*MiB,true,'bounded streaming direct-engine RSS <256MiB');eq(f.db.prepare('PRAGMA foreign_key_check').all(),[]);eq(f.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
 success=true;console.log(JSON.stringify({event:'cloud_files_capacity_pass',checks,fullCapacity:full,maximumBytes:maximum,real512MiBBytes:true,knownOverLimitRejectedBeforeBody:true,unknownOverLimitReceivedThenRejected:true,unknownLengthReservationBytes:maximum,defaultWorkspaceQuotaBytes:a.files.quota().limitBytes,defaultWorkspaceActualBytes:a.files.quota().usedBytes,capacityWorkspaceQuotaBytes:b.files.quota().limitBytes,capacityWorkspaceActualBytes:b.files.quota().usedBytes,sourceObjects,retainedVersions,folderDepth,initialRss,maxRss,hardware,realDatabase:true,realFilesystem:true,retainedFixture:retain,directory:retain?f.directory:undefined,authFile:retain?f.authFile:undefined,datasetId:retain?f.datasetId:undefined,realLinux:'NOT VERIFIED',httpPerformance:'NOT VERIFIED'}));
}finally{f.fault=null;if(success&&!retain)f.cleanup();else{f.close();console.log(JSON.stringify({event:success?'cloud_files_capacity_fixture_retained':'cloud_files_capacity_failure_fixture_retained',directory:f.directory,authFile:f.authFile}));}}
