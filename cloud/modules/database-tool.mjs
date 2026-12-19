import {createHash} from 'node:crypto';
import {assertCloudContext} from '../identity/identity.mjs';
import {createCoreServices} from './core.mjs';
import {createCloudFileMetadataReader} from './files.mjs';
import {DomainError,createId,now,validateId,keysetInput,keysetPage} from './common.mjs';

const TOOL='core.content-to-action-drafts',VERSION=1;
export const cloudExecutableTools=Object.freeze([Object.freeze({id:TOOL,version:VERSION})]);
const fail=(code,status=400)=>{throw new DomainError(code,status);};
const fields=(value,names)=>{if(!value||Object.getPrototypeOf(value)!==Object.prototype||Object.keys(value).some(name=>!names.includes(name)))fail('invalid_request');};
function exactTool(input){if(input?.toolId!==TOOL||input?.toolVersion!==VERSION)fail('capability_disabled',403);}
function parseInput(input){
  fields(input,['toolId','toolVersion','idempotencyKey','contentItemIds','projectId','expectedRevision','expectedRevisions']);
  if(typeof input.idempotencyKey!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(input.idempotencyKey))fail('invalid_request');
  if(!Array.isArray(input.contentItemIds)||input.contentItemIds.length<1||input.contentItemIds.length>100)fail('no_inputs');
  const ids=[...new Set(input.contentItemIds.map(validateId))];
  const explicit=Object.hasOwn(input,'projectId');
  if(explicit&&input.projectId!==null)validateId(input.projectId);
  const expectedRevision = input.expectedRevision;
  if (expectedRevision !== undefined && (ids.length !== 1 || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1)) fail('invalid_request');
  const observed=new Map();
  if(input.expectedRevisions!==undefined){
    if(expectedRevision!==undefined||!Array.isArray(input.expectedRevisions)||input.expectedRevisions.length!==ids.length)fail('invalid_request');
    for(const item of input.expectedRevisions){
      fields(item,['id','revision']);
      if(!ids.includes(item.id)||observed.has(item.id)||!Number.isSafeInteger(item.revision)||item.revision<1)fail('invalid_request');
      observed.set(item.id,item.revision);
    }
  }
  return {ids,explicit,projectId:input.projectId??null,idempotencyKey:input.idempotencyKey,expectedRevision,observed};
}
function project(row){return {id:row.id,toolId:row.tool_id,toolVersion:row.tool_version,status:row.status,createdAt:row.created_at,completedAt:row.completed_at,input:JSON.parse(row.input_snapshot_json),output:JSON.parse(row.output_snapshot_json)};}

/** The sole executable Cloud V1 Tool. Run IDs in immutable snapshots are
 * historical labels, never live pointers or filesystem/executor authority. */
export function createCloudDatabaseTool(runtime,context,{assertBinding}={}){
  const database=runtime.database;
  const check=()=>{assertCloudContext(context,database);if(database.prepare('PRAGMA foreign_keys').get().foreign_keys!==1)fail('cloud_foreign_keys_unavailable',503);};
  function owned(id){check();validateId(id);const row=database.prepare('SELECT * FROM database_tool_runs WHERE workspace_id=? AND id=?').get(context.workspaceId,id);if(!row)fail('not_found',404);return row;}
  return Object.freeze({
    execute(input){
      // Check before context/service allocation or even input parsing. A metadata
      // registry or imported record cannot select another executable capability.
      exactTool(input);const parsed=parseInput(input);check();runtime.assertWritesAllowed();
      const digest=createHash('sha256').update(JSON.stringify({toolId:TOOL,version:VERSION,ids:parsed.ids,project:parsed.explicit?[parsed.projectId]:[],revision:parsed.expectedRevision,...(parsed.observed.size?{revisions:parsed.ids.map(id=>parsed.observed.get(id))}:{})})).digest('hex');
      return runtime.withWriterLease(()=>{
        check();runtime.assertWritesAllowed();const core=createCoreServices(database,context);
        return core.transaction(unit=>{
          assertBinding?.();
          const prior=database.prepare('SELECT * FROM database_tool_runs WHERE workspace_id=? AND idempotency_key=?').get(context.workspaceId,parsed.idempotencyKey);
          if(prior){if(prior.request_digest!==digest)fail('idempotency_conflict',409);const run=project(prior);return {run,...run.output,replayed:true};}
          const metadata=createCloudFileMetadataReader(database,context);
          const items=parsed.ids.map(id=>{
            const item=core.inbox.requireLive({id});if(item.status==='archived')fail('input_unavailable',409);
            const observed=parsed.observed.get(id)??parsed.expectedRevision;
            if(observed!==undefined && item.revision!==observed)fail('revision_conflict',409);
            return {id:item.id,title:item.title,kind:item.kind,projectId:item.project_id,file:item.kind==='file'?metadata.metadata({contentId:id}):null};
          });
          const projects=new Set(items.map(item=>item.projectId));if(projects.size!==1)fail('mixed_projects',409);
          const inferred=items[0].projectId,selected=parsed.explicit?parsed.projectId:inferred;
          if(items.some(item=>item.projectId!==selected))fail('project_mismatch',409);
          core.projects.assertAcceptsMembers({id:selected});
          const output={created:[],skipped:[]};
          for(const item of items){
            if(core.actions.hasForContent({contentItemId:item.id})){output.skipped.push({contentItemId:item.id,title:item.title});continue;}
            const action=core.actions.create(unit,{title:item.title,priority:'normal',projectId:selected,contentItemIds:[item.id],draft:true});
            output.created.push({actionId:action.id,contentItemId:item.id,title:action.title});
          }
          const id=createId(),timestamp=now();
          database.prepare("INSERT INTO database_tool_runs(workspace_id,id,tool_id,tool_version,idempotency_key,request_digest,status,input_snapshot_json,output_snapshot_json,created_at,completed_at) VALUES(?,?,?,?,?,?,'completed',?,?,?,?)").run(context.workspaceId,id,TOOL,VERSION,parsed.idempotencyKey,digest,JSON.stringify({projectId:selected,items}),JSON.stringify(output),timestamp,timestamp);
          return {run:project(owned(id)),...output,replayed:false};
        });
      });
    },
    get(input){fields(input,['id']);return project(owned(input.id));},
    list(input={}){fields(input,['limit','cursor']);check();const page=keysetInput(input,[context.workspaceId,'database-tool-runs',TOOL]);
      if(page.cursor&&page.cursor.some(value=>typeof value!=='string'))fail('invalid_pagination');
      const total=database.prepare('SELECT COUNT(*) AS n FROM database_tool_runs WHERE workspace_id=?').get(context.workspaceId).n;
      const rows=database.prepare('SELECT * FROM database_tool_runs WHERE workspace_id=?'+(page.cursor?' AND (created_at<? OR (created_at=? AND id<?))':'')+' ORDER BY created_at DESC,id DESC LIMIT ?').all(context.workspaceId,...(page.cursor?[page.cursor[0],page.cursor[0],page.cursor[1]]:[]),page.limit+1);
      return keysetPage(rows,total,page,row=>[row.created_at,row.id],row=>({id:row.id,toolId:row.tool_id,toolVersion:row.tool_version,status:row.status,createdAt:row.created_at,completedAt:row.completed_at}));
    },
  });
}
