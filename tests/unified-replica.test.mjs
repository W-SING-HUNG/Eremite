import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryReplica, createMemoryReplicaStore, describeMetadataConflict } from '../cloud/sync/replica.mjs';
import { createIndexedReplicaStore } from '../cloud/sync/indexed-replica.mjs';

const options = { accountId: 'account-a', workspaceId: 'workspace-a', serverOrigin: 'https://eremite.invalid', deviceId: 'device-a' };
const row = (title = 'Original', revision = 1, details = {}) => ({ table: 'projects', key: 'project-a', row: { id: 'project-a', name: title, revision, ...details } });
const snapshot = (changes = [row()], cursor = 0, epoch = 'epoch-1') => ({ epoch, cursor, changes });
const edit = (operationId = 'operation-1', name = 'Edited', expectedRevision = 1) => ({ operationId, path: '/api/core/projects/update', input: { id: 'project-a', name, expectedRevision }, projection: [row(name, expectedRevision + 1)] });
const response = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function server() {
  let epoch = 'epoch-1'; let cursor = 0; let current = row(); let online = true; let loseNextResponse = false; let failPullAfterCommit = false;
  const changes = []; const receipts = new Map(); const received = []; let commits = 0;
  return {
    received, get commits() { return commits; }, get current() { return current; },
    offline(value = true) { online = !value; }, loseNextResponse() { loseNextResponse = true; }, failPullAfterCommit() { failPullAfterCommit = true; },
    restore() { epoch = 'epoch-2'; cursor = 0; current = row('Restored', 1); changes.length = 0; receipts.clear(); },
    remoteChange(name, details) { current = row(name, current.row.revision + 1, details); changes.push({ ...current, seq: ++cursor }); },
    async fetch(url, init) {
      if (!online) throw new TypeError('offline');
      assert.equal(init.credentials, 'include'); assert.equal(init.redirect, 'error');
      const parsed = new URL(url);
      if (parsed.pathname === '/api/sync/snapshot') return response(snapshot([current], cursor, epoch));
      if (parsed.pathname === '/api/sync/changes') {
        if (failPullAfterCommit && commits) { failPullAfterCommit = false; throw new TypeError('lost changes response'); }
        if (parsed.searchParams.get('epoch') !== epoch) return response({ code: 'sync_epoch_mismatch' }, 409);
        return response({ epoch, cursor, hasMore: false, changes: changes.filter(change => change.seq > Number(parsed.searchParams.get('after'))) });
      }
      assert.equal(parsed.pathname, '/api/sync/command');
      const command = JSON.parse(init.body); received.push(command);
      if (command.epoch !== epoch) return response({ code: 'sync_epoch_mismatch' }, 409);
      if (receipts.has(command.operationId)) return response(receipts.get(command.operationId));
      if (command.input.expectedRevision !== current.row.revision) return response({ code: 'revision_conflict' }, 409);
      const { description, color } = command.input;
      current = row(command.input.name, current.row.revision + 1, { ...(description === undefined ? {} : { description }), ...(color === undefined ? {} : { color }) }); changes.push({ ...current, seq: ++cursor }); commits++;
      const result = { epoch, cursor, result: current.row }; receipts.set(command.operationId, result);
      if (loseNextResponse) { loseNextResponse = false; throw new TypeError('response lost after server commit'); }
      return response(result);
    },
  };
}

test('projection and outbox commit atomically; failed projection cannot partially save', async () => {
  const store = createMemoryReplicaStore(); const client = createMemoryReplica({ ...options, store });
  await client.applySnapshot(snapshot());
  await client.enqueueCommand(edit());
  assert.equal((await client.listRows())[0].row.name, 'Edited');
  assert.equal((await client.listOutbox()).length, 1);
  const before = await client.getState();
  await assert.rejects(client.enqueueCommand({ ...edit('bad'), projection: [{ table: '../secrets', key: 'x', row: {} }] }), { code: 'replica_invalid_change' });
  assert.deepEqual(await client.getState(), before);
  await assert.rejects(store.transact(client.partition, current => { current.outbox = []; throw new Error('quota failure'); }), /quota failure/u);
  assert.deepEqual(await client.getState(), before);
});

test('offline restart retains data and uses the same operation ID after a lost server response', async () => {
  const service = server(); const store = createMemoryReplicaStore();
  const client = createMemoryReplica({ ...options, store, fetchImpl: service.fetch });
  await client.refreshSnapshot(); await client.enqueueCommand(edit()); service.offline();
  assert.equal((await client.syncOnce()).status, 'unavailable');
  const restarted = createMemoryReplica({ ...options, store, fetchImpl: service.fetch });
  assert.equal((await restarted.listRows())[0].row.name, 'Edited'); service.offline(false); service.loseNextResponse();
  assert.equal((await restarted.syncOnce()).status, 'unavailable');
  assert.equal(service.commits, 1); assert.equal((await restarted.listOutbox())[0].operationId, 'operation-1');
  service.remoteChange('Another later edit'); // The old receipt cursor can be behind our new pull cursor.
  assert.equal((await restarted.syncOnce()).status, 'synced');
  assert.equal(service.commits, 1); assert.deepEqual(service.received.map(item => item.operationId), ['operation-1', 'operation-1']);
  assert.equal((await restarted.listOutbox()).length, 0);
  assert.equal((await restarted.listRows())[0].row.name, 'Another later edit');
});

