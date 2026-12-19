import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { TOTP, Secret } from '../cloud/node_modules/otpauth/dist/otpauth.node.mjs';
import { createSyntheticMailTransport, drainMail, enqueueMail } from '../cloud/admission/mail.mjs';
import { handleCloudRequest } from '../cloud/http/handler.mjs';
import { createMailProviderPolicy, createProductionRegistrationPolicy } from '../cloud/runtime/mail-provider-config.mjs';

const db = new DatabaseSync(':memory:');
db.exec('PRAGMA foreign_keys=ON');
const migrations = new URL('../cloud/migrations/', import.meta.url);
for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(name, migrations), 'utf8'));
const keyring = { activeKeyId: 'fixture', keys: new Map([['fixture', Buffer.alloc(32, 119)]]) };
const providerId = randomUUID();
const proxyToken = 'a'.repeat(64);
const operatorToken = 'b'.repeat(64);
const secret = Buffer.alloc(32, 100);
const productionAddress = 'synthetic-recipient@example.com';
const origin = 'https://cloud.example.com';
const hostKey = Symbol.for('eremite.cloud.host.v1');
const previous = globalThis[hostKey];
const realClock = Date.now;
let now = Date.UTC(2026, 11, 4, 4);
Date.now = () => now;
const calls = [];
const mailPolicy = createMailProviderPolicy({ version: 1, delivery: 'approved', provider: 'resend', apiKey: 're_' + 'f'.repeat(28),
  sender: 'security@example.com', operatorToken, webhookSecret: 'whsec_' + secret.toString('base64') }, {
  now: () => now,
  fetchImpl: async (url, init) => {
    assert.equal(url, 'https://api.resend.com/emails');
    assert.equal(init.redirect, 'manual');
    const message = JSON.parse(init.body);
    assert.deepEqual(message.to, [productionAddress]);
    assert.match(message.text, /export was generated/iu);
    calls.push(init.headers['idempotency-key']);
    if (calls.length === 1) return Response.json({ name: 'rate_limit_exceeded' }, { status: 429, headers: { 'retry-after': '75' } });
    return Response.json({ id: providerId });
  },
});
const runtime = { database: db, assertWritesAllowed() {} };
const configuration = { target: 'cloud', keyring, runtime, http: { proxyToken, publicOrigin: origin } };
const release = 'c'.repeat(64);

function request(route, body, extra = {}, sourceIp = '127.0.0.1') {
  return handleCloudRequest(new Request(origin + route, { method: 'POST', body, headers: { Host: 'cloud.example.com',
    'X-Forwarded-Host': 'cloud.example.com', 'X-Forwarded-Proto': 'https', 'X-Forwarded-Port': '443', 'X-Forwarded-For': sourceIp,
    'X-Eremite-Proxy-Token': proxyToken, 'Content-Type': 'application/json', ...extra } }));
}

