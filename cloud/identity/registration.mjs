import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { cancelCapabilityMail, consumeMailRequestBudget, enqueueMail, normalizeMailbox } from '../admission/mail.mjs';
import { makePasswordRecord } from './password.mjs';

const purpose = 'registration_email';
const lifetime = 10 * 60_000;
const productionMailRequestsPerHour = 120;
const invalid = () => Object.assign(new Error('capability_invalid'), { code: 'capability_invalid', status: 401 });

export function registrationIntakeEnabled(policy, mailTarget = 'synthetic') {
    if (policy?.registrationEnabled !== true) return false;
    return (mailTarget === 'synthetic' && policy.mode === 'synthetic' && policy.policyVersion === 'synthetic-v1')
        || (mailTarget === 'provider' && policy.mode === 'production' && policy.policyVersion === 'production-v1');
}

export function assertRegistrationIntake(policy, mailTarget) {
    if (!registrationIntakeEnabled(policy, mailTarget)) {
        throw Object.assign(new Error('access_intake_closed'), { code: 'access_intake_closed', status: 403 });
    }
}

function validateLocale(locale) {
    if (locale !== 'zh' && locale !== 'en') {
        throw Object.assign(new Error('access_locale_invalid'), { code: 'access_locale_invalid', status: 400 });
    }
}

function codeMac(key, email, challenge, code) {
    return createHmac('sha256', key).update(JSON.stringify(['eremite-registration-email-v1', email, challenge, code])).digest();
}

export function createRegistration(db, keyring, helpers) {
    const { now, tx, digest, randomToken, current, keys, allowed, registered, reservePassword, failure, provision, start, mailTarget } = helpers;
    const mode = mailTarget === 'provider' ? 'production' : 'synthetic';
    const find = email => db.prepare(`SELECT token_digest,binding_digest FROM identity_capabilities
         WHERE purpose='registration_email' AND email=? AND expires_at>? AND used_at IS NULL AND revoked_at IS NULL AND attempts<5`).get(email, now());

    function checkCode(row, email, code) {
        if (!row || typeof code !== 'string' || !/^[0-9]{6}$/u.test(code)) return false;
        const bound = /^([A-Za-z0-9_-]{1,40}):([a-f0-9]{64})$/u.exec(row.binding_digest ?? '');
        const key = keys.get(bound?.[1]);
        return Boolean(key && timingSafeEqual(Buffer.from(bound[2], 'hex'), codeMac(key, email, row.token_digest, code)));
    }

    return {
        queueWelcome(userId, email) {
            if (!db.prepare("SELECT 1 FROM identity_capabilities WHERE purpose='registration_email' AND subject_id=? AND used_at IS NOT NULL").get(userId)) return;
            // A pending account can finish MFA while outbound email is unavailable.
            // Never send a fixture address through the provider or vice versa.
            try { email = normalizeMailbox(email, { mode }); }
            catch (error) { if (error.status === 400) return; throw error; }
            const locale = db.prepare('SELECT locale FROM identity_account_preferences WHERE user_id=?').get(userId).locale;
            const time = now();
            const tokenDigest = digest(randomToken());
            db.prepare(`INSERT INTO identity_capabilities(token_digest,purpose,subject_id,email,expires_at)
                 VALUES(?,'welcome',?,?,?)`).run(tokenDigest, userId, email, time + 86_400_000);
            enqueueMail(db, keyring, {
                to: email, locale, template: 'welcome', payload: {},
                capabilityKind: 'welcome', capabilityDigest: tokenDigest, now: time, deliveryTarget: mailTarget,
            });
        },
        requestRegistrationCode({ email, locale = 'zh', ip, policy }) {
            assertRegistrationIntake(policy, mailTarget);
            email = normalizeMailbox(email, { mode });
            validateLocale(locale);
            return tx(() => {
                if (!allowed()) throw invalid();
                const time = now();
                consumeMailRequestBudget(db, { purpose, email, ip, now: time,
                    ...(mode === 'production' ? { siteLimit: productionMailRequestsPerHour } : {}) });
                if (registered(email)) return { accepted: true };
                const replaced = db.prepare(`UPDATE identity_capabilities SET revoked_at=?,binding_digest=NULL
                     WHERE purpose='registration_email' AND email=? AND used_at IS NULL AND revoked_at IS NULL RETURNING token_digest`).all(time, email);
                for (const old of replaced) cancelCapabilityMail(db, old.token_digest);

                const tokenDigest = digest(randomToken());
                const code = String(randomInt(1_000_000)).padStart(6, '0');
                const binding = `${current}:${codeMac(keys.get(current), email, tokenDigest, code).toString('hex')}`;
                const expiresAt = time + lifetime;
                db.prepare(`INSERT INTO identity_capabilities(token_digest,purpose,email,expires_at,binding_digest)
                     VALUES(?,?,?,?,?)`).run(tokenDigest, purpose, email, expiresAt, binding);
                enqueueMail(db, keyring, {
                    to: email, locale, template: 'registration_code', payload: { code, expiresAt },
                    capabilityKind: purpose, capabilityDigest: tokenDigest, now: time, deliveryTarget: mailTarget,
                });
                return { accepted: true };
            });
        },
        async completeRegistration({ email, code, password, locale = 'zh', ip, policy, signal, startSession = false }) {
            assertRegistrationIntake(policy, mailTarget);
            email = normalizeMailbox(email, { mode });
            validateLocale(locale);
            const subject = `signup:${email}`;
            const reservation = reservePassword(subject, ip);
            try {
                const matched = tx(() => {
                    if (!allowed()) throw invalid();
                    const row = find(email);
                    if (checkCode(row, email, code)) return row.token_digest;
                    if (row) db.prepare('UPDATE identity_capabilities SET attempts=attempts+1 WHERE token_digest=?').run(row.token_digest);
                    return null;
                });
                if (!matched) {
                    failure(subject, ip);
                    throw invalid();
                }
                const passwordRecord = await makePasswordRecord(password, { signal });
                if (signal?.aborted) throw Object.assign(new Error('identity_cancelled'), { code: 'identity_cancelled', status: 400 });
                return tx(() => {
                    const row = find(email);
                    if (row?.token_digest !== matched || !checkCode(row, email, code) || !allowed() || registered(email)) throw invalid();
                    const created = provision(email, passwordRecord, locale, 'email_verified_account_created', startSession === true);
                    db.prepare('UPDATE identity_capabilities SET used_at=?,subject_id=?,binding_digest=NULL WHERE token_digest=?').run(now(), created.userId, matched);
                    cancelCapabilityMail(db, matched);
                    return startSession === true ? start(created.userId, email) : created;
                });
            } finally {
                db.prepare('DELETE FROM identity_password_attempts WHERE id=?').run(reservation);
            }
        },
    };
}
