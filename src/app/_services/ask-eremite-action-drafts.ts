import 'server-only';

import { acceptDraftAction, createDraftAction, getActionDraftArtifact, rejectDraftAction } from '@/modules/actions/service';
import { getContentItemSummary } from '@/modules/inbox/service';
import { getProject } from '@/modules/projects/service';
import {
  getAIActionDraftRelation,
  getAIThread,
  listAIMessageActionDraftRelations,
  recordAIActionDraft,
} from '@/modules/ai/chat-store';
import type { AIActionDraftArtifact, AIThreadDetail } from '@/modules/ai/chat-contracts';
import type { AIChatToolExecutionContext } from '@/modules/ai/tools';
import { attachToolRunProposals } from '@/app/_services/ask-eremite-tool-runs';
import { transaction, withUnitOfWork } from '@/platform/db/database';
import { attachActionDisambiguations, attachActionUpdateProposals } from '@/app/_services/ask-eremite-action-updates';

import { resolveObservedActionDraft, AskEremiteActionDraftError } from '@/modules/ai/draft-policy';
export { createActionDraftInputSchema, AskEremiteActionDraftError } from '@/modules/ai/draft-policy';
export type { CreateActionDraftInput } from '@/modules/ai/draft-policy';

export function createAskEremiteActionDraft(input: unknown, context: AIChatToolExecutionContext) {
  context.abortSignal?.throwIfAborted();
  const resolved = resolveObservedActionDraft(input, context.currentContext, context.observedSources);
  context.abortSignal?.throwIfAborted();
  return withUnitOfWork((uow) => {
    const draft = createDraftAction(uow, resolved);
    recordAIActionDraft(uow, {
      ...context.identity,
      actionId: draft.actionId,
      actionRevision: draft.revision,
    });
    return draft;
  });
}

export function getAskEremiteThread(id: string, before = Number.MAX_SAFE_INTEGER): AIThreadDetail {
  const detail = getAIThread(id, before);
  const relations = listAIMessageActionDraftRelations(detail.messages.map((message) => message.id));
  return attachToolRunProposals(attachActionDisambiguations(attachActionUpdateProposals({
    ...detail,
    messages: detail.messages.map((message) => ({
      ...message,
      actionDrafts: relations.filter((relation) => relation.message_id === message.id).map((relation) => toArtifact(relation)),
    })),
  })));
}

export function confirmAskEremiteActionDraft(input: DraftCommandInput) {
  return transaction(() => {
    requireRelation(input);
    const action = requirePendingDraft(input.actionId, input.expectedRevision);
    return { actionId: action.id, revision: acceptDraftAction(action.id, input.expectedRevision), lifecycle: 'confirmed' as const };
  });
}

export function rejectAskEremiteActionDraft(input: DraftCommandInput) {
  return transaction(() => {
    requireRelation(input);
    const action = requirePendingDraft(input.actionId, input.expectedRevision);
    return { actionId: action.id, revision: rejectDraftAction(action.id, input.expectedRevision), lifecycle: 'rejected' as const };
  });
}

type DraftCommandInput = { threadId: string; messageId: string; actionId: string; expectedRevision: number };

function requireRelation(input: DraftCommandInput) {
  const relation = getAIActionDraftRelation(input);
  if (!relation) throw new AskEremiteActionDraftError('ai_action_draft_not_found');
  return relation;
}

function requirePendingDraft(actionId: string, expectedRevision: number) {
  const action = getActionDraftArtifact(actionId);
  if (!action || action.trashed_at || action.status !== 'draft') throw new AskEremiteActionDraftError('ai_action_draft_not_pending');
  if (action.revision !== expectedRevision) throw new Error('action_revision_conflict');
  return action;
}

function toArtifact(relation: ReturnType<typeof listAIMessageActionDraftRelations>[number]): AIActionDraftArtifact {
  const action = getActionDraftArtifact(relation.action_id);
  if (!action) return unavailableArtifact(relation);
  const lifecycle = action.status === 'draft' && !action.trashed_at
    ? 'pending'
    : action.status === 'active' && !action.trashed_at
      ? 'confirmed'
      : action.status === 'draft' && Boolean(action.trashed_at)
        ? 'rejected'
        : 'unavailable';
  const project = action.project_id ? getProject(action.project_id) : undefined;
  return {
    actionId: action.id,
    revision: action.revision,
    actionRevisionAtCreation: relation.action_revision_at_creation,
    createdAt: relation.created_at,
    title: action.title,
    priority: action.priority,
    dueDate: action.due_date,
    project: project ? { id: project.id, name: project.name } : null,
    linkedContent: action.contentItemIds.map((id) => {
      const content = getContentItemSummary(id);
      return { id, title: content?.title ?? '不可用资料', available: Boolean(content && !content.trashed_at) };
    }),
    lifecycle,
    actionStatus: action.status,
  };
}

function unavailableArtifact(relation: ReturnType<typeof listAIMessageActionDraftRelations>[number]): AIActionDraftArtifact {
  return {
    actionId: relation.action_id,
    revision: relation.action_revision_at_creation,
    actionRevisionAtCreation: relation.action_revision_at_creation,
    createdAt: relation.created_at,
    title: '不可用的行动草稿',
    priority: 'normal',
    dueDate: null,
    project: null,
    linkedContent: [],
    lifecycle: 'unavailable',
    actionStatus: 'unavailable',
  };
}