test('acknowledgement never skips unread changes and survives restart without another POST', async () => {
  const service = server(); const store = createMemoryReplicaStore();
  const client = createMemoryReplica({ ...options, store, fetchImpl: service.fetch });
  await client.refreshSnapshot(); await client.enqueueCommand(edit()); service.failPullAfterCommit();
  assert.equal((await client.syncOnce()).status, 'unavailable');
  const saved = await client.getState(); assert.equal(saved.cursor, 0); assert.equal(saved.outbox[0].status, 'acknowledged');
  const restarted = createMemoryReplica({ ...options, store, fetchImpl: service.fetch });
  assert.equal((await restarted.syncOnce()).status, 'synced');
  assert.equal(service.received.length, 1); assert.equal((await restarted.getState()).cursor, 1);
});

test('conflicting edit is retained with its projection; dependent queue does not replay', async () => {
  const service = server(); const client = createMemoryReplica({ ...options, fetchImpl: service.fetch });
  await client.refreshSnapshot(); await client.enqueueCommand(edit()); await client.enqueueCommand(edit('operation-2', 'Second local edit', 2));
  service.remoteChange('Other device');
  assert.equal((await client.syncOnce()).status, 'conflict');
  const queue = await client.listOutbox(); assert.equal(queue[0].error, 'revision_conflict'); assert.equal(queue[0].projection[0].row.name, 'Edited');
  assert.equal(queue[1].status, 'pending'); assert.equal(service.received.length, 1);
  assert.equal((await client.listRows())[0].row.name, 'Other device', 'blocked optimistic descendants cannot conceal the server version');
  assert.equal((await client.syncOnce()).status, 'conflict'); assert.equal(service.received.length, 1);
  await assert.rejects(client.resolveCommand('operation-1', edit()), { code: 'replica_operation_id_reused' });
  await client.resolveCommand('operation-1', edit('operation-3', 'Explicit merged edit', 2));
  assert.equal((await client.syncOnce()).status, 'conflict'); // Dependent command's old revision must be reviewed too.
  assert.equal(service.current.row.name, 'Explicit merged edit');
  assert.equal((await client.getState()).history[0].projection[0].row.name, 'Edited');
});

test('server restore epoch quarantines every queued command and preserves originals for explicit rebase', async () => {
  const service = server(); const store = createMemoryReplicaStore(); const client = createMemoryReplica({ ...options, store, fetchImpl: service.fetch });
  await client.refreshSnapshot(); await client.enqueueCommand(edit()); service.restore();
  assert.equal((await client.syncOnce()).status, 'needs-rebase'); assert.equal(service.received.length, 0);
  assert.equal((await client.listRows())[0].row.name, 'Restored'); assert.equal((await client.listOutbox())[0].epoch, 'epoch-1');
  const restarted = createMemoryReplica({ ...options, store, fetchImpl: service.fetch });
  assert.equal((await restarted.syncOnce()).status, 'needs-rebase');
  await assert.rejects(restarted.reapplyMetadataConflict('operation-1', { replacementOperationId: 'new', revision: 1, fields: ['name'] }), { code: 'replica_conflict_changed' });
  await restarted.resolveCommand('operation-1', edit('after-review'));
  assert.equal((await restarted.syncOnce()).status, 'synced'); assert.equal(service.received[0].epoch, 'epoch-2');
});

test('selected metadata fields are reapplied against the confirmed revision without overwriting other fields', async () => {
  const service = server(); const store = createMemoryReplicaStore();
  const client = createMemoryReplica({ ...options, store, fetchImpl: service.fetch });
  await client.refreshSnapshot();
  const pending = edit('offline-edit', 'Local name');
  await client.enqueueCommand({ ...pending, input: { ...pending.input, description: 'Local description' } });
  service.remoteChange('Server name', { description: 'New server description', color: 'teal' });
  assert.equal((await client.syncOnce()).status, 'conflict');
  let state = await client.getState();
  let comparison = describeMetadataConflict(state, state.outbox[0]);
  assert.equal(comparison.canReapply, true);
  assert.deepEqual(comparison.fields[0], { key: 'name', label: '名称', local: 'Local name', server: 'Server name', differs: true });
  const choice = { replacementOperationId: 'reapplied', revision: comparison.revision, fields: ['name'] };
  await assert.rejects(client.reapplyMetadataConflict('offline-edit', { ...choice, fields: ['name', 'expectedRevision'] }), { code: 'replica_invalid_conflict_fields' });
  service.remoteChange('Newer server name', { description: 'Newer server description', color: 'teal' });
  await client.syncOnce();
  await assert.rejects(client.reapplyMetadataConflict('offline-edit', choice), { code: 'replica_conflict_changed' });
  state = await client.getState();
  comparison = describeMetadataConflict(state, state.outbox[0]);
  await client.reapplyMetadataConflict('offline-edit', { ...choice, revision: comparison.revision });
  const reopened = createMemoryReplica({ ...options, store, fetchImpl: service.fetch });
  assert.equal((await reopened.syncOnce()).status, 'synced');
  assert.equal(service.commits, 1);
  assert.deepEqual(service.current.row, { id: 'project-a', name: 'Local name', revision: 4, description: 'Newer server description', color: 'teal' });
  const recovered = (await reopened.getState()).history[0];
  assert.equal(recovered.resolution, 'replaced');
  assert.equal(recovered.replacementOperationId, 'reapplied');
  assert.equal(recovered.input.description, 'Local description');
});

