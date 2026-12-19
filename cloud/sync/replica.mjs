/** Browser-safe replica state machine. Domain validation remains in owner services. */
const writes = {
  automation: ['restore'],
  projects: ['create', 'update', 'pin', 'archive', 'unarchive', 'trash', 'restore'],
  folders: ['create', 'rename', 'move', 'trash', 'restore'],
  inbox: ['create', 'update', 'process', 'processWithNewAction', 'processWithLinkedDraft', 'move', 'processMany', 'trashMany', 'trash', 'restore'],
  actions: ['create', 'update', 'status', 'confirm', 'reject', 'trash', 'restore', 'replaceLinks'],
  tags: ['create', 'rename', 'merge', 'delete', 'assign', 'remove', 'setByNames'],
};
const allowedPaths = new Set(Object.entries(writes).flatMap(([owner, operations]) => operations.map(operation => `/api/core/${owner}/${operation}`)));
const clone = value => structuredClone(value);
const fail = (code, status) => { throw Object.assign(new Error(code), { code, status }); };
const id = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !['__proto__', 'constructor', 'prototype'].includes(value) && !/[\u0000-\u001f]/u.test(value);
const sequence = value => Number.isSafeInteger(value) && value >= 0;

function json(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(json).join(',')}]`;
  if (value && Object.getPrototypeOf(value) === Object.prototype) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${json(value[key])}`).join(',')}}`;
  fail('replica_invalid_json');
}
function changeKey(change) {
  if (!change || !/^[a-z][a-z0-9_]{0,80}$/u.test(change.table) || change.key === undefined || change.key === null || !Object.hasOwn(change, 'row')) fail('replica_invalid_change');
  if (change.row !== null && (typeof change.row !== 'object' || Array.isArray(change.row))) fail('replica_invalid_change');
  json(change.row);
  return `${change.table}:${json(change.key)}`;
}

// Re-apply only documented scalar owner writes. Multi-object changes and an
// epoch reset require manual review, as their intent cannot be reconstructed.
const metadataConflicts = {
  '/api/core/inbox/update': ['content_items', '资料属性', { title: ['title', '标题'], status: ['status', '收录状态'] }],
  '/api/core/actions/update': ['actions', '行动属性', { title: ['title', '标题'], priority: ['priority', '优先级'], dueDate: ['due_date', '截止日期', ''], projectId: ['project_id', '所属专案', null] }],
  '/api/core/actions/status': ['actions', '行动状态', { status: ['status', '状态'] }],
  '/api/core/projects/update': ['projects', '专案属性', { name: ['name', '名称'], description: ['description', '描述', ''], color: ['color', '颜色', ''] }],
  '/api/core/folders/rename': ['folders', '文件夹名称', { name: ['name', '名称'] }],
  '/api/core/tags/rename': ['tags', '标签属性', { name: ['name', '名称'], color: ['color', '颜色', ''] }],
};

export function describeMetadataConflict(state, entry) {
  const definition = metadataConflicts[entry?.path];
  if (!definition || typeof entry.input?.id !== 'string') return null;
  const [table, label, schema] = definition;
  const row = state.baseRows?.[`${table}:${json(entry.input.id)}`]?.row;
  const fields = Object.entries(schema).map(([key, [column, label, fallback]]) => {
    const local = entry.input[key] ?? fallback;
    const server = row?.[column] ?? fallback;
    return { key, label, local, server, differs: local !== server };
  });
  const canReapply = !!row && !row.trashed_at && Number.isSafeInteger(row.revision) && row.revision > 0 &&
    entry.epoch === state.epoch && entry.status === 'conflict' && entry.error === 'revision_conflict' &&
    row.revision !== entry.input.expectedRevision && fields.every(field => field.server !== undefined && field.local !== undefined) &&
    fields.some(field => field.differs);
  return { label, name: row?.title ?? row?.name ?? null, revision: row?.revision ?? null, fields, canReapply };
}
function apply(rows, changes) {
  for (const change of changes) {
    const key = changeKey(change);
    if (change.row === null) delete rows[key];
    else rows[key] = { table: change.table, key: clone(change.key), row: clone(change.row) };
  }
}
function project(state) {
  state.rows = clone(state.baseRows);
  for (const entry of state.outbox) {
    // The queue is conservatively ordered. A dependent optimistic edit must not
    // hide the authoritative row once an earlier operation needs user review.
    if (!['pending', 'acknowledged'].includes(entry.status)) break;
    apply(state.rows, entry.projection);
  }
}
function initial(partition, deviceId) {
  return { schemaVersion: 1, partition, deviceId, epoch: null, cursor: 0, baseRows: {}, rows: {}, outbox: [], receipts: {}, history: [], lastError: null };
}
function validateState(state, partition, deviceId) {
  if (state.schemaVersion !== 1 || state.partition !== partition || state.deviceId !== deviceId) fail('replica_partition_mismatch');
  return state;
}
function command(input) {
  if (!input || !allowedPaths.has(input.path)) fail('replica_command_not_queueable');
  if (!id(input.operationId) || !input.input || Object.getPrototypeOf(input.input) !== Object.prototype || !Array.isArray(input.projection ?? [])) fail('replica_invalid_command');
  json(input.input);
  for (const change of input.projection ?? []) changeKey(change);
  return { operationId: input.operationId, path: input.path, input: clone(input.input), projection: clone(input.projection ?? []), status: 'pending', error: null };
}
function settle(state) {
  state.outbox = state.outbox.filter(entry => {
    if (entry.status !== 'acknowledged' || entry.ackCursor > state.cursor) return true;
    state.receipts[entry.operationId] = { operationId: entry.operationId, path: entry.path, input: entry.input, result: entry.result, cursor: entry.ackCursor, epoch: state.epoch };
    return false;
  });
  project(state);
}

/** Shared store is useful for restart tests; transact commits only after the updater succeeds. */
export function createMemoryReplicaStore() {
  const records = new Map();
  let tail = Promise.resolve();
  return {
    read(partition) { return tail.then(() => clone(records.get(partition) ?? null)); },
    transact(partition, update) {
      const operation = tail.then(() => {
        const next = update(clone(records.get(partition) ?? null));
        if (next && typeof next.then === 'function') fail('replica_async_transaction_forbidden');
        records.set(partition, clone(next));
        return clone(next);
      });
      tail = operation.catch(() => {});
      return operation;
    },
    close() {},
  };
}

export function createMemoryReplica(options) {
  return createReplica({ ...options, store: options.store ?? createMemoryReplicaStore() });
}

/** A partition is one authenticated account/Workspace at one server, never an auth credential. */
export function createReplica({ accountId, workspaceId, serverOrigin, deviceId, store, fetchImpl = globalThis.fetch, headers = () => ({}), signal } = {}) {
  if (![accountId, workspaceId, deviceId].every(id) || !store?.read || !store?.transact) fail('replica_invalid_options');
  const origin = new URL(serverOrigin).origin;
  if (!/^https?:\/\//u.test(origin)) fail('replica_invalid_origin');
  const partition = json([origin, accountId, workspaceId]);
  const stateOf = state => validateState(state ?? initial(partition, deviceId), partition, deviceId);
  let closed = false;
  let syncing = null;
  const check = () => { if (closed) fail('replica_closed'); signal?.throwIfAborted(); };
  const update = work => { check(); return store.transact(partition, current => { const state = stateOf(current); work(state); return state; }); };
  async function getState() { check(); return stateOf(await store.read(partition)); }
  async function request(path, body) {
    check();
    const supplied = typeof headers === 'function' ? await headers() : headers;
    check();
    const response = await fetchImpl(new URL(path, origin), { method: body === undefined ? 'GET' : 'POST', credentials: 'include', cache: 'no-store', redirect: 'error', signal,
      headers: { ...supplied, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    check();
    let result;
    try { result = await response.json(); } catch { fail('replica_invalid_response', response.status); }
    if (!response.ok) {
      const code = typeof result?.code === 'string' && /^[a-z][a-z0-9_]{0,99}$/u.test(result.code) ? result.code : 'replica_http_error';
      throw Object.assign(new Error(code), { code, status: response.status });
    }
    return result;
  }
  function validateBatch(batch, snapshot) {
    if (!batch || !id(batch.epoch) || !sequence(batch.cursor) || !Array.isArray(batch.changes) ||
        (!snapshot && typeof batch.hasMore !== 'boolean') ||
        (batch.through !== undefined && (!sequence(batch.through) || batch.through < batch.cursor)) ||
        (batch.continuation !== undefined && (typeof batch.continuation !== 'string' || batch.continuation.length > 4096 ||
          !batch.continuation || batch.hasMore !== true || !batch.changes.length))) fail('replica_invalid_response');
    if ((batch.accountId !== undefined && batch.accountId !== accountId) || (batch.workspaceId !== undefined && batch.workspaceId !== workspaceId)) fail('replica_partition_mismatch');
    for (const change of batch.changes) {
      changeKey(change);
      if (snapshot ? (change.seq !== undefined && change.seq !== 0) : !sequence(change.seq)) fail('replica_invalid_response');
    }
  }
  function commitSnapshot(epoch, cursor, rows, expected) {
    return update(state => {
      if (expected && (state.epoch !== expected.epoch || state.cursor !== expected.cursor)) fail('replica_concurrent_pull');
      const changedEpoch = state.epoch !== null && state.epoch !== epoch;
      if (state.epoch === epoch && cursor < state.cursor) fail('replica_invalid_cursor');
      if (changedEpoch) {
        for (const entry of state.outbox) { entry.status = 'needs-rebase'; entry.error = 'replica_epoch_changed'; }
        state.history.push({ type: 'epoch-change', previousEpoch: state.epoch, epoch, receipts: state.receipts });
        state.receipts = {};
      }
      state.epoch = epoch;
      state.cursor = cursor;
      state.baseRows = rows;
      state.lastError = null;
      settle(state);
    });
  }
  async function applySnapshot(batch) {
    validateBatch(batch, true);
    if (batch.continuation !== undefined || batch.hasMore || (batch.through !== undefined && batch.through !== batch.cursor)) fail('replica_incomplete_snapshot');
    const rows = {};
    apply(rows, batch.changes);
    return commitSnapshot(batch.epoch, batch.cursor, rows);
  }

  /** Transport pages for a large commit are private until its terminal page.
   * Each normal sync pins a server high-water cursor so ongoing writers cannot
   * prevent the reader from completing. Legacy one-page fixtures need no token. */
  async function receiveDeltas(epoch, start, through, accept) {
    let cursor = start, sequenceSeen = start, continuation, pending = [], pulled = 0;
    do {
      const params = { epoch, after: String(cursor), deviceId };
      if (through !== undefined) params.through = String(through);
      if (continuation !== undefined) params.continuation = continuation;
      const batch = await request('/api/sync/changes?' + new URLSearchParams(params));
      validateBatch(batch, false);
      if (batch.epoch !== epoch) fail('replica_epoch_changed', 409);
      if (through === undefined) through = batch.through;
      else if (batch.through !== through) fail('replica_invalid_cursor');
      for (const change of batch.changes) {
        if (change.seq !== sequenceSeen + 1 || (through !== undefined && change.seq > through)) fail('replica_invalid_sequence');
        sequenceSeen = change.seq;
        pending.push(change);
      }
      if (batch.continuation !== undefined) {
        if (batch.cursor !== cursor || continuation === batch.continuation) fail('replica_invalid_cursor');
        continuation = batch.continuation;
        continue;
      }
      if (batch.cursor !== sequenceSeen || (batch.hasMore && batch.cursor === cursor) ||
          (through !== undefined && batch.hasMore !== (batch.cursor < through))) fail('replica_invalid_cursor');
      if (pending.length) await accept(cursor, batch.cursor, pending);
      pulled += pending.length;
      pending = [];
      continuation = undefined;
      cursor = batch.cursor;
      if (!batch.hasMore) return { cursor, pulled };
    } while (true);
  }

  async function refreshSnapshot() {
    const before = await getState();
    const rows = {};
    let epoch, fence, continuation, terminal;
    do {
      const params = { deviceId };
      if (continuation !== undefined) params.continuation = continuation;
      const batch = await request('/api/sync/snapshot?' + new URLSearchParams(params));
      validateBatch(batch, true);
      if (epoch === undefined) { epoch = batch.epoch; fence = batch.cursor; }
      if (batch.epoch !== epoch || batch.cursor !== fence || (batch.hasMore && batch.continuation === undefined) ||
          (continuation !== undefined && batch.continuation === continuation)) fail('replica_invalid_snapshot');
      apply(rows, batch.changes);
      terminal = batch;
      continuation = batch.continuation;
    } while (continuation !== undefined);

    if (terminal.through !== undefined && terminal.through > fence) {
      const catchup = await receiveDeltas(epoch, fence, terminal.through, (_after, _through, changes) => apply(rows, changes));
      return commitSnapshot(epoch, catchup.cursor, rows, before);
    }
    return commitSnapshot(epoch, fence, rows, before);
  }

  async function pull() {
    const before = await getState();
    if (before.epoch === null) { await refreshSnapshot(); return 0; }
    try {
      const received = await receiveDeltas(before.epoch, before.cursor, undefined, (after, cursor, changes) => update(state => {
        if (state.epoch !== before.epoch || state.cursor !== after) fail('replica_concurrent_pull');
        apply(state.baseRows, changes);
        state.cursor = cursor;
        state.lastError = null;
        settle(state);
      }));
      return received.pulled;
    } catch (error) {
      if (error.status === 409 && /epoch|cursor|snapshot/iu.test(error.code ?? '')) {
        await refreshSnapshot();
        return 0;
      }
      throw error;
    }
  }
  async function enqueueCommand(input) {
    const entry = command(input);
    return update(state => {
      if (state.epoch === null) fail('replica_snapshot_required');
      const previous = state.outbox.find(item => item.operationId === entry.operationId) ?? state.receipts[entry.operationId];
      if (previous) {
        if (previous.path !== entry.path || json(previous.input) !== json(entry.input)) fail('replica_idempotency_conflict');
        return;
      }
      if (state.history.some(item => item.operationId === entry.operationId)) fail('replica_operation_id_reused');
      state.outbox.push({ ...entry, epoch: state.epoch }); project(state);
    });
  }
  async function syncRun() {
    let uploaded = 0; let pulled = 0;
    try {
      pulled += await pull();
      for (let count = 0; count < 100; count++) {
        const state = await getState();
        const entry = state.outbox[0];
        if (!entry) return { status: 'synced', uploaded, pulled };
        if (entry.status === 'acknowledged') return { status: 'waiting-for-changes', uploaded, pulled };
        if (entry.status !== 'pending') return { status: entry.status, uploaded, pulled };
        let receipt;
        try { receipt = await request('/api/sync/command', { epoch: state.epoch, deviceId, operationId: entry.operationId, path: entry.path, input: entry.input }); }
        catch (error) {
          if (error.status === 409 && /epoch/iu.test(error.code ?? '')) { await refreshSnapshot(); return { status: 'needs-rebase', uploaded, pulled }; }
          if ([400, 404, 409, 422].includes(error.status)) {
            await update(current => { const pending = current.outbox.find(item => item.operationId === entry.operationId); if (pending?.status === 'pending') { pending.status = 'conflict'; pending.error = error.code; project(current); } });
            return { status: 'conflict', uploaded, pulled };
          }
          throw error;
        }
        if (!receipt || receipt.epoch !== state.epoch || !sequence(receipt.cursor) || !Object.hasOwn(receipt, 'result')) fail('replica_invalid_receipt');
        await update(current => {
          if (current.epoch !== state.epoch) fail('replica_epoch_changed');
          const pending = current.outbox.find(item => item.operationId === entry.operationId);
          if (!pending) fail('replica_command_missing');
          pending.status = 'acknowledged'; pending.ackCursor = receipt.cursor; pending.result = clone(receipt.result); pending.error = null;
          settle(current);
        });
        uploaded++; pulled += await pull();
      }
      return { status: 'more-pending', uploaded, pulled };
    } catch (error) {
      if (closed || signal?.aborted) throw error;
      const code = typeof error.code === 'string' ? error.code : 'network_unavailable';
      await update(state => { state.lastError = code; });
      return { status: error.status === 401 || error.status === 403 ? 'authentication-required' : 'unavailable', code, uploaded, pulled };
    }
  }
  function syncOnce() {
    check();
    if (!syncing) syncing = syncRun().finally(() => { syncing = null; });
    return syncing;
  }
  function replaceResolution(state, index, next) {
    if (next && (state.outbox.some(item => item.operationId === next.operationId) || state.receipts[next.operationId] || state.history.some(item => item.operationId === next.operationId))) fail('replica_operation_id_reused');
    const [previous] = state.outbox.splice(index, 1, ...(next ? [{ ...next, epoch: state.epoch }] : []));
    state.history.push({ ...previous, resolution: next ? 'replaced' : 'discarded', replacementOperationId: next?.operationId ?? null });
    project(state);
  }

  async function reapplyMetadataConflict(operationId, choice) {
    return update(state => {
      const entry = state.outbox[0];
      const comparison = describeMetadataConflict(state, entry);
      if (entry?.operationId !== operationId || !comparison?.canReapply || choice?.revision !== comparison.revision) fail('replica_conflict_changed', 409);
      const selected = choice.fields;
      if (!Array.isArray(selected) || selected.length === 0 || new Set(selected).size !== selected.length ||
          !selected.every(key => comparison.fields.some(field => field.differs && field.key === key))) fail('replica_invalid_conflict_fields', 400);
      const input = { id: entry.input.id, expectedRevision: comparison.revision };
      for (const field of comparison.fields) input[field.key] = selected.includes(field.key) ? field.local : field.server;
      replaceResolution(state, 0, command({ operationId: choice.replacementOperationId, path: entry.path, input }));
    });
  }

  async function resolveCommand(operationId, replacement = null) {
    const next = replacement === null ? null : command(replacement);
    if (next?.operationId === operationId) fail('replica_operation_id_reused');
    return update(state => {
      const index = state.outbox.findIndex(item => item.operationId === operationId);
      if (index < 0 || !['conflict', 'needs-rebase'].includes(state.outbox[index].status)) fail('replica_resolution_not_required');
      replaceResolution(state, index, next);
    });
  }
  return Object.freeze({ partition, getState, enqueueCommand, syncOnce, refreshSnapshot, applySnapshot, resolveCommand, reapplyMetadataConflict,
    async listRows(table) { return Object.values((await getState()).rows).filter(item => table === undefined || item.table === table); },
    async listOutbox() { return (await getState()).outbox; },
    close() { closed = true; store.close?.(); },
  });
}
