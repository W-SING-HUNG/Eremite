import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { TOTP, Secret } from '../cloud/node_modules/otpauth/dist/otpauth.node.mjs';
import { createIdentity, createOwnerMaintenance, assertCloudContext } from '../cloud/identity/identity.mjs';
import { makePasswordRecord, verifyPassword, passwordResourceSnapshot, SCRYPT } from '../cloud/identity/password.mjs';
const root = mkdtempSync(path.join(tmpdir(), 'eremite-cloud-identity-'));
let db;
let assertions = 0;
const check = (fn, code) => { assert.throws(fn, cause => cause.code === code); assertions++; };
const rejects = async (fn, code) => { await assert.rejects(fn, cause => cause.code === code); assertions++; };
const keyring = { activeKeyId: 'v1', keys: new Map([['v1', Buffer.alloc(32, 7)]]) };
let time = Date.UTC(2026, 9, 23, 0, 0, 0);
const now = () => time;
const code = secret => new TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret: Secret.fromBase32(secret) }).generate({ timestamp: time });
const password = 'synthetic owner password 2026';
const ip = '192.0.2.1';
const schema = readFileSync(new URL('../cloud/identity/schema.sql', import.meta.url), 'utf8');
function open() { const value = new DatabaseSync(path.join(root, 'synthetic.sqlite')); value.exec('PRAGMA foreign_keys=ON'); return value; }
try {
    // RFC 6238 Appendix B expected eight-digit SHA1 vectors, then product six-digit profile.
    const secret = Secret.fromUTF8('12345678901234567890');
    for (const [seconds, expected] of [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'], [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130']]) {
        const totp = new TOTP({ algorithm: 'SHA1', digits: 8, period: 30, secret });
        assert.equal(totp.generate({ timestamp: seconds * 1000 }), expected);
        assertions++;
        const six = new TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret });
        assert.equal(six.generate({ timestamp: seconds * 1000 }), expected.slice(-6));
        assertions++;
    }
    db = open();
    db.exec(schema);
    let identity = createIdentity(db, keyring, { now }); const owner = createOwnerMaintenance(db, keyring, { now });
    assert.equal(identity.provisionOwner,undefined); assert.equal(identity.resetOwner,undefined); assert.deepEqual(Object.keys(owner).sort(),['activateOwner','provisionOwner','resetOwner']); assertions+=3;
    const setup = await owner.provisionOwner({ login: 'Owner', password });
    assert.equal(setup.recoveryCodes.length, 10);
    assert.equal(new Set(setup.recoveryCodes).size, 10);
    assertions += 2;
    assert.equal(db.prepare('SELECT status FROM accounts').get().status, 'pending');
    assert.ok(!readFileSync(path.join(root, 'synthetic.sqlite')).includes(Buffer.from(setup.secret)));
    await rejects(() => owner.provisionOwner({ login: 'thief', password }), 'identity_owner_exists');
    await rejects(() => identity.beginLogin({ login: 'owner', password, ip }), 'identity_invalid');
    check(() => owner.activateOwner({ activationToken: setup.activationToken, totp: code(setup.secret) }), 'identity_recovery_ack_required');
    owner.activateOwner({ activationToken: setup.activationToken, totp: code(setup.secret), recoveryAcknowledged: true });
    check(() => owner.activateOwner({ activationToken: setup.activationToken, totp: code(setup.secret), recoveryAcknowledged: true }), 'identity_invalid');
    let challenge = await identity.beginLogin({ login: 'owner', password, ip });
    check(() => identity.completeChallenge({ ...challenge, totp: code(setup.secret), ip }), 'identity_invalid'); // activation consumes successful step
    time += 30000;
    const session = identity.completeChallenge({ ...challenge, totp: code(setup.secret), ip });
    check(() => identity.completeChallenge({ ...challenge, totp: code(setup.secret), ip }), 'identity_invalid');
    let context = identity.resolveSession(session.sessionToken, { requestId: 'request-one' });
    assert.equal(Object.isFrozen(context), true);
    assert.equal(context.workspaceId, setup.workspaceId);
    assertions += 2;
    identity.validateCsrf(context, session.csrfToken);
    check(() => identity.validateCsrf(context, 'wrong'), 'identity_csrf_invalid');
    check(() => assertCloudContext({ ...context }, db), 'identity_required');
    const secondConnection = open();
    check(() => assertCloudContext(context, secondConnection), 'identity_required');
    secondConnection.close();
    const serialized = readFileSync(path.join(root, 'synthetic.sqlite'));
    assert.ok(!serialized.includes(Buffer.from(session.sessionToken)));
    assertions++;
    // Explicitly crafted second principal/workspace in same real SQLite; no public second-owner path.
    const secondUser = randomUUID(), secondWorkspace = randomUUID(), secondMember = randomUUID(), secondToken = randomBytes(32).toString('base64url');
    const record = db.prepare('SELECT password_record,mfa_cipher FROM accounts').get();
    db.exec('BEGIN IMMEDIATE');
    db.prepare('INSERT INTO identity_private_spaces(user_id,workspace_id) VALUES(?,?)').run(secondUser,secondWorkspace);
    db.prepare("INSERT INTO accounts(id,login,password_record,status,mfa_cipher,created_at) VALUES(?,?,?,'active',?,?)").run(secondUser, 'fixture-two', record.password_record, record.mfa_cipher, time);
    db.prepare('INSERT INTO workspaces(id,name,created_at) VALUES(?,?,?)').run(secondWorkspace, 'Second fixture', time);
    db.prepare("INSERT INTO memberships(id,user_id,workspace_id,active,role) VALUES(?,?,?,1,'owner')").run(secondMember, secondUser, secondWorkspace);
    db.prepare('INSERT INTO identity_account_access(user_id) VALUES(?)').run(secondUser);
    db.exec('COMMIT');
    db.prepare('INSERT INTO identity_sessions(id,user_id,membership_id,token_digest,csrf_salt,key_version,created_at,last_seen,absolute_expires,verified_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(randomUUID(), secondUser, secondMember, createHash('sha256').update(secondToken).digest('hex'), 'fixture', 'v1', time, time, time + 7 * 86400000, time);
    const secondContext = identity.resolveSession(secondToken, { requestId: 'second' });
    assert.equal(secondContext.workspaceId, secondWorkspace);
    assert.notEqual(secondContext.workspaceId, context.workspaceId);
    assertions += 2;
    assert.throws(() => db.prepare('UPDATE identity_sessions SET membership_id=? WHERE user_id=?').run(secondMember, setup.userId), /FOREIGN KEY/);
    assertions++;
    db.prepare('UPDATE memberships SET active=0 WHERE id=?').run(secondMember);
    check(() => assertCloudContext(secondContext, db), 'identity_required');
    // Revocation must invalidate a previously minted capability immediately.
    identity.logout(context);
    check(() => assertCloudContext(context, db), 'identity_required');
    check(() => identity.resolveSession(session.sessionToken), 'identity_required');
    time += 30000;
    challenge = await identity.beginLogin({ login: 'owner', password, ip });
    const again = identity.completeChallenge({ ...challenge, totp: code(setup.secret), ip });
    context = identity.resolveSession(again.sessionToken);
    time += 600001;
    check(() => identity.logoutAll(context), 'identity_reauthentication_required');
    // Recovery requires password challenge, revokes all sessions, grants only enrollment.
    challenge = await identity.beginLogin({ login: 'owner', password, ip });
    const recovered = identity.completeChallenge({ ...challenge, recoveryCode: setup.recoveryCodes[0], ip });
    assert.equal(recovered.requiresMfaEnrollment, true);
    check(() => assertCloudContext(context, db), 'identity_required');
    check(() => identity.resolveSession(recovered.enrollmentToken), 'identity_required');
    const enrollment = identity.beginMfaEnrollment(recovered);
    check(() => identity.beginMfaEnrollment(recovered), 'identity_invalid');
    check(() => identity.completeMfaEnrollment({ ...recovered, totp: code(enrollment.secret) }), 'identity_recovery_ack_required');
    identity.completeMfaEnrollment({ ...recovered, totp: code(enrollment.secret), recoveryAcknowledged: true });
    check(() => identity.completeMfaEnrollment({ ...recovered, totp: code(enrollment.secret), recoveryAcknowledged: true }), 'identity_invalid');
    time += 30000;
    challenge = await identity.beginLogin({ login: 'owner', password, ip });
    check(() => identity.completeChallenge({ ...challenge, recoveryCode: setup.recoveryCodes[0], ip }), 'identity_invalid');
    const current = identity.completeChallenge({ ...challenge, totp: code(enrollment.secret), ip });
    context = identity.resolveSession(current.sessionToken);
    identity.logoutAll(context);
    check(() => identity.resolveSession(current.sessionToken), 'identity_required');
    // Persistent throttle survives a real close/reopen; temporary expiry permits later work.
    const throttleIp = '192.0.2.44';
    for (let i = 0; i < 5; i++)
        await rejects(() => identity.beginLogin({ login: 'missing', password, ip: throttleIp }), 'identity_invalid');
    const submitted = passwordResourceSnapshot().submitted;
    db.close();
    db = open();
    identity = createIdentity(db, keyring, { now });
    await rejects(() => identity.beginLogin({ login: 'missing', password, ip: throttleIp }), 'identity_limited');
    assert.equal(passwordResourceSnapshot().submitted, submitted);
    assertions++;
    time += 15 * 60000 + 1;
    await rejects(() => identity.beginLogin({ login: 'missing', password, ip: throttleIp }), 'identity_invalid');
    // Record tampering rejects algorithm parameters before submitting any native work.
    const metadata = JSON.parse(record.password_record);
    assert.deepEqual(Object.fromEntries(Object.keys(SCRYPT).map(key => [key, metadata[key]])), SCRYPT);
    assertions++;
    const before = passwordResourceSnapshot().submitted;
    await rejects(() => verifyPassword(password, JSON.stringify({ ...metadata, N: 2 })), 'identity_password_record_invalid');
    assert.equal(passwordResourceSnapshot().submitted, before);
    assertions++;
    // Real cryptographic work obeys process-global slots and bounded admission.
    const jobs = Array.from({ length: 7 }, () => makePasswordRecord(password));
    const outcomes = await Promise.allSettled(jobs);
    assert.equal(outcomes.filter(value => value.status === 'fulfilled').length, 6);
    assert.equal(outcomes.filter(value => value.status === 'rejected' && value.reason.code === 'identity_busy').length, 1);
    assertions += 2;
    const metrics = passwordResourceSnapshot();
    assert.equal(metrics.running, 0);
    assert.equal(metrics.queued, 0);
    assert.ok(metrics.peakRunning <= 2);
    assert.ok(metrics.peakQueued <= 4);
    assertions += 4;
    // Wrong key/AAD cannot decrypt MFA; fail closed without creating a session.
    time += 30000;
    challenge = await identity.beginLogin({ login: 'owner', password, ip: '192.0.2.55' });
    const wrong = createIdentity(db, { activeKeyId: 'v1', keys: new Map([['v1', Buffer.alloc(32, 8)]]) }, { now });
    check(() => wrong.completeChallenge({ ...challenge, totp: code(enrollment.secret), ip: '192.0.2.55' }), 'identity_mfa_unavailable');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assertions += 2;
    console.log(JSON.stringify({ test: 'cloud-identity', assertions, sqlite: process.versions.sqlite, node: process.version, openssl: process.versions.openssl, metrics }));
}
finally {
    db?.close();
    rmSync(root, { recursive: true, force: true });
}


