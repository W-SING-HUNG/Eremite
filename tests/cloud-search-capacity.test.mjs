import assert from 'node:assert/strict';
import {lstatSync} from 'node:fs';
import path from 'node:path';
import {fileFixture} from './cloud-files-fixture.mjs';
const at=process.argv.indexOf('--auth'),auth=at>=0?process.argv[at+1]:process.env.CLOUD_CAPACITY_AUTH_FILE;
if(!auth)throw Error('isolated --auth fixture required; run cloud-files-capacity --full-capacity --retain first');
const f=await fileFixture({existingAuth:auth});
const percentile=(values,p)=>[...values].sort((a,b)=>a-b)[Math.ceil(values.length*p)-1];
try{
 const b=f.sessions[1],workspace=b.context.workspaceId;
 const objects=f.db.prepare('SELECT COUNT(*) AS n FROM content_items WHERE workspace_id=?').get(workspace).n,versions=f.db.prepare('SELECT COUNT(*) AS n FROM file_versions WHERE workspace_id=?').get(workspace).n;
 const blobs=f.db.prepare('SELECT DISTINCT b.storage_key,b.byte_size FROM file_versions v JOIN file_blobs b ON b.workspace_id=v.workspace_id AND b.id=v.blob_id WHERE b.workspace_id=?').all(workspace);let actualBytes=0;for(const blob of blobs){const stat=lstatSync(path.join(f.directory,'files','workspaces',workspace,'blobs',blob.storage_key));assert.equal(stat.isFile(),true);assert.equal(stat.nlink,1);assert.equal(stat.size,blob.byte_size);actualBytes+=stat.size;}
 assert.ok(objects>=100000);assert.ok(versions>=10000);assert.ok(actualBytes>=10*1073741824);assert.equal(b.files.quota().limitBytes,20*1073741824);assert.equal(f.sessions[0].files.quota().limitBytes,10*1073741824);
 console.log(JSON.stringify({event:'cloud_search_capacity_start',sourceObjects:objects,retainedVersions:versions,actualBytes,samples:30,p95TargetMs:300,cacheState:'existing dataset; new process; OS cache not evicted',scope:'real SQLite in-process services; HTTP and backup load separate'}));
 const samples=[];for(let sample=0;sample<30;sample++){let start=performance.now();const list=b.core.inbox.list({limit:50});const listMs=performance.now()-start;assert.equal(list.total,100000);assert.equal(list.items.length,50);start=performance.now();const search=b.core.search.search({query:'Capacity source',types:['content'],limit:50});const searchMs=performance.now()-start;assert.equal(search.total,99978);assert.equal(search.items.length,50);const row={sample,listMs,searchMs};samples.push(row);console.log(JSON.stringify({event:'cloud_search_capacity_sample',...row}));}
 const listP95=percentile(samples.map(row=>row.listMs),.95),searchP95=percentile(samples.map(row=>row.searchMs),.95);console.log(JSON.stringify({event:'cloud_search_capacity_result',samples:30,listP95,searchP95,targetMs:300,listPass:listP95<=300,searchPass:searchP95<=300,rawSamples:samples,rss:process.memoryUsage().rss,realSQLite:true,real10GiBFiles:true,http:'NOT VERIFIED',coldOSCache:'NOT VERIFIED',backupLoad:'NOT VERIFIED',linux:'NOT VERIFIED'}));
 assert.ok(listP95<=300,'100k real source list p95 exceeds frozen300ms target: '+listP95);assert.ok(searchP95<=300,'100k real source search p95 exceeds frozen300ms target: '+searchP95);
}finally{f.close();}
