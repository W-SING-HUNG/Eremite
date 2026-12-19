import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { request } from 'node:https';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { TOTP, Secret } from '../cloud/node_modules/otpauth/dist/otpauth.node.mjs';

const root = realpathSync(fileURLToPath(new URL('../../synthetic/standalone-review-ai/', import.meta.url)));
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const marker = json(path.join(root, '.eremite-synthetic-review.json'));
assert.equal(marker.kind, 'eremite-cloud-synthetic-review');
const config = json(path.join(root, 'review.json'));
assert.equal(config.root, root);
assert.equal(config.publicOrigin, 'https://localhost:39443');
const owner = json(path.join(root, 'credentials/owner.json'));
assert.equal(owner.synthetic, true);
const ca = readFileSync(path.join(root, 'tls/ca.crt'));
const build = json(fileURLToPath(new URL('../.next-cloud/build-info.json', import.meta.url)));
const origin = config.publicOrigin;
let checks = 0;

async function send(route, data, session) {
  return new Promise((resolve, reject) => {
    const req = request(origin + route, {
      ca, family: 4, method: data === undefined ? 'GET' : 'POST',
      headers: {
        Origin: origin, 'Content-Type': 'application/json',
        'X-Eremite-Client-Release': build.sourceSha256,
        ...(session ? { Cookie: session.cookie, 'X-Eremite-CSRF': session.csrfToken } : {}),
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const content = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode !== 200) reject(new Error(route.split('?')[0] + ' returned ' + res.statusCode));
        else { checks++; resolve({ content, headers: res.headers }); }
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('review request timeout')));
    req.end(data === undefined ? undefined : JSON.stringify(data));
  });
}
const api = async (...args) => JSON.parse((await send(...args)).content);

const page = await send('/workspace');
assert.match(page.content, /<title>资料库 · Eremite<\/title>/u);
assert.ok(page.content.includes(build.sourceSha256));
const assetBase = '/assets/release/' + build.sourceSha256 + '/';
const askAsset = await send(assetBase + 'unified-workspace-ask.mjs');
assert.equal(createHash('sha256').update(askAsset.content).digest('hex'), build.files['cloud/web/vendor/workspace-ask.mjs']);
const actionAsset = await send(assetBase + 'unified-local-actions.mjs');
assert.equal(createHash('sha256').update(actionAsset.content).digest('hex'), build.files['cloud/web/vendor/local-actions.mjs']);
const worker = await send('/service-worker.js');
new vm.Script(worker.content);
assert.equal(worker.headers['service-worker-allowed'], '/');

const totp = new TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret: Secret.fromBase32(owner.authenticator.secret) });
async function login(offset) {
  const challenge = await api('/api/auth/login', { login: owner.login, password: owner.password });
  const result = await send('/api/auth/challenge', {
    challengeToken: challenge.challengeToken, totp: totp.generate({ timestamp: Date.now() + offset }),
  });
  return { csrfToken: JSON.parse(result.content).csrfToken, cookie: result.headers['set-cookie'][0].split(';')[0] };
}
const a = await login(0);
const b = await login(30000);
const deviceA = randomUUID(), deviceB = randomUUID();
await api('/api/sync/device', { deviceId: deviceA, label: 'Synthetic standalone A' }, a);
await api('/api/sync/device', { deviceId: deviceB, label: 'Synthetic standalone B' }, b);
const before = await api('/api/sync/snapshot?' + new URLSearchParams({ deviceId: deviceB }), undefined, b);
const id = randomUUID();
const command = {
  deviceId: deviceA, epoch: before.epoch, operationId: randomUUID(),
  path: '/api/core/inbox/create',
  input: { clientId: id, title: 'Standalone synthetic sync', url: 'https://example.test/standalone' },
};
const result = await api('/api/sync/command', command, a);
const duplicate = await api('/api/sync/command', command, a);
assert.deepEqual(duplicate, result);
assert.equal(result.result.id, id);
const delta = await api('/api/sync/changes?' + new URLSearchParams({ deviceId: deviceB, epoch: before.epoch, after: String(before.cursor) }), undefined, b);
assert.equal(delta.changes.filter(entry => entry.table === 'content_items' && entry.row?.id === id).length, 1);
const action = await api('/api/sync/command', {
  deviceId: deviceA, epoch: before.epoch, operationId: randomUUID(), path: '/api/core/actions/create',
  input: { title: 'Standalone shared action', priority: 'normal', contentItemIds: [id], tagNames: ['Standalone action label'] },
}, a);
const actionDelta = await api('/api/sync/changes?' + new URLSearchParams({ deviceId: deviceB, epoch: before.epoch, after: String(delta.cursor) }), undefined, b);
assert.ok(actionDelta.changes.some(entry => entry.table === 'actions' && entry.row?.id === action.result.id));
assert.ok(actionDelta.changes.some(entry => entry.table === 'action_content_items' && entry.row?.action_id === action.result.id && entry.row?.content_item_id === id));
assert.ok(actionDelta.changes.some(entry => entry.table === 'action_tags' && entry.row?.action_id === action.result.id));
console.log(JSON.stringify({ test: 'unified-standalone-smoke', requests: checks, artifactSha256: build.artifactSha256, tls: 'isolated CA verification', crossDevice: true, idempotent: true }));

