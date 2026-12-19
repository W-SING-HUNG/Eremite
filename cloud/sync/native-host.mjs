import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fetch as networkFetch } from 'undici';
import { createReplica } from './replica.mjs';
import { createSqliteReplicaStore } from './sqlite-replica.mjs';
import { createOfflineFiles } from './offline-files.mjs';
import { createNativeTools } from './native-tools.mjs';
import { nativeToolOptions } from './native-tool-options.mjs';
import { findWebEntry, renderWeb, webAssetRejection } from '../web/page.mjs';
import { verifyCloudArtifact } from '../../scripts/cloud-start.mjs';
import { parseByteRange } from '../../src/modules/viewer/http-rules.mjs';

const fail = (code, status = 400) => { throw Object.assign(new Error(code), { code, status }); };
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);
const safeCode = error => typeof error?.code === 'string' && /^[a-z][a-z0-9_]{0,100}$/u.test(error.code) ? error.code : 'native_unavailable';
const maximumOriginalBytes = 512 * 1024 * 1024;
const videoTypes = new Set(['video/mp4', 'video/webm']);

async function rejectFileResponse(response, code, status) {
  await response.body?.cancel().catch(() => {});
  fail(code, status);
}

function consistentFileResponse(response, etag, size) {
  const declared = response.headers.get('content-length');
  const encoding = response.headers.get('content-encoding');
  return response.headers.get('etag') === etag &&
    (declared === null || /^(0|[1-9][0-9]{0,8})$/u.test(declared) && Number(declared) === size) &&
    (encoding === null || encoding === 'identity');
}

async function* verifiedFileBytes(response, length, assertCurrent, sha256) {
  const hash = sha256 ? createHash('sha256') : undefined;
  let received = 0, last;
  for await (const bytes of response.body ?? []) {
    assertCurrent();
    if (!bytes.length) continue;
    received += bytes.length;
    if (received > length) fail('native_invalid_file_length', 502);
    hash?.update(bytes);
    // Hold the final bytes until EOF and, for complete originals, hash
    // verification. A failed stream can never deliver a complete download.
    if (received === length) last = bytes;
    else yield bytes;
  }
  assertCurrent();
  if (received !== length) fail('native_invalid_file_length', 502);
  if (hash && hash.digest('hex') !== sha256) fail('native_invalid_file_digest', 502);
  if (last) yield last;
}

/** Existing Cloud session only. This adapter never stores or returns credentials. */
export function createNativeTransport({ profile, serverOrigin, credentials, fetchImpl = networkFetch, signal }) {
  const origin = new URL(serverOrigin).origin;
  if (!origin.startsWith('https://') || typeof credentials !== 'function' || !['accountId', 'workspaceId', 'deviceId'].every(key => uuid(profile?.[key]))) fail('native_invalid_binding');
  const bound = Object.freeze({ ...profile });
  async function authenticatedFetch(route, options = {}) {
    signal?.throwIfAborted();
    const target = new URL(route, origin);
    if (target.origin !== origin || !/^\/api\/(?:session$|sync\/|files\/|core\/search\/search$|workspace\/(?:ai|host-tools|native-tools(?:\/publish)?)$|tools\/content-to-action-drafts\/execute$)/u.test(target.pathname)) fail('native_remote_route_forbidden');
    const secret = await credentials();
    if (!secret || typeof secret.cookie !== 'string' || !secret.cookie.startsWith('__Host-eremite_session=') || /[\r\n]/u.test(secret.cookie)
      || typeof secret.csrfToken !== 'string' || !secret.csrfToken || !/^[a-f0-9]{64}$/u.test(secret.release ?? '')) fail('native_authentication_required', 401);
    const headers = new Headers(options.headers);
    headers.set('Cookie', secret.cookie); headers.set('X-Eremite-CSRF', secret.csrfToken); headers.set('X-Eremite-Client-Release', secret.release); headers.set('Origin', origin);
    const requestSignal = options.signal ? AbortSignal.any([signal, options.signal].filter(Boolean)) : signal;
    const request = (url, init) => fetchImpl(url, { ...init, redirect: 'error', cache: 'no-store', signal: requestSignal });
    // A probe has no body. Never reuse an upload's Content-Length on a
    // keep-alive connection, where it would consume the next request's bytes.
    const observed = await request(new URL('/api/session', origin), { method: 'GET', headers: { Cookie: secret.cookie } });
    if (!observed.ok) { await observed.body?.cancel(); fail('native_authentication_required', 401); }
    const session = await observed.json();
    if (session.principal?.userId !== bound.accountId || session.principal?.workspaceId !== bound.workspaceId) fail('native_account_mismatch', 403);
    if (target.pathname === '/api/session') return Response.json(session);
    signal?.throwIfAborted();
    return request(target, { ...options, headers });
  }
  return Object.freeze({ request: authenticatedFetch });
}

