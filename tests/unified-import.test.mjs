import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {copyFile,mkdir,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {stageUnifiedImport,importResultsRoot} from '../scripts/unified-import.mjs';
import {businessTables,targetTable,verifyLocalHistory} from '../cloud/modules/import-history.mjs';
import {createIdentity} from '../cloud/identity/identity.mjs';
import {runSyncRequest} from '../cloud/sync/service.mjs';
import {syncEntries} from '../cloud/http/sync-entries.mjs';
import {createMemoryReplica} from '../cloud/sync/replica.mjs';
import {fixture,cloudFixture,addFile,runRoot,workspaceId,secondWorkspaceId} from './unified-import-fixtures.mjs';
const stamp='2026-11-08T00:00:00.000Z',digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const resultRoot=path.join(importResultsRoot,`test-${randomUUID()}`);await mkdir(resultRoot,{recursive:true});let assertions=0;
function check(test,message){assert.ok(test,message);assertions++;}
async function populatedLocal(){return fixture(async(db,directory)=>{
 await addFile(db,directory);
 db.prepare("INSERT INTO app_settings VALUES('auth.password','SYNTHETIC_PRIVATE_PASSWORD',?)").run(stamp);
 db.prepare("INSERT INTO projects(id,name,name_key,created_at,updated_at) VALUES('p','Local project','local project',?,?)").run(stamp,stamp);
 db.prepare("INSERT INTO folders(id,project_id,name,name_key,created_at,updated_at) VALUES('f','p','Folder','folder',?,?)").run(stamp,stamp);
 db.prepare("INSERT INTO actions(id,title,status,project_id,created_at,updated_at) VALUES('a','Historical action','active','p',?,?)").run(stamp,stamp);
 db.prepare("INSERT INTO tags(id,name,name_key,created_at,updated_at) VALUES('tag','History','history',?,?)").run(stamp,stamp);
 db.prepare("INSERT INTO action_content_items VALUES('a','content-fixture',?)").run(stamp);
 db.prepare("INSERT INTO content_item_tags VALUES('content-fixture','tag',?)").run(stamp);
 db.prepare("INSERT INTO action_tags VALUES('a','tag',?)").run(stamp);
 function automation(id,status,retry){db.prepare("INSERT INTO automation_runs(id,automation_key,target_id,target_version,target_name_snapshot,operation_id,input_payload_json,status,input_summary,created_at,retry_of_run_id) VALUES(?,'core.file-converter','core.file-converter',1,'Converter',?,'{}',?,'Historical',?,?)").run(id,`operation-${id}`,status,stamp,retry);}
 automation('parent','failed',null);automation('child','running','parent');db.exec("UPDATE automation_runs SET status='completed',output_summary='Completed' WHERE id='child'");
 db.prepare("INSERT INTO automation_run_inputs(run_id,ordinal,content_id,content_title_snapshot,file_version_id) VALUES('child',0,'content-fixture','File','version-fixture')").run();
 db.prepare("INSERT INTO automation_run_outputs VALUES('child',0,'a','Historical action')").run();
 db.prepare("INSERT INTO automation_run_tags VALUES('child','tag',?)").run(stamp);
 db.prepare("INSERT INTO ai_threads(id,title,created_at,updated_at) VALUES('thread','Conversation',?,?)").run(stamp,stamp);
 db.prepare("INSERT INTO ai_messages(id,thread_id,ordinal,role,content,created_at,provider_replay_policy) VALUES('message','thread',1,'assistant','Retained private answer',?,'local_only')").run(stamp);
 db.prepare("INSERT INTO ai_runs(id,thread_id,message_id,request_id,task_id,provider,model,status,created_at,deadline_at) VALUES('airun','thread','message','request','ask-eremite.v1','openai-compatible','synthetic','running',?,?)").run(stamp,stamp);
 const blob=db.prepare('SELECT * FROM file_blobs').get();
 db.prepare("INSERT INTO ai_document_reads VALUES('receipt','thread','message','airun','content-fixture','version-fixture',?,?,?,?)").run(blob.sha256,blob.byte_size,JSON.stringify({receiptId:'receipt',sha256:blob.sha256,byteSize:blob.byte_size,spans:[{path:'body/p[1]'}]}),stamp);
 db.prepare("INSERT INTO ai_message_sources(message_id,source_key,module,entity,entity_id,label,href,file_version_id,document_read_id) VALUES('message','source','inbox','content','content-fixture','File','/viewer/content-fixture','version-fixture','receipt')").run();
 db.prepare("INSERT INTO ai_message_action_drafts VALUES('message','airun','a',1,?)").run(stamp);
 db.prepare("INSERT INTO ai_action_update_proposals(id,thread_id,message_id,run_id,action_id,action_revision,before_title,before_priority,before_status,patch_title,created_at) VALUES('proposal','thread','message','airun','a',1,'Historical action','normal','active','Updated',?)").run(stamp);
 db.prepare("INSERT INTO ai_action_disambiguations(id,thread_id,message_id,run_id,reference_key,patch_title,created_at) VALUES('choice','thread','message','airun','reference','Updated',?)").run(stamp);
 db.prepare("INSERT INTO ai_action_disambiguation_candidates(disambiguation_id,action_id,action_revision,title_snapshot,priority_snapshot,created_at_snapshot) VALUES('choice','a',1,'Historical action','normal',?)").run(stamp);
 db.prepare("INSERT INTO ai_tool_run_proposals(id,thread_id,message_id,ai_run_id,operation_id,tool_id,tool_version,input_json,created_at) VALUES('tool','thread','message','airun','proposal-op','core.file-converter',1,'{}',?)").run(stamp);
 db.prepare("UPDATE ai_tool_run_proposals SET lifecycle='accepted',automation_run_id='child',resolved_at=? WHERE id='tool'").run(stamp);
 db.prepare("INSERT INTO ai_message_activities VALUES('activity','message','airun',1,'content','succeeded',NULL,?)").run(stamp);
 db.exec("UPDATE ai_runs SET status='completed' WHERE id='airun'");
 db.prepare("INSERT INTO file_write_operations(id,idempotency_key,operation_type,state,content_id,asset_id,version_id,staged_path,created_at,updated_at) VALUES('journal','automation:child:output:0','upload','committed','content-fixture','asset-fixture','version-fixture','C:\\synthetic-temp\\old.part',?,?)").run(stamp,stamp);
 db.prepare("INSERT INTO blob_gc_queue(blob_id,not_before,next_attempt_at,created_at) VALUES('blob-fixture',?,?,?)").run(stamp,stamp,stamp);
});}
try{
 const cloud=await cloudFixture(),local=await populatedLocal(),dest=path.join(resultRoot,'combined');
 const beforeCloud=digest(await readFile(path.join(cloud,'cloud.sqlite'))),beforeLocal=digest(await readFile(path.join(local,'app.sqlite')));
 const result=await stageUnifiedImport({cloudSource:cloud,localSource:local,workspaceId,sourceWorkspaceId:workspaceId,destination:dest});
 check(result.imported.length===businessTables.length&&!result.historyExecution&&!result.hostActivated,'typed import covers all domain/history tables without execution or Host activation');
 const source=new DatabaseSync(path.join(local,'app.sqlite'),{readOnly:true}),target=new DatabaseSync(path.join(dest,'cloud.sqlite'));
 try{
  verifyLocalHistory(source,target,{workspaceId,receiptId:result.receiptId});assertions++;
  for(const table of businessTables){const count=source.prepare(`SELECT count(*) n FROM ${table}`).get().n;check(count>0,`${table} populated`);check(target.prepare(`SELECT count(*) n FROM ${targetTable(table)} WHERE workspace_id=?`).get(workspaceId).n>=count,`${table} preserved`);}
  check(target.prepare("SELECT provider_replay_policy FROM ai_messages WHERE workspace_id=? AND id='message'").get(workspaceId).provider_replay_policy==='local_only','Provider privacy preserved');
  assert.throws(()=>target.prepare("UPDATE ai_messages SET provider_replay_policy='allow' WHERE id='message'").run(),/ai_provider_policy_immutable/u);assertions++;
  check(target.prepare("SELECT retry_of_run_id FROM automation_runs WHERE workspace_id=? AND id='child'").get(workspaceId).retry_of_run_id==='parent','Retry lineage preserved');
  check(target.prepare('SELECT count(*) n FROM ai_messages WHERE workspace_id=?').get(secondWorkspaceId).n===0,'Local history does not leak into other Workspace');
  check(!target.prepare("SELECT name FROM sqlite_master WHERE name='app_settings'").get(),'Local credentials not activated in business DB');
  check(target.prepare('PRAGMA foreign_key_check').all().length===0,'scoped FK check clean');

 }finally{source.close();target.close();}
 check(digest(await readFile(path.join(cloud,'cloud.sqlite')))===beforeCloud&&digest(await readFile(path.join(local,'app.sqlite')))===beforeLocal,'sources unchanged byte for byte');
 check((JSON.parse(await readFile(path.join(dest,'.unified-import-complete.json'),'utf8'))).databaseSha256===digest(await readFile(path.join(dest,'cloud.sqlite'))),'completion marker pins final database');
 await assert.rejects(()=>stageUnifiedImport({cloudSource:cloud,localSource:local,workspaceId,sourceWorkspaceId:workspaceId,destination:dest}),/import_destination_exists/u);assertions++;
 const replicaCopy=path.join(resultRoot,'sync-exercise.sqlite');
 await copyFile(path.join(dest,'cloud.sqlite'),replicaCopy,constants.COPYFILE_EXCL);
 const syncDatabase=new DatabaseSync(replicaCopy);
 try {
  const keyring = { activeKeyId: 'synthetic', keys: new Map([['synthetic', Buffer.alloc(32, 27)]]) };
  const identity = createIdentity(syncDatabase, keyring);
  const host = { database: syncDatabase, identity, state: { runtime: { assertWritesAllowed() {} } } };
  const replicaOrigin = 'https://synthetic-import.test';
  async function boundDevice(space) {
    const owner = syncDatabase.prepare('SELECT user_id,id FROM memberships WHERE workspace_id=?').get(space);
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    syncDatabase.prepare(`INSERT INTO identity_sessions(id,user_id,membership_id,token_digest,csrf_salt,key_version,created_at,last_seen,absolute_expires,verified_at)
      VALUES(?,?,?,?,?,'synthetic',?,?,?,?)`).run(randomUUID(), owner.user_id, owner.id, digest(token), randomUUID(), now, now, now + 3600000, now);
    const context = identity.resolveSession(token);
    const deviceId = randomUUID();
    const deviceEntry = syncEntries.find(entry => entry.operation === 'device');
    runSyncRequest(host, context, new Request(replicaOrigin + deviceEntry.path, { method: 'POST' }), deviceEntry, { deviceId });
    const replica = createMemoryReplica({ accountId: owner.user_id, workspaceId: space, serverOrigin: replicaOrigin, deviceId,
      async fetchImpl(url, options) {
        const entry = syncEntries.find(item => item.path === url.pathname && item.method === options.method);
        if (!entry) throw Error('unexpected synthetic sync route');
        try { return Response.json(runSyncRequest(host, context, new Request(url, options), entry, options.body ? JSON.parse(options.body) : {})); }
        catch (error) { return Response.json({ code: error.code }, { status: error.status ?? 500 }); }
      },
    });
    check((await replica.syncOnce()).status === 'synced', 'imported history snapshot synchronized');
    return replica;
  }
  const [first, second, outside] = await Promise.all([boundDevice(workspaceId), boundDevice(workspaceId), boundDevice(secondWorkspaceId)]);
  for (const replica of [first, second]) {
    const message = (await replica.listRows('ai_messages')).find(item => item.key === 'message').row;
    check(message.content === 'Retained private answer' && message.provider_replay_policy === 'local_only', 'full transcript and restrictive policy sync to both devices');
    check((await replica.listRows('ai_tool_run_proposals')).some(item => item.row.automation_run_id === 'child'), 'typed tool relation synchronized');
    check((await replica.listRows('automation_runs')).some(item => item.row.retry_of_run_id === 'parent'), 'retry relationship synchronized');
    check((await replica.listRows('file_versions')).some(item => item.key === 'version-fixture'), 'fixed file version synchronized');
    const projection = JSON.stringify(await replica.listRows());
    check(!projection.includes('import_receipt_id') && !projection.includes('old.part') && !projection.includes('CLOUD_PASSWORD'), 'server history internals and credentials never replicated');
  }
  check((await outside.listRows('ai_messages')).length === 0 && (await outside.listRows('automation_runs')).length === 0, 'independent workspace cannot receive imported history');
  for (const replica of [first, second, outside]) replica.close();
 } finally { syncDatabase.close(); }
 const conflict=await fixture(db=>db.prepare("INSERT INTO content_items(id,kind,title,source_url,created_at,updated_at) VALUES('12345678-1234-1234-1234-123456789001','link','Collision','https://example.invalid',?,?)").run(stamp,stamp));
 const conflictDest=path.join(resultRoot,'conflict');await assert.rejects(()=>stageUnifiedImport({cloudSource:cloud,localSource:conflict,workspaceId,sourceWorkspaceId:workspaceId,destination:conflictDest}),/import_identity_name_or_constraint_conflict/u);assertions++;
 check(!(await readdir(resultRoot)).some(name=>name.startsWith('conflict')),'failed import leaves no published or staging target');
 const oversized=await fixture(db=>{db.prepare("INSERT INTO ai_threads(id,title,created_at,updated_at) VALUES('t','Thread',?,?)").run(stamp,stamp);db.prepare("INSERT INTO ai_messages(id,thread_id,ordinal,role,content,created_at) VALUES('m','t',1,'user',?,?)").run('x'.repeat(1024*1024),stamp);});
 await assert.rejects(()=>stageUnifiedImport({cloudSource:cloud,localSource:oversized,workspaceId,sourceWorkspaceId:workspaceId,destination:path.join(resultRoot,'oversized')}),/import_row_exceeds_transfer_budget/u);assertions++;
 const unsafe=await fixture(db=>db.prepare("INSERT INTO automation_runs(id,automation_key,target_id,target_version,target_name_snapshot,operation_id,input_payload_json,status,input_summary,created_at) VALUES('unsafe','core.pdf-tools','core.pdf-tools',1,'PDF','unsafe-op',?,'completed','History',?)").run(JSON.stringify({absolutePath:'C:\\private\\file'}),stamp));
 await assert.rejects(()=>stageUnifiedImport({cloudSource:cloud,localSource:unsafe,workspaceId,sourceWorkspaceId:workspaceId,destination:path.join(resultRoot,'unsafe')}),/import_metadata_has_execution_authority/u);assertions++;
 const cloudOnly=await stageUnifiedImport({cloudSource:cloud,workspaceId,sourceWorkspaceId:workspaceId,destination:path.join(resultRoot,'cloud-only')});check(cloudOnly.imported.length===0,'Cloud-only additive copy preserves source lineage');
 console.log(`Unified staged import: ${assertions} assertions passed; populated typed histories, bytes, conflicts and rollback; synthetic sources only.`);
}finally{
 for(const [root,target]of[[importResultsRoot,resultRoot],[path.dirname(runRoot),runRoot]]){const rel=path.relative(root,target);assert.ok(rel&&!rel.startsWith('..')&&!path.isAbsolute(rel));await rm(target,{recursive:true,force:true});}
}
