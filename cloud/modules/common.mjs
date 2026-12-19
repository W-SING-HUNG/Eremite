import { createHash, randomUUID } from 'node:crypto';

export class DomainError extends Error {
  constructor(code, status = code === 'not_found' ? 404 : /conflict|archived|trashed|not_inbox|not_trashed|cycle/.test(code) ? 409 : 400) {
    super(code); this.name = 'DomainError'; this.code = code; this.status = status;
  }
}
export const businessFail = code => { throw new DomainError(code); };
export const now = () => new Date().toISOString();
export const createId = () => randomUUID();
export const eq = (column, value) => ({ column, op: 'eq', value });
export const live = (column = 'trashed_at') => ({ column, op: 'isNull' });
export function validateId(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128 || /[\u0000-\u001f\u007f]/u.test(value)) businessFail('invalid_id');
  return value;
}
export function validateRevision(value) {
  if (!Number.isSafeInteger(value) || value < 1) businessFail('invalid_revision');
  return value;
}
export function cas(repository, unit, current, input) {
  validateRevision(input.expectedRevision);
  if (!current) businessFail('not_found');
  if (current.revision !== input.expectedRevision) businessFail('revision_conflict');
  const { expectedRevision, ...values } = input;
  const result = repository.update(unit, { ...values, revision: current.revision + 1, updated_at: now() }, [eq('id', current.id), eq('revision', current.revision)]);
  if (Number(result.changes) !== 1) businessFail('revision_conflict');
}

// The opaque cursor is bound to Workspace and the complete filter/order contract.
// It carries only the stable keyset tuple; it cannot select a different scope.
export function keysetInput(input = {}, scope, arity = 2) {
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) businessFail('invalid_pagination');
  const fingerprint = createHash('sha256').update(JSON.stringify(scope)).digest('base64url');
  let cursor = null;
  if (input.cursor !== undefined && input.cursor !== null && input.cursor !== '') {
    if (typeof input.cursor !== 'string' || input.cursor.length > 6000 || !/^[A-Za-z0-9_-]+$/u.test(input.cursor)) businessFail('invalid_pagination');
    try {
      const data = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8'));
      if (data.v !== 1 || data.scope !== fingerprint || !Array.isArray(data.values) || data.values.length !== arity || data.values.some(value => value !== null && !(typeof value === 'string' && value.length <= 2000) && !(typeof value === 'number' && Number.isFinite(value)))) businessFail('invalid_pagination');
      cursor = data.values;
    } catch { businessFail('invalid_pagination'); }
  }
  return { limit, cursor, scope: fingerprint };
}
export function keysetPage(rows, total, page, valuesOf, projector = value => value) {
  const hasMore = rows.length > page.limit;
  const selected = rows.slice(0, page.limit);
  const tail = selected.at(-1);
  return {
    items: selected.map(projector), total,
    nextCursor: hasMore && tail ? Buffer.from(JSON.stringify({ v: 1, scope: page.scope, values: valuesOf(tail) })).toString('base64url') : null,
  };
}
export const pageInput = keysetInput;
export const pageRows = keysetPage;
export function assertSqlIdentifier(value) {
  if (typeof value !== 'string' || !/^[a-z_][a-z0-9_]*$/iu.test(value)) businessFail('invalid_query');
  return value;
}