function enqueue(to, deliveryTarget) {
  const capabilityDigest = randomUUID().replaceAll('-', '').repeat(2);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("INSERT INTO identity_capabilities(token_digest,purpose,email,expires_at) VALUES(?,'data_export',?,?)").run(capabilityDigest, to, now + 86_400_000);
    const id = enqueueMail(db, keyring, { to, template: 'data_export', locale: 'en', payload: {}, capabilityKind: 'data_export', capabilityDigest, now, deliveryTarget });
    db.exec('COMMIT');
    return id;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

async function exerciseCommercialIdentity() {
  const codeAddress = 'new-workspace-owner@example.com';
  const unknownAddress = 'unknown-workspace-owner@example.com';
  const changedAddress = 'new-workspace-address@example.com';
  const password = 'Synthetic owner password for the isolated test only';
  const replacement = 'Synthetic replacement password for the isolated test only';
  const providerMessages = [];
  const realPolicy = createMailProviderPolicy({ version: 1, delivery: 'approved', provider: 'resend', apiKey: 're_' + 'g'.repeat(28),
    sender: 'security@example.com', operatorToken, webhookSecret: 'whsec_' + secret.toString('base64') }, {
    now: () => now,
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://api.resend.com/emails');
      const message = JSON.parse(init.body);
      assert.equal(message.to.length, 1);
      assert.ok([codeAddress, unknownAddress, changedAddress].includes(message.to[0]));
      providerMessages.push(message);
      return Response.json({ id: randomUUID() });
    },
  });
  const codePolicy = createProductionRegistrationPolicy('enabled', realPolicy);
  assert.equal(createProductionRegistrationPolicy(undefined, realPolicy), undefined);
  for (const [toggle, mail, syntheticReview] of [['off', realPolicy, false], ['enabled', undefined, false],
    ['enabled', { deliveryTarget: 'provider' }, false], ['enabled', realPolicy, true]]) {
    assert.throws(() => createProductionRegistrationPolicy(toggle, mail, { syntheticReview }), error => error.code === 'cloud_production_registration_invalid');
  }
  const baseHost = { ...configuration, runtime: { ...runtime, applicationIdentity: { sourceSha256: release } } };
  const mount = overrides => { globalThis[hostKey] = { ...baseHost, ...overrides }; };
  async function post(route, body, expected = 200, headers = {}) {
    const response = await request(route, JSON.stringify(body), { Origin: origin, 'X-Eremite-Client-Release': release, ...headers });
    assert.equal(response.status, expected, `${route}: ${await response.clone().text()}`);
    return { value: await response.json(), response };
  }
  const signup = { email: codeAddress, locale: 'en' };
  const sendCode = '/api/auth/registration/request';
  const complete = '/api/auth/registration/complete';
  const recovery = '/api/auth/recovery';
  const drain = () => post('/api/_ops/mail/drain', { limit: 10 }, 200, { Authorization: 'Bearer ' + operatorToken });
  const queue = template => db.prepare('SELECT delivery_target AS target,payload_cipher AS cipher FROM identity_mail_outbox WHERE to_email=? AND template=? ORDER BY created_at DESC LIMIT 1').get(codeAddress, template);
  const latestMessage = subject => providerMessages.findLast(item => item.subject === subject && item.to[0] === codeAddress);
  const currentTotp = secret => new TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret: Secret.fromBase32(secret) }).generate({ timestamp: now });
  const digest = value => createHash('sha256').update(value).digest('hex');
  const capability = tokenDigest => db.prepare('SELECT binding_digest AS binding, used_at AS used, revoked_at AS revoked FROM identity_capabilities WHERE token_digest=?').get(tokenDigest);
  const recoveryToken = () => /#emailToken=([\w-]{43})/u.exec(latestMessage('Continue recovering your account')?.text ?? '')?.[1];

  mount({ mailPolicy: realPolicy });
  assert.deepEqual((await post(sendCode, signup, 403)).value, { code: 'access_intake_closed' });
  mount({ registrationPolicy: codePolicy });
  await post(sendCode, signup, 403);
  mount({ mailPolicy: realPolicy, registrationPolicy: codePolicy });
  await post(sendCode, { ...signup, email: 'wrong-address@example.test' }, 400);
  assert.deepEqual((await post(sendCode, signup)).value, { accepted: true });
  assert.equal(providerMessages.length, 0, 'public signup only enqueues');
  assert.equal(queue('registration_code').target, 'provider');
  const isolatedMailbox = createSyntheticMailTransport();
  await drainMail(db, keyring, isolatedMailbox, { now: () => now });
  assert.equal(isolatedMailbox.messages.length, 0, 'synthetic transport cannot see provider rows');
  const cooldown = await post(sendCode, signup, 429);
  assert.equal(cooldown.response.headers.get('retry-after'), '60');
  await drain();
  const codeMail = latestMessage('Verify your email');
  assert.ok(codeMail);
  const code = /^([0-9]{6})$/mu.exec(codeMail.text)?.[1];
  assert.ok(code && codeMail.html.includes(code));

  const created = await post(complete, { ...signup, code, password });
  assert.deepEqual(Object.keys(created.value), ['enrollmentToken']);
  assert.equal(created.response.headers.get('set-cookie'), null);
  await post(complete, { ...signup, code, password }, 401);
  await post('/api/auth/login', { login: codeAddress, password }, 401);
  const { value: material } = await post('/api/auth/enrollment', created.value);
  assert.equal(material.recoveryCodes.length, 10);
  await post('/api/auth/enrollment/complete', { ...created.value, totp: currentTotp(material.secret), recoveryAcknowledged: true });
  assert.equal(queue('welcome').target, 'provider');

  async function signIn(passphrase) {
    now += 30_000;
    const { value: challenge, response } = await post('/api/auth/login', { login: codeAddress, password: passphrase });
    assert.equal(response.headers.get('set-cookie'), null);
    const { value, response: completed } = await post('/api/auth/challenge', { challengeToken: challenge.challengeToken, totp: currentTotp(material.secret) });
    const cookie = completed.headers.get('set-cookie');
    assert.match(cookie, /^__Host-eremite_session=.*Secure; HttpOnly; SameSite=Lax/u);
    return { Cookie: cookie.split(';')[0], 'X-Eremite-CSRF': value.csrfToken };
  }
  const sessionHeaders = await signIn(password);
  now += 60_000;
  const known = await post(sendCode, signup);
  const unknown = await post(sendCode, { ...signup, email: unknownAddress });
  assert.deepEqual(known.value, unknown.value, 'signup request gives the same response for existing and new accounts');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM identity_mail_outbox WHERE template='registration_code' AND to_email=?").get(codeAddress).n, 1);

  // Recovery of an existing commercial account remains available while signup is closed.
  mount({ mailPolicy: realPolicy });
  await post(sendCode, signup, 403);
  await post('/api/account/email/request', { currentPassword: password, totp: currentTotp(material.secret), email: changedAddress }, 200, sessionHeaders);
  const emailChangeDigest = db.prepare("SELECT token_digest FROM identity_capabilities WHERE purpose='email_change' AND email=?").get(changedAddress).token_digest;
  const initialEmailChange = capability(emailChangeDigest);
  assert.ok(initialEmailChange.binding && initialEmailChange.revoked === null);

  const recoveryUnknown = await post(`${recovery}/request`, { email: unknownAddress });
  const recoveryKnown = await post(`${recovery}/request`, { email: codeAddress });
  assert.deepEqual(recoveryKnown.value, recoveryUnknown.value);
  assert.equal(queue('password_recovery').target, 'provider');
  assert.equal(queue('password_recovery').cipher.includes('emailToken'), false);
  assert.deepEqual(capability(emailChangeDigest), initialEmailChange);
  await drain();
  const supersededToken = recoveryToken();
  assert.ok(supersededToken);
  now += 60_000;
  await post(`${recovery}/request`, { email: codeAddress });
  assert.notEqual(capability(digest(supersededToken)).revoked, null);
  assert.deepEqual(capability(emailChangeDigest), initialEmailChange);
  await drain();
  const emailToken = recoveryToken();
  assert.ok(emailToken && emailToken !== supersededToken);
  await post(`${recovery}/prove`, { emailToken }, 401);
  const { value: proof } = await post(`${recovery}/prove`, { emailToken, totp: currentTotp(material.secret) });
  assert.notEqual(capability(digest(emailToken)).used, null);
  const verifiedReset = capability(digest(proof.resetToken));
  assert.ok(verifiedReset.binding && verifiedReset.revoked === null);
  now += 60_000;
  await post(`${recovery}/request`, { email: codeAddress });
  assert.deepEqual(capability(digest(proof.resetToken)), verifiedReset);
  await post(`${recovery}/complete`, { ...proof, newPassword: replacement });
  assert.equal(queue('security_notice').target, 'provider');
  await post('/api/auth/login', { login: codeAddress, password }, 401);
  await signIn(replacement);

  const insertBudget = db.prepare("INSERT INTO admission_mail_attempts(kind,purpose,email_digest,ip_digest,occurred_at) VALUES('request','registration_email',?,?,?)");
  for (let index = 0; index < 120; index++) insertBudget.run(`prior-email-${index}`, `prior-source-${index}`, now);
  mount({ mailPolicy: realPolicy, registrationPolicy: codePolicy });
  const full = await post(sendCode, { ...signup, email: 'later-owner@example.com' }, 429);
  assert.ok(Number(full.response.headers.get('retry-after')) > 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM identity_mail_outbox WHERE to_email='later-owner@example.com'").get().n, 0);
  console.log(JSON.stringify({ test: 'cloud-commercial-account', providerRequests: providerMessages.length, defaultClosed: true,
    separateQueues: true, signupAndMfa: true, recoveryIndependentOfSignup: true, genericResponses: true, hourlyBudget: true,
    recoverySupersedesOnlyUnprovedLink: true, provedResetAndEmailChangePreserved: true, realDelivery: false }));
}

