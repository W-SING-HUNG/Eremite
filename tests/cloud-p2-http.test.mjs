import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOTP, Secret } from '../cloud/node_modules/otpauth/dist/otpauth.node.mjs';
import { createOwnerMaintenance, createIdentity } from '../cloud/identity/identity.mjs';
import { createPlatformMaintenance } from '../cloud/identity/access.mjs';
import { createSyntheticMailTransport, drainMail } from '../cloud/admission/mail.mjs';
import { handleCloudRequest } from '../cloud/http/handler.mjs';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temporary = mkdtempSync(path.join(process.env.EREMITE_TEST_TMPDIR || tmpdir(), 'eremite-p2-http-'));
const db = new DatabaseSync(path.join(temporary, 'synthetic.sqlite'));
const keyring = { activeKeyId: 'synthetic', keys: new Map([['synthetic', Buffer.alloc(32, 17)]]) };
const release = 'a'.repeat(64), proxyToken = 'b'.repeat(64), origin = 'https://cloud.example.test';
const hostKey = Symbol.for('eremite.cloud.host.v1'), oldHost = globalThis[hostKey], realNow = Date.now;
let clock = Date.UTC(2026, 9, 31, 12), checks = 0;
Date.now = () => clock;
const equal = (a, b, message) => { assert.deepEqual(a, b, message); checks++; };
const ok = (value, message) => { assert.ok(value, message); checks++; };
const totp = secret => new TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret: Secret.fromBase32(secret) }).generate({ timestamp: clock });
const password = 'synthetic P2 HTTP password 2026';
const mailbox = createSyntheticMailTransport();
function mount(policy = {}) {
  globalThis[hostKey] = { target: 'cloud', keyring, admissionPolicy: policy,
    artifactRoot: source, http: { publicOrigin: origin, proxyToken },
    runtime: { database: db, applicationIdentity: { sourceSha256: release }, assertWritesAllowed() {} },
  };
}
function headers(session, extra = {}) {
  return { Host: 'cloud.example.test', 'X-Forwarded-Host': 'cloud.example.test', 'X-Forwarded-Proto': 'https', 'X-Forwarded-Port': '443', 'X-Forwarded-For': '192.0.2.123', 'X-Eremite-Proxy-Token': proxyToken, Origin: origin, 'Content-Type': 'application/json', 'X-Eremite-Client-Release': release,
    ...(session ? { Cookie: session.cookie, 'X-Eremite-CSRF': session.csrfToken } : {}), ...extra };
}
async function request(pathname, body, session, extra = {}) {
  const response = await handleCloudRequest(new Request(origin + pathname, { method: body === undefined ? 'GET' : 'POST', headers: headers(session, extra), ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  const type = response.headers.get('content-type') || '';
  return { response, status: response.status, value: type.includes('application/json') ? await response.json() : await response.text() };
}
async function succeed(pathname, body, session) { const value = await request(pathname, body, session); equal(value.status, 200, `${pathname}: ${JSON.stringify(value.value)}`); return value; }
async function reject(pathname, body, status, session, extra) { const value = await request(pathname, body, session, extra); equal(value.status, status, pathname); return value; }
async function login(login, secret) {
  clock += 30000;
  const challenge = await succeed('/api/auth/login', { login, password });
  const result = await succeed('/api/auth/challenge', { challengeToken: challenge.value.challengeToken, totp: totp(secret) });
  const cookie = result.response.headers.get('set-cookie');
  ok(cookie?.startsWith('__Host-eremite_session=') && cookie.includes('Secure; HttpOnly; SameSite=Lax'));
  return { cookie: cookie.split(';')[0], csrfToken: result.value.csrfToken };
}
async function invitation(email, admin) {
  await succeed('/api/admin/invitations/create', { email, locale: 'en', reason: 'Synthetic HTTP acceptance' }, admin);
  await drainMail(db, keyring, mailbox);
  const message = mailbox.messages.findLast(value => value.to === email && value.template === 'invitation');
  ok(message, 'Invitation delivered only to in-memory synthetic mailbox');
  return message.payload.invitationToken;
}
async function register(email, admin) {
  const invitationToken = await invitation(email, admin);
  const inspected = await succeed('/api/auth/invitations/inspect', { invitationToken });
  equal(inspected.value.email, email);
  const created = await succeed('/api/auth/register', { invitationToken, password, locale: 'en' });
  equal(Object.keys(created.value), ['enrollmentToken']);
  equal(created.response.headers.get('set-cookie'), null);
  const token = created.value.enrollmentToken;
  await reject('/api/auth/login', { login: email, password }, 401);
  const enrollment = await succeed('/api/auth/enrollment', { enrollmentToken: token });
  equal(enrollment.value.recoveryCodes.length, 10);
  await reject('/api/auth/enrollment', { enrollmentToken: token }, 401);
  await succeed('/api/auth/enrollment/complete', { enrollmentToken: token, totp: totp(enrollment.value.secret), recoveryAcknowledged: true });
  await reject('/api/auth/enrollment/complete', { enrollmentToken: token, totp: totp(enrollment.value.secret), recoveryAcknowledged: true }, 401);
  await reject('/api/auth/register', { invitationToken, password, locale: 'en' }, 401);
  return { email, invitationToken, secret: enrollment.value.secret, session: await login(email, enrollment.value.secret) };
}

try {
  db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;');
  for (const name of readdirSync(path.join(source, 'cloud/migrations')).filter(name => name.endsWith('.sql')).sort()) {
    db.exec('BEGIN IMMEDIATE');
    try { db.exec(readFileSync(path.join(source, 'cloud/migrations', name), 'utf8')); db.exec('COMMIT'); }
    catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
  }
  mount();
  for (const pathname of ['/api/access/applications', '/api/access/applications/verify', '/api/auth/register', '/api/auth/invitations/inspect']) {
    let bodyReads = 0;
    const incoming = new Request(origin + pathname, { method: 'POST', headers: headers(), body: '{}' });
    Object.defineProperty(incoming, 'body', { get() { bodyReads++; throw Error('Closed intake read body'); } });
    const result = await handleCloudRequest(incoming);
    equal(result.status, 403); equal((await result.json()).code, 'access_intake_closed'); equal(bodyReads, 0);
  }
  equal(db.prepare('SELECT COUNT(*) n FROM access_applications').get().n, 0);
  const closedPage = await succeed('/apply');
  ok(closedPage.value.includes('Applications are not open'));
  ok(!closedPage.value.includes('type="email"'));
  equal(closedPage.response.headers.get('cache-control'), 'no-store, private');
  await reject('/assets/access.js?v=' + 'c'.repeat(64), undefined, 409);
  const owner = createOwnerMaintenance(db, keyring);
  const setup = await owner.provisionOwner({ login: 'operator', password });
  owner.activateOwner({ activationToken: setup.activationToken, totp: totp(setup.secret), recoveryAcknowledged: true });
  createPlatformMaintenance(db).grantAdmin({ userId: setup.userId, reason: 'Offline synthetic administrator setup' });
  mount({ mode: 'synthetic', applicationsEnabled: true, policyVersion: 'synthetic-v1' });
  let admin = await login('operator', setup.secret);
  await reject('/api/admin/invitations/create', { email: 'real@example.com', locale: 'en', reason: 'Must reject real domains' }, 400, admin);
  await reject('/api/access/applications', { email: 'first@example.test', role: 'admin' }, 400);
  await reject('/api/auth/register', { invitationToken: 'x', password, workspaceId: 'foreign' }, 400);
  await reject('/api/auth/register?workspaceId=foreign', { invitationToken: 'x', password }, 400);
  await reject('/api/auth/register', null, 400);
  await reject('/api/auth/register', [], 400);
  await reject('/api/auth/register', { invitationToken: 'x', password }, 403, undefined, { Origin: 'https://forged.example.test' });
  await reject('/api/admin/invitations/create', { email: 'csrf@example.test', locale: 'en', reason: 'CSRF rejection' }, 403, admin, { 'X-Eremite-CSRF': 'forged' });
  await reject('/api/admin/accounts?role=admin', undefined, 400, admin);

  const applied = await succeed('/api/access/applications', { email: 'applicant@example.test', name: '<script>synthetic</script>', purpose: 'Synthetic review', locale: 'en', policyVersion: 'synthetic-v1' });
  equal(applied.value, { accepted: true });
  await drainMail(db, keyring, mailbox);
  const proof = mailbox.messages.findLast(value => value.to === 'applicant@example.test' && value.template === 'application_verify');
  ok(proof);
  await succeed('/api/access/applications/verify', { emailToken: proof.payload.emailToken });
  await reject('/api/access/applications/verify', { emailToken: proof.payload.emailToken }, 401);
  const applications = await succeed('/api/admin/applications', undefined, admin);
  equal(applications.value.items.length, 1);
  const application = applications.value.items[0];
  await succeed('/api/admin/applications/decide', { applicationId: application.id, expectedRevision: application.revision, decision: 'approve', reason: 'Synthetic approval' }, admin);
  await reject('/api/admin/applications/decide', { applicationId: application.id, expectedRevision: application.revision, decision: 'approve', reason: 'Concurrent stale approval' }, 409, admin);
  const a = await register('a@example.test', admin), b = await register('b@example.test', admin);
  ok(a.secret !== b.secret);
  const aSession = await succeed('/api/session', undefined, a.session), bSession = await succeed('/api/session', undefined, b.session);
  ok(aSession.value.principal.workspaceId !== bSession.value.principal.workspaceId);
  equal(db.prepare('SELECT COUNT(*) n FROM accounts').get().n, db.prepare('SELECT COUNT(*) n FROM identity_private_spaces').get().n);
  equal(db.prepare('SELECT COUNT(*) n FROM workspaces').get().n, db.prepare('SELECT COUNT(*) n FROM identity_private_spaces').get().n);
  const created = await succeed('/api/core/projects/create', { name: 'A private project' }, a.session);
  const project = created.value;
  const own = await succeed('/api/core/projects/list', undefined, a.session);
  ok(JSON.stringify(own.value).includes('A private project'));
  const foreign = await succeed('/api/core/projects/list', undefined, b.session);
  ok(!JSON.stringify(foreign.value).includes('A private project'));
  await reject('/api/core/projects/get?id=' + project.id, undefined, 404, b.session);
  await reject('/api/admin/accounts', undefined, 403, a.session);
  await reject('/api/admin/invitations/create', { email: 'attack@example.test', locale: 'en', reason: 'Ordinary owner forbidden' }, 403, a.session);
  const adminPrivate = await succeed('/api/core/projects/list', undefined, admin);
  ok(!JSON.stringify(adminPrivate.value).includes('A private project'), 'Platform admin has only own Workspace');
  await reject('/api/core/projects/get?id=' + project.id, undefined, 404, admin);
  const accounts = await succeed('/api/admin/accounts', undefined, admin);
  const accountA = accounts.value.items.find(value => value.login === a.email);
  await succeed('/api/admin/accounts/access', { userId: accountA.userId, expectedRevision: accountA.revision, action: 'suspend', reason: 'Synthetic suspend test' }, admin);
  await reject('/api/session', undefined, 401, a.session);
  await reject('/api/core/projects/list', undefined, 401, a.session);
  await reject('/api/auth/login', { login: a.email, password }, 401);
  await succeed('/api/core/projects/list', undefined, b.session);
  await succeed('/api/admin/accounts/access', { userId: accountA.userId, expectedRevision: accountA.revision + 1, action: 'resume', reason: 'Synthetic resume test' }, admin);
  await reject('/api/session', undefined, 401, a.session);
  a.session = await login(a.email, a.secret);
  await succeed('/api/session', undefined, a.session);

  let bodyReads = 0;
  const racing = new Request(origin + '/api/admin/invitations/create', { method: 'POST', headers: headers(admin), body: JSON.stringify({ email: 'race@example.test', locale: 'en', reason: 'Revocation during body' }) });
  const originalBody = racing.body;
  Object.defineProperty(racing, 'body', { get() { bodyReads++; db.prepare('DELETE FROM identity_platform_roles WHERE user_id=?').run(setup.userId); return originalBody; } });
  const raced = await handleCloudRequest(racing); equal(raced.status, 403); ok(bodyReads > 0);
  equal(db.prepare("SELECT COUNT(*) n FROM access_invitations WHERE email='race@example.test'").get().n, 0);
  createPlatformMaintenance(db).grantAdmin({ userId: setup.userId, reason: 'Restore synthetic role after rejection test' });
  clock += 600001;
  await reject('/api/admin/invitations/create', { email: 'stale@example.test', locale: 'en', reason: 'Requires recent login' }, 403, admin);
  admin = await login('operator', setup.secret);
  db.prepare('INSERT INTO cloud_restoration_identity(singleton,instance_id,source_backup_id,source_manifest_sha256,restored_at_ms,application_artifact_sha256) VALUES(1,?,?,?,?,?)').run('synthetic-restore', 'synthetic-backup', 'c'.repeat(64), clock, 'd'.repeat(64));
  // Identity rejects restored-root sessions before the P2 operation is reached.
  const restored = await reject('/api/admin/accounts', undefined, 401, admin); equal(restored.value.code, 'identity_required');
  await reject('/api/auth/register', { invitationToken: a.invitationToken, password }, 503);
  equal(db.prepare('PRAGMA foreign_key_check').all(), []);
  console.log(`P2 HTTP real SQLite/Request tests passed: ${checks} checks; only synthetic .test mail in memory.`);
} finally {
  if (oldHost === undefined) delete globalThis[hostKey]; else globalThis[hostKey] = oldHost;
  Date.now = realNow;
  db.close(); rmSync(temporary, { recursive: true, force: true });
}
