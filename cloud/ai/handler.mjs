import { toToolProposalArtifact } from './shared/tool-proposal-artifact.mjs';
import { z } from 'zod';
import { fetch as networkFetch } from 'undici';
import { assertCloudContext } from '../identity/identity.mjs';
import { assertSyncDevice, checkEpoch } from '../sync/service.mjs';
import { readBoundedJson } from '../http/security.mjs';
import { DomainError } from '../modules/common.mjs';
import { createWorkspaceChat } from './chat-store.mjs';
import { createWorkspaceAiHost } from './workspace-host.mjs';
import { workspaceDocuments } from './documents.mjs';
import { documentGrantSchema } from './shared/document-session.mjs';
import { createAIRuntime } from './shared/runtime-engine.mjs';
import { createOpenAICompatibleAIProvider } from './shared/provider-engine.mjs';

const fail = (code,status) => { throw new DomainError(code,status); };
const id = z.string().uuid();
const revision = z.number().int().positive();
const target = z.discriminatedUnion('kind',[
  z.object({kind:z.literal('global')}).strict(),
  z.object({kind:z.literal('content'),id}).strict(),
  z.object({kind:z.literal('project'),id}).strict(),
  z.object({kind:z.literal('actions'),id:id.optional(),projectId:id.optional()}).strict(),
]);
const draft = { threadId:id,messageId:id,actionId:id,expectedRevision:revision };
const inputSchema = z.discriminatedUnion('action',[
  z.object({action:z.literal('create')}).strict(),
  z.object({action:z.literal('send'),threadId:id,expectedRevision:revision,requestId:id,text:z.string().trim().min(1).max(8000),context:target,documentRead:documentGrantSchema.optional()}).strict(),
  z.object({action:z.literal('stop'),threadId:id,runId:id}).strict(),
  z.object({action:z.literal('confirm_action_draft'),...draft}).strict(),
  z.object({action:z.literal('reject_action_draft'),...draft}).strict(),
  z.object({action:z.literal('apply_action_update'),threadId:id,messageId:id,proposalId:id}).strict(),
  z.object({action:z.literal('reject_action_update'),threadId:id,messageId:id,proposalId:id}).strict(),
  z.object({action:z.literal('confirm_tool_run_proposal'),threadId:id,messageId:id,proposalId:id}).strict(),
  z.object({action:z.literal('reject_tool_run_proposal'),threadId:id,messageId:id,proposalId:id}).strict(),
  z.object({action:z.literal('choose_action_target'),threadId:id,messageId:id,disambiguationId:id,actionId:id,expectedRevision:revision}).strict(),
  z.object({action:z.literal('describe_document'),contentId:id,fileVersionId:id.optional()}).strict(),
]);
const active = new WeakMap();
const json = (data,status=200) => Response.json(data,{status,headers:{'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}});
const interrupted = new Error('ai_binding_lost');

// An authenticated Workspace selects only the credential provisioned for it.
function providerBinding(state, workspaceId) {
  if (typeof state.aiProviderFor==='function') return state.aiProviderFor(workspaceId);
  if (state.admissionPolicy?.mode !== 'synthetic' || state.admissionPolicy?.policyVersion !== 'synthetic-v1'
      || !(state.workspaceAiProviders instanceof Map)) return null;
  const provider = state.workspaceAiProviders.get(workspaceId);
  if (!provider || typeof provider.model !== 'string' || !provider.model.trim() || provider.model.length > 200 ||
      typeof provider.apiKey !== 'string' || !provider.apiKey.startsWith('workspace-test-')) return null;
  let url;
  try { url = new URL(provider.baseURL); } catch { return null; }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/v1' ||
      url.username || url.password || url.search || url.hash) return null;
  return { model: provider.model, apiKey: provider.apiKey, baseURL: url.href };
}

function guardedStream(response, signal, guard, abort) {
  const reader = response.body.getReader();
  return new Response(new ReadableStream({
    async pull(controller) {
      try {
        signal.throwIfAborted();
        guard();
        const { done, value } = await reader.read();
        if (done) { reader.releaseLock(); controller.close(); return; }
        signal.throwIfAborted();
        guard();
        controller.enqueue(value);
      } catch {
        abort.abort(interrupted);
        await reader.cancel().catch(() => {});
        controller.error(interrupted);
      }
    },
    cancel() { abort.abort(); return reader.cancel().catch(() => {}); },
  }), {status:response.status,headers:response.headers});
}

export async function handleWorkspaceAI(request, host, principal) {
  const db=host.database;
  const { workspaceId } = assertCloudContext(principal, db);
  const deviceId=request.headers.get('x-eremite-sync-device'), epoch=request.headers.get('x-eremite-sync-epoch');
  const guard=() => {
    assertCloudContext(principal,db);
    assertSyncDevice(db,principal,deviceId);
    checkEpoch(db,epoch);
  };
  guard();
  const chat=createWorkspaceChat(db,principal,{assertWrite:() => { guard(); host.state.runtime.assertWritesAllowed(); }});
  const adapter=createWorkspaceAiHost(db,principal,chat,guard);
  const config=providerBinding(host.state,workspaceId);
  const documents=workspaceDocuments(host,principal,chat,guard);
  if (request.method==='GET') {
    const query=new URL(request.url).searchParams;
    const keys=[...query.keys()];
    if (new Set(keys).size!==keys.length || keys.some(key=>!['offset','threadId','before'].includes(key)))
      fail('ai_invalid_input',400);
    const threadId=query.get('threadId');
    if (!threadId) {
      if (query.has('before')) fail('ai_invalid_input',400);
      const offset=query.has('offset') ? Number(query.get('offset')) : 0;
      if (!Number.isSafeInteger(offset) || offset<0 || offset>1000000) fail('ai_invalid_input',400);
      return json({ threads:chat.list(offset),provider:{configured:Boolean(config),model:config?.model??null} });
    }
    if(!id.safeParse(threadId).success || query.has('offset')) fail('ai_invalid_input',400);
    const before=query.has('before') ? Number(query.get('before')) : Number.MAX_SAFE_INTEGER;
    if(!Number.isSafeInteger(before)||before<1) fail('ai_invalid_input',400);
    const detail=chat.detail(threadId,before);
    return json({ ...detail,messages:detail.messages.map(message=>adapter.updates.enrich({...message,actionDrafts:chat.drafts(message.id).map(adapter.draftArtifact),toolRunProposals:chat.toolProposals(message.id).map(row=>toToolProposalArtifact(row,adapter.runById))})) });
  }
  if(new URL(request.url).search || !/^application\/json(?:\s*;[^\r\n]+)?$/iu.test(request.headers.get('content-type')??''))
    fail('ai_invalid_input',400);
  const value=await readBoundedJson(request,{maxBytes:48000,timeoutMs:10000});
  if (value?.action==='send' && Object.hasOwn(value,'documentRead') && !documentGrantSchema.safeParse(value.documentRead).success) fail('ai_document_scope_unavailable',403);
  const parsed=inputSchema.safeParse(value);
  if(!parsed.success) fail('ai_invalid_input',400);
  const input=parsed.data;
  guard();
  if(input.action==='create') return json(chat.create(),201);
  if(input.action==='describe_document') return json(documents.describe(input.contentId,input.fileVersionId));
  if(input.action==='confirm_action_draft'||input.action==='reject_action_draft')
    return json(adapter.confirm(input,input.action==='reject_action_draft'));
  if(input.action==='apply_action_update'||input.action==='reject_action_update')
    return json(adapter.updates.resolve(input,input.action==='reject_action_update'));
  if(input.action==='choose_action_target')return json(adapter.updates.choose(input));
  if(input.action==='confirm_tool_run_proposal'||input.action==='reject_tool_run_proposal')
    return json(chat.resolveImportedToolProposal(input,input.action==='reject_tool_run_proposal'));
  let running = active.get(db);
  if (!running) { running=new Map(); active.set(db,running); }
  if(input.action==='stop') {
    const run=chat.getRun(input.threadId,input.runId);
    const current=running.get(workspaceId+':'+run.runId);
    if(run.status==='running'){
      if(current) current.abort();
      chat.finish(run,{status:'cancelled',errorCode:'ai_cancelled'});
    }
    return json({ok:true});
  }
  const repeat = run => json({code:'ai_duplicate_request',runId:run.runId,threadId:run.threadId},409);
  const prior=chat.replay(input);
  if(prior) return repeat(prior);
  if(!config) fail('ai_unavailable',503);
  const documentSession=input.documentRead?documents.session(input.documentRead,adapter.tools):null;
  const resolved=(documentSession??adapter).resolveContext(input.context);
  request.signal.throwIfAborted();
  const run=chat.reserve(input, config.model);
  if(run.replayed) return repeat(run);
  const key=workspaceId+':'+run.runId, controller=new AbortController();
  running.set(key,controller);
  const signal=AbortSignal.any([request.signal,controller.signal]);
  const poll=setInterval(() => {
    try { guard(); host.state.runtime.assertWritesAllowed(); }
    catch { controller.abort(interrupted); }
  },250);
  poll.unref?.();
  const clear=() => {clearInterval(poll);running.delete(key);};
  try {
    const messages=documentSession?[{role:'user',content:input.text}]:chat.history(run.threadId);
    const runtime=createAIRuntime(createOpenAICompatibleAIProvider(config,{
      fetch(url,init){
        guard();
        host.state.runtime.assertWritesAllowed();
        signal.throwIfAborted();
        const endpoint=String(config.baseURL).replace(/\/$/u,'')+'/chat/completions';
        if (new URL(url).href!==endpoint) fail('ai_unavailable',503);
        return networkFetch(url,{...init,redirect:'error'});
      },
    }));
    const response=runtime.streamChat({
      messageId:run.assistantId,runId:run.runId,threadId:run.threadId,messages,context:resolved,tools:documentSession?.tools??adapter.tools,
      documentReadOnly:Boolean(documentSession),onDocumentInput:documentSession?.onDocumentInput,
      capabilityProfile:'workspace-metadata',abortSignal:signal,
      onCheckpoint(content){ chat.checkpoint(run,content); },
      onComplete(result) {
        try { chat.finish(run,result); } catch { /* A revoked execution cannot publish a new checkpoint. */ }
        finally { clear(); }
      },
    });
    response.headers.set('X-Eremite-Run-Id',run.runId);
    response.headers.set('X-Content-Type-Options','nosniff');
    return guardedStream(response,controller.signal,guard,controller);
  } catch {
    clear();
    chat.finish(run,{status:'failed',errorCode:'ai_generation_failed'});
    fail('ai_generation_failed',503);
  }
}
