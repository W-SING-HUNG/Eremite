import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { runSyncRequest } from '../cloud/sync/service.mjs';
import { syncEntries } from '../cloud/http/sync-entries.mjs';
import { fileFixture } from './cloud-files-fixture.mjs';

const fixture = await fileFixture();
const host = { database: fixture.db, identity: fixture.identity, state: { runtime: fixture.runtime } };
const [primary, foreign] = fixture.sessions;
const deviceA = randomUUID(), deviceB = randomUUID(), deviceOther = randomUUID();
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const body = bytes => (async function* () { yield bytes; })();
let checks = 0;
const equal = (actual, expected, message) => { assert.deepEqual(actual, expected, message); checks++; };
const ok = (value, message) => { assert.ok(value, message); checks++; };

function sync(operation, context, input) {
  const entry = syncEntries.find(entry => entry.operation === operation);
  const query = entry.method === 'GET' ? '?' + new URLSearchParams(input) : '';
  const request = new Request('https://fixture.example.test' + entry.path + query, { method: entry.method });
  return runSyncRequest(host, context, request, entry, entry.method === 'POST' ? input : {});
}
function changes(deviceId, epoch, after, context = primary.context) {
  return sync('changes', context, { deviceId, epoch, after: String(after) });
}

try {
  sync('device', primary.context, { deviceId: deviceA });
  sync('device', primary.context, { deviceId: deviceB });
  sync('device', foreign.context, { deviceId: deviceOther });
  const before = sync('snapshot', primary.context, { deviceId: deviceB });
  const bytes = Buffer.from('Synthetic fixed version A\n');
  const upload = {
    idempotencyKey: randomUUID(), fileName: 'fixed-version.txt',
    byteSize: bytes.length, expectedSha256: hash(bytes),
  };

  await assert.rejects(primary.files.upload({ ...upload, expectedSha256: '0'.repeat(64) }, body(bytes)), { code: 'file_sha_mismatch' });
  checks++;
  equal(changes(deviceB, before.epoch, before.cursor).changes, [], 'failed publication has no visible metadata');

  const first = await primary.files.upload({ ...upload, idempotencyKey: randomUUID() }, body(bytes));
  const published = changes(deviceB, before.epoch, before.cursor);
  for (const table of ['content_items', 'file_assets', 'file_blobs', 'file_versions']) {
    ok(published.changes.some(change => change.table === table && change.row), 'file publication includes ' + table);
  }
  equal(fixture.db.prepare('SELECT count(DISTINCT first_seq) AS n FROM workspace_sync_changes WHERE workspace_id=? AND seq>?').get(primary.context.workspaceId, before.cursor).n, 1, 'published file graph is one transaction');
  const publicBlob = published.changes.find(change => change.table === 'file_blobs').row;
  equal(publicBlob.sha256, hash(bytes));
  equal(Object.keys(publicBlob).sort(), ['byte_size', 'id', 'sha256'], 'projection excludes paths and raw bytes');
  equal(changes(deviceOther, before.epoch, 0, foreign.context).changes, [], 'unrelated Workspace never receives metadata');

  const later = Buffer.from('Synthetic fixed version B\n');
  const replacement = await primary.files.replace({
    contentId: first.contentId, expectedVersionId: first.versionId,
    idempotencyKey: randomUUID(), fileName: 'fixed-version.txt', byteSize: later.length, expectedSha256: hash(later),
  }, body(later));
  const update = changes(deviceA, before.epoch, published.cursor);
  ok(update.changes.some(change => change.table === 'file_versions' && change.row.id === replacement.versionId));
  ok(update.changes.some(change => change.table === 'file_assets' && change.row.current_version_id === replacement.versionId));
  const old = await primary.files.openRead({ contentId: first.contentId, versionId: first.versionId });
  try {
    const actual = Buffer.alloc(bytes.length);
    await old.handle.read(actual, 0, actual.length, 0);
    equal(hash(actual), hash(bytes), 'previous immutable version remains readable and hash-matched');
  } finally { await old.release(); }

  await assert.rejects(primary.files.replace({
    contentId: first.contentId, expectedVersionId: first.versionId,
    idempotencyKey: randomUUID(), fileName: 'fixed-version.txt', byteSize: bytes.length,
  }, body(bytes)), { code: 'revision_conflict' });
  checks++;
  equal(changes(deviceB, before.epoch, update.cursor).changes, [], 'stale head creates no version or change record');
  console.log(JSON.stringify({ test: 'unified-file-sync', checks, data: 'synthetic', versionBytes: 'fixed-version SHA-256 matched', scope: 'same file owner service and Workspace change projection' }));
} finally { fixture.cleanup(); }

