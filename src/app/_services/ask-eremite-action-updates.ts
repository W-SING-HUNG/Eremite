import 'server-only';

import { actionReferenceKey, applyControlledActionUpdate, getAction, listActiveActionReferenceMatches } from '@/modules/actions/service';
import { getProjectForAI } from '@/modules/projects/service';
import {
  getAIActionUpdateProposal, listAIActionUpdateProposals, recordAIActionUpdateProposal,
  setAIActionUpdateProposalLifecycle, getAIActionDisambiguation, listAIActionDisambiguations,
  recordAIActionDisambiguation, recordAIActionUpdateProposalFromSelection, setAIActionDisambiguationLifecycle,
  type AIActionUpdateProposalRow, type AIActionDisambiguationRow, type AIActionDisambiguationCandidateRow,
} from '@/modules/ai/chat-store';
import type { AIActionDisambiguationArtifact, AIActionUpdateArtifact, AIThreadDetail } from '@/modules/ai/chat-contracts';
import type { AIChatToolExecutionContext } from '@/modules/ai/tools';
import { withUnitOfWork } from '@/platform/db/database';

import { resolveObservedActionUpdate, AskEremiteActionUpdateError } from '@/modules/ai/update-policy';
export { proposeActionUpdateInputSchema, AskEremiteActionUpdateError } from '@/modules/ai/update-policy';
export type { ProposeActionUpdateInput } from '@/modules/ai/update-policy';

export function proposeAskEremiteActionUpdate(input: unknown, context: AIChatToolExecutionContext): AIActionUpdateArtifact | { kind: 'needs_disambiguation'; disambiguationId: string } {
  context.abortSignal?.throwIfAborted();
  return withUnitOfWork(uow => {
    context.abortSignal?.throwIfAborted();
    const {action,title,candidates,parsed} = resolveObservedActionUpdate(input,context,{
      getAction,listActiveActionReferenceMatches,getProjectForAI,
    });
    if (candidates.length > 1) {
      const id = recordAIActionDisambiguation(uow, {
        ...context.identity, referenceKey: actionReferenceKey(action.title),
        ...(title === undefined ? {} : { patchTitle: title }),
        ...(parsed.priority === undefined ? {} : { patchPriority: parsed.priority }),
        patchDueDateSet: parsed.dueDate !== undefined, patchDueDate: parsed.dueDate ?? null,
        ...(parsed.transition === undefined ? {} : { transition: parsed.transition }),
        candidates: candidates.map(candidate => ({ actionId: candidate.id, revision: candidate.revision, title: candidate.title,
          projectId: candidate.project_id, projectName: candidate.project_id ? getProjectForAI(candidate.project_id)?.name ?? null : null,
          dueDate: candidate.due_date, priority: candidate.priority, createdAt: candidate.created_at })),
      });
      return { kind: 'needs_disambiguation', disambiguationId: id };
    }
    const id = recordAIActionUpdateProposal(uow, {
      ...context.identity, actionId: action.id, actionRevision: action.revision,
      beforeTitle: action.title, beforePriority: action.priority, beforeDueDate: action.due_date,
      ...(title === undefined ? {} : { patchTitle: title }),
      ...(parsed.priority === undefined ? {} : { patchPriority: parsed.priority }),
      patchDueDateSet: parsed.dueDate !== undefined, patchDueDate: parsed.dueDate ?? null,
      ...(parsed.transition === undefined ? {} : { transition: parsed.transition }),
    });
    const row = getAIActionUpdateProposal({ threadId: context.identity.threadId, messageId: context.identity.messageId, proposalId: id });
    if (!row) throw new AskEremiteActionUpdateError('ai_action_update_not_found');
    return toArtifact(row);
  });
}

export function attachActionUpdateProposals(detail: AIThreadDetail): AIThreadDetail {
  const rows = listAIActionUpdateProposals(detail.messages.map(message => message.id));
  return { ...detail, messages: detail.messages.map(message => ({ ...message,
    actionUpdates: rows.filter(row => row.message_id === message.id).map(row => toArtifact(refreshLifecycle(row))),
  })) };
}

export function attachActionDisambiguations(detail: AIThreadDetail): AIThreadDetail {
  const rows = listAIActionDisambiguations(detail.messages.map(message => message.id));
  return { ...detail, messages: detail.messages.map(message => ({ ...message,
    actionDisambiguations: rows.filter(row => row.message_id === message.id).map(toDisambiguationArtifact),
  })) };
}

