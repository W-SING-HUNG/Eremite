import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { startNativeHost } from '../cloud/sync/native-host.mjs';
import { sealWindowsDeviceCredential, openWindowsDeviceCredential } from '../cloud/sync/windows-device-credential.mjs';
import { syntheticReplicaRoot } from '../cloud/sync/sqlite-replica.mjs';
import { syntheticOfflineRoot } from '../cloud/sync/offline-files.mjs';
import { fileFixture } from './cloud-files-fixture.mjs';
import { handleCloudRequest } from '../cloud/http/handler.mjs';

test('Windows native loopback bridges persistent SQLite and original files to the existing authenticated Cloud HTTP services', async () => {
  const fixture = await fileFixture(); const key = Symbol.for('eremite.cloud.host.v1'); const previous = globalThis[key];
  const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const origin = 'https://native-fixture.example.test'; const release = 'c'.repeat(64), proxyToken = 'd'.repeat(64);
  const tokens = JSON.parse(readFileSync(fixture.authFile, 'utf8')).tokens;
  const [primary, foreign] = fixture.sessions;
  const profile = { accountId: primary.context.userId, workspaceId: primary.context.workspaceId, deviceId: randomUUID() };
  const rawKey = randomBytes(32);
  const scope = { ...profile, serverOrigin: origin };
  const protectionKey = process.platform === 'win32'
    ? Buffer.from(openWindowsDeviceCredential(sealWindowsDeviceCredential({ key:rawKey.toString('base64') },scope), scope).key,'base64')
    : Buffer.from(rawKey);
  rawKey.fill(0);
  const peerDevice = randomUUID(); let activeUser = 0, offline = false, dropUpload = false, uploadCalls = 0, checks = 0;
  const directory = path.join(syntheticReplicaRoot, 'replica-native-' + randomUUID());
  const filesDirectory = path.join(syntheticOfflineRoot, 'files-native-' + randomUUID());
  const equal = (actual, expected, label) => { assert.deepEqual(actual, expected, label); checks++; };
  const ok = (value, label) => { assert.ok(value, label); checks++; };
  globalThis[key] = { target: 'cloud', keyring: { activeKeyId: 'v1', keys: { v1: Buffer.alloc(32, 19) } }, artifactRoot: source,
    http: { publicOrigin: origin, proxyToken }, runtime: undefined,
    get runtime() { return { ...fixture.runtime, applicationIdentity: { sourceSha256: release, artifactSha256: 'e'.repeat(64) } }; } };
  const unexpectedProbeHeaders = [];
  let binaryFault;
  const bridge = createServer(async (incoming, outgoing) => {
    try {
      if (incoming.url === '/api/session') {
        for (const name of ['content-length','content-type','idempotency-key','x-eremite-file-name'])
          if (incoming.headers[name] !== undefined) unexpectedProbeHeaders.push(name);
      }
      const headers = new Headers(incoming.headers); headers.set('Host', new URL(origin).host); headers.set('X-Forwarded-Host', new URL(origin).host);
      headers.set('X-Forwarded-Proto', 'https'); headers.set('X-Forwarded-Port', '443'); headers.set('X-Forwarded-For', '192.0.2.43'); headers.set('X-Eremite-Proxy-Token', proxyToken);
      const request = new Request(origin + incoming.url, { method: incoming.method, headers, ...(!['GET', 'HEAD'].includes(incoming.method) ? { body: Readable.toWeb(incoming), duplex: 'half' } : {}) });
      const response = await handleCloudRequest(request);
      if (incoming.url === '/api/files/upload') { uploadCalls++; if (dropUpload) { dropUpload = false; await response.body?.cancel(); outgoing.destroy(); return; } }
      if (response.ok && /^\/api\/files\/(?:content|download)\?/u.test(incoming.url)) {
        const headers = new Headers(response.headers);
        headers.delete('content-length'); // Next 16.5 forwards neither framing nor encoding.
        const bytes = Buffer.from(await response.arrayBuffer());
        if (binaryFault === 'length-header') headers.set('content-length', String(bytes.length + 2));
        if (binaryFault === 'range') headers.set('content-range', 'bytes 0-15/16');
        outgoing.writeHead(response.status, Object.fromEntries(headers));
        if (incoming.method !== 'HEAD' && bytes.length) {
          if (binaryFault === 'incorrect-digest') bytes[0] ^= 1;
          outgoing.write(binaryFault === 'short' ? bytes.subarray(0, -1) : bytes);
          if (binaryFault === 'long') outgoing.write('!');
        }
        outgoing.end();
        return;
      }
      outgoing.writeHead(response.status, Object.fromEntries(response.headers)); outgoing.end(Buffer.from(await response.arrayBuffer()));
    } catch { outgoing.destroy(); }
  });
  let native;
  try {
    await new Promise(resolve => bridge.listen(0, '127.0.0.1', resolve)); const bridgeOrigin = `http://127.0.0.1:${bridge.address().port}`;
    const credential = () => ({ cookie: '__Host-eremite_session=' + tokens[activeUser], csrfToken: fixture.identity.csrfToken(activeUser ? foreign.context : primary.context), release });
    const wire = async (url, options = {}) => {
      if (offline) throw new TypeError('synthetic offline');
      const target = new URL(url); return fetch(bridgeOrigin + target.pathname + target.search, options);
    };
    async function cloud(route, body, user = 0) {
      const context = user ? foreign.context : primary.context;
      const result = await wire(new URL(route, origin), { method: body === undefined ? 'GET' : 'POST', headers: {
        Cookie: '__Host-eremite_session=' + tokens[user], 'X-Eremite-CSRF': fixture.identity.csrfToken(context), 'X-Eremite-Client-Release': release, Origin: origin,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const value = await result.json(); equal(result.status, 200, route + ': ' + JSON.stringify(value)); return value;
    }
    await cloud('/api/sync/device', { deviceId: profile.deviceId }); await cloud('/api/sync/device', { deviceId: peerDevice });
    const launch = () => startNativeHost({ directory, filesDirectory, profile, protectionKey, serverOrigin: origin, credentials: credential, fetchImpl: wire, syncIntervalMs: 0 });
    native = await launch();
    async function local(route, body, overrides = {}) {
      const result = await fetch(native.origin + route, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: 'Bearer ' + native.capability,
        Origin: native.origin, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...overrides }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const value = await result.json(); equal(result.status, body === undefined || route === '/api/native/sync' ? 200 : 201, JSON.stringify(value)); return value;
    }
    let result = await local('/api/native/sync', {}); equal(result.replica.status, 'synced');
    const before = await local('/api/native/state'); const epoch = before.replica.epoch;
    const movie = Buffer.alloc(22 * 1024 * 1024, 17);
    movie.writeUInt32BE(24, 0); movie.write('ftypisom', 4);
    const video = await primary.files.upload({ idempotencyKey: randomUUID(), fileName: 'large-fixture.mp4', byteSize: movie.length }, (async function*(){yield movie;})());
    const { path: videoPath } = await local('/api/native/media', { contentId: video.contentId, versionId: video.versionId });
    const location = native.origin + videoPath;
    equal((await fetch(location, { headers: { Range: 'bytes=0-15' } })).status, 404, 'bare grant cannot load from a document navigation');
    const shot = await fetch(location, { headers: { Range: 'bytes=22020095-22020110', 'Sec-Fetch-Site':'same-origin', 'Sec-Fetch-Dest':'video' } });
    equal(shot.status, 206, 'large media seeks through real Cloud authorization');
    equal(shot.headers.get('content-type'), 'video/mp4');
    equal(shot.headers.get('content-range'), `bytes 22020095-22020110/${movie.length}`);
    equal(shot.headers.get('content-length'), '16', 'bridge derives range length from the immutable version');
    equal(Buffer.from(await shot.arrayBuffer()), movie.subarray(22020095, 22020111));
    const mediaHeaders = { 'Sec-Fetch-Site':'same-origin', 'Sec-Fetch-Dest':'video' };
    const head = await fetch(location, { method:'HEAD', headers: { ...mediaHeaders, Range:'bytes=-4' } });
    equal(head.status, 206);
    equal(head.headers.get('content-range'), `bytes ${movie.length-4}-${movie.length-1}/${movie.length}`);
    equal(head.headers.get('content-length'), '4');
    equal((await head.arrayBuffer()).byteLength, 0);
    equal((await fetch(location, { headers: { ...mediaHeaders, Range:'bytes=99999999-' } })).status, 416);
    binaryFault = 'range';
    equal((await fetch(location, { headers: { ...mediaHeaders, Range:'bytes=-4' } })).status, 502);
    binaryFault = undefined;
    const bytes = Buffer.from('A durable synthetic original\n'); const sha256 = createHash('sha256').update(bytes).digest('hex');
    offline = true;
    const stagedResponse = await fetch(native.origin + '/api/native/files/stage', { method: 'POST', headers: { Authorization: 'Bearer ' + native.capability, Origin: native.origin,
      'Content-Type': 'application/octet-stream', 'X-Eremite-File-Metadata': encodeURIComponent(JSON.stringify({ fileName: 'original.txt', byteSize: bytes.length, sha256 })) }, body: bytes });
    equal(stagedResponse.status, 201); const staged = await stagedResponse.json(); equal(staged.sha256, sha256);
    const clientId = randomUUID();
    await local('/api/native/command', { operationId: randomUUID(), path: '/api/core/inbox/create', input: { clientId, title: 'Native offline link', url: 'https://example.test/native' },
      projection: [{ table: 'content_items', key: clientId, row: { id: clientId, title: 'Native offline link', kind: 'link', source_url: 'https://example.test/native', status: 'inbox', revision: 1 } }] });
    const protectedFiles = readdirSync(path.join(filesDirectory,'blobs'));
    equal(protectedFiles.length,1);
    ok(protectedFiles[0] !== sha256,'encrypted blob names do not reveal the original hash');
    const protectedBlob = path.join(filesDirectory,'blobs',protectedFiles[0]);
    const protectedBytes = readFileSync(protectedBlob);
    ok(!protectedBytes.includes(bytes),'original plaintext is absent from the offline blob');
    for(const file of readdirSync(directory))
      ok(!readFileSync(path.join(directory,file)).includes(Buffer.from('Native offline link')),'plaintext is absent from SQLite and its sidecars');
    const oldCapability = native.capability; await native.close(); native = await launch(); ok(native.capability !== oldCapability, 'restart rotates local capability');
    const restarted = await local('/api/native/state'); equal(restarted.replica.outbox.length, 1); equal(restarted.files.length, 1); equal(restarted.files[0].sha256, sha256);
    const download = await fetch(native.origin + '/api/native/files/content?localId=' + staged.localId, { headers: { Authorization: 'Bearer ' + native.capability } });
    equal(download.status, 200); equal(Buffer.from(await download.arrayBuffer()), bytes, 'offline original survives native reopen');
    offline = false; dropUpload = true;
    result = await local('/api/native/sync', {}); equal(result.files.status, 'pending'); equal(uploadCalls, 1);
    await native.close(); native = await launch();
    result = await local('/api/native/sync', {}); equal(result.files.uploaded, 1); equal(uploadCalls, 1, 'lost success acknowledgement never uploads a second file');
    const synced = await local('/api/native/state'); equal(synced.replica.outbox.length, 0); equal(synced.files[0].status, 'uploaded');
    const published = synced.files[0].result;
    const peer = await cloud('/api/sync/snapshot?' + new URLSearchParams({ deviceId: peerDevice }));
    ok(peer.changes.some(change => change.table === 'content_items' && change.key === clientId), 'peer receives native metadata');
    ok(peer.changes.some(change => change.table === 'file_versions' && change.key === published.versionId), 'peer receives the exact committed original version');
    const remoteRoute = '/api/native/files/remote?' + new URLSearchParams({ contentId: published.contentId, versionId: published.versionId });
    const remoteResponse = await fetch(native.origin + remoteRoute, { headers: { Authorization: 'Bearer ' + native.capability } });
    equal(remoteResponse.status, 200, 'native viewer retrieves the immutable selected version');
    equal(remoteResponse.headers.get('content-length'), String(bytes.length));
    equal(Buffer.from(await remoteResponse.arrayBuffer()), bytes, 'native viewer receives the original bytes');
    const fetchOriginal = () => fetch(native.origin + remoteRoute, { headers:{ Authorization:'Bearer ' + native.capability } });
    for (const fault of ['short','long','incorrect-digest']) {
      binaryFault = fault;
      await assert.rejects(async () => (await fetchOriginal()).arrayBuffer(), undefined, 'damaged stream cannot complete: ' + fault);
      checks++;
    }
    binaryFault = 'length-header';
    equal((await fetchOriginal()).status,502,'disagreeing supplied framing is refused before streaming');
    binaryFault = undefined;
    equal((await fetch(native.origin + remoteRoute)).status, 401, 'native viewer requires the loopback capability');
    const pinned = await local('/api/native/files/pin', { contentId: published.contentId, versionId: published.versionId });
    equal(pinned.sha256, sha256); equal(pinned.status, 'cached');
    equal([pinned.preview.kind, pinned.preview.versionId, pinned.preview.previewText], ['text', published.versionId, bytes.toString('utf8')]);
    equal(pinned.preview.contentUrl, undefined, 'pinned preview cannot carry an external source URL');
    const pinnedAgain = await local('/api/native/files/pin', { contentId: published.contentId, versionId: published.versionId });
    equal(pinnedAgain.localId, pinned.localId, 'repinning the exact version reuses the validated copy');
    const cachedPreviewRoute='/api/native/files/cached-preview?localId='+pinned.localId;
    offline=true;
    equal(await local(cachedPreviewRoute),pinned.preview,'native fixed TXT preview verifies its cached bytes offline');
    offline=false;

    const textRead = '/api/native/query?' + new URLSearchParams({ path: '/api/files/text?' + new URLSearchParams({
      contentId: published.contentId, versionId: published.versionId,
    }) });
    equal((await local(textRead)).text, bytes.toString('utf8'));
    const textOperationId = randomUUID();
    async function saveText(key = textOperationId) {
      const response = await fetch(native.origin + '/api/native/files/text', { method: 'POST', headers: {
        Authorization: 'Bearer ' + native.capability, Origin: native.origin, 'Content-Type': 'text/plain; charset=utf-8',
        'X-Eremite-Content-Id': published.contentId, 'X-Eremite-Expected-Version-Id': published.versionId,
        'Idempotency-Key': key, 'X-Eremite-Convert-To-UTF8': 'false',
      }, body: 'Synthetic text edit\n' });
      return { status: response.status, body: await response.json() };
    }
    const edited = await saveText();
    equal(edited.status, 200, JSON.stringify(edited.body));
    const textReplay = await saveText();
    equal(textReplay.status, 200);
    equal(textReplay.body.versionId, edited.body.versionId);
    const staleText = await saveText(randomUUID());
    equal([staleText.status, staleText.body.code], [409, 'revision_conflict'], 'stale native edit cannot overwrite the new version');
    const restore = await fetch(native.origin + '/api/native/files/restore', { method: 'POST', headers: {
      Authorization: 'Bearer ' + native.capability, Origin: native.origin, 'Content-Type': 'application/json',
    }, body: JSON.stringify({ contentId: published.contentId, versionId: published.versionId, expectedVersionId: edited.body.versionId, idempotencyKey: randomUUID() }) });
    const restoredBody = await restore.json();
    equal(restore.status, 200, JSON.stringify(restoredBody));
    equal(restoredBody.sha256, sha256);
    ok(restoredBody.versionId !== published.versionId && restoredBody.versionId !== edited.body.versionId, 'restore appends another immutable version');
    const afterRestore = await cloud('/api/sync/changes?' + new URLSearchParams({ epoch, deviceId: peerDevice, after: String(peer.cursor) }));
    ok(afterRestore.changes.some(change => change.table === 'file_versions' && change.key === edited.body.versionId));
    ok(afterRestore.changes.some(change => change.table === 'file_assets' && change.row?.current_version_id === restoredBody.versionId));
    const foreignRead = await fetch(native.origin + '/api/native/state', { headers: { Authorization: 'Bearer wrong' } }); equal(foreignRead.status, 401);
    const foreignOrigin = await fetch(native.origin + '/api/native/sync', { method: 'POST', headers: { Authorization: 'Bearer ' + native.capability, Origin: 'https://attacker.invalid', 'Content-Type': 'application/json' }, body: '{}' }); equal(foreignOrigin.status, 403);
    activeUser = 1; result = await local('/api/native/sync', {}); equal(result.replica.status, 'authentication-required'); equal(result.replica.code, 'native_account_mismatch'); activeUser = 0;
    for (const filename of readdirSync(directory)) {
      const stored = readFileSync(path.join(directory, filename));
      ok(!stored.includes(Buffer.from(tokens[0])) && !stored.includes(Buffer.from(tokens[1])) && !stored.includes(Buffer.from(native.capability)), 'session and local capability are not persisted');
    }
    equal((await local('/api/native/state')).replica.epoch, epoch);
    const toolSource = randomUUID();
    await cloud('/api/core/inbox/create', { clientId: toolSource, title: 'Synthetic native draft source', url: 'https://example.test/draft-source' });
    const toolIntent = { contentItemIds: [toolSource], expectedRevision: 1, idempotencyKey: randomUUID() };
    const toolCall = async (input, observedEpoch = epoch) => {
      const response = await fetch(native.origin + '/api/native/draft-tool', { method: 'POST', headers: {
        Authorization: 'Bearer ' + native.capability, Origin: native.origin, 'Content-Type': 'application/json',
      }, body: JSON.stringify({ epoch: observedEpoch, input }) });
      return { status: response.status, body: await response.json() };
    };
    const wrongEpoch = epoch === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64);
    const rejectedEpoch = await toolCall(toolIntent, wrongEpoch);
    equal(rejectedEpoch.status, 409, 'native host rejects stale confirmation');
    equal(rejectedEpoch.body.code, 'sync_epoch_changed');
    const stale = await toolCall({ ...toolIntent, expectedRevision: 2 });
    equal(stale.status, 409, 'tool owner rejects an unexpected input revision');
    equal(stale.body.code, 'revision_conflict');
    equal(fixture.db.prepare('SELECT count(*) n FROM database_tool_runs').get().n, 0, 'rejected tool intents do not execute');
    const completed = await toolCall(toolIntent);
    equal(completed.status, 200);
    equal(completed.body.created.length, 1);
    const replay = await toolCall(toolIntent);
    equal(replay.status, 200);
    equal(replay.body.replayed, true);
    equal(replay.body.run.id, completed.body.run.id);
    equal(fixture.db.prepare('SELECT count(*) n FROM database_tool_runs').get().n, 1);
    const currentMedia = await local('/api/native/media', { contentId: video.contentId, versionId: video.versionId });
    await cloud('/api/sync/revoke', { deviceId: profile.deviceId });
    equal((await fetch(native.origin + currentMedia.path, { headers: { Range:'bytes=0-15', 'Sec-Fetch-Site':'same-origin', 'Sec-Fetch-Dest':'video' } })).status,404,
      'a previously issued media grant loses access on the next byte request');
    const deniedPin = await fetch(native.origin + '/api/native/files/pin', { method: 'POST', headers: {
      Authorization: 'Bearer ' + native.capability, Origin: native.origin, 'Content-Type': 'application/json',
    }, body: JSON.stringify({ contentId: published.contentId, versionId: published.versionId }) });
    equal(deniedPin.status, 404, 'a revoked device cannot fetch another original');
    equal((await fetch(native.origin + remoteRoute, { headers: { Authorization: 'Bearer ' + native.capability } })).status, 404, 'revoked device cannot fetch new online preview bytes');
    const versionsBeforeDeniedWrite = fixture.db.prepare("SELECT count(*) n FROM file_versions WHERE workspace_id=? AND asset_id=?").get(profile.workspaceId, published.assetId).n;
    equal((await saveText(randomUUID())).status, 404, 'a revoked device cannot edit a text version');
    equal(fixture.db.prepare("SELECT count(*) n FROM file_versions WHERE workspace_id=? AND asset_id=?").get(profile.workspaceId, published.assetId).n,
      versionsBeforeDeniedWrite, 'device revocation applies before any file publication');
    equal((await local('/api/native/state')).files.length, 2, 'revocation does not create another cached copy');
    const damaged = Buffer.from(protectedBytes);
    damaged[damaged.length-1] ^= 1;
    writeFileSync(protectedBlob,damaged);
    const deniedDamaged = await fetch(native.origin+'/api/native/files/content?localId='+pinned.localId, { headers:{Authorization:'Bearer '+native.capability} });
    equal(deniedDamaged.status,503,'authentication failure cannot stream offline plaintext');
    equal((await deniedDamaged.json()).code,'native_replica_integrity');
    const deniedPreview = await fetch(native.origin+cachedPreviewRoute,{headers:{Authorization:'Bearer '+native.capability}});
    equal([deniedPreview.status,(await deniedPreview.json()).code],[503,'native_replica_integrity']);
    writeFileSync(protectedBlob,protectedBytes);
    equal((await local('/api/native/sync',{})).replica.code,'not_found','native bridge confirms device revocation against the server');
    const locked = await fetch(native.origin+'/api/native/state', { headers:{Authorization:'Bearer '+native.capability} });
    equal([locked.status,(await locked.json()).code],[403,'native_device_revoked']);
    await native.close(); native = null;
    offline=true;
    await assert.rejects(launch(),{code:'native_device_revoked'},'confirmed revocation persists through an offline restart'); checks++;
    equal(unexpectedProbeHeaders, [], 'native session probes do not carry upload headers or declare a body');
    console.log(`Native loopback integration PASS: ${checks} checks; actual Cloud HTTP handler, SQLite reopen, original bytes, response-loss receipt, fixed-version pin, account binding.`);
  } finally {
    await native?.close(); protectionKey.fill(0); bridge.closeAllConnections(); await new Promise(resolve => bridge.close(resolve));
    globalThis[key] = previous; fixture.cleanup();
    for (const [folder, parent] of [[directory, syntheticReplicaRoot], [filesDirectory, syntheticOfflineRoot]]) {
      const actual = realpathSync.native(folder); assert.equal(path.dirname(actual).toLowerCase(), path.resolve(parent).toLowerCase()); assert.equal(actual.toLowerCase(), path.resolve(folder).toLowerCase());
      rmSync(actual, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
    }
  }
});
