import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request } from 'node:https';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { handleCloudRequest } from '../cloud/http/handler.mjs';
import { fileFixture } from './cloud-files-fixture.mjs';
import { docxFixture } from './document-fixtures.mjs';
import { managedToolFixture } from './managed-native-tool-fixture.mjs';
import { writePdfFixture } from './pdf-tools-fixture.mjs';

const release = 'e'.repeat(64), proxyToken = 'c'.repeat(64), origin = 'https://managed-tools.test';
const identity = { sourceSha256: release, artifactSha256: 'a'.repeat(64), cloudLockSha256: 'b'.repeat(64),
  node: process.versions.node, openssl: process.versions.openssl, sqlite: process.versions.sqlite };
const fixture = await fileFixture({ applicationIdentity: identity });
const symbol = Symbol.for('eremite.cloud.host.v1'), previous = globalThis[symbol];
const credentials = JSON.parse(readFileSync(fixture.authFile)).tokens;
const route = '/api/workspace/host-tools';
let worker, dispatches = 0, entered;
const runtime = { ...fixture.runtime, applicationIdentity: identity };
const actors = fixture.sessions.slice(0, 2).map(({ context, files }, index) => ({
  device: randomUUID(), files, context, headers: {
    cookie: '__Host-eremite_session=' + credentials[index], origin,
    'x-eremite-csrf': fixture.identity.csrfToken(context), 'x-eremite-client-release': release,
    host: 'managed-tools.test', 'x-forwarded-host': 'managed-tools.test', 'x-forwarded-for': '192.0.2.42',
    'x-forwarded-proto': 'https', 'x-forwarded-port': '443', 'x-eremite-proxy-token': proxyToken,
  },
}));
async function call(actor, pathname, input, extra = {}) {
  const response = await handleCloudRequest(new Request(origin + pathname, {
    method: input === undefined ? 'GET' : 'POST', headers: { ...actor.headers, ...extra,
      ...(input === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(input === undefined ? {} : { body: JSON.stringify(input) }),
  }));
  return { status: response.status, value: await response.json() };
}
try {
  worker = await managedToolFixture(fixture.temporary, {
    dataRoot: fixture.directory, artifactRoot: path.join(fixture.temporary, 'artifact'),
  });
  await assert.rejects(worker.wrongPin().availability(new AbortController().signal), /native_executor_unavailable/u);
  const deniedWorker = await new Promise((resolve, reject) => {
    const probe = request(worker.origin + '/availability', { ca: readFileSync(worker.certificate) }, reply => {
      reply.resume(); resolve(reply.statusCode);
    });
    probe.once('error', reject); probe.end();
  });
  assert.equal(deniedWorker, 403);
  globalThis[symbol] = { target: 'cloud', runtime, keyring: { activeKeyId: 'v1', keys: { v1: Buffer.alloc(32, 19) } },
    http: { publicOrigin: origin, proxyToken }, managedNativeTools: {
      ...worker.executor, run(args) { dispatches++; entered?.(); return worker.executor.run(args); },
    } };
  for (const actor of actors) {
    assert.equal((await call(actor, '/api/sync/device', { deviceId: actor.device })).status, 200);
    const snapshot = await call(actor, '/api/sync/snapshot?deviceId=' + actor.device);
    assert.equal(snapshot.status, 200, JSON.stringify(snapshot.value));
    actor.headers['x-eremite-sync-device'] = actor.device;
    actor.headers['x-eremite-sync-epoch'] = snapshot.value.epoch;
  }
  const [first, second] = actors;
  assert.equal((await call(first, '/api/session')).value.workspaceTools, 'host');
  const available = await call(first, route);
  assert.equal(available.status, 200, JSON.stringify(available.value));
  assert.equal(available.value.pdf.available, true);
  assert.equal(available.value.converter.engines.find(engine => engine.id === 'libreoffice').status, 'ready');
  const pdfFile = path.join(fixture.temporary, 'managed-test.pdf');
  await writePdfFixture(pdfFile, [{ label: 'A', width: 200, height: 300 }, { label: 'B', width: 300, height: 400 }]);
  const upload = (actor, fileName, bytes) =>
    actor.files.upload({ fileName, idempotencyKey: randomUUID(), byteSize: bytes.length }, Readable.from([bytes]));
  const split = await upload(first, 'managed-test.pdf', readFileSync(pdfFile));
  const word = await upload(second, 'managed-test.docx', await docxFixture());
  const command = { action: 'begin', confirmed: true, operationId: randomUUID(), toolId: 'core.pdf-tools',
    references: [{ id: split.contentId, versionId: split.versionId }], projectId: null, folderId: null,
    values: { operation: 'pdf.split', splitEvery: '1' } };
  assert.equal((await call(first, route, { ...command, confirmed: false })).status, 403);
  assert.equal((await call(first, route, command, { 'x-eremite-csrf': 'no-authority' })).status, 403);
  assert.equal((await call(second, route, command)).status, 404);
  assert.equal((await call(first, route, command, { 'x-eremite-native-executor': 'forged' })).status, 403);
  assert.equal((await call(first, '/api/workspace/native-tools/publish', command)).status, 403);
  assert.equal(dispatches, 0);

  let resolveStarted;
  const started = new Promise(resolve => { resolveStarted = resolve; });
  entered = resolveStarted;
  const firstRequest = call(first, route, command);
  await Promise.race([started, firstRequest.then(reply => { throw new Error(JSON.stringify(reply)); })]);
  const running = await call(first, route, command);
  assert.equal(running.value.status, 'running', JSON.stringify(running));
  assert.deepEqual(Object.keys(running.value).sort(), ['errorCode', 'id', 'status']);
  const splitResult = await firstRequest;
  assert.equal(splitResult.value.id, running.value.id);
  assert.equal(splitResult.value.status, 'completed', JSON.stringify(splitResult));
  assert.equal((await call(first, route, command)).value.id, splitResult.value.id);
  assert.equal(dispatches, 1);
  const receipt = id => JSON.parse(fixture.db.prepare('SELECT output_payload_json FROM automation_runs WHERE id=?').get(id).output_payload_json);
  assert.equal(receipt(splitResult.value.id).outputs.length, 2);
  assert.equal(receipt(splitResult.value.id).supplier.engine.id, 'qpdf');
  assert.equal((await call(second, route, { action: 'status', runId: splitResult.value.id })).status, 404);

  const converted = await call(second, route, { ...command, operationId: randomUUID(), toolId: 'core.file-converter',
    references: [{ id: word.contentId, versionId: word.versionId }], values: { conversionId: 'docx-to-pdf', profile: 'standard' } });
  assert.equal(converted.value.status, 'completed', JSON.stringify(converted));
  assert.equal(receipt(converted.value.id).supplier.engine.id, 'libreoffice');
  assert.equal((await call(first, '/api/sync/revoke', { deviceId: first.device })).status, 200);
  assert.equal((await call(first, route, { ...command, operationId: randomUUID() })).status, 404);
  assert.equal(dispatches, 2);
  assert.deepEqual(fixture.db.prepare('PRAGMA foreign_key_check').all(), []);
  console.log(JSON.stringify({ test: 'workspace-managed-tools', pinnedLoopbackTLS: true, workerCapabilityRequired: true,
    realQpdf: true, realLibreOffice: true, concurrentReplayDispatchedOnce: true, accountIsolation: true,
    explicitConfirmation: true, deviceRevocation: true, supplierResults: true, syntheticOnly: true }));
} finally {
  await worker?.close();
  if (previous === undefined) delete globalThis[symbol]; else globalThis[symbol] = previous;
  fixture.cleanup();
}
