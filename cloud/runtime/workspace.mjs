import { assertCloudContext } from '../identity/identity.mjs';

const transactions = new WeakMap();
const units = new WeakMap();
export class WorkspaceError extends Error {
  constructor(code) { super(code); this.name = 'WorkspaceError'; this.code = code; }
}
const fail = code => { throw new WorkspaceError(code); };

function checkConnection(database, context) {
  assertCloudContext(context, database);
  if (database.prepare('PRAGMA foreign_keys').get().foreign_keys !== 1) fail('cloud_foreign_keys_unavailable');
}
export function assertUnitOfWork(unit, database, context) {
  checkConnection(database, context);
  const state = units.get(unit);
  if (!state?.active || state.database !== database || state.context !== context || state.workspaceId !== context.workspaceId || transactions.get(database) !== unit) fail('invalid_unit_of_work');
  return unit;
}

/** A transaction capability cannot outlive its synchronous callback or cross a connection/context. */
export function withWorkspaceTransaction(database, context, callback) {
  checkConnection(database, context);
  if (typeof callback !== 'function' || callback.constructor.name === 'AsyncFunction') fail('async_transaction_forbidden');
  if (transactions.has(database)) fail('nested_transaction_forbidden');
  const unit = Object.freeze({ workspaceId: context.workspaceId });
  const state = { database, context, workspaceId: context.workspaceId, active: true };
  database.exec('BEGIN IMMEDIATE');
  units.set(unit, state); transactions.set(database, unit);
  try {
    // Older isolated migration fixtures do not yet have the sync ledger.
    const capturesChanges = database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_sync_batch'").get();
    if (capturesChanges) database.prepare(
      'INSERT INTO workspace_sync_batch(workspace_id,first_seq) VALUES(?,COALESCE((SELECT seq FROM workspace_sync_cursor WHERE workspace_id=?),0)+1)'
    ).run(context.workspaceId, context.workspaceId);
    const result = callback(unit);
    if (result && typeof result.then === 'function') {
      // Consume a rejected returned Promise without allowing it to turn into an unhandled rejection.
      Promise.resolve(result).catch(() => {});
      fail('async_transaction_forbidden');
    }
    assertUnitOfWork(unit, database, context);
    if (capturesChanges) database.prepare('DELETE FROM workspace_sync_batch WHERE workspace_id=?').run(context.workspaceId);
    database.exec('COMMIT');
    return result;
  } catch (error) {
    if (database.isTransaction) database.exec('ROLLBACK');
    throw error;
  } finally { state.active = false; transactions.delete(database); }
}

// Fixed, module-owned schemas. Callers cannot interpolate SQL identifiers/expressions.
const tables = Object.freeze({
  projects: ['projects', 'id name name_key description color pinned_at archived_at trashed_at revision created_at updated_at'],
  folders: ['projects', 'id project_id parent_id restore_parent_id name name_key trashed_at revision created_at updated_at'],
  content_items: ['inbox', 'id kind title source_url status project_id folder_id restore_folder_id trashed_at revision created_at updated_at'],
  actions: ['actions', 'id title status priority due_date project_id sort_order completed_at trashed_at revision created_at updated_at'],
  tags: ['tags', 'id name name_key color revision created_at updated_at'],
  action_content_items: ['actions', 'action_id content_item_id created_at'],
  content_item_tags: ['tags', 'content_item_id tag_id created_at'],
  automation_runs: ['automations', 'id trashed_at revision'],
  action_tags: ['tags', 'action_id tag_id created_at'],
});
const comparable = new Set(['eq','ne','gt','gte','lt','lte','isNull','notNull','in']);
const operators = Object.freeze({eq:'=',ne:'<>',gt:'>',gte:'>=',lt:'<',lte:'<='});
function value(input) {
  if (input === null || typeof input === 'string' || (typeof input === 'number' && Number.isFinite(input))) return input;
  fail('invalid_repository_value');
}

