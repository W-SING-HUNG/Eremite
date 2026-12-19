import "server-only";
import { z } from "zod";
import { actionReferenceKey } from "@/modules/actions/rules.mjs";
import type { ActionItem } from "@/modules/actions/service";
import { normalizeKey } from "@/platform/shared/normalization-rules.mjs";
import type { AIChatToolExecutionContext } from "./tools";

const date = z.union([z.iso.date(), z.null()]);
export const proposeActionUpdateInputSchema = z.object({
  actionId: z.string().uuid().optional().describe('Use only when the user explicitly selected an observed Action in the UI or gave an unambiguous observed ID.'),
  targetName: z.string().min(1).max(240).optional().describe('The existing Action name as stated by the user. Use this for natural-language references; the Host resolves all matching Actions and asks the user to choose if needed. Do not guess an Action ID.'),
  title: z.string().min(1).max(240).regex(/^[\s\S]*\S[\s\S]*$/u).optional().describe('Full new Action title as expressed by the user. Surrounding “...” or 《...》 in ordinary rename requests only delimit the value; the Host removes one matching outer pair unless preserveTitleQuotes is true.'),
  preserveTitleQuotes: z.boolean().optional().describe('Set true ONLY if the user explicitly wants surrounding quotation/book-title characters stored as part of the Action title, e.g. says 引号也要保留. Omit otherwise. Internal quotation marks are always preserved.'),
  priority: z.enum(['low', 'normal', 'high']).optional(),
  dueDate: date.optional(),
  transition: z.enum(['done', 'cancelled']).optional(),
}).strict().refine(value => (value.actionId === undefined) !== (value.targetName === undefined))
  .refine(value => value.title !== undefined || value.priority !== undefined || value.dueDate !== undefined || value.transition !== undefined)
  .refine(value => value.transition === undefined || value.title === undefined && value.priority === undefined && value.dueDate === undefined)
  .refine(value => value.title !== undefined || value.preserveTitleQuotes === undefined);

export type ProposeActionUpdateInput = z.infer<typeof proposeActionUpdateInputSchema>;

export class AskEremiteActionUpdateError extends Error {
  constructor(public readonly code: 'ai_action_update_not_allowed' | 'ai_action_update_not_found' | 'ai_action_update_not_pending' | 'ai_action_update_stale' | 'ai_action_update_ambiguous') {
    super(code);
  }
}

type Candidate = Pick<ActionItem, "id" | "title" | "project_id" | "due_date" | "priority" | "revision" | "created_at">;
type Authority = { getAction(id:string): ActionItem | null | undefined; listActiveActionReferenceMatches(title:string): Candidate[]; getProjectForAI(id:string): {name:string} | null | undefined };
export function resolveObservedActionUpdate(input: unknown, context: AIChatToolExecutionContext, authority: Authority) {
  const { getAction } = authority;
  const parsed = proposeActionUpdateInputSchema.parse(input);
  const nameMatches = parsed.targetName === undefined ? null : resolveActionCandidates(parsed.targetName, context, authority, parsed.dueDate);
  const namedKey = parsed.targetName === undefined ? null : actionReferenceKey(parsed.targetName);
  if (namedKey && !normalizeKey(context.userRequest ?? '').includes(namedKey)) throw new AskEremiteActionUpdateError('ai_action_update_not_allowed');
  const observed = context.observedSources.filter(item => item.module === 'actions' && item.entity === 'action' && item.revision !== undefined);
  const lookupId = parsed.actionId ?? nameMatches?.find(item => observed.some(source => source.id === item.id && source.revision === item.revision))?.id;
  if (!lookupId || !observed.some(source => source.id === lookupId)) throw new AskEremiteActionUpdateError('ai_action_update_not_allowed');
  const source = observed.find(item => item.id === lookupId);
  const action = getAction(lookupId);
  if (!action || action.trashed_at || action.status !== 'active') throw new AskEremiteActionUpdateError('ai_action_update_not_allowed');
  if (!source || action.revision !== source.revision) throw new AskEremiteActionUpdateError('ai_action_update_stale');
  if (namedKey && actionReferenceKey(action.title) !== namedKey) throw new AskEremiteActionUpdateError('ai_action_update_not_allowed');
  const title = parsed.title === undefined ? undefined : parsed.preserveTitleQuotes === true
    ? parsed.title.normalize('NFKC').trim() : removeOneDeclaredDelimiter(parsed.title.normalize('NFKC').trim());
  if (title !== undefined && (!title || title.length > 240)) throw new AskEremiteActionUpdateError('ai_action_update_not_allowed');
  const candidates = nameMatches ?? resolveActionCandidates(action.title, context, authority, parsed.dueDate);
  if (!candidates.some(candidate => candidate.id === action.id)) throw new AskEremiteActionUpdateError('ai_action_update_not_allowed');
  if (candidates.length === 1) {
    const changed = (title !== undefined && title !== action.title) || (parsed.priority !== undefined && parsed.priority !== action.priority) ||
      (parsed.dueDate !== undefined && parsed.dueDate !== action.due_date) || parsed.transition !== undefined;
    if (!changed) throw new AskEremiteActionUpdateError('ai_action_update_not_allowed');
  }
  return { action,title,candidates,parsed };
}

