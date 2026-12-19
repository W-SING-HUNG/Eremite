import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
    admissionTransaction, consumeMailRequestBudget, createSyntheticMailTransport,
    drainMail, enqueueMail, mailCapabilityIsLive, mailDigest,
} from '../cloud/admission/mail.mjs';
import { createResendMailTransport } from '../cloud/admission/mail-resend.mjs';
import { renderTransactionalMail } from '../cloud/admission/mail-templates.mjs';

const db = new DatabaseSync(':memory:');
db.exec('PRAGMA foreign_keys=ON');
const migrations = new URL('../cloud/migrations/', import.meta.url);
const readMigration = name => readFileSync(new URL(name, migrations), 'utf8');
const upgrade = '0022_email_authentication.sql';
const keyring = { activeKeyId: 'test', keys: new Map([['test', randomBytes(32)]]) };
const origin = 'https://eremite.test';
const email = 'owner@eremite.test';
const providerEmail = 'owner@example.com';
const code = '046720';
let time = Date.UTC(2026, 11, 13);
const now = () => time;

function queue(template, { target = 'synthetic', locale = 'zh', action } = {}) {
    const to = target === 'provider' ? providerEmail : email;
    const capabilityDigest = mailDigest(randomBytes(32));
    const expiresAt = now() + 300_000;
    const payload = template === 'welcome' ? {} : { code, expiresAt, ...(action ? { action } : {}) };
    return admissionTransaction(db, () => {
        db.prepare('INSERT INTO identity_capabilities(token_digest,purpose,email,expires_at) VALUES(?,?,?,?)')
            .run(capabilityDigest, template, to, expiresAt);
        return enqueueMail(db, keyring, {
            to, locale, template, payload, capabilityKind: template, capabilityDigest, now: now(), deliveryTarget: target,
        });
    });
}

async function verifyMigration() {
    for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql') && name < upgrade).sort()) {
        db.exec(readMigration(name));
    }
    db.exec('BEGIN IMMEDIATE');
    for (const account of ['admin', 'member']) {
        const workspace = account + '-workspace';
        db.prepare('INSERT INTO identity_private_spaces(user_id,workspace_id) VALUES(?,?)').run(account, workspace);
        db.prepare("INSERT INTO accounts(id,login,password_record,status,mfa_cipher,created_at) VALUES(?,?,'fixture','active','fixture',?)")
            .run(account, account, now());
        db.prepare('INSERT INTO workspaces(id,name,created_at) VALUES(?,?,?)').run(workspace, account, now());
        db.prepare("INSERT INTO memberships(id,user_id,workspace_id,active,role) VALUES(?,?,?,1,'owner')").run(account, account, workspace);
    }
    db.exec("INSERT INTO identity_platform_roles(user_id,role) VALUES('admin','admin'); COMMIT");
    queue('welcome');
    const delivery = queue('welcome', { target: 'provider' });
    db.prepare("UPDATE identity_mail_outbox SET state='sent',provider_message_id=?,first_attempt_at=?,sent_at=?,attempts=1,payload_cipher=NULL WHERE id=?")
        .run(randomUUID(), now(), now(), delivery);
    db.prepare("INSERT INTO identity_mail_provider_feedback VALUES(?,?,'delivered',?)").run(randomUUID(), delivery, now());
    const inFlight = queue('welcome', { target: 'provider' });
    db.prepare("UPDATE identity_mail_outbox SET state='sending',lease_owner=?,lease_expires_at=?,attempts=1,first_attempt_at=? WHERE id=?")
        .run(randomUUID(), now() + 60_000, now(), inFlight);
    const snapshot = () => [
        db.prepare('SELECT * FROM identity_mail_outbox ORDER BY id').all(),
        db.prepare('SELECT * FROM identity_mail_provider_feedback ORDER BY event_id').all(),
    ];
    const before = snapshot();
    admissionTransaction(db, () => db.exec(readMigration(upgrade)));
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM identity_email_signin').get().n, 0);
    db.exec("INSERT INTO identity_email_signin VALUES('member')");
    for (const sql of [
        "INSERT INTO identity_email_signin VALUES('admin')",
        "UPDATE identity_email_signin SET user_id='admin' WHERE user_id='member'",
        "INSERT INTO identity_platform_roles(user_id,role) VALUES('member','admin')",
        "UPDATE identity_platform_roles SET user_id='member' WHERE user_id='admin'",
    ]) assert.throws(() => db.exec(sql), /identity_admin_mfa_required/u);
    assert.throws(() => db.exec("UPDATE identity_mail_outbox SET template='login_code'"), /CHECK constraint failed/u);
    const inbox = createSyntheticMailTransport();
    assert.equal((await drainMail(db, keyring, inbox, { now })).sent, 1);
    assert.equal(inbox.messages[0].template, 'welcome');
    time += 86_400_000;
}

