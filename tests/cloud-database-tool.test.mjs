import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import childProcess from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import dns from 'node:dns';
import {syncBuiltinESMExports} from 'node:module';
import {fileFixture} from './cloud-files-fixture.mjs';
import {createCloudDatabaseTool,cloudExecutableTools} from '../cloud/modules/database-tool.mjs';
let checks=0;const equal=(a,b,label)=>{assert.deepEqual(a,b,label);checks++;};
const throws=(work,code)=>{assert.throws(work,error=>error.code===code);checks++;};
const body=value=>(async function*(){yield Buffer.from(value);})();
const fixture=await fileFixture();
try{
 const {db,runtime}=fixture,[a,b]=fixture.sessions;
 const tool=createCloudDatabaseTool(runtime,a.context),foreign=createCloudDatabaseTool(runtime,b.context);
 const invoke=(ids,extra={})=>tool.execute({toolId:'core.content-to-action-drafts',toolVersion:1,idempotencyKey:randomUUID(),contentItemIds:ids,...extra});
 const project=a.core.transaction(unit=>a.core.projects.create(unit,{name:'Metadata tool'}));
 const other=a.core.transaction(unit=>a.core.projects.create(unit,{name:'Other project'}));
 const link=(title,projectId=project.id)=>a.core.transaction(unit=>a.core.inbox.create(unit,{title,url:'https://example.test/'+randomUUID(),projectId}));
 const first=link('Draft one'),second=link('Draft two'),mixed=link('Other project',other.id);
 const secret=b.core.transaction(unit=>b.core.inbox.create(unit,{title:'Private source B',url:'https://private.example.test/'}));
 equal(cloudExecutableTools,[{id:'core.content-to-action-drafts',version:1}]);
 const disabled=['core.file-converter','core.pdf-tools','ai.chat','core.content-to-action-drafts/retry'];
 for(const id of disabled)throws(()=>tool.execute({toolId:id,get contentItemIds(){throw Error('must not parse disabled input');}}),'capability_disabled');
 throws(()=>tool.execute({toolId:'core.content-to-action-drafts',toolVersion:2}),'capability_disabled');
 equal(tool.list().total,0);equal(a.core.actions.list().total,0);
 throws(()=>invoke([secret.id]),'not_found');throws(()=>invoke([first.id,mixed.id]),'mixed_projects');throws(()=>invoke([first.id],{projectId:other.id}),'project_mismatch');
 equal(tool.list().total,0);equal(a.core.actions.list().total,0);
 const archived=link('Archived');const processed=a.core.transaction(unit=>a.core.inbox.process(unit,{id:archived.id,expectedRevision:archived.revision}));a.core.transaction(unit=>a.core.inbox.update(unit,{id:archived.id,expectedRevision:processed.revision,title:archived.title,status:'archived'}));throws(()=>invoke([archived.id]),'input_unavailable');
 const hidden=link('Trashed');a.core.transaction(unit=>a.core.inbox.trash(unit,{id:hidden.id,expectedRevision:hidden.revision}));throws(()=>invoke([hidden.id]),'not_found');
 // Fail after Draft/links were written: the actual SQLite transaction must undo
 // every module write and the Run, rather than persisting a partial result.
 db.exec("CREATE TEMP TRIGGER fail_database_tool_run BEFORE INSERT ON database_tool_runs BEGIN SELECT RAISE(ABORT,'synthetic_tool_run_failure'); END");
 assert.throws(()=>invoke([first.id,second.id]),/synthetic_tool_run_failure/);checks++;
 equal(a.core.actions.list().total,0);equal(db.prepare('SELECT COUNT(*) AS n FROM action_content_items').get().n,0);equal(tool.list().total,0);
 db.exec('DROP TRIGGER fail_database_tool_run');
 const key=randomUUID(),result=invoke([first.id,second.id,first.id],{idempotencyKey:key});
 equal(result.created.length,2);equal(result.skipped,[]);equal(result.run.status,'completed');equal(result.run.toolVersion,1);equal(result.run.input.items.length,2);
 for(const created of result.created){const action=a.core.actions.get({id:created.actionId});equal(action.status,'draft');equal(action.project_id,project.id);equal(action.contentItemIds,[created.contentItemId]);}
 const again=invoke([first.id,second.id,first.id],{idempotencyKey:key});equal(again.run.id,result.run.id);equal(again.replayed,true);equal(a.core.actions.list().total,2);
 throws(()=>invoke([second.id],{idempotencyKey:key}),'idempotency_conflict');
 equal(invoke([first.id,second.id]).skipped.length,2);equal(a.core.actions.list().total,2);
 throws(()=>foreign.get({id:result.run.id}),'not_found');equal(foreign.list().total,0);
 const page=tool.list({limit:1});equal(page.total,2);assert.ok(page.nextCursor);checks++;throws(()=>foreign.list({limit:1,cursor:page.nextCursor}),'invalid_pagination');
 const action=a.core.actions.get({id:result.created[0].actionId});throws(()=>a.core.transaction(unit=>a.core.actions.status(unit,{id:action.id,expectedRevision:action.revision,status:'active'})),'draft_confirmation_required');
 equal(a.core.transaction(unit=>a.core.actions.confirm(unit,{id:action.id,expectedRevision:action.revision})).status,'active');
 // Descriptor inputs contain names/digests only. Instrument builtin file,
 // process and network APIs while executing the real transaction: no body,
 // directory allocation, credential/probe/process or external IO is allowed.
 const file=await a.files.upload({idempotencyKey:randomUUID(),fileName:'metadata.txt',title:'Metadata source',projectId:project.id,byteSize:17},body('unread file body!'));
 const replacements=[];let effects=0;
 const block=(object,name)=>{if(typeof object[name]!=='function')return;const original=object[name];replacements.push(()=>{object[name]=original;});object[name]=()=>{effects++;throw Error('unexpected Tool external effect: '+name);};};
 for(const name of ['readFile','readFileSync','open','openSync','stat','statSync','lstat','lstatSync','readdir','readdirSync','mkdir','mkdirSync','writeFile','writeFileSync','access','accessSync'])block(fs,name);
 for(const name of ['readFile','open','stat','lstat','readdir','mkdir','writeFile','access'])block(fsPromises,name);
 for(const name of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork'])block(childProcess,name);
 for(const object of [http,https])for(const name of ['request','get'])block(object,name);
 for(const name of ['connect','createConnection'])block(net,name);
 for(const name of ['lookup','resolve','resolve4','resolve6'])block(dns,name);
 block(globalThis,'fetch');syncBuiltinESMExports();let fileRun;
 try{fileRun=invoke([file.contentId]);}finally{for(const restore of replacements.reverse())restore();syncBuiltinESMExports();}
 equal(effects,0);equal(fileRun.run.input.items[0].file.sha256,file.sha256);equal(fileRun.run.input.items[0].file.versionId,file.versionId);equal(Object.hasOwn(fileRun.run.input.items[0].file,'text'),false);
 // A permanent delete removes live Action links via the existing owner FKs;
 // history remains an inert immutable snapshot and cannot authorize a read.
 const row=a.core.inbox.get({id:file.contentId});const trashed=a.core.transaction(unit=>a.core.inbox.trash(unit,{id:row.id,expectedRevision:row.revision}));
 equal(a.files.permanentDelete({contentId:row.id,expectedRevision:trashed.revision}).deleted,true);equal(tool.get({id:fileRun.run.id}).input.items[0].file.versionId,file.versionId);equal(a.core.actions.get({id:fileRun.created[0].actionId}).contentItemIds,[]);
 assert.throws(()=>db.prepare('UPDATE database_tool_runs SET output_snapshot_json=? WHERE workspace_id=? AND id=?').run('{}',a.context.workspaceId,result.run.id),/database_tool_run_immutable/);checks++;
 assert.throws(()=>db.prepare('INSERT INTO database_tool_runs SELECT ?,id,tool_id,tool_version,?,request_digest,status,input_snapshot_json,output_snapshot_json,created_at,completed_at FROM database_tool_runs WHERE workspace_id=? AND id=?').run(randomUUID(),randomUUID(),a.context.workspaceId,result.run.id),/FOREIGN KEY constraint failed/);checks++;
 db.prepare('UPDATE cloud_runtime_control SET maintenance=1 WHERE singleton=1').run();throws(()=>invoke([first.id]),'cloud_maintenance_active');db.prepare('UPDATE cloud_runtime_control SET maintenance=0 WHERE singleton=1').run();
 equal(db.prepare('PRAGMA foreign_key_check').all(),[]);equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
 console.log(JSON.stringify({event:'cloud_database_tool_pass',checks,realSQLite:process.versions.sqlite,accounts:2,workspaces:2,atomicFault:'SQLite trigger after Draft/link writes',bodyFilesystemProcessNetworkEffects:effects,registry:cloudExecutableTools}));
}finally{fixture.cleanup();}
