import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Secret, TOTP } from '../cloud/node_modules/otpauth/dist/otpauth.node.mjs';
import { createSyntheticMailTransport, drainMail } from '../cloud/admission/mail.mjs';
import { handleCloudRequest } from '../cloud/http/handler.mjs';
import { createIdentityRestoration } from '../cloud/identity/identity.mjs';

const db = new DatabaseSync(':memory:');
const migrations = new URL('../cloud/migrations/', import.meta.url);
const keyring = { activeKeyId: 'test', keys: new Map([['test', randomBytes(32)]]) };
const hostKey = Symbol.for('eremite.cloud.host.v1');
const oldHost = globalThis[hostKey];
const realNow = Date.now;
const release = 'd'.repeat(64);
const proxyToken = 'a'.repeat(64);
const origin = 'https://app.eremite.test';
const email = 'member@eremite.test';
const password = 'Synthetic personal workspace initial credential';
const replacement = 'Synthetic recovered workspace credential';
const rotated = 'Synthetic credential after security review';
const nextAddress = 'member-new@eremite.test';
const minute = 60_000;
let clock = Date.UTC(2026, 11, 13);
let requests = 0;

async function request(route, body, session, status = 200, extraHeaders = {}) {
    const headers = {
        Host: 'app.eremite.test', 'X-Forwarded-Host': 'app.eremite.test', 'X-Forwarded-Proto': 'https',
        'X-Forwarded-Port': '443', 'X-Forwarded-For': '192.0.2.11', 'X-Eremite-Proxy-Token': proxyToken,
        Origin: origin, 'Content-Type': 'application/json', 'X-Eremite-Client-Release': release,
        ...session, ...extraHeaders,
    };
    const response = await handleCloudRequest(new Request(origin + route, {
        method: body === undefined ? 'GET' : 'POST', headers, body: JSON.stringify(body),
    }));
    requests++;
    const value = await response.json();
    assert.equal(response.status, status, route + ' ' + (value.code ?? ''));
    assert.equal(response.headers.get('cache-control'), 'no-store, private');
    assert.ok(!Object.hasOwn(value, 'sessionToken'));
    if (status !== 200) assert.equal(response.headers.get('set-cookie'), null);
    return { value, response };
}

function authenticated({ response, value }) {
    const cookie = response.headers.get('set-cookie');
    assert.ok(cookie?.startsWith('__Host-eremite_session=') && cookie.includes('Secure; HttpOnly; SameSite=Lax'));
    assert.deepEqual(Object.keys(value).sort(), ['authenticated', 'csrfToken', 'expiresAt']);
    assert.ok(value.authenticated && value.csrfToken && value.expiresAt > clock);
    return { Cookie: cookie.split(';')[0], 'X-Eremite-CSRF': value.csrfToken };
}

async function inbox(template, to = email) {
    const mailbox = createSyntheticMailTransport();
    const result = await drainMail(db, keyring, mailbox, { origin });
    assert.equal(result.failed, 0);
    const messages = mailbox.messages.filter(message => message.template === template && message.to === to);
    assert.equal(messages.length, 1, template);
    return messages[0].payload;
}

const principal = async session => (await request('/api/session', undefined, session)).value.principal;
const security = async session => (await request('/api/account/security', undefined, session)).value;
const wrongCode = code => String((Number(code) + 1) % 1_000_000).padStart(6, '0');
const login = '/api/auth/login';
const challenge = '/api/auth/challenge';
const resend = '/api/auth/challenge/resend';
const verify = '/api/account/verification/request';
const reauthenticate = '/api/account/reauthenticate';
const setup = '/api/account/authenticator/setup';
const enable = '/api/account/authenticator/enable';
const recovery = '/api/auth/recovery';

async function securityCode(session, action, to = email) {
    const { value } = await request(verify, { action }, session);
    assert.equal(value.accepted, true);
    assert.ok(!Object.hasOwn(value, 'code'));
    const message = await inbox('security_code', to);
    assert.equal(message.action, action);
    assert.equal(message.expiresAt, clock + 5 * minute);
    return message.code;
}

async function emailChallenge(passphrase, address = email) {
    const { value, response } = await request(login, { login: address, password: passphrase });
    assert.equal(response.headers.get('set-cookie'), null);
    assert.ok(value.method === 'email' && value.challengeToken && !Object.hasOwn(value, 'code'));
    const message = await inbox('login_code', address);
    assert.equal(message.expiresAt, clock + 5 * minute);
    return { challengeToken: value.challengeToken, emailCode: message.code };
}

