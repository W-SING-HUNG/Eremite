import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { registerHooks } from 'node:module';
import { isLocalRequest } from '@/platform/http/local-request';
import { listenOptions } from '../scripts/next-listen-policy.mjs';

process.env.EREMITE_HTTP_PORT = '3199';
const valid = { host: '127.0.0.1:3199', origin: 'http://127.0.0.1:3199' };
for (const host of ['127.0.0.1:3199', 'localhost:3199']) {
  assert.ok(isLocalRequest(new Headers({ host, origin: `http://${host}` }), true));
  assert.ok(isLocalRequest(new Headers({ host }), false));
  assert.equal(isLocalRequest(new Headers({ host }), true), false);
}
const bad = [
  { host: 'evil.invalid:3199', origin: 'http://evil.invalid:3199' },
  { host: '127.0.0.1:3200', origin: 'http://127.0.0.1:3200', 'x-forwarded-port': '3200' },
  { host: 'localhost.:3199' }, { host: '127.1:3199' }, { host: '[::1]:3199' },
  { host: '2130706433:3199' }, { host: 'localhost:3199, evil.invalid' },
  { host: '127.0.0.1:99999', origin: 'http://127.0.0.1:99999' },
  { origin: 'null' }, { origin: '' }, { origin: 'http://127.0.0.1:3199/path' },
  { origin: 'https://127.0.0.1:3199', 'x-forwarded-proto': 'https' },
  { origin: 'http://evil.invalid:3199', 'x-forwarded-host': 'evil.invalid:3199' },
  { 'x-forwarded-host': 'localhost:3199' }, { 'x-forwarded-port': '3200' },
  { forwarded: 'host=127.0.0.1:3199;proto=http' },
];
for (const patch of bad) assert.equal(isLocalRequest(new Headers({ ...valid, ...patch }), true), false, JSON.stringify(patch));
delete process.env.EREMITE_HTTP_PORT;
assert.equal(isLocalRequest(new Headers(valid), true), false, 'missing trusted runtime configuration fails closed');
process.env.EREMITE_HTTP_PORT = '3199';
for (const command of ['dev', 'start']) {
  assert.deepEqual(listenOptions(command, ['-H', '127.0.0.1', '-p', '3199'], { PORT: '4000' }).args,
    [command, '--hostname', '127.0.0.1', '--port', '3199']);
  assert.equal(listenOptions(command, [], { PORT: '4000' }).port, '4000');
  for (const args of [['-H', '0.0.0.0'], ['--hostname=::'], ['-Hlocalhost'], ['--host', '0.0.0.0'], ['--'], ['other-directory'], ['-p', '0'], ['--port', '65536'], ['-p', '3199', '--port=3200'], ['--experimental-https'], ['--hostname']]) {
    assert.throws(() => listenOptions(command, args, {}), undefined, JSON.stringify(args));
  }
}

// Invoke the actual excluded handlers. Any request-body access or auth call
// would throw; invalid requests must return 403 before either.
const directory = await mkdtemp(path.join(tmpdir(), 'eremite-upload-boundary-'));
process.env.EREMITE_DATA_DIR = directory;
// Next's extensionless subpaths are resolved by its bundler in production.
// Resolve those same real modules when invoking handlers directly in Node.
const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
  return nextResolve(['next/server', 'next/headers', 'next/navigation'].includes(specifier) ? `${specifier}.js` : specifier, context);
} });
try {
  const { POST } = await import('../src/app/uploads/files/route.ts');
  const { PUT } = await import('../src/app/uploads/files/[id]/route.ts');
  let bodyAccesses = 0;
  for (const patch of [...bad, { origin: undefined }]) {
    const headers = new Headers({ ...valid, ...patch });
    if (Object.hasOwn(patch, 'origin') && patch.origin === undefined) headers.delete('origin');
    const request = { headers, get body() { bodyAccesses++; throw new Error('body accessed before security guard'); } };
    assert.equal((await POST(request)).status, 403);
    assert.equal((await PUT(request, { params: Promise.resolve({ id: 'missing' }) })).status, 403);
  }
  assert.equal(bodyAccesses, 0);
  console.log('Local boundary PASS: trusted port, spoofed headers, launcher bypasses; both real upload handlers rejected before body/auth access (0 body accesses).');
} finally { hooks.deregister(); await rm(directory, { recursive: true, force: true }); }
