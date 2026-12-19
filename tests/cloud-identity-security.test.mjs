import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TOTP, Secret } from '../cloud/node_modules/otpauth/dist/otpauth.node.mjs';
import { createIdentity, createOwnerMaintenance, assertCloudContext } from '../cloud/identity/identity.mjs';
import { passwordValid, passwordResourceSnapshot } from '../cloud/identity/password.mjs';
const root = mkdtempSync(path.join(tmpdir(), 'eremite-cloud-identity-security-'));
const schema = readFileSync(new URL('../cloud/identity/schema.sql', import.meta.url), 'utf8');
const password = 'synthetic owner security password';
const keyring = { activeKeyId: 'v1', keys: new Map([['v1', Buffer.alloc(32, 19)]]) };
const fixtures = [];
let checks = 0;
const expect = (fn, code) => { assert.throws(fn, cause => cause.code === code); checks++; };
const reject = async (fn, code) => { await assert.rejects(fn, cause => cause.code === code); checks++; };
async function fixture(legacy=false) { const file = path.join(root, `${fixtures.length}.sqlite`); const db = new DatabaseSync(file); db.exec('PRAGMA foreign_keys=ON'); db.exec(legacy?readFileSync(new URL('../cloud/migrations/0002_identity.sql',import.meta.url),'utf8'):schema); const value = { db, time: Date.UTC(2026, 9, 23), ip: `192.0.2.${fixtures.length + 1}` }; fixtures.push(value); value.identity = createIdentity(db, keyring, { now: () => value.time }); value.owner = createOwnerMaintenance(db,keyring,{now:()=>value.time}); value.setup = await value.owner.provisionOwner({ login: 'owner', password }); value.totp = (offset = 0, secret = value.setup.secret) => new TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret: Secret.fromBase32(secret) }).generate({ timestamp: value.time + offset * 30000 }); value.owner.activateOwner({ activationToken: value.setup.activationToken, totp: value.totp(), recoveryAcknowledged: true }); value.time += 30000; value.challenge = () => value.identity.beginLogin({ login: 'owner', password, ip: value.ip }); value.login = async () => value.identity.completeChallenge({ ...await value.challenge(), totp: value.totp(), ip: value.ip }); value.reopen = () => { value.db.close(); value.db = new DatabaseSync(file); value.db.exec('PRAGMA foreign_keys=ON'); value.identity = createIdentity(value.db, keyring, { now: () => value.time }); value.owner = createOwnerMaintenance(value.db,keyring,{now:()=>value.time}); }; return value; }
try {
    for (const [value, wanted] of [['😀'.repeat(15), true], ['😀'.repeat(128), true], ['😀'.repeat(129), false], ['x'.repeat(14), false], ['x'.repeat(14) + '\ud800', false]]) {
        assert.equal(passwordValid(value), wanted);
        checks++;
    }
    {
        const f = await fixture();
        const before = passwordResourceSnapshot().submitted;
        const results = await Promise.allSettled(Array.from({ length: 6 }, () => f.identity.beginLogin({ login: 'owner', password: 'a wrong synthetic password', ip: f.ip })));
        assert.equal(results.filter(r => r.status === 'rejected' && r.reason.code === 'identity_invalid').length, 5);
        assert.equal(results.filter(r => r.status === 'rejected' && r.reason.code === 'identity_limited').length, 1);
        assert.equal(passwordResourceSnapshot().submitted - before, 5);
        assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM identity_password_attempts').get().count, 0);
        checks += 4;
        f.reopen();
        await reject(() => f.challenge(), 'identity_limited');
    }
    {
        const f = await fixture();
        for (let i = 0; i < 30; i++)
            await reject(() => f.identity.beginLogin({ login: `missing${i}`, password: 'short', ip: f.ip }), 'identity_invalid');
        f.reopen();
        await reject(() => f.identity.beginLogin({ login: 'another-missing', password, ip: f.ip }), 'identity_limited');
    }
    {
        const f = await fixture();
        const original = f.db.prepare('SELECT password_record FROM accounts').get().password_record;
        const pending = f.challenge();
        const changed = JSON.parse(original);
        changed.hash = Buffer.alloc(64, 0x33).toString('base64url');
        f.db.prepare('UPDATE accounts SET password_record=?').run(JSON.stringify(changed));
        await reject(() => pending, 'identity_invalid');
        assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM identity_challenges').get().count, 0);
        checks++;
        f.db.prepare('UPDATE accounts SET password_record=?').run(original);
        const challenge = await f.challenge();
        const oldStep = f.db.prepare('SELECT last_totp_step FROM accounts').get().last_totp_step;
        f.db.exec("CREATE TRIGGER fixture_fail_session BEFORE INSERT ON identity_sessions BEGIN SELECT RAISE(ABORT,'synthetic_session_failure'); END;");
        assert.throws(() => f.identity.completeChallenge({ ...challenge, totp: f.totp(), ip: f.ip }), /synthetic_session_failure/);
        assert.equal(f.db.prepare('SELECT last_totp_step FROM accounts').get().last_totp_step, oldStep);
        assert.equal(f.db.prepare('SELECT used_at FROM identity_challenges').get().used_at, null);
        assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM identity_sessions').get().count, 0);
        checks += 4;
        f.db.exec('DROP TRIGGER fixture_fail_session');
        const session = f.identity.completeChallenge({ ...challenge, totp: f.totp(), ip: f.ip });
        const ctx = f.identity.resolveSession(session.sessionToken);
        f.time += 86400001;
        expect(() => assertCloudContext(ctx, f.db), 'identity_required');
        expect(() => f.identity.resolveSession(session.sessionToken), 'identity_required');
        f.db.prepare('UPDATE identity_sessions SET last_seen=?').run(f.time);
        assertCloudContext(ctx, f.db);
        checks++;
        f.time += 7 * 86400000;
        f.db.prepare('UPDATE identity_sessions SET last_seen=?').run(f.time);
        expect(() => f.identity.resolveSession(session.sessionToken), 'identity_required');
    }
    {
        const f = await fixture();
        let challenge = await f.challenge();
        expect(() => f.identity.completeChallenge({ ...challenge, totp: f.totp(2), ip: f.ip }), 'identity_invalid');
        const first = f.identity.completeChallenge({ ...challenge, totp: f.totp(1), ip: f.ip });
        f.time += 30000;
        challenge = await f.challenge();
        expect(() => f.identity.completeChallenge({ ...challenge, totp: f.totp(), ip: f.ip }), 'identity_invalid');
        f.time += 30000;
        const second = f.identity.completeChallenge({ ...challenge, totp: f.totp(), ip: f.ip });
        assert.notEqual(first.sessionToken, second.sessionToken);
        checks++;
        f.time += 30000;
        const stale = await f.challenge();
        f.time += 300001;
        expect(() => f.identity.completeChallenge({ ...stale, totp: f.totp(), ip: f.ip }), 'identity_invalid');
    }
    {
        // Preserve the historical sole-owner reset checks on the immutable legacy schema.
        // New OPC roots reject reset in cloud-p2-identity.test.mjs, even with one account.
        const f = await fixture(true);
        const session = await f.login();
        const ctx = f.identity.resolveSession(session.sessionToken);
        f.time += 30000;
        const challenges = await Promise.all([f.challenge(), f.challenge()]);
        const recovery = f.identity.completeChallenge({ ...challenges[0], recoveryCode: f.setup.recoveryCodes[0], ip: f.ip });
        expect(() => f.identity.completeChallenge({ ...challenges[1], recoveryCode: f.setup.recoveryCodes[0], ip: f.ip }), 'identity_invalid');
        assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM identity_recovery_codes WHERE used_at IS NOT NULL').get().count, 1);
        assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM identity_enrollments WHERE kind='recovery'").get().count, 1);
        checks += 2;
        expect(() => assertCloudContext(ctx, f.db), 'identity_required');
        const enrollment = f.identity.beginMfaEnrollment(recovery);
        const wrong = f.totp(0, enrollment.secret) === '000000' ? '000001' : '000000';
        for (let i = 0; i < 5; i++)
            expect(() => f.identity.completeMfaEnrollment({ ...recovery, totp: wrong, recoveryAcknowledged: true }), 'identity_invalid');
        f.reopen();
        expect(() => f.identity.completeMfaEnrollment({ ...recovery, totp: f.totp(0, enrollment.secret), recoveryAcknowledged: true }), 'identity_invalid');
        assert.equal(f.db.prepare("SELECT attempts FROM identity_enrollments WHERE kind='recovery'").get().attempts, 5);
        checks++;
        const reset = await f.owner.resetOwner({ login: 'owner', password: 'replacement offline owner password' });
        assert.equal(f.db.prepare('SELECT status FROM accounts').get().status, 'pending');
        checks++;
        expect(() => f.identity.resolveSession(session.sessionToken), 'identity_required');
        f.owner.activateOwner({ activationToken: reset.activationToken, totp: f.totp(0, reset.secret), recoveryAcknowledged: true });
        f.time += 30000;
        await reject(() => f.challenge(), 'identity_invalid');
        const fresh = await f.identity.beginLogin({ login: 'owner', password: 'replacement offline owner password', ip: f.ip });
        const issued = f.identity.completeChallenge({ ...fresh, totp: f.totp(0, reset.secret), ip: f.ip });
        assert.ok(f.identity.resolveSession(issued.sessionToken));
        checks++;
    }
    {
        const f = await fixture();
        for (let i = 0; i < 4; i++)
            await f.challenge();
        await reject(() => f.challenge(), 'identity_limited');
        assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM identity_challenges WHERE used_at IS NULL').get().count, 4);
        checks++;
        f.db.exec('PRAGMA foreign_keys=OFF');
        expect(() => createIdentity(f.db, keyring), 'identity_foreign_keys_required');
        f.db.exec('PRAGMA foreign_keys=ON');
    }
    for (const f of fixtures) {
        assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(), []);
        assert.equal(f.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
        checks += 2;
    }
    console.log(JSON.stringify({ test: 'cloud-identity-security', checks, fixtures: fixtures.length, metrics: passwordResourceSnapshot() }));
}
finally {
    for (const f of fixtures)
        f.db.close();
    rmSync(root, { recursive: true, force: true });
}