async function register() {
    const signup = { email, locale: 'zh' };
    await request('/api/auth/registration/request', signup);
    const { code } = await inbox('registration_code');
    const input = { ...signup, code, password, startSession: true };
    const complete = '/api/auth/registration/complete';
    await request(complete, { ...input, startSession: 'true' }, undefined, 400);
    await request(complete, { ...input, code: wrongCode(code) }, undefined, 401);
    const session = authenticated(await request(complete, input));
    await request(complete, input, undefined, 401);
    assert.equal((await security(session)).signInMethod, 'email');
    assert.equal((await request('/api/account/onboarding', undefined, session)).value.skipped, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM identity_enrollments').get().n, 0);
    await inbox('welcome');

    // Exercise the actual restoration validator without settling the live fixture.
    db.exec('BEGIN IMMEDIATE');
    try {
        const result = createIdentityRestoration(db, keyring).settleRestoration();
        assert.equal(result.revokedSessions, 1);
    } finally {
        db.exec('ROLLBACK');
    }
    return session;
}

async function checkSignIn() {
    const expired = await emailChallenge(password);
    clock += 5 * minute;
    await request(challenge, expired, undefined, 401);
    const { challengeToken } = await emailChallenge(password);
    const deadline = clock + 5 * minute;
    const previous = db.prepare("SELECT token_digest FROM identity_capabilities WHERE purpose='login_code' AND revoked_at IS NULL AND used_at IS NULL AND expires_at>?").get(clock);
    await request(resend, { challengeToken }, undefined, 429);
    clock += minute;
    const resent = await request(resend, { challengeToken });
    const { code, expiresAt } = await inbox('login_code');
    assert.equal(expiresAt, deadline, 'Resending must not extend the original challenge');
    assert.equal(resent.value.expiresAt, deadline);
    const old = db.prepare('SELECT revoked_at,binding_digest FROM identity_capabilities WHERE token_digest=?').get(previous.token_digest);
    assert.ok(old.revoked_at === clock && old.binding_digest === null);
    const proof = { challengeToken, emailCode: code };
    await request(challenge, proof, undefined, 401, { 'X-Forwarded-For': '192.0.2.12' });
    await request(challenge, { challengeToken, totp: code }, undefined, 401);
    await request(challenge, { challengeToken, emailCode: wrongCode(code) }, undefined, 401);
    const session = authenticated(await request(challenge, proof));
    await request(challenge, proof, undefined, 401);
    clock += 16 * minute;
    return session;
}

async function checkAccountProofs(session, other) {
    await request(verify, { action: 'reauthenticate' }, undefined, 401);
    await request(verify, { action: 'reauthenticate' }, session, 403, { 'X-Eremite-CSRF': '' });
    await request(verify, { action: 'unknown' }, session, 400);
    const expired = await securityCode(session, 'reauthenticate');
    clock += 5 * minute;
    await request(reauthenticate, { currentPassword: password, emailCode: expired }, session, 401);
    const emailCode = await securityCode(session, 'reauthenticate');
    const proof = { currentPassword: password, emailCode };
    await request(setup, proof, session, 401);
    await request(reauthenticate, proof, other, 401);
    await request(reauthenticate, { ...proof, currentPassword: replacement }, session, 401);
    assert.equal((await request(reauthenticate, proof, session)).value.verified, true);
    await request(reauthenticate, proof, session, 401);
    clock += 16 * minute;
}

async function recover(session, other) {
    await request(recovery + '/request', { email });
    const { emailToken } = await inbox('password_recovery');
    assert.equal((await request(recovery + '/method', { emailToken })).value.method, 'email');
    const { value: proof } = await request(recovery + '/prove', { emailToken });
    assert.deepEqual(Object.keys(proof), ['resetToken']);
    await request(recovery + '/prove', { emailToken }, undefined, 401);
    await request('/api/session', undefined, session, 401);
    await request('/api/session', undefined, other, 401);
    const reset = { ...proof, newPassword: replacement };
    assert.deepEqual((await request(recovery + '/complete', reset)).value, { reset: true, requiresLogin: true });
    await request(recovery + '/complete', reset, undefined, 401);
    await request(login, { login: email, password }, undefined, 401);
    return authenticated(await request(challenge, await emailChallenge(replacement)));
}

async function updateAccount(session) {
    const passwordCode = await securityCode(session, 'password');
    await request('/api/account/password/change', { currentPassword: replacement, newPassword: rotated, emailCode: passwordCode }, session);
    await request('/api/session', undefined, session, 401);
    clock += minute;
    const fresh = authenticated(await request(challenge, await emailChallenge(rotated)));
    const emailCode = await securityCode(fresh, 'email');
    await request('/api/account/email/request', { currentPassword: rotated, email: nextAddress, emailCode }, fresh);
    const { code } = await inbox('email_change', nextAddress);
    await request('/api/account/email/confirm', { email: nextAddress, code }, fresh);
    await request('/api/session', undefined, fresh, 401);
    const updated = authenticated(await request(challenge, await emailChallenge(rotated, nextAddress)));
    assert.equal((await security(updated)).contact, nextAddress);
    const closeCode = await securityCode(updated, 'close', nextAddress);
    await request('/api/account/close', { currentPassword: rotated, emailCode: closeCode, confirmClosure: true }, updated);
    await request('/api/session', undefined, updated, 401);
    await request(login, { login: nextAddress, password: rotated }, undefined, 401);
    clock += minute;
    const unknown = await request('/api/auth/reactivate/request', { login: 'unknown@eremite.test' });
    const known = await request('/api/auth/reactivate/request', { login: nextAddress });
    assert.deepEqual(known.value, unknown.value);
    const reopen = await inbox('security_code', nextAddress);
    assert.equal(reopen.action, 'reopen');
    await request('/api/auth/reactivate', { login: nextAddress, currentPassword: rotated, emailCode: reopen.code });
    clock += 61 * minute;
    return authenticated(await request(challenge, await emailChallenge(rotated, nextAddress)));
}

async function checkAuthenticator(session) {
    clock += minute;
    const other = authenticated(await request(challenge, await emailChallenge(rotated, nextAddress)));
    const emailCode = await securityCode(session, 'enable_mfa', nextAddress);
    const { value: material } = await request(setup, { currentPassword: rotated, emailCode }, session);
    assert.ok(material.uri.startsWith('otpauth://totp/') && material.uri.includes(material.secret));
    assert.equal(new Set(material.recoveryCodes).size, 10);
    const generator = new TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret: Secret.fromBase32(material.secret) });
    const otp = () => generator.generate({ timestamp: clock });
    const proof = { enrollmentToken: material.enrollmentToken, totp: otp(), recoveryAcknowledged: true };
    await request('/api/auth/enrollment/complete', proof, undefined, 401);
    await request(enable, proof, other, 401);
    await request(enable, { ...proof, recoveryAcknowledged: false }, session, 400);
    await request(enable, { ...proof, totp: 'invalid' }, session, 401);
    assert.equal((await security(session)).signInMethod, 'email');
    clock += minute;
    const pending = await emailChallenge(rotated, nextAddress);
    const enabled = await request(enable, { ...proof, totp: otp() }, session);
    assert.deepEqual(enabled.value, { enrolled: true, requiresLogin: true });
    assert.ok(enabled.response.headers.get('set-cookie')?.includes('Max-Age=0'));
    await request('/api/session', undefined, session, 401);
    await request('/api/session', undefined, other, 401);
    await request(challenge, pending, undefined, 401);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM identity_email_signin').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM identity_recovery_codes WHERE used_at IS NULL').get().n, 10);
    clock += minute;
    const { value: strong } = await request(login, { login: nextAddress, password: rotated });
    assert.notEqual(strong.method, 'email');
    const challengeToken = strong.challengeToken;
    await request(resend, { challengeToken }, undefined, 401);
    await request(challenge, { challengeToken, emailCode: otp() }, undefined, 401);
    const fresh = authenticated(await request(challenge, { challengeToken, totp: otp() }));
    assert.notEqual((await security(fresh)).signInMethod, 'email');
    await request(verify, { action: 'reauthenticate' }, fresh, 401);
    await request(recovery + '/request', { email: nextAddress });
    const { emailToken } = await inbox('password_recovery', nextAddress);
    assert.equal((await request(recovery + '/method', { emailToken })).value.method, 'authenticator');
    await request(recovery + '/prove', { emailToken }, undefined, 401);
    return fresh;
}

