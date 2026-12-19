// Suspend the account after the first download chunk.
// Both session access and further reads must fail.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileFixture} from './cloud-files-fixture.mjs';
import {createPlatformMaintenance,createAccountAdministration} from '../cloud/identity/access.mjs';
import {handleFileRequest} from '../cloud/http/file-handler.mjs';
import {fileEntries} from '../cloud/http/file-entries.mjs';
import {assertCloudContext} from '../cloud/identity/identity.mjs';
const fixture=await fileFixture();
try{
 const [operator,target]=fixture.sessions;
 createPlatformMaintenance(fixture.db).grantAdmin({userId:operator.context.userId,reason:'Synthetic suspension stream test'});
 const bytes=Buffer.alloc(256*1024,65);
 const uploaded=await target.files.upload({idempotencyKey:randomUUID(),fileName:'synthetic-stream.txt',byteSize:bytes.length},(async function*(){yield bytes;})());
 const request=new Request('https://cloud.example.test/api/files/download?contentId='+uploaded.contentId);
 const entry=fileEntries.find(value=>value.method==='GET'&&value.operation==='download');
 const response=await handleFileRequest(request,{state:{runtime:fixture.runtime},identity:fixture.identity},target.context,entry);
 const reader=response.body.getReader();const first=await reader.read();assert.equal(first.done,false);
 createAccountAdministration(fixture.db,fixture.identity).changeAccountAccess(operator.context,{userId:target.context.userId,expectedRevision:0,action:'suspend',reason:'Synthetic in-flight download suspension'});
 assert.throws(()=>assertCloudContext(target.context,fixture.db),error=>error.code==='identity_required');
 let afterSuspension=0,interrupted=false;
 try{for(;;){const next=await reader.read();if(next.done)break;afterSuspension+=next.value.byteLength;}}catch{interrupted=true;}
 console.log(JSON.stringify({test:'suspension-stream-required-gate',sessionRejected:true,firstChunkBytes:first.value.byteLength,afterSuspensionBytes:afterSuspension,totalBytes:bytes.length,interrupted,result:interrupted?'PASS':'BLOCKER'}));
 // Already delivered bytes cannot be recalled, but later stream reads must fail.
 assert.equal(interrupted,true,'BLOCKER: paused account continued reading the open file response');
}finally{fixture.cleanup();}
