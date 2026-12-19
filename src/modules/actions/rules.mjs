import { normalizeKey } from '../../platform/shared/normalization-rules.mjs';
/** Shared owner rules. This module performs no IO and imports no Local composition. */
export class ActionContextError extends Error {
  /** @param {'invalid_title'|'invalid_priority'|'invalid_due_date'|'content_unavailable'|'too_many_content_items'|'not_found'|'draft_confirmation_required'|'not_draft'|'action_not_active'} code */
  constructor(code) { super(code); this.name = 'ActionContextError'; this.code = code; }
}

/** @param {string} value */
export function cleanActionTitle(value) {
  const title = value.normalize('NFKC').trim();
  if (!title) throw new ActionContextError('invalid_title');
  return title;
}

/** @param {'low'|'normal'|'high'} priority */
export function validateActionPriority(priority) {
  if (!['low', 'normal', 'high'].includes(priority)) throw new ActionContextError('invalid_priority');
  return priority;
}

/** @param {string|null|undefined} value */
export function normalizeDueDate(value) {
  const dueDate = value?.trim() ?? '';
  if (!dueDate) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(dueDate);
  if (!match) throw new ActionContextError('invalid_due_date');
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (date.getFullYear() !== Number(match[1]) || date.getMonth() !== Number(match[2]) - 1 || date.getDate() !== Number(match[3])) throw new ActionContextError('invalid_due_date');
  return dueDate;
}

/** @param {Array<{project_id?:string|null}|null|undefined>} content */
export function assertAvailableActionContent(content) {
  if (content.some(item => !item)) throw new ActionContextError('content_unavailable');
}

/** @param {Array<{project_id?:string|null}|null|undefined>} content @param {string|null|undefined} requested */
export function inferActionProjectId(content, requested) {
  const inferred = content.length > 0 && content.every(item => item?.project_id === content[0]?.project_id) ? content[0]?.project_id ?? null : null;
  return requested === undefined ? inferred : requested;
}

/** @param {string} status */
export function assertActionStatusMutable(status) {
  if (status === 'draft') throw new ActionContextError('draft_confirmation_required');
}

/** @param {string} status */
export function assertDraftAction(status) {
  if (status !== 'draft') throw new ActionContextError('not_draft');
}

/** @param {unknown[]} ids */
export function assertDraftContentLimit(ids) {
  if (ids.length > 10) throw new ActionContextError('too_many_content_items');
}
export function actionReferenceKey(title) {
  let value = title.normalize('NFKC').trim();
  for (const [open, close] of [['“', '”'], ['‘', '’'], ['《', '》'], ['"', '"'], ["'", "'"]]) {
    if (value.startsWith(open) && value.endsWith(close)) { value = value.slice(open.length, value.length - close.length).trim(); break; }
  }
  return normalizeKey(value);
}

