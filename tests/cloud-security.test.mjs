import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtempSync, writeFileSync, linkSync, unlinkSync, rmSync, symlinkSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { HttpSecurityError, validateHttpConfiguration, validateBoundary, readBoundedJson, securityHeaders } from '../cloud/http/security.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'eremite-cloud-security-'));
const tokenFile = path.join(root, 'proxy-token');
const token = randomBytes(32).toString('hex');
writeFileSync(tokenFile, token + '\n', { mode: 0o600 });
const publicOrigin = 'https://cloud.example.test';
let assertions = 0;
const check = (fn) => { fn(); assertions++; };
const reject = async (fn, code, status) => {
  await assert.rejects(fn, error => error instanceof HttpSecurityError && error.code === code && (status === undefined || error.status === status));
  assertions++;
};
const headers = extra => ({
  host: 'cloud.example.test', 'x-forwarded-host': 'cloud.example.test', 'x-forwarded-proto': 'https', 'x-forwarded-port': '443',
  'x-forwarded-for': '192.0.2.7', 'x-eremite-proxy-token': token, origin: publicOrigin,
  'content-type': 'application/json', ...extra,
});
const req = extra => new Request(publicOrigin + '/business', { method: 'POST', headers: headers(extra), body: '{}' });
let server;
let notVerified = [];
try {
  const configuration = validateHttpConfiguration({ PUBLIC_ORIGIN: publicOrigin, EREMITE_CLOUD_PROXY_TOKEN_FILE: tokenFile });
  check(() => assert.equal(configuration.publicOrigin, publicOrigin));
  check(() => assert.equal(Object.isFrozen(configuration), true));
  check(() => assert.equal(validateHttpConfiguration({ PUBLIC_ORIGIN: publicOrigin + '/', EREMITE_CLOUD_PROXY_TOKEN_FILE: tokenFile }).publicOrigin, publicOrigin));
  for (const value of [undefined, '', 'http://cloud.example.test', 'https://cloud.example.test/path', 'https://user@cloud.example.test', publicOrigin + '?x=1', publicOrigin + '#a', ' https://cloud.example.test', 'https://cloud.example.test.', 'https://CLOUD.example.test', 'https://cloud.example.test\\path']) {
    check(() => assert.throws(() => validateHttpConfiguration({ PUBLIC_ORIGIN: value, EREMITE_CLOUD_PROXY_TOKEN_FILE: tokenFile }), error => error.code === 'cloud_public_origin_invalid'));
  }
  for (const value of [undefined, 'relative-key', root]) {
    check(() => assert.throws(() => validateHttpConfiguration({ PUBLIC_ORIGIN: publicOrigin, EREMITE_CLOUD_PROXY_TOKEN_FILE: value }), error => error.code === 'cloud_proxy_token_file_invalid'));
  }
  if (process.platform !== 'win32') {
    chmodSync(tokenFile, 0o644);
    check(() => assert.throws(() => validateHttpConfiguration({ PUBLIC_ORIGIN: publicOrigin, EREMITE_CLOUD_PROXY_TOKEN_FILE: tokenFile }), error => error.code === 'cloud_proxy_token_file_invalid'));
    chmodSync(tokenFile, 0o600);
    check(() => assert.equal(validateHttpConfiguration({ PUBLIC_ORIGIN: publicOrigin, EREMITE_CLOUD_PROXY_TOKEN_FILE: tokenFile }).publicOrigin, publicOrigin));
  }
  const hardlink = path.join(root, 'token-hardlink');
  linkSync(tokenFile, hardlink);
  check(() => assert.throws(() => validateHttpConfiguration({ PUBLIC_ORIGIN: publicOrigin, EREMITE_CLOUD_PROXY_TOKEN_FILE: tokenFile }), error => error.code === 'cloud_proxy_token_file_invalid'));
  unlinkSync(hardlink);
  try {
    const linked = path.join(root, 'token-link');
    symlinkSync(tokenFile, linked, 'file');
    check(() => assert.throws(() => validateHttpConfiguration({ PUBLIC_ORIGIN: publicOrigin, EREMITE_CLOUD_PROXY_TOKEN_FILE: linked }), error => error.code === 'cloud_proxy_token_file_invalid'));
  } catch (error) {
    if (!['EPERM', 'EACCES'].includes(error.code)) throw error;
    notVerified.push('OS file symlink creation unavailable');
  }
  for (const contents of ['x'.repeat(64), 'a'.repeat(63), 'A'.repeat(64), token + '\n\n', token + ' ', 'x'.repeat(1025)]) {
    const invalid = path.join(root, 'invalid-token');
    writeFileSync(invalid, contents);
    check(() => assert.throws(() => validateHttpConfiguration({ PUBLIC_ORIGIN: publicOrigin, EREMITE_CLOUD_PROXY_TOKEN_FILE: invalid }), error => error.code === 'cloud_proxy_token_file_invalid'));
  }
  check(() => assert.deepEqual(validateBoundary(req(), configuration, { mutation: true }), { sourceIp: '192.0.2.7' }));
  check(() => assert.equal(configuration.publicPort, '443'));
  const missingPort = req(); missingPort.headers.delete('x-forwarded-port');
  check(() => assert.throws(() => validateBoundary(missingPort, configuration), error => error.code === 'cloud_proxy_chain_invalid'));
  const customOrigin = 'https://cloud.example.test:8443';
  const customRequest = new Request(customOrigin, { headers: headers({ host: 'cloud.example.test:8443', 'x-forwarded-host': 'cloud.example.test:8443', 'x-forwarded-port': '8443', origin: customOrigin }) });
  check(() => assert.equal(validateBoundary(customRequest, { publicOrigin: customOrigin, proxyToken: token }, { mutation: true }).sourceIp, '192.0.2.7'));
  check(() => assert.equal(validateBoundary(req({ 'x-forwarded-for': '2001:db8::1' }), configuration).sourceIp, '2001:db8::1'));
  for (const extra of [
    { 'x-eremite-proxy-token': '' }, { 'x-eremite-proxy-token': 'a'.repeat(64) },
    { 'x-eremite-proxy-token': token + ',' + token }, { 'x-eremite-proxy-token': 'b'.repeat(257) },
  ]) check(() => assert.throws(() => validateBoundary(req(extra), configuration), error => error.code === 'cloud_proxy_authentication_required' && error.status === 401));
  for (const extra of [
    { host: 'attacker.test' }, { 'x-forwarded-host': 'attacker.test' }, { 'x-forwarded-proto': 'http' },
    { 'x-forwarded-host': 'cloud.example.test,attacker.test' }, { 'x-forwarded-proto': 'https,http' },
    { 'x-forwarded-for': '192.0.2.7, 192.0.2.8' }, { 'x-forwarded-for': '192.000.2.7' },
    { 'x-forwarded-for': '2001:DB8::1' }, { 'x-forwarded-for': '2001:0db8::1' },
    { 'x-forwarded-for': '::ffff:192.0.2.7' }, { 'x-forwarded-for': 'fe80::1%eth0' }, { 'x-forwarded-for': '' },
    { forwarded: 'for=192.0.2.7;proto=https' }, { 'x-forwarded-port': '444' }, { 'x-forwarded-port': '443,443' }, { 'x-forwarded-port': '' }, { 'x-forwarded-prefix': '/' },
    { 'x-real-ip': '192.0.2.7' }, { 'cf-connecting-ip': '192.0.2.7' },
  ]) check(() => assert.throws(() => validateBoundary(req(extra), configuration), error => error.code === 'cloud_proxy_chain_invalid'));
  for (const value of ['', 'null', 'http://cloud.example.test', 'https://attacker.test', publicOrigin + '/', publicOrigin + ',' + publicOrigin]) {
    check(() => assert.throws(() => validateBoundary(req({ origin: value }), configuration, { mutation: true }), error => error.code === 'cloud_origin_rejected'));
  }
  const missingOrigin = req(); missingOrigin.headers.delete('origin');
  check(() => assert.throws(() => validateBoundary(missingOrigin, configuration, { mutation: true }), error => error.code === 'cloud_origin_rejected'));
  check(() => assert.equal(validateBoundary(missingOrigin, configuration).sourceIp, '192.0.2.7'));
  const safe = securityHeaders({ 'X-Test': 'kept', 'Cache-Control': 'public', 'Content-Security-Policy': "default-src *" });
  check(() => assert.equal(safe.get('cache-control'), 'no-store, private'));
  check(() => assert.equal(safe.get('vary'), 'Cookie, Origin'));
  check(() => assert.equal(safe.get('x-test'), 'kept'));
  check(() => assert.match(safe.get('content-security-policy'), /script-src 'self'/u));
  check(() => assert.doesNotMatch(safe.get('content-security-policy'), /unsafe-inline|unsafe-eval/u));

  check(() => assert.equal(Object.hasOwn(configuration, 'fileContents'), false));
  check(() => assert.equal(configuration.publicHost, 'cloud.example.test'));
  check(() => assert.equal(new HttpSecurityError('safe', 403).message, 'safe'));
  const jsonRequest = (body, extra = {}, signal) => new Request(publicOrigin, {
    method: 'POST', headers: { 'content-type': 'application/json', ...extra }, body, signal, duplex: 'half',
  });
  assert.deepEqual(await readBoundedJson(jsonRequest('{"title":"synthetic"}')), { title: 'synthetic' }); assertions++;
  assert.deepEqual(await readBoundedJson(jsonRequest('{}', { 'content-type': 'application/json; charset=utf-8', 'content-length': '2' }), { maxBytes: 2 }), {}); assertions++;
  await reject(() => readBoundedJson(jsonRequest('{}', { 'content-type': 'text/plain' })), 'cloud_json_content_type_required', 415);
  await reject(() => readBoundedJson(jsonRequest('{}', { 'content-length': '3' })), 'cloud_content_length_mismatch', 400);
  await reject(() => readBoundedJson(jsonRequest('{}', { 'content-length': '+2' })), 'cloud_content_length_invalid', 400);
  await reject(() => readBoundedJson(jsonRequest('{}', { 'content-length': '200' }), { maxBytes: 10 }), 'cloud_body_too_large', 413);
  await reject(() => readBoundedJson(jsonRequest('{')), 'cloud_json_invalid', 400);
  await reject(() => readBoundedJson(jsonRequest('null')), 'cloud_json_object_required', 400);
  await reject(() => readBoundedJson(jsonRequest('[]')), 'cloud_json_object_required', 400);
  await reject(() => readBoundedJson(jsonRequest(Uint8Array.from([0xc3, 0x28]))), 'cloud_json_invalid', 400);
  await reject(() => readBoundedJson(jsonRequest('{}'), { maxBytes: 0 }), 'cloud_body_configuration_invalid', 500);
  await reject(() => readBoundedJson(jsonRequest('{}'), { timeoutMs: 60001 }), 'cloud_body_configuration_invalid', 500);
  let cancelled = false;
  const tooLarge = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(11)); }, cancel() { cancelled = true; } });
  await reject(() => readBoundedJson(jsonRequest(tooLarge), { maxBytes: 10 }), 'cloud_body_too_large', 413);
  await new Promise(resolve => setTimeout(resolve, 10));
  check(() => assert.equal(cancelled, true));
  let timeoutCancelled = false;
  const hanging = new ReadableStream({ cancel() { timeoutCancelled = true; } });
  const started = Date.now();
  await reject(() => readBoundedJson(jsonRequest(hanging), { timeoutMs: 20 }), 'cloud_body_timeout', 408);
  check(() => assert.ok(Date.now() - started < 1000));
  check(() => assert.equal(timeoutCancelled, true));
  const abortController = new AbortController();
  const aborted = readBoundedJson(jsonRequest(new ReadableStream({}), {}, abortController.signal));
  abortController.abort();
  await reject(() => aborted, 'cloud_request_aborted', 400);

  let bodyAttempts = 0;
  server = createServer(async (incoming, outgoing) => {
    const request = new Request(publicOrigin + incoming.url, {
      method: incoming.method, headers: incoming.headers,
      ...(incoming.method === 'GET' ? {} : { body: Readable.toWeb(incoming), duplex: 'half' }),
    });
    let status = 200;
    let result;
    try {
      const trusted = validateBoundary(request, configuration, { mutation: incoming.method !== 'GET' });
      if (incoming.method !== 'GET') { bodyAttempts++; await readBoundedJson(request, { maxBytes: 64, timeoutMs: 100 }); }
      result = { sourceIp: trusted.sourceIp };
    } catch (error) {
      status = error instanceof HttpSecurityError ? error.status : 500;
      result = { code: error instanceof HttpSecurityError ? error.code : 'internal_error' };
    }
    outgoing.writeHead(status, Object.fromEntries(securityHeaders({ 'Content-Type': 'application/json' })));
    outgoing.end(JSON.stringify(result));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const send = (extra = {}, body = '{}', method = 'POST') => new Promise((resolve, reject) => {
    const outgoing = httpRequest({ hostname: '127.0.0.1', port, path: '/business', method, headers: headers(extra), agent: false }, incoming => {
      const chunks = [];
      incoming.on('data', chunk => chunks.push(chunk));
      incoming.on('end', () => resolve({ status: incoming.statusCode, headers: incoming.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    outgoing.once('error', reject);
    outgoing.end(method === 'GET' ? undefined : body);
  });
  const valid = await send();
  check(() => assert.equal(valid.status, 200));
  check(() => assert.deepEqual(JSON.parse(valid.text), { sourceIp: '192.0.2.7' }));
  check(() => assert.equal(valid.headers['cache-control'], 'no-store, private'));
  check(() => assert.equal(valid.headers['x-content-type-options'], 'nosniff'));
  for (const extra of [{ origin: 'https://attacker.test' }, { origin: 'null' }, { 'x-eremite-proxy-token': 'forged' }, { 'x-forwarded-for': '192.0.2.7,192.0.2.8' }, { forwarded: 'for=192.0.2.7' }]) {
    const before = bodyAttempts;
    const denied = await send(extra, '{"secret":"synthetic-body"}');
    check(() => assert.ok([400, 401, 403].includes(denied.status)));
    check(() => assert.equal(bodyAttempts, before, 'boundary rejects before JSON body admission'));
    check(() => assert.equal(denied.text.includes(token), false));
    check(() => assert.equal(denied.text.includes('synthetic-body'), false));
  }
  const oversized = await send({}, '{"payload":"' + 'x'.repeat(80) + '"}'); check(() => assert.equal(oversized.status, 413));
  const wrongType = await send({ 'content-type': 'text/plain' }); check(() => assert.equal(wrongType.status, 415));
  const readOnly = await send({ origin: '' }, '', 'GET'); check(() => assert.equal(readOnly.status, 200));
  console.log(JSON.stringify({ status: 'PASS', assertions, host: 'real loopback HTTP', streamLimits: 'actual Web streams', platform: process.platform,
    notVerified: [...notVerified, 'real Linux and iPhone', 'production Caddy/network', 'Windows credential-file ACL acceptance'] }));
} finally {
  if (server) await new Promise(resolve => server.close(resolve));
  assert.equal(path.dirname(path.resolve(root)), path.resolve(tmpdir()));
  rmSync(root, { recursive: true, force: true });
}
