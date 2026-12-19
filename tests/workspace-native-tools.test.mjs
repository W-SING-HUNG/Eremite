import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {readFileSync,existsSync,realpathSync,rmSync} from 'node:fs';
import {Readable} from 'node:stream';
import path from 'node:path';
import {fileFixture} from './cloud-files-fixture.mjs';
import {writePdfFixture} from './pdf-tools-fixture.mjs';
import {docxFixture} from './document-fixtures.mjs';
import {handleCloudRequest} from '../cloud/http/handler.mjs';
import {startNativeHost} from '../cloud/sync/native-host.mjs';
import {syntheticReplicaRoot} from '../cloud/sync/sqlite-replica.mjs';
import {syntheticOfflineRoot} from '../cloud/sync/offline-files.mjs';

const fixture=await fileFixture();
const origin='https://product-native.example.test', release='c'.repeat(64), proxyToken='d'.repeat(64);
const bridge=createServer(async(incoming,outgoing)=>{
 try{
  const headers=new Headers(incoming.headers);
  for(const [key,value] of Object.entries({host:new URL(origin).host,'x-forwarded-host':new URL(origin).host,
   'x-forwarded-proto':'https','x-forwarded-port':'443','x-forwarded-for':'192.0.2.42','x-eremite-proxy-token':proxyToken}))headers.set(key,value);
  const response=await handleCloudRequest(new Request(origin+incoming.url,{method:incoming.method,headers,
   ...(incoming.method==='POST'?{body:Readable.toWeb(incoming),duplex:'half'}:{})}));
  outgoing.writeHead(response.status,Object.fromEntries(response.headers));
  outgoing.end(Buffer.from(await response.arrayBuffer()));
 }catch(error){outgoing.destroy(error);}
});
const root=path.join(syntheticReplicaRoot,'replica-product-'+randomUUID());
const originals=path.join(syntheticOfflineRoot,'files-product-'+randomUUID());
const executor=randomBytes(32).toString('base64url'), symbol=Symbol.for('eremite.cloud.host.v1'), prior=globalThis[symbol];
let native, fault=null;
try{
 const {context,files}=fixture.sessions[0],db=fixture.db;
 const profile={accountId:context.userId,workspaceId:context.workspaceId,deviceId:randomUUID()};
 const session=JSON.parse(readFileSync(fixture.authFile,'utf8')).tokens[0];
 const credential=()=>({cookie:'__Host-eremite_session='+session,csrfToken:fixture.identity.csrfToken(context),release});
 globalThis[symbol]={target:'cloud',keyring:{activeKeyId:'v1',keys:{v1:Buffer.alloc(32,19)}},artifactRoot:process.cwd(),
  nativeToolExecutor:{userId:context.userId,workspaceId:context.workspaceId,key:executor},
  http:{publicOrigin:origin,proxyToken}, get runtime(){return {...fixture.runtime,fileFault:(...args)=>fault?.(...args),
   applicationIdentity:{sourceSha256:release,artifactSha256:'e'.repeat(64)}};}};
 await new Promise((resolve,reject)=>{bridge.once('error',reject);bridge.listen(0,'127.0.0.1',resolve);});
 const actual='http://127.0.0.1:'+bridge.address().port;
 const wire=(url,options)=>fetch(actual+new URL(url).pathname+new URL(url).search,options);
 const remote=(route,body,headers={})=>fetch(actual+route,{method:'POST',headers:{
  Cookie:credential().cookie,Origin:origin,'X-Eremite-CSRF':credential().csrfToken,'X-Eremite-Client-Release':release,'Content-Type':'application/json',...headers},
  body:JSON.stringify(body)});
 assert.equal((await remote('/api/sync/device',{deviceId:profile.deviceId})).status,200);
 const input=path.join(fixture.temporary,'native-test.pdf');
 await writePdfFixture(input,[{label:'A',width:200,height:300},{label:'B',width:300,height:400},{label:'C',width:400,height:500}]);
 const bytes=readFileSync(input);
 const file=await files.upload({fileName:'native-test.pdf',idempotencyKey:randomUUID(),byteSize:bytes.length},Readable.from([bytes]));
 native=await startNativeHost({directory:root,filesDirectory:originals,profile,serverOrigin:origin,credentials:credential,fetchImpl:wire,
  nativeToolKey:executor,syncIntervalMs:0});
 const local=async (route,data)=>{
  const response=await fetch(native.origin+route,{method:data===undefined?'GET':'POST',headers:{Authorization:'Bearer '+native.capability,Origin:native.origin,
   'Content-Type':'application/json'},...(data===undefined?{}:{body:JSON.stringify(data)})});
  return {status:response.status,body:await response.json()};
 };
 const sync=await local('/api/native/sync',{});
 assert.equal(sync.body.replica.status,'synced');
 const epoch=(await local('/api/native/state')).body.replica.epoch;
 const binding={'X-Eremite-Sync-Epoch':epoch,'X-Eremite-Sync-Device':profile.deviceId};
 const capabilities=await local('/api/native/tools/availability');
 assert.equal(capabilities.status,200,JSON.stringify(capabilities.body));
 assert.equal(capabilities.body.pdf.available,true);
 assert.equal(capabilities.body.converter.available,true);
 const picker=await local('/api/native/tools/options?toolId=core.pdf-tools');
 assert.ok(picker.body.items.some(item=>item.id===file.contentId&&item.versionId===file.versionId));
 const intent={confirmed:true,operationId:randomUUID(),toolId:'core.pdf-tools',references:[{id:file.contentId,versionId:file.versionId}],
  projectId:null,folderId:null,values:{operation:'pdf.split',splitEvery:'1'}};
 assert.equal((await remote('/api/workspace/native-tools',{...intent,action:'begin'},binding)).status,403);
 assert.equal((await local('/api/native/tools/execute',{...intent,confirmed:false})).status,403);
 assert.equal((await local('/api/native/tools/execute',{...intent,references:[{id:file.contentId,versionId:randomUUID()}]})).status,409);
 const counts=()=>db.prepare('SELECT count(*) n FROM content_items WHERE workspace_id=?').get(profile.workspaceId).n;
 let seen=0;
 fault=phase=>{if(phase==='before_database_commit'&&++seen===2)throw Object.assign(new Error('file_product_injected'),{code:'file_product_injected'});};
 const failed=await local('/api/native/tools/execute',intent);
 assert.equal(failed.status,200,JSON.stringify(failed.body));
 assert.equal(failed.body.status,'failed');
 assert.equal(seen,2,JSON.stringify(failed.body));
 assert.equal(counts(),1);
 fault=null;
 assert.equal((await local('/api/native/tools/execute',intent)).body.id,failed.body.id);
 assert.equal(counts(),1);
 const retry={confirmed:true,operationId:randomUUID(),retryOf:failed.body.id};
 const finished=await local('/api/native/tools/execute',retry);
 assert.equal(finished.status,200,JSON.stringify(finished.body));
 assert.equal(finished.body.status,'completed',JSON.stringify(finished.body));
 assert.equal(counts(),4);
 const run=db.prepare('SELECT retry_of_run_id,output_payload_json FROM automation_runs WHERE id=?').get(finished.body.id);
 assert.equal(run.retry_of_run_id,failed.body.id);
 assert.equal(JSON.parse(run.output_payload_json).outputs.length,3);
 assert.equal((await local('/api/native/tools/execute',{...retry,operationId:randomUUID()})).body.id,finished.body.id);
 assert.equal(counts(),4);
 const word=await docxFixture();
 const doc=await files.upload({fileName:'native-test.docx',idempotencyKey:randomUUID(),byteSize:word.length},Readable.from([word]));
 const office=await local('/api/native/tools/execute',{...intent,operationId:randomUUID(),toolId:'core.file-converter',
  references:[{id:doc.contentId,versionId:doc.versionId}],values:{conversionId:'docx-to-pdf',profile:'standard'}});
 assert.equal(office.status,200,JSON.stringify(office.body));
 assert.equal(office.body.status,'completed',JSON.stringify(office.body));
 const receipt=JSON.parse(db.prepare('SELECT output_payload_json FROM automation_runs WHERE id=?').get(office.body.id).output_payload_json);
 assert.equal(receipt.originalName,'native-test.pdf');
 assert.equal(receipt.supplier.engine.id,'libreoffice');
 assert.equal((await remote('/api/sync/revoke',{deviceId:profile.deviceId})).status,200);
 assert.equal((await local('/api/native/tools/execute',{...intent,operationId:randomUUID()})).status,404);
 assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
 console.log(JSON.stringify({test:'workspace-native-tools',realQpdf:true,realLibreOffice:true,shortScratch:true,localCapability:true,authorizedCloudIdentity:true,
  confirmationRequired:true,outputBatchAtomic:true,retryLineage:true,durableReplay:true,foreignExecutorDenied:true,revokedDenied:true}));
}finally{
 await native?.close();
 bridge.closeAllConnections();
 if(bridge.listening)await new Promise(resolve=>bridge.close(resolve));
 for(const [dir,parent] of [[root,syntheticReplicaRoot],[originals,syntheticOfflineRoot]])if(existsSync(dir)){
  assert.equal(path.dirname(realpathSync(dir)),realpathSync(parent));rmSync(dir,{recursive:true,force:true});
 }
 if(prior===undefined)delete globalThis[symbol];else globalThis[symbol]=prior;
 fixture.cleanup();
}
