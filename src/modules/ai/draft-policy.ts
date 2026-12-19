import "server-only";
import { z } from "zod";
import type { AIContextTarget, AISource } from "./chat-contracts";

const identifier = z.string().uuid();

export const createActionDraftInputSchema = z.object({
  title: z.string().min(1).max(240).regex(/^[\s\S]*\S[\s\S]*$/u).describe('Required full task title from the latest user request. Preserve every meaningful word, CJK character, space, and version number. Exclude only separate priority and due-date clauses. Never shorten a longer requested title to one letter, an initial, or a version prefix.'),
  priority: z.enum(['low', 'normal', 'high']).describe('Required priority: low, normal, or high.'),
  dueDate: z.string().trim().min(1).max(10).optional().describe('Optional YYYY-MM-DD due date. Omit when the user did not specify a date.'),
  projectId: identifier.optional().describe('Optional observed Project ID. Omit for a current Content item; the Host infers its Project. Only supply an ID returned by get_project or from the current Project context.'),
  contentItemIds: z.array(identifier).max(10).optional().describe('Optional observed Content IDs, at most 10. Omit for the current Content item; the Host links it automatically. Other IDs must come from search_content or get_content.'),
}).strict();

export type CreateActionDraftInput = z.infer<typeof createActionDraftInputSchema>;

export class AskEremiteActionDraftError extends Error {
  constructor(public readonly code: 'ai_action_draft_not_found' | 'ai_action_draft_not_pending' | 'ai_action_draft_not_allowed',
    public readonly reason?: 'unobserved_content' | 'unobserved_project') {
    super(code);
    this.name = 'AskEremiteActionDraftError';
  }
}

export function resolveObservedActionDraft(input: unknown, target: AIContextTarget, sources: readonly AISource[]) {
  const parsed = createActionDraftInputSchema.parse(input);
  const normalized = { ...parsed, title: parsed.title.normalize("NFKC").trim().replace(/\s+/gu, " "), contentItemIds: parsed.contentItemIds ? [...new Set(parsed.contentItemIds)] : undefined };
  const resolved = applyContextDefaults(normalized, target);
  assertObservedIds(resolved, target, sources);
  return resolved;
}

function applyContextDefaults(input: CreateActionDraftInput, target: AIContextTarget) {
  const contentItemIds = input.contentItemIds ?? (target.kind === 'content' ? [target.id] : []);
  const projectId = input.projectId ?? (target.kind === 'project' ? target.id : undefined);
  return { ...input, contentItemIds, ...(projectId === undefined ? {} : { projectId }) };
}

function assertObservedIds(input: { projectId?: string; contentItemIds: string[] }, target: AIContextTarget, sources: readonly AISource[]) {
  const contentIds = new Set(sources.filter((source) => source.module === 'inbox' && source.entity === 'content').map((source) => source.id));
  const projectIds = new Set(sources.filter((source) => source.module === 'projects' && source.entity === 'project').map((source) => source.id));
  if (target.kind === 'content') contentIds.add(target.id);
  if (target.kind === 'project') projectIds.add(target.id);
  if (input.contentItemIds.some((id) => !contentIds.has(id))) throw new AskEremiteActionDraftError('ai_action_draft_not_allowed', 'unobserved_content');
  if (input.projectId && !projectIds.has(input.projectId)) throw new AskEremiteActionDraftError('ai_action_draft_not_allowed', 'unobserved_project');
}