async function jsonBody(request, maximum = 65536) {
  if (!(request.headers['content-type'] ?? '').startsWith('application/json')) fail('native_json_required', 415);
  let size = 0; const chunks = [];
  for await (const chunk of request) { size += chunk.length; if (size > maximum) fail('native_request_too_large', 413); chunks.push(chunk); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail('native_invalid_json'); }
}

/** A loopback bridge to the same account-bound replica, not another identity service. */
export async function startNativeHost({ directory, filesDirectory, profile, serverOrigin, credentials, fetchImpl, reviewArtifact, installedAccount = false, startupProbe = false, preferences, protectionKey, nativeToolKey, onShutdown, syncIntervalMs = 15000 } = {}) {
  if (!Number.isSafeInteger(syncIntervalMs) || syncIntervalMs < 0 || syncIntervalMs > 60000 || (syncIntervalMs > 0 && syncIntervalMs < 1000)) fail('native_invalid_interval');
  const artifact = reviewArtifact === undefined ? null : verifyCloudArtifact(reviewArtifact);
  const controller = new AbortController();
  const remote = createNativeTransport({ profile, serverOrigin, credentials, fetchImpl, signal: controller.signal });
  const storage = createSqliteReplicaStore({ directory, protectionKey, installedAccount });
  const authorizationSlot = 'native-device-state:' + JSON.stringify([new URL(serverOrigin).origin, profile.accountId, profile.workspaceId, profile.deviceId]);
  let replica, files, revoked = false;
  try {
    if ((await storage.read(authorizationSlot))?.revoked === true) fail('native_device_revoked', 403);
    replica = createReplica({ ...profile, serverOrigin, store: storage, fetchImpl: (url, options) => remote.request(url, options), signal: controller.signal });
    files = createOfflineFiles({ directory: filesDirectory, store: storage, ...profile, serverOrigin, protectionKey, installedAccount, request: remote.request });
    if (installedAccount && !startupProbe && !(await replica.getState()).epoch) {
      // Never announce a first login before the owner snapshot is durable.
      const first = await replica.syncOnce();
      if (first.status !== 'synced' || !(await replica.getState()).epoch) fail('initial_sync_incomplete', 503);
    }
    if (installedAccount && !startupProbe) {
      const key = 'native-account-settings:' + authorizationSlot;
      preferences = preferences ? await storage.transact(key, () => preferences) : await storage.read(key);
    }
  } catch (error) { files?.close(); storage.close(); throw error; }
  const capability = randomBytes(32).toString('base64url'); const expected = Buffer.from('Bearer ' + capability);
  const mediaGrants = new Map();
  let origin, timer, closed = false, syncing = null;
  const fileHeaders = epoch => ({ 'X-Eremite-Sync-Epoch': epoch, 'X-Eremite-Sync-Device': profile.deviceId });
  function assertFileReadActive() {
    if (closed || revoked) fail('native_device_revoked', 403);
  }
  async function onlineFileDescriptor(contentId, versionId, epoch, signal) {
    const query = new URLSearchParams({ contentId, versionId });
    const response = await remote.request('/api/files/descriptor?' + query, { headers: fileHeaders(epoch), signal });
    if (response.status !== 200) await rejectFileResponse(response, 'native_file_descriptor_unavailable', response.ok ? 502 : response.status);
    const descriptor = await response.json();
    assertFileReadActive();
    if (descriptor?.contentId !== contentId || descriptor.versionId !== versionId ||
        !Number.isSafeInteger(descriptor.byteSize) || descriptor.byteSize < 0 || descriptor.byteSize > maximumOriginalBytes ||
        !/^[a-f0-9]{64}$/u.test(descriptor.sha256 ?? '')) fail('native_file_descriptor_invalid', 502);
    return descriptor;
  }
  const tools=nativeToolKey===undefined?null:createNativeTools({key:nativeToolKey,request:remote.request,configuration:profile,state:()=>replica.getState(),refresh:synchronize});
  const view = async () => ({ profile: { ...profile }, ...(installedAccount && { preferences, accountOrigin: new URL(serverOrigin).origin }), replica: await replica.getState(), files: await files.list(), nativeTools:Boolean(tools) });
  async function synchronize() {
    if (closed) fail('native_closed', 503);
    if (syncing) return syncing;
    syncing = (async () => {
      const first = await replica.syncOnce();
      if (first.status !== 'synced') {
        // A normal owner command can also report not_found. Only an explicit
        // device-bound snapshot denial can turn that into a durable local lock.
        if (first.code === 'not_found') {
          const confirmation = await remote.request('/api/sync/snapshot?' + new URLSearchParams({ deviceId: profile.deviceId }));
          const denied = confirmation.status === 404 && (await confirmation.json().catch(() => null))?.code === 'not_found';
          if (denied) {
            revoked = true;
            await storage.transact(authorizationSlot, () => ({ revoked: true }));
          } else if (confirmation.status !== 404) await confirmation.body?.cancel();
        }
        return { replica: first, files: { status: 'not-started' } };
      }
      const state = await replica.getState();
      const transferred = await files.sync(state.epoch);
      const final = transferred.uploaded ? await replica.syncOnce() : first;
      return { replica: final, files: transferred };
    })().finally(() => { syncing = null; });
    return syncing;
  }
  async function managedToolResponse(outgoing, input) {
    const {epoch}=await replica.getState();
    if(!epoch)fail('replica_snapshot_required',409);
    const abort=new AbortController();
    outgoing.once('close',()=>{if(!outgoing.writableEnded)abort.abort();});
    const upstream=await remote.request('/api/workspace/host-tools',{
      method:input===undefined?'GET':'POST',signal:abort.signal,
      headers:{'X-Eremite-Sync-Epoch':epoch,'X-Eremite-Sync-Device':profile.deviceId,
        ...(input===undefined?{}:{'Content-Type':'application/json'})},
      ...(input===undefined?{}:{body:JSON.stringify(input)}),
    });
    return send(outgoing,await upstream.json(),upstream.status);
  }
  function assertLocalRequest(incoming) {
    if (incoming.headers.host !== new URL(origin).host || !['127.0.0.1', '::ffff:127.0.0.1'].includes(incoming.socket.remoteAddress)) fail('native_origin_forbidden', 403);
  }
  function authorize(incoming,{allowRevoked=false}={}) {
    assertLocalRequest(incoming);
    const supplied = Buffer.from(incoming.headers.authorization ?? '');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) fail('native_capability_required', 401);
    if (incoming.headers.origin !== undefined && incoming.headers.origin !== origin) fail('native_origin_forbidden', 403);
    if (incoming.method !== 'GET' && incoming.headers.origin !== origin) fail('native_origin_forbidden', 403);
    if (revoked&&!allowRevoked) fail('native_device_revoked', 403);
  }
  function send(outgoing, value, status = 200) {
    outgoing.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store, private', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'" });
    outgoing.end(JSON.stringify(value));
  }
  const server = createServer(async (incoming, outgoing) => {
    try {
      assertLocalRequest(incoming);
      if (!incoming.url?.startsWith('/') || incoming.url.startsWith('//')) fail('native_route_not_found', 404);
      const url = new URL(incoming.url, origin);
      const media = /^\/api\/native\/media\/([A-Za-z0-9_-]{43})$/u.exec(url.pathname);
      if (media && !url.search && ['GET', 'HEAD'].includes(incoming.method)) {
        const binding = mediaGrants.get(media[1]);
        if (!binding || binding.expiresAt <= Date.now() || revoked || incoming.headers['sec-fetch-site'] !== 'same-origin' ||
          incoming.headers['sec-fetch-dest'] !== 'video') fail('native_media_not_available', 404);
        if (binding.epoch !== (await replica.getState()).epoch) fail('sync_epoch_changed', 409);
        const range = incoming.headers.range;
        if (range !== undefined && !/^bytes=(?:[0-9]{1,9}-[0-9]{0,9}|-[0-9]{1,9})$/u.test(range)) fail('native_invalid_media_range', 416);
        const requested = parseByteRange(range, binding.byteSize);
        const signal = new AbortController();
        outgoing.once('close', () => { if (!outgoing.writableEnded) signal.abort(); });
        const upstream = await remote.request('/api/files/content?' + new URLSearchParams({ contentId: binding.contentId, versionId: binding.versionId }), {
          method: incoming.method, signal: signal.signal,
          headers: { ...fileHeaders(binding.epoch), 'Accept-Encoding': 'identity', ...(range ? { Range: range } : {}) },
        });
        const contentRange = upstream.headers.get('content-range');
        if (requested === 'invalid' && upstream.status === 416 && !revoked &&
            contentRange === `bytes */${binding.byteSize}` && upstream.headers.get('etag') === `"${binding.sha256}"`) {
          await upstream.body?.cancel().catch(() => {});
          outgoing.writeHead(416, { 'Content-Range': contentRange, 'Cache-Control': 'private, no-store' });
          outgoing.end(); return;
        }
        if (revoked || !upstream.ok || requested === 'invalid' || requested === 'multiple') {
          await rejectFileResponse(upstream, 'native_media_not_available', revoked ? 403 : upstream.ok || upstream.status === 416 ? 502 : upstream.status);
        }
        const size = requested ? requested.end - requested.start + 1 : binding.byteSize;
        const expectedRange = requested ? `bytes ${requested.start}-${requested.end}/${binding.byteSize}` : null;
        if (upstream.status !== (requested ? 206 : 200) || contentRange !== expectedRange ||
            upstream.headers.get('content-type') !== binding.mimeType || !consistentFileResponse(upstream, `"${binding.sha256}"`, size) ||
            (incoming.method === 'GET' && size > 0 && !upstream.body)) await rejectFileResponse(upstream, 'native_media_not_available', 502);
        outgoing.writeHead(upstream.status, { 'Content-Type': binding.mimeType, 'Content-Length': size,
          'Accept-Ranges': 'bytes', ...(contentRange ? { 'Content-Range': contentRange } : {}),
          'Cache-Control': 'private, no-store, no-transform', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' });
        if (incoming.method === 'GET') await pipeline(verifiedFileBytes(upstream, size, assertFileReadActive, requested ? undefined : binding.sha256), outgoing, { signal: signal.signal });
        else { await upstream.body?.cancel(); outgoing.end(); }
        return;
      }
      if (artifact && incoming.method === 'GET') {
        const publicEntry = findWebEntry('GET', url.pathname);
        if (publicEntry && (publicEntry.asset === 'workspace' || publicEntry.asset.startsWith('unified') ||
          ['viewer','pdf','pdfWorker','manifest','icon','pwa','brandSymbol','app192','app512','maskableIcon',
            'appleIcon','deviceAccess','brandStyle','brandMark','brandText','brandChinese','identityStyle','productSky','productAccountLight'].includes(publicEntry.asset))) {
          if (webAssetRejection(url, publicEntry, artifact.sourceSha256)) fail('native_asset_version_invalid', 404);
          const result = renderWeb(publicEntry.asset, reviewArtifact, { release: artifact.sourceSha256, artifactSha256: artifact.artifactSha256 });
          outgoing.writeHead(200, { 'Content-Type': result.type, 'Cache-Control': 'no-store, private',
            'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
            'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; worker-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'" });
          outgoing.end(publicEntry.asset === 'workspace' ? result.body.replace('<html ', '<html data-eremite-host="native" ') : result.body);
          return;
        }
      }
      authorize(incoming,{allowRevoked:incoming.method==='POST'&&url.pathname==='/api/native/shutdown'&&!url.search});
      if (incoming.method === 'POST' && url.pathname === '/api/native/media' && !url.search) {
        const input = await jsonBody(incoming, 1024);
        if (!input || Object.keys(input).length !== 2 || !uuid(input.contentId) || !uuid(input.versionId)) fail('native_invalid_file_reference');
        const { epoch } = await replica.getState();
        if (!epoch) fail('replica_snapshot_required', 409);
        const abort = new AbortController();
        outgoing.once('close', () => { if (!outgoing.writableEnded) abort.abort(); });
        const descriptor = await onlineFileDescriptor(input.contentId, input.versionId, epoch, abort.signal);
        if (!videoTypes.has(descriptor.mimeType)) fail('native_media_not_available', 415);
        if (epoch !== (await replica.getState()).epoch) fail('sync_epoch_changed', 409);
        for (const [token, binding] of mediaGrants) if (binding.expiresAt <= Date.now()) mediaGrants.delete(token);
        // Bound abandoned grants within this launcher. A new grant does not affect the workspace capability.
        if (mediaGrants.size >= 16) mediaGrants.delete(mediaGrants.keys().next().value);
        const token = randomBytes(32).toString('base64url');
        mediaGrants.set(token, { ...descriptor, epoch, expiresAt: Date.now() + 30 * 60_000 });
        return send(outgoing, { path: '/api/native/media/' + token }, 201);
      }
      if(incoming.method==='POST'&&url.pathname==='/api/native/shutdown'&&!url.search){
        if(typeof onShutdown!=='function')fail('native_shutdown_unavailable',403);
        await jsonBody(incoming);
        outgoing.once('finish',()=>onShutdown());
        return send(outgoing,{closed:true});
      }
      if (incoming.method === 'GET' && url.pathname === '/api/native/state' && !url.search) return send(outgoing, await view());
      if (incoming.method === 'POST' && url.pathname === '/api/native/command' && !url.search) {
        await replica.enqueueCommand(await jsonBody(incoming)); send(outgoing, await view(), 201); void synchronize().catch(() => {}); return;
      }
      if (incoming.method === 'POST' && url.pathname === '/api/native/resolve' && !url.search) {
        const { operationId, choice } = await jsonBody(incoming, 8192);
        if (choice === undefined) await replica.resolveCommand(operationId);
        else await replica.reapplyMetadataConflict(operationId, choice);
        return send(outgoing, await view());
      }
      if (url.pathname==='/api/native/tools/availability'&&incoming.method==='GET'&&!url.search) {
        if(!tools)return await managedToolResponse(outgoing);
        return send(outgoing,await tools.availability());
      }
      if (url.pathname==='/api/native/tools/options'&&incoming.method==='GET') {
        if(url.search.length>3000)fail('native_tool_selection_invalid',400);
        return send(outgoing,nativeToolOptions(await replica.getState(),url.searchParams));
      }
      if (url.pathname==='/api/native/tools/execute'&&incoming.method==='POST'&&!url.search) {
        const input=await jsonBody(incoming,65536);
        if(!input||typeof input!=='object'||Array.isArray(input))fail('native_tool_selection_invalid',400);
        if(!tools)return await managedToolResponse(outgoing,{...input,action:'begin'});
        return send(outgoing,await tools.execute(input));
      }
      if (incoming.method === 'POST' && url.pathname === '/api/native/draft-tool' && !url.search) {
        const { input, epoch } = await jsonBody(incoming, 8192);
        if (!/^[a-f0-9]{64}$/u.test(epoch ?? '') || !input || typeof input !== 'object' || Array.isArray(input))
          fail('native_invalid_tool_intent');
        if (epoch !== (await replica.getState()).epoch) fail('sync_epoch_changed', 409);
        const result = await remote.request('/api/tools/content-to-action-drafts/execute', { method: 'POST',
          headers: { 'X-Eremite-Sync-Epoch': epoch, 'X-Eremite-Sync-Device': profile.deviceId, 'Content-Type': 'application/json' },
          body: JSON.stringify(input) });
        return send(outgoing, await result.json(), result.status);
      }
      if (url.pathname === '/api/native/ai' && ['GET','POST'].includes(incoming.method)) {
        if (incoming.method === 'POST' && url.search) fail('native_invalid_ai_input');
        const { epoch } = await replica.getState();
        if (!epoch) fail('replica_snapshot_required',409);
        const abort=new AbortController();
        outgoing.once('close',()=>{ if(!outgoing.writableEnded) abort.abort(); });
        const payload = incoming.method==='POST' ? await jsonBody(incoming,48000) : undefined;
        const response = await remote.request('/api/workspace/ai'+url.search,{method:incoming.method,signal:abort.signal,
          headers:{'X-Eremite-Sync-Epoch':epoch,'X-Eremite-Sync-Device':profile.deviceId,
            ...(payload===undefined?{}:{'Content-Type':'application/json'})},
          ...(payload===undefined?{}:{body:JSON.stringify(payload)})});
        if(response.headers.get('content-type')?.includes('text/event-stream') && response.body){
          outgoing.writeHead(response.status,{'Content-Type':'text/event-stream','Cache-Control':'private, no-store',
            'X-Eremite-Run-Id':response.headers.get('X-Eremite-Run-Id')??'','X-Content-Type-Options':'nosniff'});
          await pipeline(Readable.fromWeb(response.body),outgoing).catch(()=>abort.abort());
          return;
        }
        return send(outgoing,await response.json(),response.status);
      }
      if (incoming.method === 'GET' && url.pathname === '/api/native/query' && [...url.searchParams].length === 1) {
        const target = url.searchParams.get('path') ?? '';
        if (!/^\/api\/(?:core\/search\/search|files\/(?:preview|text|text-profile))\?/u.test(target) || target.length > 4096) fail('native_remote_route_forbidden', 403);
        const { epoch } = await replica.getState();
        if (!epoch) fail('replica_snapshot_required', 409);
        const result = await remote.request(target, { method: 'GET', headers: {
          'X-Eremite-Sync-Epoch': epoch, 'X-Eremite-Sync-Device': profile.deviceId,
        } });
        return send(outgoing, await result.json(), result.status);
      }
      if (incoming.method === 'POST' && url.pathname === '/api/native/sync' && !url.search) { await jsonBody(incoming); return send(outgoing, await synchronize()); }

      if (incoming.method === 'POST' && url.pathname === '/api/native/files/text' && !url.search) {
        const contentId = incoming.headers['x-eremite-content-id'];
        const expectedVersionId = incoming.headers['x-eremite-expected-version-id'];
        const idempotencyKey = incoming.headers['idempotency-key'];
        const convertToUtf8 = incoming.headers['x-eremite-convert-to-utf8'];
        if (![contentId, expectedVersionId, idempotencyKey].every(uuid) ||
            !['true','false'].includes(convertToUtf8) || incoming.headers['content-type'] !== 'text/plain; charset=utf-8')
          fail('native_invalid_file_metadata');
        const { epoch } = await replica.getState();
        if (!epoch) fail('replica_snapshot_required', 409);
        const abort = new AbortController();
        outgoing.once('close', () => { if (!outgoing.writableEnded) abort.abort(); });
        const result = await remote.request('/api/files/text', { method: 'POST', signal: abort.signal,
          body: Readable.toWeb(incoming), duplex: 'half', headers: {
            'Content-Type': 'text/plain; charset=utf-8', 'Idempotency-Key': idempotencyKey,
            'X-Eremite-Content-Id': contentId, 'X-Eremite-Expected-Version-Id': expectedVersionId,
            'X-Eremite-Convert-To-UTF8': convertToUtf8, 'X-Eremite-Sync-Epoch': epoch, 'X-Eremite-Sync-Device': profile.deviceId,
          } });
        return send(outgoing, await result.json(), result.status);
      }
      if (incoming.method === 'POST' && url.pathname === '/api/native/files/restore' && !url.search) {
        const input = await jsonBody(incoming);
        const keys = ['contentId','versionId','expectedVersionId','idempotencyKey'];
        if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== keys.length || !keys.every(key => uuid(input[key])))
          fail('native_invalid_file_metadata');
        const { epoch } = await replica.getState();
        if (!epoch) fail('replica_snapshot_required', 409);
        const result = await remote.request('/api/files/restore', { method: 'POST', body: JSON.stringify(input), headers: {
          'Content-Type': 'application/json', 'X-Eremite-Sync-Epoch': epoch, 'X-Eremite-Sync-Device': profile.deviceId,
        } });
        return send(outgoing, await result.json(), result.status);
      }
      if (incoming.method === 'POST' && url.pathname === '/api/native/files/stage' && !url.search) {
        if (incoming.headers['content-type'] !== 'application/octet-stream') fail('native_binary_required', 415);
        const header = incoming.headers['x-eremite-file-metadata']; let input;
        try { if (typeof header !== 'string' || header.length > 16000) throw Error(); input = JSON.parse(decodeURIComponent(header)); } catch { fail('native_invalid_file_metadata'); }
        if (!input || typeof input !== 'object' || Array.isArray(input)) fail('native_invalid_file_metadata');
        const current = await replica.getState();
        const result = await files.stage({ ...input, epoch: current.epoch }, incoming);
        send(outgoing, result, 201); void synchronize().catch(() => {}); return;
      }
      if (incoming.method === 'POST' && url.pathname === '/api/native/files/pin' && !url.search) {
        const input = await jsonBody(incoming); const current = await replica.getState();
        return send(outgoing, await files.pin({ ...input, epoch: current.epoch }), 201);
      }
      if (incoming.method === 'GET' && url.pathname === '/api/native/files/remote') {
        const { contentId, versionId } = Object.fromEntries(url.searchParams);
        if (url.searchParams.size !== 2 || !uuid(contentId) || !uuid(versionId)) fail('native_invalid_file_reference');
        const { epoch } = await replica.getState();
        if (!epoch) fail('replica_snapshot_required', 409);
        const abort = new AbortController();
        outgoing.once('close', () => { if (!outgoing.writableEnded) abort.abort(); });
        const { byteSize: size, sha256 } = await onlineFileDescriptor(contentId, versionId, epoch, abort.signal);
        const result = await remote.request('/api/files/download?' + new URLSearchParams({ contentId, versionId }), {
          method: 'GET', signal: abort.signal, headers: { ...fileHeaders(epoch), 'Accept-Encoding': 'identity' },
        });
        if (!result.ok) return send(outgoing, await result.json(), result.status);
        if (revoked || result.status !== 200 || result.headers.has('content-range') || result.headers.get('content-type') !== 'application/octet-stream' ||
            !consistentFileResponse(result, `"${sha256}"`, size) || (size > 0 && !result.body)) {
          await rejectFileResponse(result, 'native_invalid_file_length', revoked ? 403 : 502);
        }
        outgoing.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': size,
          'Cache-Control': 'no-store, private', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'attachment' });
        await pipeline(verifiedFileBytes(result, size, assertFileReadActive, sha256), outgoing, { signal: abort.signal });
        return;
      }
      if (incoming.method === 'GET' && url.pathname === '/api/native/files/cached-preview' && url.searchParams.size === 1 && url.searchParams.has('localId')) {
        const { epoch } = await replica.getState();
        const preview = await files.preview(url.searchParams.get('localId'), epoch);
        if (revoked) fail('native_device_revoked', 403);
        return send(outgoing, preview);
      }
      if (incoming.method === 'GET' && url.pathname === '/api/native/files/content' && [...url.searchParams].length === 1 && url.searchParams.has('localId')) {
        const opened = await files.read(url.searchParams.get('localId'));
        outgoing.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(opened.descriptor.byteSize), 'Cache-Control': 'no-store, private', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'attachment' });
        await pipeline(opened.body, outgoing); return;
      }
      fail('native_route_not_found', 404);
    } catch (error) {
      if (!outgoing.headersSent && !outgoing.destroyed) send(outgoing, { code: safeCode(error) }, Number.isInteger(error.status) ? error.status : 503);
      else outgoing.destroy();
    }
  });
  server.requestTimeout = 30 * 60 * 1000; server.headersTimeout = 15000;
  try { await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); }); }
  catch (error) { files.close(); replica.close(); throw error; }
  origin = `http://127.0.0.1:${server.address().port}`;
  if (syncIntervalMs) { timer = setInterval(() => { void synchronize().catch(() => {}); }, syncIntervalMs); timer.unref(); }
  return Object.freeze({ origin, capability, launchUrl: artifact ? origin + '/workspace#device=' + capability : null, profile: Object.freeze({ ...profile }),
    async close() {
      if (closed) return; closed = true; clearInterval(timer); controller.abort();
      const stopped = new Promise(resolve => server.close(resolve)); server.closeAllConnections(); await stopped;
      await syncing?.catch(() => {}); await tools?.close(); files.close(); replica.close();
    },
  });
}