/** All row access scopes Workspace before predicates/order/limit, including writes. */
export function createWorkspaceRepository(database, context, owner, table) {
  checkConnection(database, context);
  const definition = tables[table];
  if (!definition || definition[0] !== owner) fail('invalid_repository_owner');
  const columns = definition[1].split(' '); const allowed = new Set(columns);
  const field = name => { if (!allowed.has(name)) fail('invalid_repository_column'); return name; };
  function where(filters = []) {
    if (!Array.isArray(filters) || filters.length > 100) fail('invalid_repository_filter');
    const parts = ['workspace_id = ?']; const params = [context.workspaceId];
    for (const filter of filters) {
      if (!filter || !comparable.has(filter.op)) fail('invalid_repository_filter');
      const column = field(filter.column);
      if (filter.op === 'isNull' || filter.op === 'notNull') parts.push(`${column} IS ${filter.op === 'notNull' ? 'NOT ' : ''}NULL`);
      else if (filter.op === 'in') {
        if (!Array.isArray(filter.value) || filter.value.length > 256) fail('invalid_repository_filter');
        parts.push(filter.value.length ? `${column} IN (${filter.value.map(() => '?').join(',')})` : '0');
        params.push(...filter.value.map(value));
      } else { parts.push(`${column} ${operators[filter.op]} ?`); params.push(value(filter.value)); }
    }
    return { sql: parts.join(' AND '), params };
  }
  function entries(row) {
    if (!row || Array.isArray(row) || Object.getPrototypeOf(row) !== Object.prototype) fail('invalid_repository_value');
    const names = Object.keys(row); if (!names.length) fail('invalid_repository_value');
    return { names: names.map(field), params: names.map(name => value(row[name])) };
  }
  return Object.freeze({
    get(id) { checkConnection(database, context); if (!allowed.has('id')) fail('invalid_repository_operation'); return database.prepare(`SELECT ${columns.join(',')} FROM ${table} WHERE workspace_id = ? AND id = ?`).get(context.workspaceId, value(id)) ?? null; },
    list({ filters = [], order = [], limit = 100, offset = 0 } = {}) {
      checkConnection(database, context);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256 || !Number.isSafeInteger(offset) || offset < 0 || offset > 100000 || !Array.isArray(order) || order.length > 8) fail('invalid_pagination');
      const query = where(filters);
      const orderSql = order.map(item => { if (!['asc','desc'].includes(item.direction)) fail('invalid_repository_order'); return `${field(item.column)} ${item.direction}`; });
      return database.prepare(`SELECT ${columns.join(',')} FROM ${table} WHERE ${query.sql}${orderSql.length ? ' ORDER BY '+orderSql.join(',') : ''} LIMIT ? OFFSET ?`).all(...query.params, limit, offset);
    },
    count(filters = []) { checkConnection(database, context); const query = where(filters); return database.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${query.sql}`).get(...query.params).count; },
    insert(unit, row) { assertUnitOfWork(unit, database, context); const input = entries(row); return database.prepare(`INSERT INTO ${table}(workspace_id,${input.names.join(',')}) VALUES(?,${input.names.map(() => '?').join(',')})`).run(context.workspaceId, ...input.params); },
    update(unit, row, filters) { assertUnitOfWork(unit, database, context); if (!Array.isArray(filters) || !filters.length) fail('invalid_repository_filter'); const input = entries(row); if (input.names.includes('id')) fail('immutable_object_id'); const query = where(filters); return database.prepare(`UPDATE ${table} SET ${input.names.map(name => `${name}=?`).join(',')} WHERE ${query.sql}`).run(...input.params, ...query.params); },
    delete(unit, filters) { assertUnitOfWork(unit, database, context); if (!Array.isArray(filters) || !filters.length) fail('invalid_repository_filter'); const query = where(filters); return database.prepare(`DELETE FROM ${table} WHERE ${query.sql}`).run(...query.params); },
  });
}