export function chooseAskEremiteActionTarget(input: { threadId: string; messageId: string; disambiguationId: string; actionId: string; expectedRevision: number }) {
  try {
    return withUnitOfWork(uow => {
      const outcome = getAIActionDisambiguation(input);
      if (!outcome) throw new AskEremiteActionUpdateError('ai_action_update_not_found');
      if (outcome.lifecycle !== 'pending') throw new AskEremiteActionUpdateError('ai_action_update_not_pending');
      const candidate = outcome.candidates.find(item => item.action_id === input.actionId);
      if (!candidate) throw new AskEremiteActionUpdateError('ai_action_update_not_found');
      const action = getAction(input.actionId);
      if (!action || action.trashed_at || action.status !== 'active' || action.revision !== input.expectedRevision ||
        candidate.action_revision !== input.expectedRevision || actionReferenceKey(action.title) !== outcome.reference_key) {
        throw new AskEremiteActionUpdateError('ai_action_update_stale');
      }
      const changed = (outcome.patch_title !== null && outcome.patch_title !== action.title) ||
        (outcome.patch_priority !== null && outcome.patch_priority !== action.priority) ||
        (outcome.patch_due_date_set === 1 && outcome.patch_due_date !== action.due_date) || outcome.transition !== null;
      if (!changed) throw new AskEremiteActionUpdateError('ai_action_update_not_allowed');
      const proposalId = recordAIActionUpdateProposalFromSelection(uow, {
        disambiguationId: outcome.id, threadId: outcome.thread_id, messageId: outcome.message_id, runId: outcome.run_id,
        actionId: action.id, actionRevision: action.revision, beforeTitle: action.title, beforePriority: action.priority,
        beforeDueDate: action.due_date, ...(outcome.patch_title === null ? {} : { patchTitle: outcome.patch_title }),
        ...(outcome.patch_priority === null ? {} : { patchPriority: outcome.patch_priority }),
        patchDueDateSet: outcome.patch_due_date_set === 1, patchDueDate: outcome.patch_due_date,
        ...(outcome.transition === null ? {} : { transition: outcome.transition }),
      });
      if (!setAIActionDisambiguationLifecycle(uow, outcome.id, 'pending', 'resolved', action.id)) throw new AskEremiteActionUpdateError('ai_action_update_not_pending');
      const proposal = getAIActionUpdateProposal({ threadId: input.threadId, messageId: input.messageId, proposalId });
      if (!proposal) throw new AskEremiteActionUpdateError('ai_action_update_not_found');
      return toArtifact(proposal);
    });
  } catch (error) {
    if (error instanceof AskEremiteActionUpdateError && error.code === 'ai_action_update_stale') {
      withUnitOfWork(uow => {
        const outcome = getAIActionDisambiguation(input);
        if (outcome?.lifecycle === 'pending') setAIActionDisambiguationLifecycle(uow, outcome.id, 'pending', 'stale');
      });
    }
    throw error;
  }
}

function toDisambiguationArtifact(row: AIActionDisambiguationRow & { candidates: AIActionDisambiguationCandidateRow[] }): AIActionDisambiguationArtifact {
  return { id: row.id, lifecycle: row.lifecycle, selectedActionId: row.selected_action_id,
    candidates: row.candidates.map(candidate => ({ actionId: candidate.action_id, revision: candidate.action_revision,
      title: candidate.title_snapshot, projectName: candidate.project_name_snapshot, dueDate: candidate.due_date_snapshot,
      priority: candidate.priority_snapshot, createdAt: candidate.created_at_snapshot })),
    patch: { ...(row.patch_title === null ? {} : { title: row.patch_title }),
      ...(row.patch_priority === null ? {} : { priority: row.patch_priority }),
      ...(row.patch_due_date_set ? { dueDate: row.patch_due_date } : {}),
      ...(row.transition === null ? {} : { transition: row.transition }) },
  };
}

