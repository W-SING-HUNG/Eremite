import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { realpathSync, rmSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { startNativeHost } from '../cloud/sync/native-host.mjs';
import { syntheticReplicaRoot } from '../cloud/sync/sqlite-replica.mjs';
import { syntheticOfflineRoot } from '../cloud/sync/offline-files.mjs';

export async function checkStandaloneNativeFiles({ port, origin, proxyToken, profile, credentials, file, original, media, video }) {
  const id = randomUUID();
  const directory = path.join(syntheticReplicaRoot, 'replica-standalone-' + id);
  const filesDirectory = path.join(syntheticOfflineRoot, 'files-standalone-' + id);
  const key = randomBytes(32);
  const framing = [];
  let host;
  // The fixture stands in for the trusted reverse proxy. The complete response
  // travels through the real Next standalone HTTP listener and Node bridge.
  function forward(url, options) {
    assert.equal(url.origin, origin);
    const headers = Object.fromEntries(new Headers(options.headers));
    Object.assign(headers, { Host: url.host, 'X-Forwarded-Host': url.host, 'X-Forwarded-Proto': 'https',
      'X-Forwarded-Port': '443', 'X-Forwarded-For': '192.0.2.44', 'X-Eremite-Proxy-Token': proxyToken });
    return new Promise((resolve, reject) => {
      const request = http.request({ hostname: '127.0.0.1', port, path: url.pathname + url.search,
        method: options.method ?? 'GET', headers, signal: options.signal }, response => {
        if (['/api/files/content','/api/files/download'].includes(url.pathname)) framing.push({
          method: options.method, length: response.headers['content-length'] ?? null,
          status: response.statusCode, transfer: response.headers['transfer-encoding'] ?? null,
        });
        const body = options.method === 'HEAD' ? null : Readable.toWeb(response);
        if (!body) response.resume();
        resolve(new Response(body, { status: response.statusCode, headers: response.headers }));
      });
      request.once('error', reject);
      request.setTimeout(15000, () => request.destroy(Error('synthetic_standalone_file_timeout')));
      request.end(options.body);
    });
  }
  try {
    host = await startNativeHost({ directory, filesDirectory, profile, protectionKey: key, serverOrigin: origin,
      credentials: () => credentials, fetchImpl: forward, syncIntervalMs: 0 });
    const headers = { Authorization: 'Bearer ' + host.capability, Origin: host.origin };
    const json = { ...headers, 'Content-Type': 'application/json' };
    const local = (route, options) => fetch(host.origin + route, { ...options, signal: AbortSignal.timeout(15000) });
    const synced = await local('/api/native/sync', { method: 'POST', headers: json, body: '{}' });
    assert.equal((await synced.json()).replica.status, 'synced');
    const downloaded = await local('/api/native/files/remote?' + new URLSearchParams(file), { headers });
    assert.equal(downloaded.status, 200);
    assert.equal(downloaded.headers.get('content-length'), String(original.length));
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), original);

    const issued = await local('/api/native/media', { method: 'POST', headers: json, body: JSON.stringify(media) });
    assert.equal(issued.status, 201);
    const { path: token } = await issued.json();
    const mediaHeaders = { 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Dest': 'video' };
    const ranged = await local(token, { headers: { ...mediaHeaders, Range: 'bytes=5-12' } });
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers.get('content-range'), `bytes 5-12/${video.length}`);
    assert.equal(ranged.headers.get('content-length'), '8');
    assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), video.subarray(5, 13));
    const head = await local(token, { method: 'HEAD', headers: mediaHeaders });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(video.length));
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    assert.deepEqual(framing, [
      { method: 'GET', status: 200, length: null, transfer: 'chunked' },
      { method: 'GET', status: 206, length: null, transfer: 'chunked' },
      { method: 'HEAD', status: 200, length: null, transfer: null },
    ]);
    return { event: 'cloud_standalone_native_file_bridge_pass', framing, originalHashValidated: true, fixedMediaRange: true };
  } finally {
    await host?.close();
    key.fill(0);
    for (const [folder, parent] of [[directory, syntheticReplicaRoot], [filesDirectory, syntheticOfflineRoot]]) {
      let actual;
      try { actual = realpathSync.native(folder); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      assert.equal(path.dirname(actual).toLowerCase(), path.resolve(parent).toLowerCase());
      assert.equal(actual.toLowerCase(), path.resolve(folder).toLowerCase());
      rmSync(actual, { recursive: true, maxRetries: 10, retryDelay: 20 });
    }
  }
}
