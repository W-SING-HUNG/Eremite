import { scrypt, randomBytes, timingSafeEqual } from 'node:crypto';
export const SCRYPT = Object.freeze({ version: 1, algorithm: 'scrypt', N: 131072, r: 8, p: 1, maxmem: 268435456, keyLength: 64 });
const gateKey = Symbol.for('eremite.cloud.identity.scrypt.v1');
const gate = globalThis[gateKey] ??= { running: 0, queue: [], peakRunning: 0, peakQueued: 0, submitted: 0 };
const fail = code => Object.assign(new Error(code), { code, status: code === 'identity_busy' ? 429 : 401, retryAfter: code === 'identity_busy' ? 5 : undefined });
export function passwordValid(value) {
    return typeof value === 'string' && [...value].length >= 15 && [...value].length <= 128 && ![...value].some(c => c.length === 1 && c.charCodeAt(0) >= 0xd800 && c.charCodeAt(0) <= 0xdfff);
}
function run(job) {
    if (job.signal?.aborted) {
        job.reject(fail('identity_cancelled'));
        return drain();
    }
    clearTimeout(job.timer);
    job.signal?.removeEventListener('abort', job.abort);
    gate.running++;
    gate.peakRunning = Math.max(gate.peakRunning, gate.running);
    gate.submitted++;
    let settled = false;
    const finish = (error, value) => { if (settled)
        return; settled = true; gate.running--; error ? job.reject(error) : job.resolve(value); drain(); };
    try {
        job.work(finish);
    }
    catch (error) {
        finish(error);
    }
}
function drain() { while (gate.running < 2 && gate.queue.length)
    run(gate.queue.shift()); }
function admitted(work, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted)
            return reject(fail('identity_cancelled'));
        const job = { work, signal, resolve, reject };
        if (gate.running < 2) {
            run(job);
            return;
        }
        if (gate.queue.length >= 4)
            return reject(fail('identity_busy'));
        const remove = (code) => { const i = gate.queue.indexOf(job); if (i < 0)
            return; gate.queue.splice(i, 1); clearTimeout(job.timer); signal?.removeEventListener('abort', job.abort); reject(fail(code)); };
        job.abort = () => remove('identity_cancelled');
        job.timer = setTimeout(() => remove('identity_busy'), 5000);
        signal?.addEventListener('abort', job.abort, { once: true });
        gate.queue.push(job);
        gate.peakQueued = Math.max(gate.peakQueued, gate.queue.length);
    });
}
export function passwordResourceSnapshot() { return Object.freeze({ running: gate.running, queued: gate.queue.length, peakRunning: gate.peakRunning, peakQueued: gate.peakQueued, submitted: gate.submitted, reservedBytes: gate.running * 268435456 }); }
function decode(value, length) { if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(value))
    throw fail('identity_password_record_invalid'); const bytes = Buffer.from(value, 'base64url'); if (bytes.length !== length || bytes.toString('base64url') !== value)
    throw fail('identity_password_record_invalid'); return bytes; }
function parse(record) { let value; try {
    value = JSON.parse(record);
}
catch {
    throw fail('identity_password_record_invalid');
} if (!value || Object.keys(value).sort().join(',') !== 'N,algorithm,hash,keyLength,maxmem,p,r,salt,version' || Object.entries(SCRYPT).some(([key, expected]) => value[key] !== expected))
    throw fail('identity_password_record_invalid'); return { salt: decode(value.salt, 16), hash: decode(value.hash, 64) }; }
function derive(password, salt, signal) { return admitted(done => scrypt(password, salt, 64, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT.maxmem }, done), signal); }
export async function makePasswordRecord(password, { signal } = {}) { if (!passwordValid(password))
    throw fail('identity_password_invalid'); const salt = randomBytes(16); const hash = await derive(password, salt, signal); return JSON.stringify({ ...SCRYPT, salt: salt.toString('base64url'), hash: hash.toString('base64url') }); }
const dummy = JSON.stringify({ ...SCRYPT, salt: Buffer.alloc(16, 0x41).toString('base64url'), hash: Buffer.alloc(64, 0x42).toString('base64url') });
export async function verifyPassword(password, record, { signal } = {}) { if (!passwordValid(password))
    return false; const parsed = parse(record ?? dummy); const actual = await derive(password, parsed.salt, signal); return timingSafeEqual(actual, parsed.hash); }