try {
    db.exec('PRAGMA foreign_keys=ON');
    for (const name of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
        db.exec(readFileSync(new URL(name, migrations), 'utf8'));
    }
    Date.now = () => clock;
    globalThis[hostKey] = {
        target: 'cloud', keyring, http: { proxyToken, publicOrigin: origin },
        admissionPolicy: { mode: 'synthetic', policyVersion: 'synthetic-v1', registrationEnabled: true },
        runtime: { database: db, applicationIdentity: { sourceSha256: release }, assertWritesAllowed() {} },
    };
    const initial = await register();
    const owner = await principal(initial);
    const other = await checkSignIn();
    assert.deepEqual(await principal(other), owner);
    await checkAccountProofs(initial, other);
    const restored = await recover(initial, other);
    const updated = await updateAccount(restored);
    const strong = await checkAuthenticator(updated);
    assert.deepEqual(await principal(strong), owner);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM identity_private_spaces').get().n, 1);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    console.log(JSON.stringify({ test: 'cloud-email-authentication', requests, emailRecovery: true, accountChanges: true,
        authenticatorEnrollment: true, workspacePreserved: true, realDelivery: false }));
} finally {
    Date.now = realNow;
    if (oldHost === undefined) delete globalThis[hostKey];
    else globalThis[hostKey] = oldHost;
    db.close();
}