function verifyTemplates() {
    const actions = ['reauthenticate', 'password', 'email', 'close', 'reopen', 'enable_mfa'];
    for (const locale of ['zh', 'en']) {
        const descriptions = new Set();
        for (const action of [undefined, ...actions]) {
            const template = action ? 'security_code' : 'login_code';
            const message = renderTransactionalMail({ template, locale, payload: { code, action } }, { origin });
            assert.ok(!message.subject.includes(code));
            for (const part of [message.text, message.html]) {
                assert.ok(part.includes(code) && part.includes(locale === 'zh' ? '5 分钟' : '5 minutes'));
                assert.doesNotMatch(part, /href=|undefined|10 minutes|10 分钟/u);
            }
            descriptions.add(message.text);
        }
        assert.equal(descriptions.size, actions.length + 1);
        for (const template of ['registration_code', 'email_change']) {
            const original = renderTransactionalMail({ template, locale, payload: { code } }, { origin });
            assert.ok(original.text.includes(locale === 'zh' ? '10 分钟' : '10 minutes'));
        }
        for (const action of [undefined, '__proto__', 'constructor', ['close'], '<em>unknown</em>']) {
            assert.throws(() => renderTransactionalMail({ template: 'security_code', locale, payload: { code, action } }, { origin }), /invalid_transactional_mail_action/u);
        }
        assert.throws(() => renderTransactionalMail({ template: 'login_code', locale, payload: { code: 123456 } }, { origin }), /invalid_transactional_mail_code/u);
    }
}

async function verifyDelivery() {
    const lookup = id => db.prepare('SELECT * FROM identity_mail_outbox WHERE id=?').get(id);
    const budget = (purpose, when) => consumeMailRequestBudget(db, { purpose, email, ip: '192.0.2.7', now: when });
    const purposes = ['login_code', 'security_code'];
    for (const purpose of purposes) budget(purpose, now());
    for (const purpose of purposes) {
        assert.throws(() => budget(purpose, now() + 59_999), { code: 'access_mail_limited', status: 429 });
    }
    for (let minute = 1; minute < 5; minute++) {
        time += 60_000;
        for (const purpose of purposes) budget(purpose, now());
    }
    time += 60_000;
    for (const purpose of purposes) assert.throws(() => budget(purpose, now()), { code: 'access_mail_limited' });
    const login = queue('login_code');
    const security = queue('security_code', { target: 'provider', locale: 'en', action: 'password' });
    const inbox = createSyntheticMailTransport({ failures: 1 });
    assert.ok(lookup(login).payload_cipher && !lookup(login).payload_cipher.includes('"code"'));
    assert.equal((await drainMail(db, keyring, inbox, { now })).failed, 1);
    time += 60_000;
    assert.equal((await drainMail(db, keyring, inbox, { now })).sent, 1);
    assert.equal(inbox.messages.length, 1);
    assert.ok(inbox.messages[0].payload.code === code && inbox.messages[0].template === 'login_code');
    assert.equal(lookup(login).payload_cipher, null);
    assert.equal(lookup(security).state, 'pending');
    const calls = [];
    const provider = createResendMailTransport({ apiKey: 're_' + 'a'.repeat(24), sender: 'security@example.com' }, {
        fetchImpl: async (_url, request) => {
            calls.push(JSON.parse(request.body));
            return Response.json({ id: randomUUID() });
        },
    });
    await assert.rejects(drainMail(db, keyring, provider, { now }), { code: 'access_real_delivery_disabled' });
    assert.equal((await drainMail(db, keyring, provider, { now, allowProvider: true })).sent, 1);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].text.includes(code) && calls[0].html.includes('password change'));
    assert.ok(!Object.hasOwn(calls[0], 'payload'));
    assert.equal(lookup(security).payload_cipher, null);
    const retired = [];
    for (const purpose of purposes) {
        const id = queue(purpose, { action: purpose === 'security_code' ? 'close' : undefined });
        db.prepare('UPDATE identity_capabilities SET attempts=5 WHERE token_digest=?').run(lookup(id).capability_digest);
        assert.equal(mailCapabilityIsLive(db, lookup(id), now()), false);
        retired.push(id);
    }
    assert.equal((await drainMail(db, keyring, inbox, { now })).sent, 0);
    for (const id of retired) assert.equal(lookup(id).state, 'cancelled');
    const expired = queue('login_code');
    time += 300_000;
    assert.equal((await drainMail(db, keyring, inbox, { now })).sent, 0);
    for (const id of [...retired, expired]) {
        assert.equal(lookup(id).state, 'cancelled');
        assert.equal(lookup(id).payload_cipher, null);
    }
}

try {
    await verifyMigration();
    verifyTemplates();
    await verifyDelivery();
    console.log('Email code migration, admin policy, localization, budgets, synthetic and mock delivery passed.');
} finally {
    db.close();
}
