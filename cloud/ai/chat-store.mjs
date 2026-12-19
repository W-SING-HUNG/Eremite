import { createHash, randomUUID } from 'node:crypto';
import { assertCloudContext } from '../identity/identity.mjs';
import { withWorkspaceTransaction } from '../runtime/workspace.mjs';
import { DomainError } from '../modules/common.mjs';
import { aiSourceKey } from './shared/chat-contracts.mjs';

const fail = (code, status) => { throw new DomainError(code, status); };
const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const activityKinds = new Set(['search', 'content', 'project', 'actions', 'draft', 'update', 'tool-run']);
const activityCodes = new Set(['ai_tool_invalid_arguments', 'ai_tool_unobserved_content', 'ai_tool_unobserved_project', 'ai_tool_host_rejected',
  'ai_tool_ambiguous_target', 'ai_tool_execution_failed', 'ai_tool_run_unobserved_source', 'ai_tool_run_source_unavailable',
  'ai_tool_run_unsupported_capability', 'ai_tool_run_invalid_parameters', 'ai_tool_run_unavailable']);

// AI owns these rows. All owner queries scope both sides of a join before exposing data.
export function createWorkspaceChat(db, context, { assertWrite, now = () => Date.now() }) {
  const workspace = assertCloudContext(context, db).workspaceId;
  const check = () => assertCloudContext(context, db);
  const time = () => new Date(now()).toISOString();
  const write = callback => {
    assertWrite();
    return withWorkspaceTransaction(db, context, unit => {
      assertWrite();
      return callback(unit);
    });
  };
  const requireThread = id => {
    check();
    const row = db.prepare('SELECT id,title,revision,created_at,updated_at FROM ai_threads WHERE workspace_id=? AND id=?').get(workspace, id);
    if (!row) fail('ai_not_found', 404);
    return row;
  };
  const advance = (id, stamp) => db.prepare('UPDATE ai_threads SET revision=revision+1,updated_at=? WHERE workspace_id=? AND id=?').run(stamp, workspace, id);
  function settleExpired(id, stamp) {
    const result = db.prepare("UPDATE ai_runs SET status='failed',error_code='ai_interrupted',completed_at=? WHERE workspace_id=? AND thread_id=? AND status='running' AND deadline_at<=?")
      .run(stamp, workspace, id, stamp);
    if (Number(result.changes)) advance(id, stamp);
  }
  const intent = input => createHash('sha256').update(JSON.stringify([input.threadId, input.expectedRevision, input.text, input.context.kind,
    input.context.id ?? null, input.context.projectId ?? null,input.documentRead??null])).digest('hex');
  function replay(input) {
    check();
    const existing = db.prepare('SELECT intent_sha256,id,thread_id,message_id,status FROM ai_runs WHERE workspace_id=? AND request_id=?').get(workspace, input.requestId);
    if (!existing) return null;
    if (existing.intent_sha256 !== intent(input)) fail('ai_duplicate_request', 409);
    return { runId: existing.id, assistantId: existing.message_id, threadId: existing.thread_id, status: existing.status };
  }
  function list(offset = 0) {
    check();
    return db.prepare('SELECT id,title,revision,created_at,updated_at FROM ai_threads WHERE workspace_id=? ORDER BY updated_at DESC,id DESC LIMIT 40 OFFSET ?').all(workspace, offset);
  }
  function create() {
    return write(() => {
      const id = randomUUID(), stamp = time();
      db.prepare('INSERT INTO ai_threads(workspace_id,id,title,created_at,updated_at) VALUES(?,?,?,?,?)').run(workspace, id, '新对话', stamp, stamp);
      return requireThread(id);
    });
  }
  function detail(id, before = Number.MAX_SAFE_INTEGER) {
    const thread = requireThread(id);
    const rows = db.prepare(`SELECT m.id,m.thread_id,m.ordinal,m.role,m.content,m.created_at,r.id AS run_id,r.status,r.error_code,r.model,r.deadline_at
      FROM ai_messages m LEFT JOIN ai_runs r ON m.workspace_id=r.workspace_id AND r.message_id=m.id
      WHERE m.workspace_id=? AND m.thread_id=? AND m.ordinal<? ORDER BY m.ordinal DESC LIMIT 101`).all(workspace, id, before);
    const selected = rows.slice(0, 100).reverse();
    const sources = new Map(), activities = new Map();
    if (selected.length) {
      const ids = selected.map(row => row.id);
      const placeholders = ids.map(() => '?').join(',');
      for (const source of db.prepare(`SELECT s.*,d.evidence_json FROM ai_message_sources s
        LEFT JOIN ai_document_reads d ON s.workspace_id=d.workspace_id AND s.document_read_id=d.id
        WHERE s.workspace_id=? AND s.message_id IN (${placeholders}) ORDER BY s.message_id,s.source_key`).all(workspace, ...ids)) {
        const entries = sources.get(source.message_id) ?? [];
        entries.push({ module: source.module, entity: source.entity, id: source.entity_id, revision: source.revision ?? undefined,
          label: source.label, href: source.href, fileVersionId: source.file_version_id ?? undefined,
          document: source.evidence_json ? JSON.parse(source.evidence_json) : undefined });
        sources.set(source.message_id, entries);
      }
      for (const row of db.prepare(`SELECT message_id,kind,state,code FROM ai_message_activities
        WHERE workspace_id=? AND message_id IN (${placeholders}) ORDER BY message_id,ordinal`).all(workspace, ...ids)) {
        const values = activities.get(row.message_id) ?? [];
        values.push({ kind: row.kind, state: row.state, ...(row.code ? { code: row.code } : {}) });
        activities.set(row.message_id, values);
      }
    }
    const stamp = time();
    return { thread, hasOlder: rows.length > 100, messages: selected.map(({ deadline_at, ...message }) => ({
      ...message, ...(message.status === 'running' && deadline_at <= stamp ? { status: 'failed', error_code: 'ai_interrupted' } : {}),
      sources: sources.get(message.id) ?? [], activities: activities.get(message.id) ?? [], actionDrafts: [],
      actionUpdates: [], actionDisambiguations: [], toolRunProposals: [],
    })) };
  }
  function reserve(input, model) {
    return write(() => {
      const old = replay(input);
      if (old) return { ...old, replayed: true };
      const stamp = time();
      if (requireThread(input.threadId).revision !== input.expectedRevision) fail('ai_revision_conflict', 409);
      settleExpired(input.threadId, stamp);
      const thread = requireThread(input.threadId);
      if (db.prepare("SELECT 1 FROM ai_runs WHERE workspace_id=? AND thread_id=? AND status='running'").get(workspace, thread.id)) fail('ai_run_active', 409);
      // A Workspace can use different devices simultaneously without allowing unbounded parallel billing.
      if (db.prepare("SELECT count(*) n FROM ai_runs WHERE workspace_id=? AND status='running' AND deadline_at>?").get(workspace, stamp).n >= 2)
        fail('ai_run_active', 409);
      const ordinal = db.prepare('SELECT COALESCE(MAX(ordinal),0)+1 n FROM ai_messages WHERE workspace_id=? AND thread_id=?').get(workspace, thread.id).n;
      const runId = randomUUID(), assistantId = randomUUID();
      db.prepare('UPDATE ai_threads SET title=?,revision=revision+1,updated_at=? WHERE workspace_id=? AND id=? AND revision=?')
        .run(ordinal === 1 ? input.text.slice(0, 120) : thread.title, stamp, workspace, thread.id, thread.revision);
      const message = db.prepare('INSERT INTO ai_messages(workspace_id,id,thread_id,ordinal,role,content,created_at,provider_replay_policy) VALUES(?,?,?,?,?,?,?,?)');
      const policy=input.documentRead?'local_only':'allow';
      message.run(workspace, randomUUID(), thread.id, ordinal, 'user', input.text, stamp, policy);
      message.run(workspace, assistantId, thread.id, ordinal+1, 'assistant', '', stamp, policy);
      db.prepare(`INSERT INTO ai_runs(workspace_id,id,thread_id,message_id,request_id,task_id,provider,model,status,created_at,deadline_at,intent_sha256)
        VALUES(?,?,?,?,?,'ask-eremite.v1','openai-compatible',?,'running',?,?,?)`)
        .run(workspace, runId, thread.id, assistantId, input.requestId, model, stamp, new Date(now()+100000).toISOString(), intent(input));
      return { runId, assistantId, threadId: thread.id };
    });
  }
  function history(id) {
    requireThread(id);
    const rows = db.prepare(`SELECT m.role,m.content FROM ai_messages m LEFT JOIN ai_runs r ON m.workspace_id=r.workspace_id AND r.message_id=m.id
      WHERE m.workspace_id=? AND m.thread_id=? AND m.provider_replay_policy='allow' AND m.content<>'' AND (m.role='user' OR r.status='completed')
      ORDER BY m.ordinal DESC LIMIT 30`).all(workspace, id);
    let budget = 48000;
    return rows.flatMap(({ role, content }) => {
      const bounded = content.slice(0, Math.max(0, budget));
      budget -= bounded.length;
      return bounded ? [{ role, content: bounded }] : [];
    }).reverse();
  }
  function checkpoint(run, content) {
    return write(() => db.prepare(`UPDATE ai_messages SET content=? WHERE workspace_id=?
      AND id=(SELECT message_id FROM ai_runs WHERE workspace_id=? AND id=? AND status='running')`)
      .run(content.slice(0,48000), workspace, workspace, run.runId));
  }
  function finish(run, result) {
    return write(() => {
      const stamp = time();
      const changed = db.prepare(`UPDATE ai_runs SET status=?,error_code=?,completed_at=?,input_tokens=?,output_tokens=?
        WHERE workspace_id=? AND thread_id=? AND id=? AND status='running'`)
        .run(result.status, result.errorCode ?? null, stamp, tokenCount(result.inputTokens), tokenCount(result.outputTokens), workspace, run.threadId, run.runId);
      if (!Number(changed.changes)) return false;
      if (typeof result.content === 'string') db.prepare('UPDATE ai_messages SET content=? WHERE workspace_id=? AND id=?').run(result.content.slice(0,48000), workspace, run.assistantId);
      for (const source of [...new Map((result.sources ?? []).map(row => [aiSourceKey(row), row])).values()].slice(0,50)) {
        if (source.document && !db.prepare('SELECT 1 FROM ai_document_reads WHERE workspace_id=? AND run_id=? AND id=?').get(workspace,run.runId,source.document.receiptId)) continue;
        db.prepare(`INSERT INTO ai_message_sources(workspace_id,message_id,source_key,module,entity,entity_id,revision,label,href,file_version_id,document_read_id)
          VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(workspace_id,message_id,source_key) DO NOTHING`)
          .run(workspace, run.assistantId, aiSourceKey(source), source.module, source.entity, source.id,
            source.revision ?? null, source.label.slice(0,240), source.href.slice(0,1000), source.fileVersionId ?? null,source.document?.receiptId??null);
      }
      let ordinal = 0;
      for (const activity of (result.activities ?? []).slice(0,32)) {
        if (!activityKinds.has(activity.kind) || !['succeeded','failed','needs_input'].includes(activity.state)) continue;
        const code = activity.state === 'failed' ? (activityCodes.has(activity.code) ? activity.code : 'ai_tool_execution_failed') : null;
        db.prepare('INSERT INTO ai_message_activities(workspace_id,id,message_id,run_id,ordinal,kind,state,code,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
          .run(workspace,randomUUID(),run.assistantId,run.runId,++ordinal,activity.kind,activity.state,code,stamp);
      }
      advance(run.threadId, stamp);
      return true;
    });
  }
  function getRun(threadId, runId) {
    requireThread(threadId);
    const row = db.prepare('SELECT thread_id,id,message_id,status FROM ai_runs WHERE workspace_id=? AND thread_id=? AND id=?').get(workspace,threadId,runId);
    if (!row) fail('ai_not_found', 404);
    return { threadId, runId, assistantId: row.message_id, status: row.status };
  }
  function draftForRun(id) {
    check();
    return db.prepare('SELECT action_id FROM ai_message_action_drafts WHERE workspace_id=? AND run_id=? LIMIT 1').get(workspace,id);
  }
  function recordDraft(identity, action) {
    check();
    db.prepare('INSERT INTO ai_message_action_drafts(workspace_id,message_id,run_id,action_id,action_revision_at_creation,created_at) VALUES(?,?,?,?,?,?)')
      .run(workspace,identity.messageId,identity.runId,action.id,action.revision,time());
  }
  function drafts(id) {
    check();
    return db.prepare('SELECT action_id,action_revision_at_creation,created_at FROM ai_message_action_drafts WHERE workspace_id=? AND message_id=?').all(workspace,id);
  }
  function requireDraft({threadId,messageId,actionId}) {
    requireThread(threadId);
    const row = db.prepare(`SELECT d.action_id,d.action_revision_at_creation,d.created_at FROM ai_message_action_drafts d
      JOIN ai_runs r ON r.workspace_id=d.workspace_id AND r.id=d.run_id AND r.message_id=d.message_id
      WHERE d.workspace_id=? AND r.thread_id=? AND d.message_id=? AND d.action_id=?`)
      .get(workspace,threadId,messageId,actionId);
    if(!row) fail('ai_action_draft_not_found',404);
    return row;
  }
  function documentCursor(threadId,receiptId){
    requireThread(threadId);
    const row=db.prepare('SELECT content_id,file_version_id,sha256,byte_size,evidence_json FROM ai_document_reads WHERE workspace_id=? AND thread_id=? AND id=?')
      .get(workspace,threadId,receiptId);
    return row?{contentId:row.content_id,fileVersionId:row.file_version_id,sha256:row.sha256,byteSize:row.byte_size,evidence:JSON.parse(row.evidence_json)}:null;
  }
  function recordDocument(identity,source){
    return write(()=>{
      const run=getRun(identity.threadId,identity.runId);
      if(run.status!=='running'||run.assistantId!==identity.messageId)fail('ai_document_scope_unavailable',403);
      const {document}=source;
      const policy=db.prepare('SELECT provider_replay_policy FROM ai_messages WHERE workspace_id=? AND thread_id=? AND id=?')
        .get(workspace,identity.threadId,identity.messageId)?.provider_replay_policy;
      if(policy!=='local_only')fail('ai_document_scope_unavailable',403);
      if(db.prepare('SELECT 1 FROM ai_document_reads WHERE workspace_id=? AND run_id=? AND id=?').get(workspace,identity.runId,document.receiptId))return;
      if(db.prepare('SELECT count(*) n FROM ai_document_reads WHERE workspace_id=? AND run_id=?').get(workspace,identity.runId).n>=3)fail('ai_document_scope_unavailable',403);
      db.prepare('INSERT INTO ai_document_reads(workspace_id,id,thread_id,message_id,run_id,content_id,file_version_id,sha256,byte_size,evidence_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(workspace,document.receiptId,identity.threadId,identity.messageId,identity.runId,source.id,source.fileVersionId,document.sha256,document.byteSize,JSON.stringify(document),time());
      db.prepare('INSERT INTO ai_message_sources(workspace_id,message_id,source_key,module,entity,entity_id,revision,label,href,file_version_id,document_read_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(workspace,identity.messageId,aiSourceKey(source),source.module,source.entity,source.id,source.revision??null,source.label,source.href,source.fileVersionId,document.receiptId);
    });
  }
  function toolProposals(messageId){
    check();
    return db.prepare('SELECT * FROM ai_tool_run_proposals WHERE workspace_id=? AND message_id=?').all(workspace,messageId);
  }
  function resolveImportedToolProposal(input,reject){
    return write(()=>{
      const row=db.prepare('SELECT * FROM ai_tool_run_proposals WHERE workspace_id=? AND thread_id=? AND message_id=? AND id=?')
        .get(workspace,input.threadId,input.messageId,input.proposalId);
      if(!row)fail('ai_tool_run_not_found',404);
      const owner=getRun(row.thread_id,row.ai_run_id);
      if(owner.assistantId!==row.message_id)fail('ai_tool_run_not_found',404);
      if(!reject){
        if(row.lifecycle==='accepted'&&row.automation_run_id)return {proposalId:row.id,runId:row.automation_run_id,reused:true};
        fail('ai_tool_run_unavailable',503);
      }
      if(row.lifecycle==='pending')db.prepare("UPDATE ai_tool_run_proposals SET lifecycle='rejected',resolved_at=? WHERE workspace_id=? AND id=? AND lifecycle='pending'")
        .run(time(),workspace,row.id);
      else if(row.lifecycle!=='rejected')fail('ai_tool_run_not_pending',409);
      return {proposalId:row.id,lifecycle:'rejected'};
    });
  }
  return Object.freeze({toolProposals,resolveImportedToolProposal,documentCursor,recordDocument,list, create, detail, getRun, replay, reserve, history, checkpoint, finish, write, draftForRun, recordDraft, drafts, requireDraft });
}
