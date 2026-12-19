import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { pbkdf2 } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { makePasswordRecord, passwordResourceSnapshot } from '../cloud/identity/password.mjs';
if (process.argv[2] !== '--native-saturation') {
    const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--native-saturation'], { env: { ...process.env, UV_THREADPOOL_SIZE: '1' }, encoding: 'utf8', timeout: 90000 });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    process.stdout.write(result.stdout);
}
else {
    // Occupy the actual sole libuv worker. Submitted scrypt work cannot be cancelled,
    // and must retain both reservations until the real native callbacks run.
    const started = Date.now();
    const saturator = new Promise((resolve, reject) => pbkdf2('synthetic', 'synthetic', 100000000, 32, 'sha256', (cause) => cause ? reject(cause) : resolve()));
    const firstAbort = new AbortController();
    const first = makePasswordRecord('synthetic native slot password', { signal: firstAbort.signal });
    const second = makePasswordRecord('synthetic native slot password');
    const pendingAbort = new AbortController();
    const cancelled = makePasswordRecord('synthetic native slot password', { signal: pendingAbort.signal });
    const pending = Array.from({ length: 3 }, () => makePasswordRecord('synthetic native slot password'));
    const cancelledCheck = assert.rejects(cancelled, cause => cause.code === 'identity_cancelled');
    pendingAbort.abort();
    firstAbort.abort();
    await cancelledCheck;
    assert.equal(passwordResourceSnapshot().running, 2);
    assert.equal(passwordResourceSnapshot().queued, 3);
    assert.equal(passwordResourceSnapshot().submitted, 2);
    const queuedResults = await Promise.allSettled(pending);
    assert.ok(queuedResults.every(result => result.status === 'rejected' && result.reason.code === 'identity_busy'));
    assert.ok(Date.now() - started >= 4900);
    assert.equal(passwordResourceSnapshot().running, 2);
    assert.equal(passwordResourceSnapshot().submitted, 2);
    await saturator;
    await Promise.all([first, second]);
    const metrics = passwordResourceSnapshot();
    assert.equal(metrics.running, 0);
    assert.equal(metrics.queued, 0);
    assert.equal(metrics.submitted, 2);
    console.log(JSON.stringify({ test: 'cloud-identity-real-native-cancellation-and-queue-expiry', node: process.version, openssl: process.versions.openssl, elapsedMs: Date.now() - started, metrics }));
}