test('account and server partitions cannot read each other; changing device identity cannot adopt an outbox', async () => {
  const store = createMemoryReplicaStore(); const client = createMemoryReplica({ ...options, store });
  await client.applySnapshot(snapshot()); await client.enqueueCommand(edit());
  const otherAccount = createMemoryReplica({ ...options, accountId: 'account-b', store });
  const otherOrigin = createMemoryReplica({ ...options, serverOrigin: 'https://other.invalid', store });
  assert.deepEqual(await otherAccount.listRows(), []); assert.deepEqual(await otherAccount.listOutbox(), []); assert.deepEqual(await otherOrigin.listRows(), []);
  await assert.rejects(createMemoryReplica({ ...options, deviceId: 'device-b', store }).getState(), { code: 'replica_partition_mismatch' });
  await assert.rejects(client.applySnapshot({ ...snapshot(), accountId: 'account-b' }), { code: 'replica_partition_mismatch' });
});

test('AI, Provider, file binary, native Tool and unknown commands never enter automatic replay', async () => {
  const client = createMemoryReplica(options); await client.applySnapshot(snapshot());
  for (const path of ['/api/ai', '/api/core/ai/send', '/api/tools/run', '/api/files/upload', '/api/core/actions/execute', '/api/core/projects/create?tool=1']) {
    await assert.rejects(client.enqueueCommand({ ...edit(), path }), { code: 'replica_command_not_queueable' });
  }
  assert.deepEqual(await client.listOutbox(), []);
});

test('tombstones and multi-row changes apply atomically, including canonical composite keys', async () => {
  let page = 0;
  const fetchImpl = async () => response(page++ === 0
    ? { epoch: 'epoch-1', cursor: 2, hasMore: true, changes: [{ seq: 1, ...row('Changed', 2) }, { seq: 2, table: 'action_tags', key: { tag_id: 'tag-a', action_id: 'action-a' }, row: { action_id: 'action-a', tag_id: 'tag-a' } }] }
    : { epoch: 'epoch-1', cursor: 4, hasMore: false, changes: [{ seq: 3, table: 'action_tags', key: { action_id: 'action-a', tag_id: 'tag-a' }, row: null }, { seq: 4, table: 'projects', key: 'project-a', row: null }] });
  const client = createMemoryReplica({ ...options, fetchImpl }); await client.applySnapshot(snapshot());
  assert.equal((await client.syncOnce()).status, 'synced'); assert.deepEqual(await client.listRows(), []); assert.equal((await client.getState()).cursor, 4);
});

test('invalid batches do not advance the cursor or partially change the replica', async () => {
  const client = createMemoryReplica({ ...options, fetchImpl: async () => response({ epoch: 'epoch-1', cursor: 2, hasMore: false, changes: [{ seq: 2, ...row('Must roll back') }, { seq: 1, ...row('Out of order') }] }) });
  await client.applySnapshot(snapshot());
  assert.equal((await client.syncOnce()).code, 'replica_invalid_sequence'); assert.equal((await client.getState()).cursor, 0); assert.equal((await client.listRows())[0].row.name, 'Original');
});

test('identical enqueue is idempotent, changed intent rejected, concurrent sync coalesces', async () => {
  const service = server(); const client = createMemoryReplica({ ...options, fetchImpl: service.fetch });
  await client.refreshSnapshot(); await client.enqueueCommand(edit()); await client.enqueueCommand(edit());
  assert.equal((await client.listOutbox()).length, 1);
  await assert.rejects(client.enqueueCommand(edit('operation-1', 'different')), { code: 'replica_idempotency_conflict' });
  const results = await Promise.all([client.syncOnce(), client.syncOnce()]); assert.deepEqual(results[0], results[1]); assert.equal(service.received.length, 1);
  await client.enqueueCommand(edit()); assert.equal((await client.listOutbox()).length, 0);
});

test('authentication failure retains durable work; no optimistic success or secret response is stored', async () => {
  const client = createMemoryReplica({ ...options, fetchImpl: async () => response({ code: 'identity_required', detail: 'private response body' }, 401) });
  await client.applySnapshot(snapshot()); await client.enqueueCommand(edit());
  assert.equal((await client.syncOnce()).status, 'authentication-required'); assert.equal((await client.listOutbox()).length, 1);
  assert.doesNotMatch(JSON.stringify(await client.getState()), /private response body/u);
});

test('IndexedDB absence is explicit; it never silently falls back to volatile memory', async () => {
  await assert.rejects(createIndexedReplicaStore({ indexedDB: null }), { code: 'replica_storage_unavailable' });
});