export function applyAskEremiteActionUpdate(input: { threadId: string; messageId: string; proposalId: string }) {
  try {
    return withUnitOfWork(uow => {
      const row = requirePending(input);
      const action = getAction(row.action_id);
      if (!action || action.trashed_at || action.status !== 'active' || action.revision !== row.action_revision) throw new AskEremiteActionUpdateError('ai_action_update_stale');
      if (!setAIActionUpdateProposalLifecycle(uow, row.id, 'pending', 'applying')) throw new AskEremiteActionUpdateError('ai_action_update_not_pending');
      const revision = applyControlledActionUpdate({ id: row.action_id, expectedRevision: row.action_revision,
        ...(row.patch_title === null ? {} : { title: row.patch_title }),
        ...(row.patch_priority === null ? {} : { priority: row.patch_priority }),
        ...(row.patch_due_date_set ? { dueDate: row.patch_due_date } : {}),
        ...(row.transition === null ? {} : { transition: row.transition }),
      });
      if (!setAIActionUpdateProposalLifecycle(uow, row.id, 'applying', 'applied', revision)) throw new Error('ai_update_lifecycle_conflict');
      return { proposalId: row.id, actionId: row.action_id, revision, lifecycle: 'applied' as const };
    });
  } catch (error) {
    if (error instanceof AskEremiteActionUpdateError && error.code === 'ai_action_update_stale' || error instanceof Error && error.message === 'action_revision_conflict') {
      markStale(input);
      throw new AskEremiteActionUpdateError('ai_action_update_stale');
    }
    if (!(error instanceof AskEremiteActionUpdateError && (error.code === 'ai_action_update_not_found' || error.code === 'ai_action_update_not_pending'))) {
      try { markFailure(input); } catch { /* Preserve the original failure if storage is unavailable. */ }
    }
    throw error;
  }
}

export function rejectAskEremiteActionUpdate(input: { threadId: string; messageId: string; proposalId: string }) {
  return withUnitOfWork(uow => {
    const row = requirePending(input);
    if (!setAIActionUpdateProposalLifecycle(uow, row.id, 'pending', 'rejected')) throw new AskEremiteActionUpdateError('ai_action_update_not_pending');
    return { proposalId: row.id, actionId: row.action_id, lifecycle: 'rejected' as const };
  });
}

function requirePending(input: { threadId: string; messageId: string; proposalId: string }) {
  const row = getAIActionUpdateProposal(input);
  if (!row) throw new AskEremiteActionUpdateError('ai_action_update_not_found');
  if (row.lifecycle !== 'pending') throw new AskEremiteActionUpdateError('ai_action_update_not_pending');
  return row;
}

function markStale(input: { threadId: string; messageId: string; proposalId: string }) {
  withUnitOfWork(uow => {
    const row = getAIActionUpdateProposal(input);
    if (row?.lifecycle === 'pending') setAIActionUpdateProposalLifecycle(uow, row.id, 'pending', 'stale');
  });
}

function markFailure(input: { threadId: string; messageId: string; proposalId: string }) {
  withUnitOfWork(uow => {
    const row = getAIActionUpdateProposal(input);
    if (row?.lifecycle === 'pending') setAIActionUpdateProposalLifecycle(uow, row.id, 'pending', 'error');
  });
}

function refreshLifecycle(row: AIActionUpdateProposalRow): AIActionUpdateProposalRow {
  if (row.lifecycle !== 'pending') return row;
  const action = getAction(row.action_id);
  const next: 'unavailable' | 'stale' | null = !action || action.trashed_at ? 'unavailable' : action.revision !== row.action_revision || action.status !== 'active' ? 'stale' : null;
  if (!next) return row;
  const changed = withUnitOfWork(uow => setAIActionUpdateProposalLifecycle(uow, row.id, 'pending', next));
  return changed ? { ...row, lifecycle: next } : getAIActionUpdateProposal({ threadId: row.thread_id, messageId: row.message_id, proposalId: row.id }) ?? row;
}

function toArtifact(row: AIActionUpdateProposalRow): AIActionUpdateArtifact {
  return { id: row.id, actionId: row.action_id, actionRevision: row.action_revision, createdAt: row.created_at,
    before: { title: row.before_title, priority: row.before_priority, dueDate: row.before_due_date, status: row.before_status },
    patch: { ...(row.patch_title === null ? {} : { title: row.patch_title }), ...(row.patch_priority === null ? {} : { priority: row.patch_priority }),
      ...(row.patch_due_date_set ? { dueDate: row.patch_due_date } : {}), ...(row.transition === null ? {} : { transition: row.transition }) },
    lifecycle: row.lifecycle, appliedRevision: row.applied_revision,
  };
}
