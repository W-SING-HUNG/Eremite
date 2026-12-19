import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { docxFixture } from './document-fixtures.mjs';
import { fileFixture } from './cloud-files-fixture.mjs';
import { handleCloudRequest } from '../cloud/http/handler.mjs';
import { withWorkspaceTransaction } from '../cloud/runtime/workspace.mjs';

const fixture=await fileFixture();
const key=Symbol.for('eremite.cloud.host.v1'), old=globalThis[key];
const [owner,foreign]=fixture.sessions;
const tokens=JSON.parse(readFileSync(fixture.authFile,'utf8')).tokens;
const release='c'.repeat(64), proof='d'.repeat(64), origin='https://workspace-ai.example.test';
let checks=0;
const equal=(a,b,message)=>{assert.deepEqual(a,b,message);checks++;};
const ok=(a,message)=>{assert.ok(a,message);checks++;};
const calls=[];
let providerFailure,updateActionId,documentContentId;
const provider=createServer(async (incoming,outgoing)=>{
  try {
    assert.equal(incoming.url,'/v1/chat/completions');
    assert.equal(incoming.headers.authorization,'Bearer workspace-test-one');
    const chunks=[];
    for await(const chunk of incoming) chunks.push(chunk);
    const input=JSON.parse(Buffer.concat(chunks));
    calls.push(input);
    outgoing.writeHead(200,{'Content-Type':'text/event-stream'});
    const emit=(delta,finish_reason=null)=>outgoing.write('data: '+JSON.stringify({id:'test-stream',object:'chat.completion.chunk',
      created:1,model:'workspace-fixture',choices:[{index:0,delta,finish_reason} ]})+'\n\n');
    emit({role:'assistant'});
    const lastUser=input.messages.filter(row=>row.role==='user').at(-1);
    const tool=input.messages.at(-1)?.role==='tool';
    if(lastUser?.content==='Suspend the response'){emit({content:'Interruption witness'});return;}
    if(!tool&&String(lastUser?.content).includes('Read authorized document')){
      emit({tool_calls:[{index:0,id:'call_read',type:'function',function:{name:'get_content',arguments:JSON.stringify({id:documentContentId,document:{}})}}]});
      emit({},'tool_calls');
    } else if(tool&&String(lastUser?.content).includes('Read authorized document')) {
      const prompt=JSON.stringify(input.messages.at(-1));
      assert.ok(prompt.includes('extractorVersion')&&prompt.includes('segments'));
      emit({content:'The scoped excerpt was read.'},'stop');
    } else if(!tool&&String(lastUser?.content).includes('Rename Monitor')){
      emit({tool_calls:[{index:0,id:'call_update',type:'function',function:{name:'propose_action_update',arguments:JSON.stringify({actionId:updateActionId,title:'Monitor workspace briefly'})}}]});
      emit({},'tool_calls');
    } else if(!tool && String(lastUser?.content).includes('Create a task')) {
      emit({tool_calls:[{index:0,id:'call_draft',type:'function',function:{name:'create_action_draft',arguments:'{"title":"Monitor SQLite","priority":"normal"}'}}]});
      emit({},'tool_calls');
    } else {
      emit({content:tool?(String(lastUser?.content).includes('Rename Monitor')?'A pending update is ready.':'A pending draft is ready.'):'Bound workspace '});
      emit({content:tool?'':'stream reached.'});
      emit({},'stop');
    }
    outgoing.end('data: [DONE]\n\n');
  } catch(error) { providerFailure=error; outgoing.destroy(); }
});
try {
  await new Promise(resolve=>provider.listen(0,'127.0.0.1',resolve));
  const workspace=owner.context.workspaceId;
  const binding=new Map([[workspace,{baseURL:'http://127.0.0.1:'+provider.address().port+'/v1',apiKey:'workspace-test-one',model:'workspace-fixture'}]]);
  globalThis[key]={target:'cloud',keyring:{activeKeyId:'v1',keys:{v1:Buffer.alloc(32,19)}},
    admissionPolicy:{mode:'synthetic',policyVersion:'synthetic-v1'},workspaceAiProviders:binding,
    http:{publicOrigin:origin,proxyToken:proof},runtime:{...fixture.runtime,applicationIdentity:{sourceSha256:release}}};
  const devices=[randomUUID(),randomUUID(),randomUUID()];
  const scopedEpochs=[];
  async function request(route,input,{user=0,device=0,overrides={},method=input===undefined?'GET':'POST',signal}={}) {
    const session=fixture.sessions[user];
    const headers=new Headers({Host:new URL(origin).host,Origin:origin,'X-Forwarded-Host':new URL(origin).host,
      'X-Forwarded-Proto':'https','X-Forwarded-Port':'443','X-Forwarded-For':'192.0.2.85','X-Eremite-Proxy-Token':proof,
      'X-Eremite-Client-Release':release,Cookie:'__Host-eremite_session='+tokens[user],
      'X-Eremite-CSRF':fixture.identity.csrfToken(session.context),'Content-Type':'application/json'});
    if(route.startsWith('/api/workspace/ai')) {
      headers.set('X-Eremite-Sync-Device',devices[device]);
      headers.set('X-Eremite-Sync-Epoch',scopedEpochs[user]);
    }
    for(const [name,value] of Object.entries(overrides)) if(value===null)headers.delete(name);else headers.set(name,value);
    return handleCloudRequest(new Request(origin+route,{method,headers,...(input===undefined?{}:{body:JSON.stringify(input)}),signal}));
  }
  async function result(route,input,opts,expected=200) {
    const res=await request(route,input,opts);
    const data=await res.json();
    equal(res.status,expected,JSON.stringify(data));
    return data;
  }
  const route='/api/workspace/ai';
  for(let idx=0;idx<devices.length;idx++){
    const user=idx===2?1:0;
    await result('/api/sync/device',{deviceId:devices[idx]},{user});
    const snapshot=await result('/api/sync/snapshot?deviceId='+devices[idx],undefined,{user});
    scopedEpochs[user]=snapshot.epoch;
  }
  const admission=await result(route,undefined);
  equal(admission.provider,{configured:true,model:'workspace-fixture'});
  equal((await result(route,undefined,{user:1,device:2})).provider,{configured:false,model:null});
  const thread=await result(route,{action:'create'},undefined,201);
  withWorkspaceTransaction(fixture.db,owner.context,()=>{
    fixture.db.prepare('INSERT INTO ai_messages(workspace_id,id,thread_id,ordinal,role,content,created_at,provider_replay_policy) VALUES(?,?,?,?,?,?,?,?)')
      .run(workspace,randomUUID(),thread.id,1,'user','LOCAL ONLY PRIVACY WITNESS',new Date().toISOString(),'local_only');
  });
  const material=await result('/api/core/inbox/create',{title:'Observed scoped material',url:'https://example.test'});
  const send={action:'send',threadId:thread.id,expectedRevision:thread.revision,requestId:randomUUID(),text:'Summarize the material',context:{kind:'content',id:material.id}};
  const body=(await result(route,{...send,documentRead:{}},undefined,403));
  equal(body.code,'ai_document_scope_unavailable');
  equal((await request(route,send,{overrides:{'X-Eremite-CSRF':null}})).status,403);
  equal((await request(route,send,{overrides:{'X-Eremite-Client-Release':'e'.repeat(64)}})).status,409);
  equal(calls.length,0);
  const response=await request(route,send);
  equal(response.status,200, response.ok ? 'SSE expected' : await response.clone().text());
  ok(response.headers.get('content-type')?.includes('text/event-stream'));
  const stream=await response.text();
  ok(stream.includes('stream reached.'));
  const runId=response.headers.get('x-eremite-run-id');
  ok(runId);
  equal(calls.length,1);
  ok(!JSON.stringify(calls).includes('LOCAL ONLY PRIVACY WITNESS'));
  ok(!JSON.stringify(calls).includes('workspace-test-one'));
  equal((await result(route,send,{device:1},409)).runId,runId);
  await result(route,{...send,text:'not original'},{device:1},409);
  equal(calls.length,1);
  const observed=await result(route+'?threadId='+thread.id,undefined,{device:1});
  equal(observed.messages[0].content,'LOCAL ONLY PRIVACY WITNESS');
  equal(observed.messages.at(-1).status,'completed');
  equal(observed.messages.at(-1).sources[0].id,material.id);
  await result(route+'?threadId='+thread.id,undefined,{user:1,device:2},404);
  const snapshot=await result('/api/sync/snapshot?deviceId='+devices[1]);
  ok(snapshot.changes.some(row=>row.table==='ai_messages'&&row.row.content.includes('stream reached.')));
  ok(snapshot.changes.every(row=>!Object.hasOwn(row.row??{},'intent_sha256')));
  const draftSend={...send,expectedRevision:observed.thread.revision,requestId:randomUUID(),text:'Create a task Monitor SQLite'};
  const draftResponse=await request(route,draftSend);
  equal(draftResponse.status,200,draftResponse.ok ? 'draft stream expected' : await draftResponse.clone().text());
  ok((await draftResponse.text()).includes('pending draft'));
  const draftDetail=await result(route+'?threadId='+thread.id,undefined,{device:1});
  const message=draftDetail.messages.at(-1), draft=message.actionDrafts[0];
  equal(draft.lifecycle,'pending');
  equal(draft.title,'Monitor SQLite');
  equal(draft.linkedContent[0].id,material.id);
  const confirm={action:'confirm_action_draft',threadId:thread.id,messageId:message.id,actionId:draft.actionId,expectedRevision:draft.revision};
  await result(route,{...confirm,messageId:randomUUID()},undefined,404);
  equal((await result(route,confirm,{device:1})).lifecycle,'confirmed');
  equal((await result(route,confirm,{device:1})).lifecycle,'confirmed');
  equal(fixture.db.prepare('SELECT count(*) n FROM actions WHERE workspace_id=? AND id=?').get(workspace,draft.actionId).n,1);
  equal(calls.length,3);
  updateActionId=draft.actionId;
  const updateSend={...send,threadId:thread.id,expectedRevision:draftDetail.thread.revision,
    requestId:randomUUID(),text:'Rename Monitor SQLite to Monitor workspace briefly',
    context:{kind:'actions',id:updateActionId}};
  const updateResponse=await request(route,updateSend);
  equal(updateResponse.status,200, updateResponse.ok?'update stream expected':await updateResponse.clone().text());
  ok((await updateResponse.text()).includes('A pending update is ready.'));
  const proposed=await result(route+'?threadId='+thread.id,undefined,{device:1});
  const updateMessage=proposed.messages.at(-1), patch=updateMessage.actionUpdates[0];
  equal(patch.lifecycle,'pending');
  equal(patch.patch.title,'Monitor workspace briefly');
  equal(fixture.db.prepare('SELECT title FROM actions WHERE workspace_id=? AND id=?').get(workspace,draft.actionId).title,'Monitor SQLite');
  const apply={action:'apply_action_update',threadId:thread.id,messageId:updateMessage.id,proposalId:patch.id};
  equal((await result(route,apply,{device:1})).lifecycle,'applied');
  equal((await result(route,apply,{device:1})).lifecycle,'applied');
  equal(fixture.db.prepare('SELECT title,revision FROM actions WHERE workspace_id=? AND id=?').get(workspace,draft.actionId).title,'Monitor workspace briefly');
  equal(fixture.db.prepare('SELECT revision FROM actions WHERE workspace_id=? AND id=?').get(workspace,draft.actionId).revision,patch.actionRevision+1);
  equal(calls.length,5);

  const abortThread=await result(route,{action:'create'},undefined,201);
  const abortSend={...send,threadId:abortThread.id,expectedRevision:abortThread.revision,requestId:randomUUID(),text:'Suspend the response'};
  const stopping=new AbortController();
  const pending=await request(route,abortSend,{signal:stopping.signal});
  const reader=pending.body.getReader();
  const until=async(predicate)=>{
    for(let index=0;index<100;index++){if(predicate())return; await new Promise(resolve=>setTimeout(resolve,20));}
    throw Error('provider stop did not settle');
  };
  await until(()=>calls.length===6);
  await reader.read();
  stopping.abort();
  await reader.cancel().catch(()=>{});
  const interrupted=pending.headers.get('x-eremite-run-id');
  await until(()=>fixture.db.prepare('SELECT status FROM ai_runs WHERE workspace_id=? AND id=?').get(workspace,interrupted)?.status==='cancelled');
  await result(route,abortSend,{device:1},409);
  equal(calls.length,6,'interruption cannot re-dispatch the same execution key on another device');
  const documentThread=await result(route,{action:'create'},undefined,201);
  let revision=documentThread.revision;
  for(const format of ['docx','pdf']){
    const bytes=format==='docx'?await docxFixture({body:'<w:p><w:r><w:t>PRIVATE DOCX BODY WITNESS</w:t></w:r></w:p>'})
      :readFileSync(new URL('./fixtures/documents/office-sample.pdf',import.meta.url));
    const file=await owner.files.upload({fileName:'witness.'+format,idempotencyKey:randomUUID(),byteSize:bytes.length},
      (async function*(){yield bytes;})());
    const descriptor=await result(route,{action:'describe_document',contentId:file.contentId,fileVersionId:file.versionId});
    equal(descriptor.sha256,file.sha256);
    equal(descriptor.format,format);
    ok(descriptor.supported);
    documentContentId=file.contentId;
    const grant={contentId:file.contentId,fileVersionId:file.versionId,sha256:file.sha256,byteSize:file.byteSize};
    const ask={action:'send',threadId:documentThread.id,requestId:randomUUID(),expectedRevision:revision,
      text:'Read authorized document '+format+' PRIVATE QUESTION WITNESS',context:{kind:'content',id:file.contentId},documentRead:grant};
    const before=calls.length;
    await result(route,{...ask,documentRead:{...grant,sha256:'0'.repeat(64)}},undefined,409);
    equal(calls.length,before);
    const res=await request(route,ask);
    equal(res.status,200,res.ok?'document stream expected':await res.clone().text());
    ok((await res.text()).includes('The scoped excerpt was read.'));
    const docDetail=await result(route+'?threadId='+documentThread.id,undefined,{device:1});
    revision=docDetail.thread.revision;
    const original=docDetail.messages.at(-1);
    const evidence=original.sources.find(row=>row.document)?.document;
    ok(evidence?.textChars>0&&evidence.format===format);
    equal(evidence.sha256,file.sha256);
    equal(calls.length,before+2);
    equal(fixture.db.prepare("SELECT count(*) n FROM ai_messages WHERE workspace_id=? AND thread_id=? AND provider_replay_policy='local_only'").get(workspace,documentThread.id).n,format==='docx'?2:4);
  }
  const later=await request(route,{action:'send',threadId:documentThread.id,requestId:randomUUID(),expectedRevision:revision,text:'Ordinary later chat',context:{kind:'global'}});
  equal(later.status,200);
  await later.text();
  ok(!JSON.stringify(calls.at(-1)).includes('PRIVATE QUESTION WITNESS'));
  ok(!JSON.stringify(calls.at(-1)).includes('PRIVATE DOCX BODY WITNESS'));
  const anotherMaterial=await result('/api/core/inbox/create',{title:'Second Tool source',url:'https://example.test'});
  const toolRoute='/api/tools/content-to-action-drafts/execute';
  const toolIntent={idempotencyKey:randomUUID(),contentItemIds:[material.id,anotherMaterial.id],
    expectedRevisions:[{id:material.id,revision:material.revision},{id:anotherMaterial.id,revision:anotherMaterial.revision}]};
  const bound={overrides:{'X-Eremite-Sync-Device':devices[1],'X-Eremite-Sync-Epoch':scopedEpochs[0]}};
  await result(toolRoute,{...toolIntent,expectedRevisions:[toolIntent.expectedRevisions[0],{...toolIntent.expectedRevisions[1],revision:99}]},bound,409);
  equal(fixture.db.prepare('SELECT count(*) n FROM database_tool_runs WHERE workspace_id=?').get(workspace).n,0);
  const completed=await result(toolRoute,toolIntent,bound);
  equal(completed.created.length,1);
  equal(completed.skipped.length,1);
  equal((await result(toolRoute,toolIntent,bound)).run.id,completed.run.id);
  const afterTool=await result('/api/sync/snapshot?deviceId='+devices[1]);
  ok(afterTool.changes.some(row=>row.table==='database_tool_runs'&&row.row.id===completed.run.id));
  await result('/api/sync/revoke',{deviceId:devices[1]});
  await result(route+'?threadId='+thread.id,undefined,{device:1},404);
  if(providerFailure)throw providerFailure;
  console.log(JSON.stringify({test:'workspace-ai-http',checks,providerCalls:calls.length,stream:true,localOnlyExcluded:true,draftConfirmation:true,actionUpdate:true,interruptionReplayBlocked:true,pdf:true,docx:true,databaseTool:true,accounts:2,devices:3,synthetic:true}));
} finally {
  globalThis[key]=old;
  provider.closeAllConnections();
  if(provider.listening)await new Promise(resolve=>provider.close(resolve));
  fixture.cleanup();
}
