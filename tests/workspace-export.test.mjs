import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fileFixture } from './cloud-files-fixture.mjs';
import { handleCloudRequest } from '../cloud/http/handler.mjs';
import { submitTicket } from '../cloud/modules/support.mjs';

const release = 'b'.repeat(64);
const proxy = 'a'.repeat(64);
const origin = 'https://workspace-export.example.test';
const fixture = await fileFixture({ applicationIdentity: { sourceSha256: release, artifactSha256: release, cloudLockSha256: release,
  node: process.versions.node, openssl: process.versions.openssl, sqlite: process.versions.sqlite } });
const [owner, other] = fixture.sessions;
const { tokens } = JSON.parse(readFileSync(fixture.authFile, 'utf8'));
const hostKey = Symbol.for('eremite.cloud.host.v1');
const previous = globalThis[hostKey];
globalThis[hostKey] = { target: 'cloud', runtime: fixture.runtime, artifactRoot: fileURLToPath(new URL('../', import.meta.url)),
  keyring: { activeKeyId: 'v1', keys: { v1: Buffer.alloc(32, 19) } }, http: { publicOrigin: origin, proxyToken: proxy },
  admissionPolicy: { mode: 'synthetic', policyVersion: 'synthetic-v1' } };

function request(path, { as = 0, prepare = false, ticket, site = 'same-origin', signed = true } = {}) {
  const headers = { Host: new URL(origin).host, 'X-Forwarded-Host': new URL(origin).host, 'X-Forwarded-Proto': 'https',
    'X-Forwarded-Port': '443', 'X-Forwarded-For': '192.0.2.9', 'X-Eremite-Proxy-Token': proxy, 'Sec-Fetch-Site': site };
  if (as !== null) headers.Cookie = '__Host-eremite_session=' + tokens[as] + (ticket ? '; ' + ticket : '');
  if (prepare) Object.assign(headers, { Origin: origin, 'Content-Type': 'application/json', 'X-Eremite-Client-Release': release,
    'X-Eremite-CSRF': signed ? fixture.identity.csrfToken(fixture.sessions[as].context) : 'invalid' });
  return handleCloudRequest(new Request(origin + path, { method: prepare ? 'POST' : 'GET', headers,
    ...(prepare ? { body: JSON.stringify({ confirmed: true }) } : {}) }));
}
const preparePath = '/api/account/export/prepare';
const archivePath = '/api/account/export/archive';
async function prepare() {
  const response = await request(preparePath, { prepare: true });
  assert.equal(response.status, 200, await response.clone().text());
  assert.match(response.headers.get('set-cookie'), /Secure; HttpOnly; SameSite=Strict; Max-Age=90/u);
  return response.headers.get('set-cookie').split(';')[0];
}

function unpack(buffer) {
  const files = new Map();
  let offset = 0;
  for (;;) {
    const header = buffer.subarray(offset, offset + 512);
    assert.equal(header.length, 512);
    if (header.every(byte => !byte)) {
      assert.ok(buffer.subarray(offset).length === 1024 && buffer.subarray(offset).every(byte => !byte));
      return files;
    }
    const name = header.subarray(0, 100).toString('ascii').split('\0')[0];
    assert.equal(header.toString('ascii', 257, 265), 'ustar\0' + '00');
    assert.ok(!files.has(name));
    const checksum = Number.parseInt(header.toString('ascii', 148, 154), 8);
    const checksumBytes = Buffer.from(header);
    checksumBytes.fill(32, 148, 156);
    assert.equal(checksum, checksumBytes.reduce((sum, byte) => sum + byte, 0));
    const length = Number.parseInt(header.toString('ascii', 124, 135), 8);
    assert.ok(Number.isSafeInteger(length) && length >= 0);
    files.set(name, buffer.subarray(offset + 512, offset + 512 + length));
    offset += 512 + Math.ceil(length / 512) * 512;
  }
}

