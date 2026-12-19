import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOTP, Secret } from '../cloud/node_modules/otpauth/dist/otpauth.node.mjs';
import { createOwnerMaintenance, createIdentity } from '../cloud/identity/identity.mjs';
import { createPlatformMaintenance } from '../cloud/identity/access.mjs';
import { createSyntheticMailTransport, drainMail } from '../cloud/admission/mail.mjs';
import { renderTransactionalMail } from '../cloud/admission/mail-templates.mjs';
import { handleCloudRequest } from '../cloud/http/handler.mjs';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temporary = mkdtempSync(path.join(process.env.EREMITE_TEST_TMPDIR || tmpdir(), 'eremite-p3-http-'));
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
    runtime: { database: db, applicationIdentity: { sourceSha256: release, artifactSha256: "c".repeat(64) }, assertWritesAllowed() {} },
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
async function login(login, secret, passphrase = password, extra = {}) {
  clock += 30000;
  const challenge = await request('/api/auth/login', { login, password: passphrase }, undefined, extra);
  equal(challenge.status, 200);
  const result = await request('/api/auth/challenge', { challengeToken: challenge.value.challengeToken, totp: totp(secret) }, undefined, extra);
  equal(result.status, 200);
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

try{
 db.exec('PRAGMA foreign_keys=ON');
 for (const name of readdirSync(path.join(source,'cloud/migrations')).sort()) {
  if (name === '0018_registration_mail.sql') db.prepare(`INSERT INTO identity_mail_outbox(id,to_email,locale,template,capability_kind,capability_digest,state,next_attempt_at,created_at,sent_at)
      VALUES('legacy-mail','legacy@example.test','en','invitation','invitation','legacy-capability','sent',0,0,1)`).run();
  db.exec(readFileSync(path.join(source,'cloud/migrations',name),'utf8'));
 }
 const legacyMail = db.prepare("SELECT state,sent_at AS sentAt FROM identity_mail_outbox WHERE id='legacy-mail'").get();
 equal({ ...legacyMail }, {state:'sent',sentAt:1});
 mount();const staticState=globalThis[hostKey];let staticSql=0;globalThis[hostKey]={...staticState,runtime:{...staticState.runtime,database:{prepare(){staticSql++;throw Error('static page touched Identity database');}}}};
 for(const route of ['/','/apply','/register','/resume','/recover','/account','/onboarding','/admin']){const page=await succeed(route);equal(page.response.headers.get('cache-control'),'no-store, private');}equal(staticSql,0,'all public static surfaces avoid Identity SQL');
 mount({mode:'synthetic',applicationsEnabled:true,policyVersion:'synthetic-v1'});
 const owner=createOwnerMaintenance(db,keyring),setup=await owner.provisionOwner({login:'operator',password});owner.activateOwner({activationToken:setup.activationToken,totp:totp(setup.secret),recoveryAcknowledged:true});createPlatformMaintenance(db).grantAdmin({userId:setup.userId,reason:'Synthetic P3 HTTP bootstrap'});const admin=await login('operator',setup.secret);
 const invitationToken=await invitation('pending@p3-http.test',admin);const pending=await succeed('/api/auth/register',{invitationToken,password,locale:'en'});
 await succeed('/api/auth/registration/resume/request',{email:'pending@p3-http.test'});await drainMail(db,keyring,mailbox);const resumeToken=mailbox.messages.at(-1).payload.resumeToken;
 const resumed=await succeed('/api/auth/registration/resume',{resumeToken,password});await reject('/api/auth/enrollment',pending.value,401);const material=(await succeed('/api/auth/enrollment',resumed.value)).value;await succeed('/api/auth/enrollment/complete',{...resumed.value,totp:totp(material.secret),recoveryAcknowledged:true});const user=await login('pending@p3-http.test',material.secret);
 equal((await succeed('/api/account/preferences',undefined,user)).value.locale,'en');await succeed('/api/account/preferences',{displayName:'P3 HTTP',expectedRevision:0},user);await reject('/api/account/preferences',{locale:'zh',expectedRevision:0},409,user);await reject('/api/account/preferences',{locale:'en',userId:setup.userId,expectedRevision:1},400,user);
 await succeed('/api/account/onboarding',{workspaceName:'HTTP private space',step:1,expectedRevision:0},user);await succeed('/api/account/onboarding',{step:2,expectedRevision:1},user);await succeed('/api/account/onboarding',{complete:true,step:2,expectedRevision:2},user);
 const extra=await login('pending@p3-http.test',material.secret);const list=(await succeed('/api/account/sessions',undefined,user)).value;equal(list.items.length,2);const other=list.items.find(s=>!s.current);await succeed('/api/account/sessions/revoke',{sessionId:other.sessionId},user);await reject('/api/session',undefined,401,extra);
 await succeed('/api/auth/recovery/request',{email:'pending@p3-http.test'});await drainMail(db,keyring,mailbox);const emailToken=mailbox.messages.at(-1).payload.emailToken;await reject('/api/auth/recovery/prove',{emailToken},401);const proof=(await succeed('/api/auth/recovery/prove',{emailToken,recoveryCode:material.recoveryCodes[0]})).value;await reject('/api/session',undefined,401,user);const reset=(await succeed('/api/auth/recovery/complete',{...proof,newPassword:password})).value;equal(reset.requiresMfaEnrollment,true);const fresh=(await succeed('/api/auth/enrollment',{enrollmentToken:reset.enrollmentToken})).value;await succeed('/api/auth/enrollment/complete',{enrollmentToken:reset.enrollmentToken,totp:totp(fresh.secret),recoveryAcknowledged:true});const final=await login('pending@p3-http.test',fresh.secret);equal((await succeed('/api/account/onboarding',undefined,final)).value.completed,1);equal((await succeed('/api/account/preferences',undefined,final)).value.displayName,'P3 HTTP');
 await reject('/api/auth/recovery/complete',{...proof,newPassword:password},401);equal(db.prepare('SELECT COUNT(*) n FROM identity_private_spaces').get().n,2);

 const registration = '/api/auth/registration';
 const address = 'registration@example.test';
 const signup = { email: address, locale: 'en' };
 equal((await reject(`${registration}/request`, signup, 403)).value.code, 'access_intake_closed');
 mount({mode:'closed',registrationEnabled:true,policyVersion:'synthetic-v1'});
 equal((await reject(`${registration}/request`, signup, 403)).value.code, 'access_intake_closed');
 mount({mode:'synthetic',registrationEnabled:true,policyVersion:'synthetic-v1'});
 await reject(`${registration}/request`, signup, 403, undefined, { Origin: 'https://foreign.example.test' });
 await reject(`${registration}/request`, signup, 409, undefined, { 'X-Eremite-Client-Release': 'c'.repeat(64) });
 equal((await reject(`${registration}/request`, { email: 'person@example.com' }, 400)).value.code, 'access_synthetic_email_required');
 equal((await succeed(`${registration}/request`, signup)).value, { accepted: true });
 const cooldown = await reject(`${registration}/request`, signup, 429);
 equal(cooldown.value.code, 'access_mail_limited');
 equal(cooldown.response.headers.get('retry-after'), '60');
 const firstMail = db.prepare("SELECT id FROM identity_mail_outbox WHERE template='registration_code'").get();
 clock += 60_000;
 equal((await succeed(`${registration}/request`, signup)).value, { accepted: true });
 const replacedMail = db.prepare('SELECT state, payload_cipher AS cipher FROM identity_mail_outbox WHERE id=?').get(firstMail.id);
 equal({ ...replacedMail }, { state: 'cancelled', cipher: null });
 const registrationMailbox = createSyntheticMailTransport();
 await assert.rejects(() => drainMail(db, keyring, { send() { throw new Error('Unexpected sender'); } }), error => error.code === 'access_real_delivery_disabled');
 await drainMail(db, keyring, registrationMailbox, { origin });
 const codes = registrationMailbox.messages.filter(message => message.template === 'registration_code');
 equal(codes.length, 1);
 const [{ payload: { code }, html, text, subject }] = codes;
 ok(/^[0-9]{6}$/u.test(code));
 ok(html.includes('lang="en"') && html.includes('name="viewport"') && html.includes(code));
 ok(text.includes(code) && subject === 'Verify your email');
 const bound = db.prepare("SELECT binding_digest FROM identity_capabilities WHERE purpose='registration_email' AND revoked_at IS NULL").get().binding_digest;
 ok(/^synthetic:[a-f0-9]{64}$/u.test(bound));

 const wrongCode = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
 equal((await reject(`${registration}/complete`, { ...signup, password, code: wrongCode }, 401)).value.code, 'capability_invalid');
 equal((await reject(`${registration}/complete`, { ...signup, password: 'too short', code }, 401)).value.code, 'identity_password_invalid');
 await reject(`${registration}/complete`, { ...signup, password, code, workspaceId: setup.workspaceId }, 400);
 const completed = await Promise.all(Array.from({ length: 2 }, () => request(`${registration}/complete`, { ...signup, password, code })));
 equal(completed.map(result => result.status).sort(), [200, 401]);
 const created = completed.find(result => result.status === 200);
 equal(Object.keys(created.value), ['enrollmentToken']);
 equal(created.response.headers.get('set-cookie'), null);
 const registrationMaterial = (await succeed('/api/auth/enrollment', created.value)).value;
 equal(registrationMaterial.recoveryCodes.length, 10);
 await reject('/api/auth/login', { login: address, password }, 401);
 await reject('/api/auth/enrollment/complete', { ...created.value, totp: totp(registrationMaterial.secret), recoveryAcknowledged: false }, 400);
 await succeed('/api/auth/enrollment/complete', { ...created.value, totp: totp(registrationMaterial.secret), recoveryAcknowledged: true });
 await reject('/api/auth/enrollment/complete', { ...created.value, totp: totp(registrationMaterial.secret), recoveryAcknowledged: true }, 401);
 const registered = await login(address, registrationMaterial.secret);
 const registeredSession = (await succeed('/api/session', undefined, registered)).value;
 const ownerSession = (await succeed('/api/session', undefined, admin)).value;
 ok(registeredSession.principal.workspaceId !== ownerSession.principal.workspaceId);
 clock += 60_000;
 equal((await succeed(`${registration}/request`, signup)).value, { accepted: true });
 equal(db.prepare("SELECT COUNT(*) AS n FROM identity_mail_outbox WHERE to_email=? AND template='registration_code'").get(address).n, 2);
 await succeed('/api/auth/recovery/request', { email: address });
 await drainMail(db, keyring, registrationMailbox, { origin });
 equal(registrationMailbox.messages.filter(message => message.template === 'welcome').length, 1);
 const recoveryMail = registrationMailbox.messages.find(message => message.template === 'password_recovery');
 ok(recoveryMail.html.includes(`${origin}/recover#emailToken=`));
 equal(db.prepare('SELECT COUNT(*) n FROM identity_private_spaces').get().n, 3);

 const staleAddress = { email: 'expired@example.test', locale: 'zh' };
 await succeed(`${registration}/request`, staleAddress);
 await drainMail(db, keyring, registrationMailbox, { origin });
 const expiredMail = registrationMailbox.messages.at(-1);
 ok(expiredMail.html.includes('lang="zh-CN"') && expiredMail.text.includes('验证码'));
 clock += 600_000;
 equal((await reject(`${registration}/complete`, { ...staleAddress, password, code: expiredMail.payload.code }, 401)).value.code, 'capability_invalid');
 const throttleAddress = { email: 'limited@example.test' };
 await succeed(`${registration}/request`, throttleAddress);
 for (let attempt = 0; attempt < 5; attempt++) await reject(`${registration}/complete`, { ...throttleAddress, password, code: 'invalid' }, 401);
 clock += 60_000;
 await succeed(`${registration}/request`, throttleAddress);
 equal((await reject(`${registration}/complete`, { ...throttleAddress, password, code: 'invalid' }, 429)).value.code, 'identity_limited');
 for (const template of ['login_security', 'email_change', 'data_export', 'account_closure']) {
  for (const locale of ['zh', 'en']) {
   const draft = renderTransactionalMail({ template, locale, payload: { code: '071289' } }, { origin });
   ok(draft.subject && draft.text && draft.html.startsWith('<!doctype html>'));
  }
 }

 clock += 61 * 60_000;
 const sourceHeader = { 'X-Forwarded-For': '192.0.2.47' };
 const nextAddress = 'changed-address@p3-http.test';
 const passphrase = 'synthetic rotated P3 password 2026';
 const credentials = await login(address, registrationMaterial.secret, password, sourceHeader);
 const secure = async (route, body, expected, session = credentials) => {
  const result = await request(route, body, session, sourceHeader);
  equal(result.status, expected, route + ': ' + JSON.stringify(result.value));
  return result;
 };
 equal((await secure('/api/account/security', undefined, 200)).value.contact, address);
 ok((await secure('/api/account/security', undefined, 200)).value.events.some(row => row.event === 'login_new_source'));
 const deviceId = randomUUID();
 await secure('/api/sync/device', { deviceId, label: 'Synthetic before closure' }, 200);
 clock += 30_000;
 const oldProof = { currentPassword: password, totp: totp(registrationMaterial.secret) };
 await secure('/api/account/reauthenticate', { ...oldProof, currentPassword: 'wrong synthetic password' }, 401);
 await secure('/api/account/email/request', { ...oldProof, email: nextAddress }, 200);
 await secure('/api/account/reauthenticate', oldProof, 401);
 const lifecycleMail = createSyntheticMailTransport();
 await drainMail(db, keyring, lifecycleMail, { origin });
 const change = lifecycleMail.messages.find(value => value.to === nextAddress && value.template === 'email_change');
 ok(change && lifecycleMail.messages.some(value => value.to === address && value.template === 'email_change_notice'));
 const invalid = String((Number(change.payload.code) + 1) % 1_000_000).padStart(6, '0');
 await secure('/api/account/email/confirm', { email: nextAddress, code: invalid }, 401);
 const verified = await secure('/api/account/email/confirm', { email: nextAddress, code: change.payload.code }, 200);
 ok(verified.response.headers.get('set-cookie')?.includes('Max-Age=0'));
 await secure('/api/session', undefined, 401);
 await secure('/api/auth/login', { login: address, password }, 401, null);
 let current = await login(nextAddress, registrationMaterial.secret, password, sourceHeader);
 equal((await secure('/api/session', undefined, 200, current)).value.principal, registeredSession.principal);

 clock += 30_000;
 const changed = await secure('/api/account/password/change', { currentPassword: password, newPassword: passphrase, totp: totp(registrationMaterial.secret) }, 200, current);
 ok(changed.response.headers.get('set-cookie')?.includes('Max-Age=0'));
 await secure('/api/session', undefined, 401, current);
 await secure('/api/auth/login', { login: nextAddress, password }, 401, null);
 current = await login(nextAddress, registrationMaterial.secret, passphrase, sourceHeader);

 clock += 30_000;
 await secure('/api/account/close', { currentPassword: passphrase, totp: totp(registrationMaterial.secret), confirmClosure: false }, 400, current);
 await secure('/api/account/close', { currentPassword: passphrase, totp: totp(registrationMaterial.secret), confirmClosure: true }, 200, current);
 await secure('/api/session', undefined, 401, current);
 await secure('/api/auth/login', { login: nextAddress, password: passphrase }, 401, null);
 clock += 30_000;
 await secure('/api/auth/reactivate', { login: nextAddress, currentPassword: passphrase, totp: totp(registrationMaterial.secret) }, 200, null);
 current = await login(nextAddress, registrationMaterial.secret, passphrase, sourceHeader);
 equal((await secure('/api/session', undefined, 200, current)).value.principal, registeredSession.principal);
 await secure('/api/sync/snapshot?deviceId=' + deviceId, undefined, 404, current);
 await drainMail(db, keyring, lifecycleMail, { origin });
 ok(lifecycleMail.messages.some(value => value.to === nextAddress && value.template === 'account_closure'));
 equal(db.prepare('PRAGMA foreign_key_check').all(), []);
 console.log(JSON.stringify({test:'P3 Request integration, sign-up and authenticated lifecycle',checks,syntheticOnly:true}));
}finally{if(oldHost===undefined)delete globalThis[hostKey];else globalThis[hostKey]=oldHost;Date.now=realNow;db.close();rmSync(temporary,{recursive:true,force:true});}
