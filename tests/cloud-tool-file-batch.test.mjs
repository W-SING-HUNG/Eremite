import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { fileFixture } from './cloud-files-fixture.mjs';
import { createCloudFiles } from '../cloud/modules/files.mjs';
import { assertUnitOfWork } from '../cloud/runtime/workspace.mjs';

const fixture=await fileFixture();
try{
  const context=fixture.sessions[0].context;
  const workspace=context.workspaceId, db=fixture.db;
  let fault, binding=true, reads=0, completions=0;
  const runtime={...fixture.runtime,fileFault:(phase,event)=>fault?.(phase,event)};
  const files=createCloudFiles(runtime,context,{identity:fixture.identity,assertWriteBinding(){
    if(!binding)throw Object.assign(new Error('identity_required'),{code:'identity_required',status:401});
  }});
  const makeRun=()=>{
    const id=randomUUID();
    db.prepare("INSERT INTO automation_runs(workspace_id,id,automation_key,status,input_summary,created_at) VALUES(?,?,?,'running',?,?)")
      .run(workspace,id,'fixture.native','Synthetic batch',new Date().toISOString());
    return id;
  };
  const member=(fileName,text,hashOverride)=>{
    const bytes=Buffer.from(text);
    return {fileName,byteSize:bytes.length,expectedSha256:hashOverride??createHash('sha256').update(bytes).digest('hex'),
      body:(async function*(){reads++;yield bytes;})()};
  };
  const items=()=>[member('part-1.txt','one'),member('part-2.txt','two')];
  const duplicateItems=()=>[member('part-1.txt','one'),member('part-2.txt','one')];
  const state=id=>db.prepare('SELECT status,output_payload_json FROM automation_runs WHERE workspace_id=? AND id=?').get(workspace,id);
  const visible=()=>db.prepare('SELECT count(*) n FROM content_items WHERE workspace_id=?').get(workspace).n;
  const ledgerSize=()=>db.prepare('SELECT count(*) n FROM workspace_sync_changes WHERE workspace_id=?').get(workspace).n;
  const submit=(id,outputs,extra={})=>files.publishToolOutputBatch({runId:id,outputs},{...extra,completeRun(unit,results){
    assertUnitOfWork(unit,db,context);completions++;
    const changed=db.prepare("UPDATE automation_runs SET status='completed',revision=revision+1,output_payload_json=? WHERE workspace_id=? AND id=? AND status='running'")
      .run(JSON.stringify({outputs:results.map(row=>row.contentId)}),workspace,id);
    assert.equal(changed.changes,1);
    if(extra.rejectCompletion)throw Object.assign(new Error('file_tool_completion_rejected'),{code:'file_tool_completion_rejected'});
  }});
  let id=makeRun();
  binding=false;
  await assert.rejects(submit(id,items()),{code:'identity_required'});
  assert.equal(reads,0);
  binding=true;
  await assert.rejects(files.upload({idempotencyKey:'tool-output:'+id+':0',fileName:'public.txt',byteSize:0}),{code:'file_idempotency_invalid'});
  await assert.rejects(submit(id,[items()[0],member('part-2.txt','two','0'.repeat(64))]),{code:'file_sha_mismatch'});
  assert.equal(visible(),0);
  assert.equal(state(id).status,'running');
  assert.equal(completions,0);

  id=makeRun();
  const baseline=ledgerSize();
  let second=0;
  fault=phase=>{if(phase==='before_database_commit'&&++second===2)throw Object.assign(new Error('file_injected_abort'),{code:'file_injected_abort'});};
  await assert.rejects(submit(id,items()),{code:'file_injected_abort'});
  assert.equal(second,2);
  assert.equal(visible(),0);
  assert.equal(ledgerSize(),baseline);
  assert.equal(state(id).status,'running');
  assert.equal(completions,0);
  assert.deepEqual(db.prepare("SELECT DISTINCT state FROM file_operations WHERE workspace_id=? AND idempotency_key LIKE ?").all(workspace,'tool-output:'+id+':%').map(row=>row.state),['failed']);

  id=makeRun();
  fault=null;
  await assert.rejects(submit(id,items(),{rejectCompletion:true}),{code:'file_tool_completion_rejected'});
  assert.equal(visible(),0);
  assert.equal(state(id).status,'running');
  const callsBeforeSuccess=completions;
  id=makeRun();
  fault=phase=>{if(phase==='before_response')throw Object.assign(new Error('file_response_lost'),{code:'file_response_lost'});};
  await assert.rejects(submit(id,duplicateItems()),{code:'file_response_lost'});
  assert.equal(visible(),2);
  assert.equal(state(id).status,'completed');
  const callsAfterSuccess=completions;
  assert.equal(callsAfterSuccess,callsBeforeSuccess+1);
  fault=null;
  const readsBeforeReplay=reads;
  const replay=await submit(id,duplicateItems());
  assert.equal(replay.replayed,true);
  assert.equal(replay.outputs.length,2);
  assert.equal(reads,readsBeforeReplay);
  assert.equal(completions,callsAfterSuccess);
  assert.equal(db.prepare('SELECT count(*) n FROM file_blobs WHERE workspace_id=?').get(workspace).n,1);
  assert.deepEqual(JSON.parse(state(id).output_payload_json).outputs,replay.outputs.map(row=>row.contentId));
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  await assert.rejects(submit(id,[duplicateItems()[0]]),{code:'file_idempotency_conflict'});
  assert.equal(visible(),2);
  console.log(JSON.stringify({test:'cloud-tool-file-batch',realSQLite:true,realFilesystem:true,failedMemberInvisible:true,failedCompletionInvisible:true,
    rollbackSyncLedger:true,responseLossReplayed:true,runAndOutputsAtomic:true,duplicateBlobDeduplicated:true,syntheticOnly:true}));
} finally{fixture.cleanup();}
