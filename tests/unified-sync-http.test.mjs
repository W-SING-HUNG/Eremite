import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { TOTP, Secret } from '../cloud/node_modules/otpauth/dist/otpauth.node.mjs';
import { createOwnerMaintenance } from '../cloud/identity/identity.mjs';
import { createPlatformMaintenance } from '../cloud/identity/access.mjs';
import { createSyntheticMailTransport, drainMail } from '../cloud/admission/mail.mjs';
import { handleCloudRequest } from '../cloud/http/handler.mjs';
import { createSqliteReplica, syntheticReplicaRoot } from '../cloud/sync/sqlite-replica.mjs';

// Only this newly created directory is opened or removed. No application data
// root, real credentials, provider, or external mail transport enters this gate.
const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempBase = realpathSync(process.env.EREMITE_TEST_TMPDIR || tmpdir());
const temporary = mkdtempSync(path.join(tempBase, 'eremite-unified-sync-http-'));
const db = new DatabaseSync(path.join(temporary, 'synthetic.sqlite'));
const keyring = { activeKeyId: 'synthetic', keys: new Map([['synthetic', Buffer.alloc(32, 73)]]) };
const release = 'a'.repeat(64), proxyToken = 'b'.repeat(64);
const origin = 'https://unified.example.test', password = 'Synthetic unified sync password 2026';
const mailbox = createSyntheticMailTransport();
const hostKey = Symbol.for('eremite.cloud.host.v1'), previousHost = globalThis[hostKey];
const originalNow = Date.now;
let clock = Date.UTC(2026, 10, 7, 12), checks = 0, loopback;
let dropNextResponse = false, droppedResponses = 0;
const replicaRoots = [];
const replicas = [];
const transportFailures = [];
Date.now = () => clock;
const equal = (actual, expected, message) => { assert.deepEqual(actual, expected, message); checks++; };
const ok = (value, message) => { assert.ok(value, message); checks++; };
const otp = secret => new TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret: Secret.fromBase32(secret) }).generate({ timestamp: clock });

// Exercise actual TCP HTTP framing in both directions while preserving the
// production handler's HTTPS/trusted-proxy boundary. This is not a TLS gate.
const server = createServer(async (incoming, outgoing) => {
  try {
    const mutating = !['GET', 'HEAD'].includes(incoming.method);
    const request = new Request(origin + incoming.url, {
      method: incoming.method, headers: incoming.headers,
      ...(mutating ? { body: Readable.toWeb(incoming), duplex: 'half' } : {}),
    });
    const response = await handleCloudRequest(request);
    if (dropNextResponse) {
      dropNextResponse = false;
      droppedResponses++;
      await response.body?.cancel();
      outgoing.destroy();
      return;
    }
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    transportFailures.push(String(error?.message || error));
    outgoing.destroy();
  }
});

function headers(session, overrides = {}) {
  const result = {
    Host: 'unified.example.test', 'X-Forwarded-Host': 'unified.example.test',
    'X-Forwarded-Proto': 'https', 'X-Forwarded-Port': '443', 'X-Forwarded-For': '192.0.2.83',
    'X-Eremite-Proxy-Token': proxyToken, Origin: origin,
    'Content-Type': 'application/json', 'X-Eremite-Client-Release': release,
    ...(session ? { Cookie: session.cookie, 'X-Eremite-CSRF': session.csrfToken } : {}),
    ...overrides,
  };
  for (const [name, value] of Object.entries(result)) if (value === undefined) delete result[name];
  return result;
}