function resolveActionCandidates(referenceTitle: string, context: AIChatToolExecutionContext, authority: Authority, proposedDueDate?: string | null) {
  const {listActiveActionReferenceMatches,getProjectForAI} = authority;
  const request = context.userRequest?.trim() ?? '';
  const requestKey = normalizeKey(request);
  const selectedKey = actionReferenceKey(referenceTitle);
  const quotedReference = firstQuotedReference(request);
  if (quotedReference && listActiveActionReferenceMatches(quotedReference).length > 0 && actionReferenceKey(quotedReference) !== selectedKey) throw new AskEremiteActionUpdateError('ai_action_update_not_allowed');
  if (!selectedKey) throw new AskEremiteActionUpdateError('ai_action_update_not_allowed');
  let matches = listActiveActionReferenceMatches(referenceTitle);
  if (!matches.length) throw new AskEremiteActionUpdateError('ai_action_update_not_allowed');
  const uiSelected = context.currentContext.kind === 'actions' && context.currentContext.id;
  if (!request || !requestKey.includes(selectedKey)) return uiSelected && matches.some(candidate => candidate.id === uiSelected)
    ? matches.filter(candidate => candidate.id === uiSelected) : matches;

  let qualified = false;
  const projectId = context.currentContext.kind === 'project' ? context.currentContext.id
    : context.currentContext.kind === 'actions' ? context.currentContext.projectId : undefined;
  if (projectId) { matches = matches.filter(candidate => candidate.project_id === projectId); qualified = true; }
  const namedProjects = [...new Set(matches.map(candidate => candidate.project_id).filter((id): id is string => Boolean(id)))]
    .filter(id => { const project = getProjectForAI(id); return project && requestKey.includes(normalizeKey(project.name)); });
  if (namedProjects.length > 0) { matches = matches.filter(candidate => candidate.project_id !== null && namedProjects.includes(candidate.project_id)); qualified = true; }
  const mentionedDates = [...request.matchAll(/\b\d{4}-\d{2}-\d{2}\b/gu)].map(match => match[0]).filter(date => date !== proposedDueDate);
  if (mentionedDates.length > 0) { matches = matches.filter(candidate => candidate.due_date !== null && mentionedDates.includes(candidate.due_date)); qualified = true; }
  if (qualified && !matches.length) throw new AskEremiteActionUpdateError('ai_action_update_not_allowed');
  return !qualified && uiSelected && matches.some(candidate => candidate.id === uiSelected)
    ? matches.filter(candidate => candidate.id === uiSelected) : matches;
}

function firstQuotedReference(request: string) {
  const matches = [/“([^”]+)”/u, /‘([^’]+)’/u, /《([^》]+)》/u, /"([^"]+)"/u, /'([^']+)'/u]
    .map(pattern => pattern.exec(request)).filter((match): match is RegExpExecArray => Boolean(match));
  return matches.sort((left, right) => left.index - right.index)[0]?.[1];
}

function removeOneDeclaredDelimiter(title: string) {
  for (const [open, close] of [['“', '”'], ['‘', '’'], ['《', '》'], ['"', '"'], ["'", "'"]]) {
    if (title.startsWith(open) && title.endsWith(close)) return title.slice(open.length, title.length - close.length).trim();
  }
  return title;
}

