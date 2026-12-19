import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { cancelCapabilityMail, consumeMailRequestBudget, enqueueMail } from '../admission/mail.mjs';

// Only new, explicitly enrolled accounts can use this method. A missing
// migration, an existing authenticator or an admin role always fails closed.
export function createEmailAuthentication(db, keyring, { now, current, keys, digest, randomToken, mailTarget }) {
    const enabled = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='identity_email_signin'").get());
    function usesEmail(id) {
        return enabled && Boolean(db.prepare(`SELECT 1 FROM identity_email_signin e
            JOIN accounts a ON a.id=e.user_id JOIN identity_account_contacts c ON c.user_id=e.user_id
            WHERE e.user_id=? AND a.status='active' AND a.mfa_cipher='' AND c.email=a.login AND c.verified_at IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM identity_platform_roles WHERE user_id=e.user_id)`).get(id));
    }
    function account(id) {
        if (!usesEmail(id)) throw Object.assign(new Error('identity_invalid'), { code: 'identity_invalid', status: 401 });
        return db.prepare(`SELECT a.login AS email,a.password_record,x.revision,p.locale
            FROM accounts a JOIN identity_account_access x ON x.user_id=a.id
            JOIN identity_account_preferences p ON p.user_id=a.id WHERE a.id=?`).get(id);
    }
    function proof(key, row, id, purpose, action, scope, tokenDigest, code) {
        return createHmac('sha256', key).update(JSON.stringify(['eremite.account-code.v1', id, row.email,
            row.password_record, row.revision, purpose, action, scope, tokenDigest, code])).digest();
    }
    // The caller owns the transaction. A challenge or a specific session +
    // action must still be valid at consumption, including after asynchronous work.
    function send(id, { action, scope, ip, deadline, budgetReserved = false }) {
        const row = account(id);
        const purpose = action ? 'security_code' : 'login_code';
        const time = now();
        if (!budgetReserved) consumeMailRequestBudget(db, { purpose, email: row.email, ip, now: time });
        const replaced = db.prepare(`UPDATE identity_capabilities SET revoked_at=?,binding_digest=NULL
            WHERE purpose=? AND subject_id=? AND used_at IS NULL AND revoked_at IS NULL RETURNING token_digest`).all(time, purpose, id);
        for (const previous of replaced) cancelCapabilityMail(db, previous.token_digest);
        const expiresAt = Math.min(deadline ?? Infinity, time + 300_000);
        const code = String(randomInt(1_000_000)).padStart(6, '0');
        const tokenDigest = digest(randomToken());
        const mac = proof(keys.get(current), row, id, purpose, action, scope, tokenDigest, code);
        db.prepare(`INSERT INTO identity_capabilities(token_digest,purpose,subject_id,email,expires_at,binding_digest)
            VALUES(?,?,?,?,?,?)`).run(tokenDigest, purpose, id, row.email, expiresAt, current + ':' + mac.toString('hex'));
        enqueueMail(db, keyring, { to: row.email, locale: row.locale, template: purpose, payload: { code, expiresAt, ...(action && { action }) },
            capabilityKind: purpose, capabilityDigest: tokenDigest, now: time, deliveryTarget: mailTarget });
        return { accepted: true, expiresAt };
    }
    function consume(id, { action, scope, code }) {
        const row = account(id);
        const purpose = action ? 'security_code' : 'login_code';
        const time = now();
        const entry = db.prepare(`SELECT token_digest,binding_digest,attempts FROM identity_capabilities
            WHERE purpose=? AND subject_id=? AND email=? AND expires_at>? AND used_at IS NULL AND revoked_at IS NULL AND attempts<5`)
            .get(purpose, id, row.email, time);
        if (!entry) return false;
        const binding = /^([A-Za-z0-9_-]{1,40}):([a-f0-9]{64})$/u.exec(entry.binding_digest ?? '');
        const key = keys.get(binding?.[1]);
        if (!key || typeof code !== 'string' || !/^\d{6}$/u.test(code)
            || !timingSafeEqual(Buffer.from(binding[2], 'hex'), proof(key, row, id, purpose, action, scope, entry.token_digest, code))) {
            db.prepare('UPDATE identity_capabilities SET attempts=attempts+1 WHERE token_digest=?').run(entry.token_digest);
            if (entry.attempts === 4) cancelCapabilityMail(db, entry.token_digest);
            return false;
        }
        db.prepare('UPDATE identity_capabilities SET used_at=?,binding_digest=NULL WHERE token_digest=?').run(time, entry.token_digest);
        cancelCapabilityMail(db, entry.token_digest);
        return true;
    }
    return Object.freeze({ usesEmail, send, consume });
}