try {
  fixture.db.prepare('INSERT INTO identity_account_contacts (user_id,email,verified_at) VALUES (?,?,?)')
    .run(owner.context.userId, 'export@sample.test', Date.now());
  const input = Buffer.alloc(160_003, 31);
  const body = async function* stream(bytes) { yield bytes; };
  const upload = (service, bytes, fileName) => service.files.upload({ idempotencyKey: randomUUID(), byteSize: bytes.length, fileName }, body(bytes));
  const first = await upload(owner, input, 'historical.txt');
  const head = await owner.files.replace({ idempotencyKey: randomUUID(), contentId: first.contentId, expectedVersionId: first.versionId,
    byteSize: 3, fileName: 'latest.txt' }, body(Buffer.from('new')));
  await upload(owner, input, 'duplicate.txt');
  const foreign = await upload(other, Buffer.from('isolated foreign original'), 'foreign.txt');
  submitTicket(fixture.db, owner.context, { subject: 'Owner support', body: 'Synthetic account question' });
  submitTicket(fixture.db, other.context, { subject: 'Foreign support', body: 'Other synthetic account' });
  owner.core.transaction(unit => {
    owner.core.inbox.trash(unit, { id: first.contentId, expectedRevision: 2 });
    for (let index = 0; index < 130; index++) owner.core.inbox.create(unit, { title: `Record ${index}`, url: 'https://example.test/' + index });
  });

  assert.equal((await request(archivePath, { as: null })).status, 401);
  assert.equal((await request(preparePath, { prepare: true, signed: false })).status, 403);
  let ticket = await prepare();
  assert.equal((await request(archivePath, { ticket, as: 1 })).status, 403);
  assert.equal((await request(archivePath, { ticket, site: 'cross-site' })).status, 403);
  const archive = await request(archivePath, { ticket });
  assert.equal(archive.status, 200);
  assert.match(archive.headers.get('content-disposition'), /^attachment; filename="Eremite-/u);
  assert.equal(archive.headers.get('cache-control'), 'private, no-store, no-transform');
  assert.equal((await request(archivePath, { ticket })).status, 403);
  assert.equal((await request(preparePath, { prepare: true })).status, 429);
  const files = unpack(Buffer.from(await archive.arrayBuffer()));
  const personal = JSON.parse(files.get('account.json'));
  assert.equal(personal.account.id, owner.context.userId);
  assert.equal(personal.account.email, 'export@sample.test');
  assert.equal(Object.hasOwn(personal.account, 'password_record'), false);
  assert.deepEqual(files.get('originals/' + first.sha256), input);
  assert.deepEqual(files.get('originals/' + head.sha256), Buffer.from('new'));
  assert.equal(files.has('originals/' + foreign.sha256), false);
  assert.equal(JSON.parse(files.get('complete.json')).originals, 2);
  assert.equal(JSON.parse(files.get('complete.json')).supportTickets, 1);
  assert.equal(JSON.parse(files.get('support/00000001.jsonl')).subject, 'Owner support');
  assert.ok(files.has('records/00000002.jsonl'));
  const rows = [...files.entries()].filter(([name]) => name.startsWith('records/'))
    .flatMap(([, bytes]) => bytes.toString('utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)));
  assert.ok(rows.some(value => value.table === 'content_items' && value.key === first.contentId && value.row.trashed_at));
  assert.ok(!rows.some(value => value.key === foreign.contentId));
  const notices = () => fixture.db.prepare("SELECT COUNT(*) AS n FROM identity_mail_outbox WHERE template='data_export'").get().n;
  assert.equal(notices(), 1);

  ticket = await prepare();
  const interrupted = (await request(archivePath, { ticket })).body.getReader();
  await interrupted.read();
  owner.core.transaction(unit => owner.core.inbox.create(unit, { title: 'Concurrent edit', url: 'https://example.test/concurrent' }));
  await assert.rejects(async () => { while (!(await interrupted.read()).done) {} }, /workspace_export_interrupted/u);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(notices(), 1);

  ticket = await prepare();
  const supportChanged = (await request(archivePath, { ticket })).body.getReader();
  await supportChanged.read();
  submitTicket(fixture.db, owner.context, { subject: 'Later ticket', body: 'Concurrent support write' });
  await assert.rejects(async () => { while (!(await supportChanged.read()).done) {} }, /workspace_export_interrupted/u);
  assert.equal(notices(), 1);

  ticket = await prepare();
  const revoked = (await request(archivePath, { ticket })).body.getReader();
  await revoked.read();
  fixture.identity.logout(owner.context);
  await assert.rejects(() => revoked.read(), /workspace_export_interrupted/u);
  assert.equal(notices(), 1);
  console.log(JSON.stringify({ test: 'workspace-export', synthetic: true, histories: true, trashedFiles: true, duplicateBytes: 1,
    pagination: true, scopedOwnership: true, supportTickets: true, singleUseDownload: true, concurrentWriteAborts: true, sessionRevocationAborts: true, successNoticeOnly: true }));
} finally {
  if (previous === undefined) delete globalThis[hostKey]; else globalThis[hostKey] = previous;
  fixture.cleanup();
}