async function request(route, body, session, overrides, { freshSocket = false } = {}) {
  return new Promise((resolve, rejectNetwork) => {
    // The injected response loss must use its own socket. Ordinary requests
    // still exercise the shared HTTP agent and can never inherit that fault.
    const faultSocket = dropNextResponse;
    const method = body === undefined ? 'GET' : 'POST';
    const networkFailure = error => rejectNetwork(new Error(
      `${method} ${route.split('?')[0]}: ${error.code ?? error.message} (checks=${checks}, injected=${faultSocket}, reused=${outgoing.reusedSocket}, bridge=${transportFailures.at(-1) ?? 'none'})`, { cause: error },
    ));
    const outgoing = httpRequest(loopback + route, {
      method, headers: headers(session, overrides), ...((faultSocket || freshSocket) ? { agent: false } : {}),
    }, incoming => {
      const chunks = [];
      incoming.on('data', chunk => chunks.push(chunk));
      incoming.on('error', networkFailure);
      incoming.on('end', () => {
        try {
          const responseHeaders = new Headers();
          for (let index = 0; index < incoming.rawHeaders.length; index += 2) responseHeaders.append(incoming.rawHeaders[index], incoming.rawHeaders[index + 1]);
          resolve({ status: incoming.statusCode, headers: responseHeaders, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        } catch (error) { rejectNetwork(error); }
      });
    });
    outgoing.on('error', networkFailure);
    outgoing.setTimeout(15000, () => outgoing.destroy(new Error('synthetic HTTP timeout')));
    outgoing.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
async function succeed(route, body, session, transport) {
  const result = await request(route, body, session, undefined, transport);
  equal(result.status, 200, `${route}: ${JSON.stringify(result.value)}`);
  equal(result.headers.get('cache-control'), 'no-store, private', 'private HTTP responses are not cacheable');
  return result.value;
}
async function reject(route, body, status, session, overrides) {
  const result = await request(route, body, session, overrides);
  equal(result.status, status, `${route}: ${JSON.stringify(result.value)}`);
  ok(typeof result.value.code === 'string', 'rejections expose a bounded error code');
  return result.value;
}
async function login(loginName, secret) {
  clock += 30000;
  const challenge = await succeed('/api/auth/login', { login: loginName, password });
  const result = await request('/api/auth/challenge', { challengeToken: challenge.challengeToken, totp: otp(secret) });
  equal(result.status, 200, 'password plus fresh TOTP produces a real session');
  const cookie = result.headers.get('set-cookie');
  ok(cookie?.startsWith('__Host-eremite_session=') && cookie.includes('Secure; HttpOnly; SameSite=Lax'));
  return { cookie: cookie.split(';')[0], csrfToken: result.value.csrfToken };
}
async function registerOtherAccount(admin) {
  const email = 'other@unified-sync.test';
  await succeed('/api/admin/invitations/create', { email, locale: 'en', reason: 'Synthetic workspace isolation' }, admin);
  await drainMail(db, keyring, mailbox);
  const invitation = mailbox.messages.findLast(message => message.to === email && message.template === 'invitation');
  ok(invitation, 'only the in-memory .test mailbox receives an invitation');
  const enrollment = await succeed('/api/auth/register', { invitationToken: invitation.payload.invitationToken, password, locale: 'en' });
  const material = await succeed('/api/auth/enrollment', enrollment);
  await succeed('/api/auth/enrollment/complete', { ...enrollment, totp: otp(material.secret), recoveryAcknowledged: true });
  return login(email, material.secret);
}
const snapshotPath = deviceId => '/api/sync/snapshot?' + new URLSearchParams({ deviceId });
const changesPath = (epoch, after, deviceId) => '/api/sync/changes?' + new URLSearchParams({ epoch, after: String(after), deviceId });
const command = (epoch, deviceId, route, input, operationId = randomUUID()) => ({ epoch, deviceId, operationId, path: route, input });

try {
  db.exec('PRAGMA foreign_keys=ON');
  for (const filename of readdirSync(path.join(source, 'cloud/migrations')).filter(name => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(path.join(source, 'cloud/migrations', filename), 'utf8'));
  }
  db.prepare("INSERT INTO cloud_dataset_identity VALUES(1,'cloud',?,'eremite-cloud-v1','synthetic')").run(randomUUID());
  globalThis[hostKey] = {
    target: 'cloud', keyring, admissionPolicy: { mode: 'synthetic', applicationsEnabled: true, policyVersion: 'synthetic-v1' },
    artifactRoot: source, http: { publicOrigin: origin, proxyToken },
    runtime: { database: db, applicationIdentity: { sourceSha256: release, artifactSha256: 'c'.repeat(64) }, assertWritesAllowed() {} },
  };
  const owner = createOwnerMaintenance(db, keyring);
  const setup = await owner.provisionOwner({ login: 'operator', password });
  owner.activateOwner({ activationToken: setup.activationToken, totp: otp(setup.secret), recoveryAcknowledged: true });
  createPlatformMaintenance(db).grantAdmin({ userId: setup.userId, reason: 'Synthetic sync HTTP bootstrap' });
  await new Promise((resolve, rejectListen) => { server.once('error', rejectListen); server.listen(0, '127.0.0.1', resolve); });
  loopback = `http://127.0.0.1:${server.address().port}`;

  const sessionA = await login('operator', setup.secret);
  const sessionB = await login('operator', setup.secret);
  const other = await registerOtherAccount(sessionA);
  const deviceA = randomUUID(), deviceB = randomUUID(), deviceOther = randomUUID();
  for (const [deviceId, label, session] of [[deviceA, 'Windows fixture', sessionA], [deviceB, 'Web fixture', sessionB], [deviceOther, 'Other account fixture', other]]) {
    equal((await succeed('/api/sync/device', { deviceId, label }, session)).deviceId, deviceId);
  }
  await reject('/api/sync/devices', undefined, 401);
  await reject('/api/sync/devices?after=invalid', undefined, 400, sessionA);
  await reject('/api/sync/devices?after=' + deviceA + '&after=' + deviceB, undefined, 400, sessionA);
  const deviceList = await succeed('/api/sync/devices', undefined, sessionA);
  equal(deviceList.devices.map(device => device.deviceId), [deviceA, deviceB].sort());
  equal(deviceList.devices.map(device => device.label).sort(), ['Web fixture', 'Windows fixture']);
  ok(deviceList.devices.every(device => new Date(device.createdAt).toISOString() === device.createdAt && device.revokedAt === null));
  equal(deviceList.nextCursor, null);
  equal((await succeed('/api/sync/devices', undefined, other)).devices.map(device => device.deviceId), [deviceOther]);
  await reject('/api/sync/revoke', { deviceId: deviceOther }, 404, sessionA);
  const initial = await succeed(snapshotPath(deviceA), undefined, sessionA);
  const second = await succeed(snapshotPath(deviceB), undefined, sessionB);
  equal(initial.epoch, second.epoch, 'same account devices share a sync epoch');
  ok(typeof initial.epoch === 'string' && initial.epoch.length > 0);
  ok(Number.isSafeInteger(initial.cursor) && initial.cursor >= 0);
  equal(initial.changes, second.changes, 'same workspace devices start with the same confirmed snapshot');
  const epoch = initial.epoch;

  // Existing product writes must join synchronization, not just the new route.
  const legacy = await succeed('/api/core/projects/create', { name: 'Created through existing product route' }, sessionA);
  const legacyChanges = await succeed(changesPath(epoch, initial.cursor, deviceB), undefined, sessionB);
  ok(legacyChanges.changes.some(change => change.table === 'projects' && change.row?.id === legacy.id && change.row.name === legacy.name));
  ok(legacyChanges.cursor > initial.cursor, 'existing writes advance the authoritative cursor');

  const create = command(epoch, deviceA, '/api/core/projects/create', { name: 'Synchronized project' });
  const created = await succeed('/api/sync/command', create, sessionA);
  ok(typeof created.result.id === 'string');
  equal(created.epoch, epoch);
  const retry = await succeed('/api/sync/command', create, sessionA);
  equal(retry.result, created.result, 'retry returns the original authoritative result');
  equal(retry.cursor, created.cursor, 'retry does not generate another change');
  await reject('/api/sync/command', { ...create, input: { name: 'Changed payload under same operation' } }, 409, sessionA);
  const received = await succeed(changesPath(epoch, legacyChanges.cursor, deviceB), undefined, sessionB);
  equal(received.changes.filter(change => change.table === 'projects' && change.row?.id === created.result.id).length, 1, 'second device sees one creation');

  const update = command(epoch, deviceB, '/api/core/projects/update', { id: created.result.id, name: 'Edited on web', expectedRevision: created.result.revision });
  const updated = await succeed('/api/sync/command', update, sessionB);
  equal(updated.result.name, 'Edited on web');
  await reject('/api/sync/command', command(epoch, deviceA, '/api/core/projects/update', { id: created.result.id, name: 'Stale desktop edit', expectedRevision: created.result.revision }), 409, sessionA);
  equal((await succeed('/api/core/projects/get?id=' + created.result.id, undefined, sessionA)).name, 'Edited on web', 'conflict preserves committed data');
  const afterConflict = await succeed(changesPath(epoch, updated.cursor, deviceA), undefined, sessionA);
  equal(afterConflict.changes, [], 'conflicting command rolls back without publishing a change');

  // Drop the actual HTTP response after the handler has committed, then retry.
  const lost = command(epoch, deviceA, '/api/core/projects/create', { name: 'Response lost after commit' });
  dropNextResponse = true;
  await assert.rejects(() => request('/api/sync/command', lost, sessionA)); checks++;
  equal(droppedResponses, 1, 'transport injected exactly one post-commit disconnection');
  const recovered = await succeed('/api/sync/command', lost, sessionA);
  equal(recovered.result.name, 'Response lost after commit');
  equal(db.prepare('SELECT COUNT(*) n FROM projects WHERE workspace_id=? AND name=?').get(setup.workspaceId, recovered.result.name).n, 1, 'lost response replay creates no duplicate');
  const recoveredChanges = await succeed(changesPath(epoch, updated.cursor, deviceB), undefined, sessionB);
  equal(recoveredChanges.changes.filter(change => change.table === 'projects' && change.row?.id === recovered.result.id).length, 1);

  const full = await succeed(snapshotPath(deviceB), undefined, sessionB);
  ok(full.changes.every(change => change.seq === 0), 'snapshot rows are not fabricated incremental events');
  ok(full.changes.some(change => change.table === 'projects' && change.row?.id === created.result.id && change.row.name === 'Edited on web'));
  ok(full.changes.every(change => !/^(?:identity_|accounts$|memberships$|access_|sync_|cloud_)/u.test(change.table)), 'replication excludes identity and operational tables');
  ok(!JSON.stringify(full).includes(password) && !JSON.stringify(full).includes(setup.secret), 'snapshot contains neither password nor MFA material');
  const foreignSnapshot = await succeed(snapshotPath(deviceOther), undefined, other);
  ok(!foreignSnapshot.changes.some(change => change.table === 'projects' && change.row?.id === created.result.id));
  await reject(snapshotPath(deviceA), undefined, 404, other);
  await reject(changesPath(epoch, 0, deviceOther), undefined, 404, sessionA);
  await reject('/api/sync/command', command(foreignSnapshot.epoch, deviceOther, '/api/core/projects/update', { id: created.result.id, name: 'Cross-account overwrite', expectedRevision: updated.result.revision }), 404, other);

  const deniedCreate = command(epoch, deviceA, '/api/core/projects/create', { name: 'Denied mutation' });
  await reject('/api/sync/command', deniedCreate, 401);
  await reject('/api/sync/command', deniedCreate, 403, sessionA, { 'X-Eremite-CSRF': undefined });
  await reject('/api/sync/command', deniedCreate, 409, sessionA, { 'X-Eremite-Client-Release': 'd'.repeat(64) });
  await reject('/api/sync/command', deniedCreate, 403, sessionA, { Origin: 'https://foreign.example.test' });
  await reject('/api/sync/command', deniedCreate, 401, sessionA, { 'X-Eremite-Proxy-Token': 'e'.repeat(64) });
  await reject('/api/sync/command', { ...deniedCreate, epoch: 'f'.repeat(64) }, 409, sessionA);
  await reject(changesPath('f'.repeat(64), 0, deviceA), undefined, 409, sessionA);
  await reject('/api/sync/command', { ...deniedCreate, input: { ...deniedCreate.input, workspaceId: setup.workspaceId } }, 400, sessionA);
  equal(db.prepare("SELECT COUNT(*) n FROM projects WHERE name='Denied mutation'").get().n, 0, 'all rejected requests remain side-effect-free');

  const linkedMaterial = await succeed('/api/core/inbox/create', { title: 'Shared action material', url: 'https://material.example.test/' }, sessionA);
  const actionRoute = '/api/core/actions/create';
  const tagRoute = '/api/core/tags/setByNames';
  const actionInput = { title: 'Shared action with linked material', priority: 'high', contentItemIds: [linkedMaterial.id], tagNames: ['Action first label'] };
  const invalidTag = 'When a tag is invalid the action must roll back';
  await reject('/api/sync/command', command(epoch, deviceA, actionRoute, { ...actionInput, title: invalidTag, tagNames: ['Must roll back', ' '] }), 400, sessionA);
  equal(db.prepare('SELECT count(*) n FROM actions WHERE title=?').get(invalidTag).n, 0, 'failed tag validation rolls back action and links');
  equal(db.prepare("SELECT count(*) n FROM tags WHERE name='Must roll back'").get().n, 0, 'a later invalid tag also rolls back prior tag work');

  const createLinkedAction = command(epoch, deviceA, actionRoute, actionInput);
  const linkedAction = await succeed('/api/sync/command', createLinkedAction, sessionA);
  equal(await succeed('/api/sync/command', createLinkedAction, sessionA), linkedAction, 'exact retry reuses the action receipt');
  const linkedId = linkedAction.result.id;
  const actionChanges = await succeed(changesPath(epoch, recoveredChanges.cursor, deviceB), undefined, sessionB);
  const linkedTag = actionChanges.changes.find(change => change.table === 'tags' && change.row?.name === 'Action first label').row;
  ok(actionChanges.changes.some(change => change.table === 'action_content_items' && change.row?.action_id === linkedId && change.row.content_item_id === linkedMaterial.id), 'peer receives source link');
  ok(actionChanges.changes.some(change => change.table === 'action_tags' && change.row?.action_id === linkedId && change.row.tag_id === linkedTag.id), 'peer receives tag association');
  const observedTags = [{ id: linkedTag.id, expectedRevision: linkedTag.revision }];
  const replacement = { type: 'action', objectId: linkedId, names: ['Second device label'], observedTags };
  await reject('/api/sync/command', command(foreignSnapshot.epoch, deviceOther, tagRoute, replacement), 404, other);
  await succeed('/api/core/tags/rename', { ...observedTags[0], name: 'Renamed on the second device' }, sessionB);
  const staleLabel = await reject('/api/sync/command', command(epoch, deviceA, tagRoute, replacement), 409, sessionA);
  equal(staleLabel.code, 'revision_conflict', 'same assigned IDs with a changed tag revision still conflict');
  equal(db.prepare('SELECT tag_id FROM action_tags WHERE action_id=?').get(linkedId)?.tag_id, linkedTag.id);
  const updatedAssignment = { ...replacement, observedTags: [{ id: linkedTag.id, expectedRevision: linkedTag.revision + 1 }] };
  await succeed('/api/sync/command', command(epoch, deviceB, tagRoute, updatedAssignment), sessionB);
  await reject('/api/sync/command', command(epoch, deviceA, tagRoute, updatedAssignment), 409, sessionA);
  const appliedTags = await succeed('/api/core/tags/forObject?type=action&objectId=' + linkedId, undefined, sessionA);
  equal(appliedTags.map(tag => tag.name), ['Second device label']);
  const hiddenMaterial = await succeed('/api/core/inbox/trash', { id: linkedMaterial.id, expectedRevision: linkedMaterial.revision }, sessionA);
  const editLinks = await succeed('/api/sync/command', command(epoch, deviceB, '/api/core/actions/replaceLinks', {
    id: linkedId, expectedRevision: linkedAction.result.revision, contentItemIds: [],
  }), sessionB);
  equal(editLinks.result.contentItemIds, [linkedMaterial.id], 'saving available relations preserves a hidden association');
  await succeed('/api/core/inbox/restore', { id: linkedMaterial.id, expectedRevision: hiddenMaterial.revision }, sessionA);
  equal((await succeed('/api/core/actions/get?id=' + linkedId, undefined, sessionB)).contentItemIds, [linkedMaterial.id], 'restoring the material restores its visibility without a missing relation');


  // A delete is an explicit tombstone, not a missing row to silently ignore.
  const tag = await succeed('/api/core/tags/create', { name: 'Tag before deletion' }, sessionA);
  const beforeDelete = await succeed(changesPath(epoch, recoveredChanges.cursor, deviceA), undefined, sessionA);
  await succeed('/api/sync/command', command(epoch, deviceA, '/api/core/tags/delete', { id: tag.id }), sessionA);
  const deletion = await succeed(changesPath(epoch, beforeDelete.cursor, deviceB), undefined, sessionB);
  ok(deletion.changes.some(change => change.table === 'tags' && change.row === null), 'physical deletion reaches other devices as a tombstone');


  const processRoute = '/api/core/inbox/processWithNewAction';
  const draftRoute = '/api/core/inbox/processWithLinkedDraft';
  const batchRoute = '/api/core/inbox/processMany';
  const primary = await succeed('/api/core/inbox/create', { title: 'Process fixture', url: 'https://process.example.test' }, sessionA);
  const secondary = await succeed('/api/core/inbox/create', { title: 'Batch fixture', url: 'https://batch.example.test' }, sessionA);
  const third = await succeed('/api/core/inbox/create', { title: 'Linked draft fixture', url: 'https://draft.example.test' }, sessionA);
  const primaryView = () => db.prepare('SELECT status,revision FROM content_items WHERE workspace_id=? AND id=?').get(setup.workspaceId, primary.id);
  const wanted = { id: primary.id, expectedRevision: primary.revision, title: 'Atomic new action', priority: 'normal', projectId: null };
  await reject('/api/sync/command', command(epoch, deviceA, processRoute, { ...wanted, expectedRevision: 99 }), 409, sessionA);
  equal(db.prepare('SELECT count(*) n FROM actions WHERE title=?').get(wanted.title).n, 0, 'stale content rolls back creation and linkage');
  equal(primaryView().status, 'inbox');
  const createAndProcess = command(epoch, deviceA, processRoute, wanted);
  const processed = await succeed('/api/sync/command', createAndProcess, sessionA);
  equal(await succeed('/api/sync/command', createAndProcess, sessionA), processed);
  equal(processed.result.contentRevision, primary.revision + 1);
  const delta = await succeed(changesPath(epoch, deletion.cursor, deviceB), undefined, sessionB);
  ok(delta.changes.some(change => change.table === 'content_items' && change.row?.id === primary.id && change.row.status === 'processed'));
  ok(delta.changes.some(change => change.table === 'actions' && change.row?.id === processed.result.actionId && change.row.status === 'active'));
  ok(delta.changes.some(change => change.table === 'action_content_items' && change.row?.action_id === processed.result.actionId && change.row.content_item_id === primary.id));

  const draft = await succeed('/api/core/actions/create', { title: 'Scoped draft', priority: 'normal', draft: true, contentItemIds: [third.id] }, sessionA);
  const accept = { id: third.id, expectedRevision: third.revision, actionId: draft.id, expectedActionRevision: draft.revision };
  await reject('/api/sync/command', command(epoch, deviceA, draftRoute, { ...accept, id: secondary.id }), 400, sessionA);
  await reject('/api/sync/command', command(epoch, deviceA, draftRoute, { ...accept, expectedRevision: 99 }), 409, sessionA);
  const status = () => db.prepare('SELECT status FROM actions WHERE id=?').get(draft.id).status;
  equal(status(), 'draft', 'forged or stale material cannot publish a draft');
  await reject('/api/sync/command', command(foreignSnapshot.epoch, deviceOther, draftRoute, accept), 404, other);
  await succeed('/api/sync/command', command(epoch, deviceB, draftRoute, accept), sessionB);
  equal(status(), 'active');

  const batchMember = { id: secondary.id, expectedRevision: secondary.revision };
  await reject('/api/sync/command', command(epoch, deviceA, batchRoute, { ids: [batchMember, batchMember] }), 400, sessionA);
  await reject('/api/sync/command', command(epoch, deviceA, batchRoute, { ids: [batchMember, { id: primary.id, expectedRevision: 99 }] }), 409, sessionA);
  equal(db.prepare('SELECT status FROM content_items WHERE id=?').get(secondary.id).status, 'inbox', 'batch rollback preserves an earlier processed member');
  const batch = await succeed('/api/sync/command', command(epoch, deviceA, batchRoute, { ids: [batchMember] }), sessionA);
  equal(batch.result.count, 1);


  const scopedProject = await succeed('/api/core/projects/create', { name: 'Scope parent' }, sessionA);
  const parentFolder = await succeed('/api/core/folders/create', { projectId: scopedProject.id, name: 'Scope parent folder' }, sessionA);
  const childFolder = await succeed('/api/core/folders/create', { projectId: scopedProject.id, parentId: parentFolder.id, name: 'Scope child folder' }, sessionA);
  const searchable = await succeed('/api/core/inbox/create', { title: 'Needle inside scope', url: 'https://scope.example.test',
    projectId: scopedProject.id, folderId: childFolder.id, tagNames: ['Merge origin'] }, sessionA);
  await succeed('/api/core/inbox/create', { title: 'Needle outside scope', url: 'https://scope.example.test', projectId: scopedProject.id }, sessionA);
  const searchPath = '/api/core/search/search?' + new URLSearchParams({ query: 'Needle', projectId: scopedProject.id, folderId: parentFolder.id });
  equal((await succeed(searchPath, undefined, sessionB)).items.map(row => row.id), [searchable.id], 'folder search traverses descendants and excludes siblings');
  await reject(searchPath, undefined, 404, other);
  const [mergeSource] = await succeed('/api/core/tags/forObject?type=content&objectId=' + searchable.id, undefined, sessionA);
  const mergeTarget = await succeed('/api/core/tags/create', { name: 'Merge destination' }, sessionA);
  const runId = randomUUID();
  const { getCloudHost } = await import('../cloud/runtime/host.mjs');
  const { withWorkspaceTransaction } = await import('../cloud/runtime/workspace.mjs');
  const scopedRun = getCloudHost().identity.resolveSession(sessionA.cookie.slice(sessionA.cookie.indexOf('=') + 1));
  withWorkspaceTransaction(db, scopedRun, () => {
    const stamp = new Date().toISOString();
    db.prepare("INSERT INTO automation_runs(workspace_id,id,automation_key,status,input_summary,created_at,project_id,target_name_snapshot) VALUES (?,?,?,'completed',?,?,?,?)")
      .run(setup.workspaceId, runId, 'fixture-tool', 'Synthetic run input', stamp, scopedProject.id, 'Searchable fixture run');
    db.prepare('INSERT INTO automation_run_tags(workspace_id,automation_run_id,tag_id,created_at) VALUES(?,?,?,?)')
      .run(setup.workspaceId, runId, mergeSource.id, stamp);
  });
  const runSearch = '/api/core/search/search?' + new URLSearchParams({ query: 'Searchable fixture run', projectId: scopedProject.id, types: 'automation', tagId: mergeSource.id });
  equal((await succeed(runSearch, undefined, sessionB)).items.map(row => row.id), [runId]);
  const mergeRoute = '/api/core/tags/merge';
  const mergeInput = { sourceId: mergeSource.id, expectedSourceRevision: mergeSource.revision,
    targetId: mergeTarget.id, expectedTargetRevision: mergeTarget.revision };
  await reject('/api/sync/command', command(epoch, deviceA, mergeRoute, { ...mergeInput, expectedTargetRevision: 99 }), 409, sessionA);
  equal(db.prepare('SELECT tag_id FROM automation_run_tags WHERE automation_run_id=?').get(runId).tag_id, mergeSource.id);
  const mergeCommand = command(epoch, deviceA, mergeRoute, mergeInput);
  const merged = await succeed('/api/sync/command', mergeCommand, sessionA);
  equal(await succeed('/api/sync/command', mergeCommand, sessionA), merged);
  equal(db.prepare('SELECT tag_id FROM automation_run_tags WHERE automation_run_id=?').get(runId).tag_id, mergeTarget.id);
  equal((await succeed('/api/core/tags/forObject?type=content&objectId=' + searchable.id, undefined, sessionB)).map(row => row.id), [mergeTarget.id]);


  withWorkspaceTransaction(db, scopedRun, () => {
    db.prepare('UPDATE automation_runs SET trashed_at=?,revision=2 WHERE workspace_id=? AND id=?')
      .run(new Date().toISOString(), setup.workspaceId, runId);
  });
  const runRestore = '/api/core/automation/restore';
  const observedRun = { id: runId, expectedRevision: 2 };
  await reject('/api/sync/command', command(foreignSnapshot.epoch, deviceOther, runRestore, observedRun), 404, other);
  await reject('/api/sync/command', command(epoch, deviceA, runRestore, { ...observedRun, expectedRevision: 1 }), 409, sessionA);
  const receipt = await succeed('/api/sync/command', command(epoch, deviceB, runRestore, observedRun), sessionB);
  equal(receipt.result.revision, 3);
  equal(db.prepare('SELECT trashed_at FROM automation_runs WHERE id=?').get(runId).trashed_at, null);

  // Drive two real local SQLite outboxes through the same TCP HTTP handler.
  const nativeA = path.join(syntheticReplicaRoot, 'replica-http-a-' + randomUUID());
  const nativeB = path.join(syntheticReplicaRoot, 'replica-http-b-' + randomUUID());
  replicaRoots.push(nativeA, nativeB);
  let offlineA = false;
  const native = (directory, deviceId, session) => {
    const replica = createSqliteReplica({
      directory, deviceId, accountId: setup.userId, workspaceId: setup.workspaceId, serverOrigin: origin,
      async fetchImpl(url, options) {
        if (deviceId === deviceA && offlineA) throw Error('synthetic device offline');
        const response = await request(url.pathname + url.search, options.body === undefined ? undefined : JSON.parse(options.body), session);
        return Response.json(response.value, { status: response.status });
      },
    });
    replicas.push(replica);
    return replica;
  };
  let windows = native(nativeA, deviceA, sessionA);
  const peer = native(nativeB, deviceB, sessionB);
  equal((await windows.syncOnce()).status, 'synced');
  equal((await peer.syncOnce()).status, 'synced');
  offlineA = true;
  const localTitle = 'Local SQLite offline edit';
  const project = (await windows.listRows('projects')).find(item => item.key === created.result.id);
  await windows.enqueueCommand({
    operationId: randomUUID(), path: '/api/core/projects/update',
    input: { id: project.key, expectedRevision: project.row.revision, name: localTitle },
    projection: [{ table: 'projects', key: project.key, row: { ...project.row, name: localTitle, revision: project.row.revision + 1 } }],
  });
  equal((await windows.syncOnce()).status, 'unavailable');
  windows.close();
  windows = native(nativeA, deviceA, sessionA);
  equal((await windows.listOutbox()).length, 1, 'pending edit survives native adapter reopen');
  equal((await windows.listRows('projects')).find(item => item.key === project.key).row.name, localTitle);
  equal((await peer.listRows('projects')).find(item => item.key === project.key).row.name, 'Edited on web');
  offlineA = false;
  equal((await windows.syncOnce()).status, 'synced');
  equal((await peer.syncOnce()).status, 'synced');
  equal((await peer.listRows('projects')).find(item => item.key === project.key).row.name, localTitle);
  equal((await windows.listOutbox()).length, 0);


  if (process.argv.includes('--large')) {
    const { getCloudHost } = await import('../cloud/runtime/host.mjs');
    const { withWorkspaceTransaction } = await import('../cloud/runtime/workspace.mjs');
    const largeDevice = randomUUID();
    await succeed('/api/sync/device', { deviceId: largeDevice }, sessionB);
    const destination = await succeed('/api/core/projects/create', { name: 'Large destination' }, sessionA);
    const folder = await succeed('/api/core/folders/create', { projectId: legacy.id, name: 'Large folder' }, sessionA);
    const scoped = getCloudHost().identity.resolveSession(sessionA.cookie.slice(sessionA.cookie.indexOf('=') + 1));
    const priorContentCount = db.prepare('SELECT count(*) n FROM content_items WHERE workspace_id=?').get(setup.workspaceId).n;
    const count = 4105;
    const stamp = new Date().toISOString();
    const ids = Array.from({ length: count }, () => randomUUID());
    const largeUrl = 'https://fixture.example.test/' + 'x'.repeat(2250);
    withWorkspaceTransaction(db, scoped, () => {
      const insert = db.prepare(`INSERT INTO content_items(workspace_id,id,kind,title,source_url,status,project_id,folder_id,created_at,updated_at)
        VALUES(?,?,'link',?,?,'inbox',?,?,?,?)`);
      ids.forEach((id, index) => insert.run(setup.workspaceId, id, 'Large seed ' + index, largeUrl, legacy.id, folder.id, stamp, stamp));
    });
    // The out-of-band synchronous seed can exceed the test HTTP agent's idle
    // timeout while its closed sockets are still awaiting event-loop cleanup.
    const firstPage = await succeed(snapshotPath(largeDevice), undefined, sessionB, { freshSocket: true });
    ok(firstPage.hasMore && firstPage.continuation && firstPage.changes.length <= 128);
    await reject(snapshotPath(deviceA) + '&continuation=' + encodeURIComponent(firstPage.continuation), undefined, 409, sessionA);
    await reject(snapshotPath(deviceOther) + '&continuation=' + encodeURIComponent(firstPage.continuation), undefined, 409, other);
    await reject(snapshotPath(largeDevice) + '&continuation=' + encodeURIComponent('A' + firstPage.continuation), undefined, 409, sessionB);
    await reject(changesPath(firstPage.epoch, firstPage.cursor - 1, largeDevice), undefined, 409, sessionB);

    const nativeDir = path.join(syntheticReplicaRoot, 'replica-http-b-' + randomUUID());
    replicaRoots.push(nativeDir);
    let changedWhileBootstrapping, cutDelta = false, sawFragment = false, deltaRequests = 0, bootstrapRequests = 0;
    let largestPage = 0;
    const largeReplica = createSqliteReplica({
      directory: nativeDir, deviceId: largeDevice, accountId: setup.userId, workspaceId: setup.workspaceId, serverOrigin: origin,
      async fetchImpl(url, options) {
        if (url.pathname === '/api/sync/changes') {
          deltaRequests++;
          if (cutDelta && url.searchParams.has('continuation')) throw Error('synthetic break between transaction fragments');
        }
        const response = await request(url.pathname + url.search, options.body === undefined ? undefined : JSON.parse(options.body), sessionB);
        const bytes = Buffer.byteLength(JSON.stringify(response.value));
        largestPage = Math.max(largestPage, bytes);
        if (response.status === 200 && response.value.changes) {
          assert.ok(response.value.changes.length <= 128);
          assert.ok(bytes <= 8 * 1024 * 1024);
        }
        if (url.pathname === '/api/sync/snapshot') {
          bootstrapRequests++;
          if (!changedWhileBootstrapping) {
            const row = response.value.changes.find(change => change.table === 'content_items')?.row;
            assert.ok(row);
            changedWhileBootstrapping = row.id;
            await succeed('/api/core/inbox/update', { id: row.id, expectedRevision: row.revision, title: 'Written during bootstrap', status: row.status }, sessionA);
            // A key lexically before the next keyset page is only visible in the catch-up feed.
            await succeed('/api/core/inbox/create', { clientId: '00000000-0000-4000-8000-000000000001', title: 'Early key during bootstrap', url: 'https://fixture.example.test/early' }, sessionA);
          }
        }
        if (url.pathname === '/api/sync/changes' && response.value.continuation) sawFragment = true;
        return Response.json(response.value, { status: response.status });
      },
    });
    replicas.push(largeReplica);
    equal((await largeReplica.syncOnce()).status, 'synced');
    equal((await largeReplica.listRows('content_items')).length, count + priorContentCount + 1);
    equal((await largeReplica.listRows('content_items')).find(item => item.key === changedWhileBootstrapping).row.title, 'Written during bootstrap');
    ok((await largeReplica.listRows('content_items')).some(item => item.row.title === 'Early key during bootstrap'));
    ok(bootstrapRequests > 32);
    const preMove = (await largeReplica.getState()).cursor;
    await succeed('/api/core/folders/move', { id: folder.id, expectedRevision: folder.revision, targetProjectId: destination.id, targetParentId: null }, sessionA);
    cutDelta = true;
    equal((await largeReplica.syncOnce()).status, 'unavailable');
    ok(sawFragment, 'large batch used transport fragments');
    equal((await largeReplica.getState()).cursor, preMove, 'lost continuation leaves the confirmed cursor untouched');
    equal((await largeReplica.listRows('content_items')).filter(item => item.row.project_id === destination.id).length, 0, 'no partial move is published');
    cutDelta = false;
    equal((await largeReplica.syncOnce()).status, 'synced');
    equal((await largeReplica.listRows('content_items')).filter(item => item.row.project_id === destination.id).length, count, 'whole folder move publishes atomically');
    const foreign = await succeed(snapshotPath(deviceOther), undefined, other);
    equal(foreign.changes.filter(item => item.table === 'content_items').length, 0);
    console.log(JSON.stringify({ test: 'unified-large-workspace', rows: count + priorContentCount + 1, payloadBytes: count * largeUrl.length,
      bootstrapRequests, deltaRequests, largestPage, auth: 'two independent accounts and bound devices',
      interruptedTransaction: 'not published before terminal page', snapshotWrites: 'caught up before publication' }));
  }

  await succeed('/api/sync/revoke', { deviceId: deviceB }, sessionA);
  const revokedDevice = (await succeed('/api/sync/devices', undefined, sessionA)).devices.find(device => device.deviceId === deviceB);
  ok(Number.isFinite(Date.parse(revokedDevice.revokedAt)), 'device inventory reflects revocation');
  await reject(snapshotPath(deviceB), undefined, 404, sessionB);
  await reject(changesPath(epoch, 0, deviceB), undefined, 404, sessionB);
  await reject('/api/sync/command', command(epoch, deviceB, '/api/core/projects/create', { name: 'Revoked device write' }), 404, sessionB);
  const sessions = await succeed('/api/account/sessions', undefined, sessionA);
  const currentSession = sessions.items.find(value => value.current);
  ok(currentSession);
  await succeed('/api/account/sessions/revoke', { sessionId: currentSession.sessionId }, sessionB);
  await reject(changesPath(epoch, 0, deviceA), undefined, 401, sessionA);
  await reject('/api/sync/command', deniedCreate, 401, sessionA);
  clock += 601000;
  await reject('/api/sync/device', { deviceId: randomUUID() }, 403, sessionB);
  await reject('/api/sync/revoke', { deviceId: deviceA }, 403, sessionB);
  const enrolledIds = (await succeed('/api/sync/devices', undefined, sessionB)).devices.map(device => device.deviceId);
  const insertDevice = db.prepare('INSERT INTO workspace_sync_devices (device_id,user_id,workspace_id,created_at) VALUES (?,?,?,?)');
  for (let index = 0; index < 51; index++) {
    const deviceId = randomUUID();
    insertDevice.run(deviceId, setup.userId, setup.workspaceId, new Date().toISOString());
    enrolledIds.push(deviceId);
  }
  const firstPage = await succeed('/api/sync/devices', undefined, sessionB);
  const lastPage = await succeed('/api/sync/devices?after=' + firstPage.nextCursor, undefined, sessionB);
  equal(firstPage.devices.length, 50);
  equal(lastPage.nextCursor, null);
  equal([...firstPage.devices, ...lastPage.devices].map(device => device.deviceId), enrolledIds.sort());
  equal(db.prepare('PRAGMA foreign_key_check').all(), []);
  equal(transportFailures, [], 'HTTP bridge encountered no unexpected failure');
  console.log(JSON.stringify({ test: 'unified-sync-http', checks, transport: 'real loopback HTTP', accounts: 2, sameAccountSessions: 2, droppedResponses, syntheticOnly: true, tls: 'NOT VERIFIED', browserOffline: 'NOT VERIFIED' }));
} finally {
  dropNextResponse = false;
  for (const replica of replicas) replica.close();
  for (const directory of replicaRoots) {
    assert.equal(path.dirname(realpathSync(directory)), realpathSync(syntheticReplicaRoot));
    assert.match(path.basename(directory), /^replica-http-[ab]-/u);
    rmSync(directory, { recursive: true, force: true });
  }
  server.closeAllConnections();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  if (previousHost === undefined) delete globalThis[hostKey]; else globalThis[hostKey] = previousHost;
  Date.now = originalNow;
  db.close();
  assert.equal(path.dirname(realpathSync(temporary)), tempBase, 'cleanup stays in the selected synthetic parent');
  assert.ok(path.basename(temporary).startsWith('eremite-unified-sync-http-'));
  rmSync(temporary, { recursive: true, force: true });
}