try {
  globalThis[hostKey] = configuration;
  const drainPath = '/api/_ops/mail/drain';
  const feedbackPath = '/hooks/mail/resend';
  const body = JSON.stringify({ limit: 5 });
  const authorization = { Authorization: 'Bearer ' + operatorToken };
  assert.equal((await request(drainPath, body, authorization)).status, 403);
  globalThis[hostKey] = { ...configuration, mailPolicy };
  assert.equal((await request(drainPath, body)).status, 401);
  assert.equal((await request(drainPath, body, authorization, '192.0.2.12')).status, 401);
  assert.equal((await request(drainPath, '{"limit":11}', authorization)).status, 400);
  const synthetic = enqueue('fixture@example.test', 'synthetic');
  const external = enqueue(productionAddress, 'provider');
  const state = id => db.prepare('SELECT state,attempts,next_attempt_at,provider_message_id,last_code FROM identity_mail_outbox WHERE id=?').get(id);
  const first = await request(drainPath, body, authorization);
  assert.equal(first.status, 200, await first.clone().text());
  assert.equal(state(external).state, 'retry');
  assert.equal(state(external).next_attempt_at, now + 75_000);
  assert.equal(state(synthetic).state, 'pending');
  await drainMail(db, keyring, createSyntheticMailTransport(), { now: () => now });
  assert.equal(state(synthetic).state, 'sent');
  assert.equal(calls.length, 1);
  now += 75_001;
  assert.equal((await request(drainPath, body, authorization)).status, 200);
  assert.deepEqual(calls, ['eremite/' + external, 'eremite/' + external]);
  assert.equal(state(external).provider_message_id, providerId);

  const feedback = JSON.stringify({ type: 'email.bounced', data: { email_id: providerId, to: [productionAddress], bounce: { type: 'Permanent' } } });
  const eventId = 'msg_' + randomUUID();
  const time = String(Math.floor(now / 1000));
  const signature = createHmac('sha256', secret).update(`${eventId}.${time}.${feedback}`).digest('base64');
  const eventHeaders = { 'Svix-Id': eventId, 'Svix-Timestamp': time, 'Svix-Signature': 'v1,' + signature };
  assert.equal((await request(feedbackPath, feedback + ' ', eventHeaders, '192.0.2.12')).status, 401);
  const pending = enqueue(productionAddress, 'provider');
  assert.equal((await request(feedbackPath, feedback, eventHeaders, '192.0.2.12')).status, 200);
  assert.equal((await request(feedbackPath, feedback, eventHeaders, '192.0.2.12')).status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM identity_mail_provider_feedback').get().n, 1);
  assert.equal(state(pending).last_code, 'recipient_suppressed');
  const future = enqueue(productionAddress, 'provider');
  await request(drainPath, body, authorization);
  assert.equal(state(future).state, 'cancelled');
  assert.equal(calls.length, 2);
  console.log(JSON.stringify({ test: 'cloud-mail-provider', mockRequests: 2, sameIdempotencyKey: true, separateQueues: true,
    operatorAuthorization: true, signedFeedback: true, replayIgnored: true, hardBounceSuppressed: true, realDelivery: false }));
  await exerciseCommercialIdentity();
} finally {
  Date.now = realClock;
  if (previous === undefined) delete globalThis[hostKey]; else globalThis[hostKey] = previous;
  db.close();
}
