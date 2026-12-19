import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileFixture} from './cloud-files-fixture.mjs';
import {createPlatformMaintenance,createAccountAdministration} from '../cloud/identity/access.mjs';
import {handleFileRequest} from '../cloud/http/file-handler.mjs';
import {fileEntries} from '../cloud/http/file-entries.mjs';
let checks=0;
const operation=process.argv[2];
if(!operation){for(const selected of ['download','content','text']){const run=spawnSync(process.execPath,[...process.execArgv,fileURLToPath(import.meta.url),selected],{env:process.env,encoding:'utf8',windowsHide:true});assert.equal(run.status,0,run.stdout+run.stderr);process.stdout.write(run.stdout);}}else{
 const fixture=await fileFixture();
 try{
  const [admin,a,b]=fixture.sessions;createPlatformMaintenance(fixture.db).grantAdmin({userId:admin.context.userId,reason:'Synthetic read revocation'});
  const body=Buffer.alloc(192*1024,65),upload=async user=>user.files.upload({idempotencyKey:randomUUID(),fileName:'synthetic.txt',byteSize:body.length},(async function*(){yield body;})());
  const file=await upload(a),other=await upload(b),access=createAccountAdministration(fixture.db,fixture.identity);
  if(operation!=='text'){
   const entry=fileEntries.find(x=>x.method==='GET'&&x.operation===operation);
   const response=await handleFileRequest(new Request('https://cloud.example.test/api/files/'+operation+'?contentId='+file.contentId),{state:{runtime:fixture.runtime},identity:fixture.identity},a.context,entry);
   const reader=response.body.getReader();assert.equal((await reader.read()).value.length,65536);checks++;
   access.changeAccountAccess(admin.context,{userId:a.context.userId,expectedRevision:0,action:'suspend',reason:'Stop open response'});
   await assert.rejects(reader.read(),/file_read_interrupted/);checks++;
  }else{
   // Pause in the real asynchronous open/read interval: no TXT body may return.
   const pending=a.files.readText({contentId:file.contentId});
   access.changeAccountAccess(admin.context,{userId:a.context.userId,expectedRevision:0,action:'suspend',reason:'Stop TXT read'});
   await assert.rejects(pending);checks++;
  }
  const opened=await b.files.openRead({contentId:other.contentId});const buffer=Buffer.alloc(4);await opened.handle.read(buffer,0,4,0);assert.equal(buffer.toString(),'AAAA');checks++;await opened.release();
  await assert.rejects(a.files.openRead({contentId:file.contentId}));checks++;
  // Closing every revoked handle must release read slots, not strand other users.
  for(let n=0;n<12;n++){const read=await b.files.openRead({contentId:other.contentId});await read.release();}checks++;
 }finally{fixture.cleanup();}
}
console.log(JSON.stringify({test:'P3 file read revocation',checks,download:true,content:true,txt:true,otherUserUnaffected:true}));
