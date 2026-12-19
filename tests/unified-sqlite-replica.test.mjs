import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdirSync, mkdtempSync, rmSync, realpathSync, writeFileSync, symlinkSync, unlinkSync, linkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteReplica, createSqliteReplicaStore, syntheticReplicaRoot } from '../cloud/sync/sqlite-replica.mjs';

const options = { accountId: 'synthetic-account', workspaceId: 'synthetic-workspace', serverOrigin: 'https://replica.invalid', deviceId: 'synthetic-device' };
const project = { table: 'projects', key: { id: 'project-1' }, row: { id: 'project-1', name: 'Before', revision: 1 } };
const command = { operationId: 'durable-edit-1', path: '/api/core/projects/update', input: { id: 'project-1', name: 'Offline edit', expectedRevision: 1 }, projection: [{ ...project, row: { ...project.row, name: 'Offline edit', revision: 2 } }] };
function fixture(t) {
  mkdirSync(syntheticReplicaRoot, { recursive: true });
  const directory = mkdtempSync(path.join(syntheticReplicaRoot, 'replica-'));
  t.after(() => {
    // Recursive cleanup is confined to this test's verified real directory.
    const absolute = path.resolve(directory); const actual = realpathSync.native(absolute);
    assert.equal(path.dirname(absolute).toLowerCase(), path.resolve(syntheticReplicaRoot).toLowerCase());
    assert.equal(actual.toLowerCase(), absolute.toLowerCase());
    assert.match(path.basename(absolute), /^replica-[A-Za-z0-9-]+$/u);
    rmSync(absolute, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });
  return directory;
}
async function seed(directory) {
  const client = createSqliteReplica({ ...options, directory });
  await client.applySnapshot({ epoch: 'epoch-1', cursor: 0, changes: [project] });
  await client.enqueueCommand(command);
  return client;
}

test('native SQLite retains atomic offline projection and outbox across actual process restart', async t => {
  const directory = fixture(t); const client = await seed(directory); client.close();
  const moduleURL = new URL('../cloud/sync/sqlite-replica.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const {createSqliteReplica}=await import(process.argv[1]);
    const client=createSqliteReplica({...JSON.parse(process.argv[3]),directory:process.argv[2]});
    process.stdout.write(JSON.stringify(await client.getState()));client.close();
  `, moduleURL, directory, JSON.stringify(options)], { encoding: 'utf8', windowsHide: true });
  assert.equal(child.status, 0, child.stderr);
  const state = JSON.parse(child.stdout); assert.equal(state.outbox.length, 1); assert.equal(state.outbox[0].operationId, command.operationId);
  assert.equal(Object.values(state.rows)[0].row.name, 'Offline edit'); assert.equal(state.epoch, 'epoch-1');
});

test('a failed updater rolls back both projection and outbox; independent connections see committed state', async t => {
  const directory = fixture(t); const client = await seed(directory); const store = createSqliteReplicaStore({ directory });
  try {
    const before = await store.read(client.partition);
    await assert.rejects(store.transact(client.partition, state => { state.outbox = []; state.rows = {}; throw new Error('synthetic transaction interruption'); }), /synthetic transaction interruption/u);
    assert.deepEqual(await store.read(client.partition), before); assert.deepEqual(await client.getState(), before);
    await assert.rejects(store.transact(client.partition, async state => state), { code: 'replica_async_transaction_forbidden' });
    assert.deepEqual(await client.getState(), before);
    await store.transact(client.partition, state => ({ ...state, lastError: 'synthetic_observation' }));
    assert.equal((await client.getState()).lastError, 'synthetic_observation');
  } finally { store.close(); client.close(); }
});

test('SQLite stores JSON metadata only with WAL and FULL durability, exposing no attachment or SQL API', async t => {
  const directory = fixture(t); const client = await seed(directory); client.close();
  const database = new DatabaseSync(path.join(directory, 'replica.sqlite'), { readOnly: true });
  try {
    assert.equal(database.prepare('PRAGMA application_id').get().application_id, 0x45525031);
    assert.equal(database.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(database.prepare('SELECT typeof(payload) AS kind,json_valid(payload) AS valid FROM replica_partitions').get().kind, 'text');
    assert.equal(database.prepare('SELECT json_valid(payload) AS valid FROM replica_partitions').get().valid, 1);
    assert.deepEqual(database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(item => item.name), ['replica_partitions']);
  } finally { database.close(); }
  const store = createSqliteReplicaStore({ directory });
  try { assert.deepEqual(Object.keys(store).sort(), ['close', 'read', 'transact']); } finally { store.close(); }
});

test('account partitions remain separated within the same native store', async t => {
  const directory = fixture(t); const client = await seed(directory); const other = createSqliteReplica({ ...options, accountId: 'another-account', directory });
  try { assert.deepEqual(await other.listRows(), []); assert.deepEqual(await other.listOutbox(), []); assert.equal((await client.listOutbox()).length, 1); }
  finally { other.close(); client.close(); }
});

test('arbitrary, relative, traversal, root and real data destinations fail before filesystem admission', () => {
  for (const directory of [undefined, 'data', path.resolve('data'), syntheticReplicaRoot, path.join(syntheticReplicaRoot, '..', 'data'), path.join(syntheticReplicaRoot, 'data'), path.join(syntheticReplicaRoot, 'replica-safe', 'data')]) {
    assert.throws(() => createSqliteReplicaStore({ directory }), { code: 'replica_synthetic_path_required' });
  }
});

test('unowned SQLite files and foreign directories cannot be adopted', t => {
  const directory = fixture(t); writeFileSync(path.join(directory, 'replica.sqlite'), 'not an admitted replica');
  assert.throws(() => createSqliteReplicaStore({ directory }), { code: 'replica_unowned_database' });
  const foreign = fixture(t); writeFileSync(path.join(foreign, 'app.sqlite'), 'synthetic foreign database');
  assert.throws(() => createSqliteReplicaStore({ directory: foreign }), { code: 'replica_foreign_directory' });
});

test('directory junctions and symbolic links are rejected', t => {
  const target = fixture(t); const link = path.join(syntheticReplicaRoot, `replica-link-${path.basename(target)}`);
  try { symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) { t.skip(`Link creation unavailable: ${error.code}`); return; } throw error; }
  try { assert.throws(() => createSqliteReplicaStore({ directory: link }), { code: 'replica_link_forbidden' }); }
  finally { unlinkSync(link); }
});

test('hard linked database files are rejected before SQLite opens them', t => {
  const directory = fixture(t); const original = path.join(directory, 'replica.sqlite'); const duplicate = path.join(directory, 'replica.sqlite-wal');
  writeFileSync(original, 'synthetic linked bytes');
  try { linkSync(original, duplicate); }
  catch (error) { if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) { t.skip(`Hard links unavailable: ${error.code}`); return; } throw error; }
  assert.throws(() => createSqliteReplicaStore({ directory }), { code: 'replica_link_forbidden' });
});

test('server response loss remains replay-safe after native restart', async t => {
  const directory = fixture(t); let commits = 0; let requests = 0;
  const fetchImpl = async (url, init) => {
    if (new URL(url).pathname === '/api/sync/changes') return new Response(JSON.stringify({ epoch: 'epoch-1', cursor: commits, hasMore: false, changes: commits && Number(new URL(url).searchParams.get('after')) === 0 ? [{ ...command.projection[0], seq: 1 }] : [] }));
    const input = JSON.parse(init.body); assert.equal(input.operationId, command.operationId); requests++;
    if (!commits) { commits++; throw new TypeError('synthetic lost acknowledgement'); }
    return new Response(JSON.stringify({ epoch: 'epoch-1', cursor: 1, result: { id: 'project-1' } }));
  };
  let client = createSqliteReplica({ ...options, directory, fetchImpl });
  try {
    await client.applySnapshot({ epoch: 'epoch-1', cursor: 0, changes: [project] }); await client.enqueueCommand(command);
    assert.equal((await client.syncOnce()).status, 'unavailable'); client.close();
    client = createSqliteReplica({ ...options, directory, fetchImpl });
    assert.equal((await client.syncOnce()).status, 'synced'); assert.equal(commits, 1); assert.equal(requests, 2); assert.deepEqual(await client.listOutbox(), []);
  } finally { client.close(); }
});

test('restore epoch quarantine persists across native restart and cannot silently resurrect a queued write', async t => {
  const directory = fixture(t); let client = await seed(directory);
  await client.applySnapshot({ epoch: 'restored-epoch', cursor: 0, changes: [{ ...project, row: { ...project.row, name: 'Restored authoritative state' } }] });
  client.close(); let writes = 0;
  client = createSqliteReplica({ ...options, directory, fetchImpl: async (url, init) => {
    if (init.method === 'POST') writes++;
    return new Response(JSON.stringify({ epoch: 'restored-epoch', cursor: 0, hasMore: false, changes: [] }));
  } });
  try {
    assert.equal((await client.syncOnce()).status, 'needs-rebase'); assert.equal(writes, 0);
    const pending = (await client.listOutbox())[0];
    assert.equal(pending.epoch, 'epoch-1'); assert.equal(pending.projection[0].row.name, 'Offline edit');
    assert.equal((await client.listRows())[0].row.name, 'Restored authoritative state');
  } finally { client.close(); }
});
