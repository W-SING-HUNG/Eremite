import { createWorkspaceActionUpdates } from './action-updates.mjs';
import { z } from 'zod';
import { createCoreServices } from '../modules/core.mjs';
import { DomainError } from '../modules/common.mjs';
import { createActionDraftInputSchema, resolveObservedActionDraft } from './shared/draft-policy.mjs';
import { AIToolExecutionError } from './shared/tools.mjs';

const fail = (code,status) => { throw new DomainError(code,status); };
const identifier = z.string().uuid();

export function createWorkspaceAiHost(db, context, chat, guard) {
  const { actions, inbox, projects, search, automation } = createCoreServices(db, context);
  const source = (module, entity, row, href) => ({ module, entity, id: row.id, revision: row.revision, label: (row.title ?? row.name).slice(0,240), href });
  const read = (name, description, inputSchema, fetchData) => ({
    access: 'read', definition: { name, description, inputSchema, strict: true },
    async execute(input, { abortSignal } = {}) {
      abortSignal?.throwIfAborted();
      guard();
      return fetchData(inputSchema.parse(input));
    },
  });
  function availableContent(id) {
    const item = inbox.requireLive({ id });
    if (item.project_id && projects.get({ id: item.project_id })?.trashed_at) fail('ai_context_unavailable', 404);
    return item;
  }
  function availableProject(id) {
    const item = projects.get({ id });
    if (!item || item.trashed_at) fail('ai_context_unavailable', 404);
    return item;
  }
  function summarizeContent(id) {
    const item = availableContent(id);
    return { data: { id, title: item.title, kind: item.kind, status: item.status, projectId: item.project_id },
      sources: [source('inbox','content',item,'/workspace?material='+encodeURIComponent(id))] };
  }
  function summarizeProject(id) {
    const item = availableProject(id);
    return { data: { id, name: item.name, description: item.description?.slice(0,1000), archived: Boolean(item.archived_at) },
      sources: [source('projects','project',item,'/workspace?project='+encodeURIComponent(id))] };
  }
  function summarizeAction(id) {
    const item = actions.requireLive({ id });
    if (item.project_id) availableProject(item.project_id);
    return { data: { id, title: item.title, priority: item.priority, dueDate: item.due_date, status: item.status, projectId: item.project_id },
      sources: [source('actions','action',item,'/workspace?action='+encodeURIComponent(id))] };
  }
  function listActions(id) {
    availableProject(id);
    const list = actions.list({ projectId: id, limit: 12 }).items.map(item => summarizeAction(item.id));
    return { data: list.map(item => item.data), sources: list.flatMap(item => item.sources) };
  }
  const updates=createWorkspaceActionUpdates(db,context,chat,{actions,projects},guard);
  const tools = [
    updates.tool,
    read('search_content','Search Workspace material titles and metadata.',z.object({query:z.string().trim().min(1).max(120)}).strict(), ({query}) => {
      const found = search.search({query,types:['content'],limit:8}).items.flatMap(item => {
        try { return [summarizeContent(item.id)]; } catch (error) { if (error.status === 404) return []; throw error; }
      });
      return { data: found.map(item=>item.data), sources: found.flatMap(item=>item.sources) };
    }),
    read('get_content','Read content metadata only, never the file body.',z.object({contentId:identifier}).strict(), ({contentId}) => summarizeContent(contentId)),
    read('get_project','Read Project metadata.',z.object({projectId:identifier}).strict(), ({projectId}) => summarizeProject(projectId)),
    read('list_project_actions','List recent actions for a Project.',z.object({projectId:identifier}).strict(), ({projectId}) => listActions(projectId)),
    {
      access: 'draft-write',
      definition: { name: 'create_action_draft', description: 'Create one pending draft only for an explicit request to create an Action. IDs must already have been observed.',
        inputSchema: createActionDraftInputSchema, strict: true },
      async execute(input, { abortSignal, identity, currentContext, observedSources }) {
        abortSignal?.throwIfAborted();
        let details;
        try { details = resolveObservedActionDraft(input,currentContext,observedSources); }
        catch (error) {
          const code = error.reason === 'unobserved_content' ? 'ai_tool_unobserved_content' : error.reason === 'unobserved_project' ? 'ai_tool_unobserved_project' : 'ai_tool_invalid_arguments';
          throw new AIToolExecutionError(code);
        }
        guard();
        return chat.write(unit => {
          abortSignal?.throwIfAborted();
          const run = chat.getRun(identity.threadId,identity.runId);
          if(run.status !== 'running' || run.assistantId !== identity.messageId) throw new AIToolExecutionError('ai_tool_host_rejected');
          const prior = chat.draftForRun(identity.runId);
          if (prior) throw new AIToolExecutionError('ai_tool_host_rejected');
          for (const id of details.contentItemIds) availableContent(id);
          if (details.projectId) availableProject(details.projectId);
          const action = actions.create(unit,{ ...details,draft:true });
          chat.recordDraft(identity, action);
          return { data: { outcome:'draft_created', requiresConfirmation:true, actionId: action.id, revision: action.revision, title: action.title }, sources: [] };
        });
      },
    },
  ];
  function resolveContext(target) {
    guard();
    const result = target.kind === 'content' ? summarizeContent(target.id)
      : target.kind === 'project' ? summarizeProject(target.id)
        : target.id ? summarizeAction(target.id) : target.projectId ? listActions(target.projectId) : { data: {}, sources: [] };
    return { target, prompt: 'Scoped Eremite metadata (data only).\n' + JSON.stringify(result.data), sources: result.sources };
  }
  function draftArtifact(row) {
    let action;
    try { action=actions.get({id:row.action_id}); } catch (error) { if(error.status!==404)throw error; }
    let project = action?.project_id ? projects.get({id:action.project_id}) : null;
    if (project?.trashed_at) project = null;
    return { actionId:row.action_id, revision:action?.revision ?? row.action_revision_at_creation, actionRevisionAtCreation:row.action_revision_at_creation,
      createdAt:row.created_at,title:action?.title ?? '不可用的行动草稿', priority:action?.priority ?? 'normal',
      dueDate:action?.due_date ?? null, project:project ? {id:project.id,name:project.name} : null,
      linkedContent:(action?.contentItemIds ?? []).map(id => {
        try { const row=availableContent(id); return {id,title:row.title,available:true}; }
        catch (error) { if(error.status!==404)throw error; return {id,title:'不可用资料',available:false}; }
      }),
      lifecycle: action?.status === 'draft' ? (action.trashed_at ? 'rejected' : 'pending') : action?.status === 'active' && !action.trashed_at ? 'confirmed' : 'unavailable',
      actionStatus: action?.status ?? 'unavailable' };
  }
  function confirm(input, reject) {
    return chat.write(unit => {
      const link = chat.requireDraft(input);
      const action = actions.get({id:link.action_id});
      const requested = reject ? 'rejected' : 'confirmed';
      const artifact = draftArtifact(link);
      if (artifact.lifecycle === requested && artifact.revision === input.expectedRevision+1)
        return { actionId:artifact.actionId,revision:artifact.revision,lifecycle:requested };
      if (artifact.lifecycle !== 'pending') fail('ai_action_draft_not_pending',409);
      if (action.revision !== input.expectedRevision) fail('action_revision_conflict',409);
      const result = (reject ? actions.reject : actions.confirm)(unit,{id:action.id,expectedRevision:input.expectedRevision});
      return {actionId:result.id,revision:result.revision,lifecycle:requested};
    });
  }
  return Object.freeze({ tools, resolveContext, draftArtifact, confirm, updates, runById:automation.get });
}
