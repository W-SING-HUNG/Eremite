import { randomUUID } from 'node:crypto';
import { DomainError } from '../modules/common.mjs';
import { actionReferenceKey } from '../../src/modules/actions/rules.mjs';
import { proposeActionUpdateInputSchema,resolveObservedActionUpdate } from './shared/update-policy.mjs';
import { AIToolExecutionError } from './shared/tools.mjs';

const fail=(code,status=409)=>{throw new DomainError(code,status);};
const stamp=()=>new Date().toISOString();
const patchValues=(title,input)=>[title??null,input.priority??null,input.dueDate!==undefined?1:0,input.dueDate??null,input.transition??null];
const patchFrom=row=>({
  ...(row.patch_title!==null?{title:row.patch_title}:{}),
  ...(row.patch_priority!==null?{priority:row.patch_priority}:{}),
  ...(row.patch_due_date_set?{dueDate:row.patch_due_date}:{}),
  ...(row.transition!==null?{transition:row.transition}:{}),
});

export function createWorkspaceActionUpdates(db,principal,chat,{actions,projects},guard) {
  const workspace=principal.workspaceId;
  const getAction=id=>{
    try{return actions.get({id});}
    catch(error){if(error.status!==404)throw error;return null;}
  };
  const projectFor=id=>{
    const row=projects.get({id});
    return row&&!row.trashed_at?row:null;
  };
  const actionMatches=title=>actions.listActiveActionReferenceMatches(title).filter(row=>!row.project_id||projectFor(row.project_id));
  const proposeForMessage=id=>db.prepare('SELECT * FROM ai_action_update_proposals WHERE workspace_id=? AND message_id=? ORDER BY created_at,id').all(workspace,id);
  const candidatesFor=id=>db.prepare('SELECT * FROM ai_action_disambiguation_candidates WHERE workspace_id=? AND disambiguation_id=? ORDER BY created_at_snapshot,action_id').all(workspace,id);
  function artifact(row){
    let lifecycle=row.lifecycle;
    if(lifecycle==='pending'){
      const current=getAction(row.action_id);
      if(!current||current.trashed_at)lifecycle='unavailable';
      else if(current.revision!==row.action_revision||current.status!=='active')lifecycle='stale';
    }
    return {id:row.id,actionId:row.action_id,actionRevision:row.action_revision,createdAt:row.created_at,appliedRevision:row.applied_revision,
      before:{title:row.before_title,priority:row.before_priority,dueDate:row.before_due_date,status:row.before_status},
      patch:patchFrom(row),lifecycle};
  }
  function disambiguation(row){
    return {id:row.id,lifecycle:row.lifecycle,selectedActionId:row.selected_action_id,patch:patchFrom(row),
      candidates:candidatesFor(row.id).map(item=>({actionId:item.action_id,revision:item.action_revision,
        title:item.title_snapshot,projectName:item.project_name_snapshot,dueDate:item.due_date_snapshot,
        priority:item.priority_snapshot,createdAt:item.created_at_snapshot}))};
  }
  function insertProposal(identity,action,patch){
    const id=randomUUID();
    db.prepare(`INSERT INTO ai_action_update_proposals(workspace_id,id,thread_id,message_id,run_id,action_id,
      action_revision,before_title,before_priority,before_due_date,before_status,patch_title,patch_priority,
      patch_due_date_set,patch_due_date,transition,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,'active',?,?,?,?,?,?)`)
      .run(workspace,id,identity.threadId,identity.messageId,identity.runId,action.id,action.revision,
        action.title,action.priority,action.due_date,...patch,stamp());
    return db.prepare('SELECT * FROM ai_action_update_proposals WHERE workspace_id=? AND id=?').get(workspace,id);
  }
  function insertAmbiguity(identity,reference,candidates,patch){
    const id=randomUUID();
    db.prepare(`INSERT INTO ai_action_disambiguations(workspace_id,id,thread_id,message_id,run_id,reference_key,
      patch_title,patch_priority,patch_due_date_set,patch_due_date,transition,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(workspace,id,identity.threadId,identity.messageId,identity.runId,reference,...patch,stamp());
    const insert = db.prepare(`INSERT INTO ai_action_disambiguation_candidates(workspace_id,disambiguation_id,action_id,
      action_revision,title_snapshot,project_id,project_name_snapshot,due_date_snapshot,priority_snapshot,created_at_snapshot)
      VALUES(?,?,?,?,?,?,?,?,?,?)`);
    for(const candidate of candidates)
      insert.run(workspace,id,candidate.id,candidate.revision,candidate.title,candidate.project_id,
        candidate.project_id?projectFor(candidate.project_id)?.name??null:null,candidate.due_date,candidate.priority,candidate.created_at);
    return id;
  }
  const tool={
    access:'update-proposal',
    definition:{ name:'propose_action_update',description:'Record a pending update for an observed Action. Existing records change only after user confirmation.',inputSchema:proposeActionUpdateInputSchema,strict:true },
    async execute(input,context){
      context.abortSignal?.throwIfAborted();
      guard();
      try {
        return chat.write(()=>{
          context.abortSignal?.throwIfAborted();
          const { identity }=context;
          const run=chat.getRun(identity.threadId,identity.runId);
          if(run.status!=='running'||run.assistantId!==identity.messageId)fail('ai_action_update_not_allowed',403);
          if(proposeForMessage(identity.messageId).length||
            db.prepare('SELECT 1 FROM ai_action_disambiguations WHERE workspace_id=? AND run_id=?').get(workspace,identity.runId))
            fail('ai_action_update_not_allowed',403);
          const {action,title,candidates,parsed}=resolveObservedActionUpdate(input,context,{
            getAction,getProjectForAI:projectFor,listActiveActionReferenceMatches:actionMatches,
          });
          const patch=patchValues(title,parsed);
          const data=candidates.length===1 ? artifact(insertProposal(identity,action,patch))
            : {kind:'needs_disambiguation',disambiguationId:insertAmbiguity(identity,actionReferenceKey(action.title),candidates,patch)};
          return {data,sources:[]};
        });
      } catch(error) {
        if(context.abortSignal?.aborted)throw error;
        throw new AIToolExecutionError(error.name==='ZodError'?'ai_tool_invalid_arguments':'ai_tool_host_rejected');
      }
    },
  };
  function enrich(message){
    guard();
    return { ...message, actionUpdates:proposeForMessage(message.id).map(artifact),
      actionDisambiguations:db.prepare('SELECT * FROM ai_action_disambiguations WHERE workspace_id=? AND message_id=?').all(workspace,message.id).map(disambiguation) };
  }
  function requireMessage(threadId,messageId,runId){
    const run=chat.getRun(threadId,runId);
    if(run.assistantId!==messageId)fail('ai_action_update_not_found',404);
  }
  function resolve(input,reject){
    const result=chat.write(unit=>{
      const row=db.prepare('SELECT * FROM ai_action_update_proposals WHERE workspace_id=? AND thread_id=? AND message_id=? AND id=?')
        .get(workspace,input.threadId,input.messageId,input.proposalId);
      if(!row)fail('ai_action_update_not_found',404);
      requireMessage(input.threadId,input.messageId,row.run_id);
      const next=reject?'rejected':'applied';
      const receipt=revision=>({proposalId:row.id,actionId:row.action_id,revision,lifecycle:next});
      if(row.lifecycle===next)return receipt(row.applied_revision);
      if(row.lifecycle!=='pending')fail('ai_action_update_not_pending');
      let revision=null;
      if(!reject){
        const existing=getAction(row.action_id);
        if(!existing||existing.trashed_at||existing.status!=='active'||existing.revision!==row.action_revision){
          db.prepare("UPDATE ai_action_update_proposals SET lifecycle='stale',resolved_at=? WHERE workspace_id=? AND id=? AND lifecycle='pending'")
            .run(stamp(),workspace,row.id);
          return null;
        }
        revision=actions.applyControlledUpdate(unit,{id:row.action_id,expectedRevision:row.action_revision,...patchFrom(row)}).revision;
      }
      const updated=db.prepare("UPDATE ai_action_update_proposals SET lifecycle=?,resolved_at=?,applied_revision=? WHERE workspace_id=? AND id=? AND lifecycle='pending'")
        .run(next,stamp(),revision,workspace,row.id);
      if(!Number(updated.changes))fail('ai_action_update_not_pending');
      return receipt(revision);
    });
    if(!result)fail('ai_action_update_stale');
    return result;
  }
  function choose(input){
    const result=chat.write(()=>{
      const row=db.prepare('SELECT * FROM ai_action_disambiguations WHERE workspace_id=? AND thread_id=? AND message_id=? AND id=?')
        .get(workspace,input.threadId,input.messageId,input.disambiguationId);
      if(!row)fail('ai_action_update_not_found',404);
      requireMessage(input.threadId,input.messageId,row.run_id);
      if(row.lifecycle==='resolved'&&row.selected_action_id===input.actionId){
        const previous=proposeForMessage(input.messageId).find(item=>item.action_id===input.actionId&&item.action_revision===input.expectedRevision);
        if(previous)return artifact(previous);
      }
      if(row.lifecycle!=='pending')fail('ai_action_update_not_pending');
      const candidate=candidatesFor(row.id).find(item=>item.action_id===input.actionId);
      if(!candidate)fail('ai_action_update_not_found',404);
      const action=getAction(input.actionId);
      if(!action||action.trashed_at||action.status!=='active'||action.revision!==input.expectedRevision||
          candidate.action_revision!==input.expectedRevision||actionReferenceKey(action.title)!==row.reference_key){
        db.prepare("UPDATE ai_action_disambiguations SET lifecycle='stale',resolved_at=? WHERE workspace_id=? AND id=? AND lifecycle='pending'")
          .run(stamp(),workspace,row.id);
        return null;
      }
      const patch=patchFrom(row);
      if (patch.title===undefined||patch.title===action.title) if (patch.priority===undefined||patch.priority===action.priority)
        if ((patch.dueDate===undefined||patch.dueDate===action.due_date) && !patch.transition) fail('ai_action_update_not_allowed',403);
      const proposed=insertProposal({threadId:row.thread_id,messageId:row.message_id,runId:row.run_id},action,patchValues(patch.title,patch));
      const changed=db.prepare("UPDATE ai_action_disambiguations SET lifecycle='resolved',selected_action_id=?,resolved_at=? WHERE workspace_id=? AND id=? AND lifecycle='pending'")
        .run(action.id,stamp(),workspace,row.id);
      if(!Number(changed.changes))fail('ai_action_update_not_pending');
      return artifact(proposed);
    });
    if(!result)fail('ai_action_update_stale');
    return result;
  }
  return Object.freeze({tool,enrich,resolve,choose});
}
