import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { cancelCapabilityMail, consumeMailRequestBudget, enqueueAccountNotice, enqueueMail, normalizeMailbox } from '../admission/mail.mjs';
import { revokeAccountSyncDevices } from '../sync/device-lifecycle.mjs';
import { makePasswordRecord, passwordValid, verifyPassword } from './password.mjs';

const day = 86_400_000;
const emailChangeLifetime = 10 * 60_000;
const fail = (code = 'identity_invalid', status = 401) => { throw Object.assign(new Error(code), { code, status }); };
const visibleEvents = ['login_succeeded', 'login_new_source', 'password_changed', 'password_recovered',
    'email_change_requested', 'email_changed', 'account_closed', 'account_reopened', 'reauthenticated',
    'session_revoked', 'logout_all', 'mfa_enrolled', 'mfa_reenrolled', 'recovery_started'];

export function createAccountSecurity(db, keyring, h) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='identity_account_closures'").get()) return { recordSignIn() {} };
    const { now, tx, event, revoke, digest, randomToken, canonicalLogin, step, decrypt, reservePassword,
        throttle, failure, accountAllowed, assertContext, emailRegistered, currentKey, keys, mailTarget, emailAuth } = h;
    const addressMode = mailTarget === 'provider' ? 'production' : 'synthetic';
    const readAccount = id => db.prepare(`SELECT a.*,c.email,co.reopened_at,co.closed_at,x.revision AS access_revision
        FROM accounts a LEFT JOIN identity_account_contacts c ON a.id=c.user_id
        JOIN identity_account_access x ON x.user_id=a.id
        LEFT JOIN identity_account_closures co ON co.user_id=a.id WHERE a.id=?`).get(id);
    const isClosed = account => account.closed_at !== null && account.reopened_at === null;
    const locale = id => db.prepare('SELECT locale FROM identity_account_preferences WHERE user_id=?').get(id)?.locale ?? 'zh';

    function notify(account, template, payload, email = account.email) {
        if (deliverable(email)) enqueueAccountNotice(db, keyring, { userId: account.id, email, locale: locale(account.id), template, payload, now: now(), deliveryTarget: mailTarget });
    }

    function deliverable(email) {
        try { return normalizeMailbox(email, { mode: addressMode }) === email; }
        catch { return false; }
    }

    // Reauthentication is rate-limited with the same bounded password executor
    // as sign-in. An async proof can commit only against the same live credentials.
    async function prove(initial, input, permitted, action, prepare, purpose, scope) {
        const { currentPassword, totp, ip, signal, assertWritesAllowed } = input;
        const reservation = reservePassword(initial?.login ?? null, ip);
        try {
            const validPassword = await verifyPassword(currentPassword, initial?.password_record, { signal });
            if (signal?.aborted) fail('identity_cancelled', 400);
            const byEmail = initial && emailAuth.usesEmail(initial.id);
            const accepted = !byEmail && validPassword && initial && step(decrypt(initial.mfa_cipher, initial.id), totp);
            if (!validPassword || !initial || (byEmail
                ? totp !== undefined || typeof input.emailCode !== 'string'
                : input.emailCode !== undefined || !Number.isInteger(accepted) || accepted <= initial.last_totp_step)) {
                failure(initial?.login ?? null, ip, initial?.id ?? null);
                fail();
            }
            const prepared = prepare ? await prepare() : undefined;
            if (signal?.aborted) fail('identity_cancelled', 400);
            const result = tx(() => {
                assertWritesAllowed?.();
                const current = readAccount(initial.id);
                if (!current || current.login !== initial.login || current.password_record !== initial.password_record
                    || current.mfa_cipher !== initial.mfa_cipher || current.access_revision !== initial.access_revision
                    || current.status !== 'active' || !permitted(current)) fail();
                if (byEmail) {
                    if (!emailAuth.consume(current.id, { action: purpose, scope, code: input.emailCode })) return null;
                } else {
                    const currentStep = step(decrypt(current.mfa_cipher, current.id), totp);
                    if (currentStep === null || currentStep <= current.last_totp_step) fail();
                    db.prepare('UPDATE accounts SET last_totp_step=? WHERE id=?').run(currentStep, current.id);
                }
                return action(current, prepared);
            });
            if (!result) {
                failure(initial.login, ip, initial.id);
                fail();
            }
            return result;
        } finally {
            db.prepare('DELETE FROM identity_password_attempts WHERE id=?').run(reservation);
        }
    }

    function proveSession(context, input, purpose, action, prepare) {
        assertContext(context);
        return prove(readAccount(context.userId), input, () => Boolean(assertContext(context)), action, prepare, purpose, context.sessionId);
    }

    function cancelLiveProofs(userId, onlyEmailChange = false) {
        const kinds = onlyEmailChange ? "purpose='email_change'" : "purpose IN ('email_change','pending_resume','password_recovery','password_reset','login_code','security_code')";
        const revoked = db.prepare(`UPDATE identity_capabilities SET revoked_at=?,binding_digest=NULL
            WHERE subject_id=? AND used_at IS NULL AND revoked_at IS NULL AND ${kinds} RETURNING token_digest`).all(now(), userId);
        for (const row of revoked) cancelCapabilityMail(db, row.token_digest);
    }

    function revokeOnlineAuthority(accountId) {
        revoke(accountId);
        cancelLiveProofs(accountId);
        db.prepare('UPDATE identity_challenges SET used_at=? WHERE user_id=? AND used_at IS NULL').run(now(), accountId);
        db.prepare('UPDATE identity_enrollments SET used_at=COALESCE(used_at,?),mfa_cipher=NULL,recovery_digests=NULL WHERE user_id=?').run(now(), accountId);
    }

    function emailProof(key, account, sessionId, target, tokenDigest, code) {
        return createHmac('sha256', key).update(JSON.stringify(['eremite.email-change.v1', account.id, account.login,
            account.email, account.password_record, account.mfa_cipher, account.access_revision, sessionId, target, tokenDigest, code])).digest();
    }

    function matchEmailProof(row, account, sessionId, code) {
        const bound = /^([A-Za-z0-9_-]{1,40}):([a-f0-9]{64})$/u.exec(row.binding_digest ?? '');
        const key = keys.get(bound?.[1]);
        return Boolean(key && timingSafeEqual(Buffer.from(bound[2], 'hex'), emailProof(key, account, sessionId, row.email, row.token_digest, code)));
    }

    function canDeliver(policy) {
        return mailTarget === 'provider' || policy?.mode === 'synthetic' && policy.policyVersion === 'synthetic-v1'
            && (policy.registrationEnabled === true || policy.applicationsEnabled === true);
    }
    function requireDelivery(policy) {
        if (!canDeliver(policy)) fail('access_intake_closed', 403);
    }

    return {
        accountSecurity(context, policy) {
            assertContext(context);
            const account = readAccount(context.userId);
            const contact = account.email;
            const canChangeEmail = deliverable(contact) && canDeliver(policy);
            const canClose = !db.prepare('SELECT 1 FROM identity_platform_roles WHERE user_id=?').get(context.userId);
            const events = db.prepare(`SELECT event,occurred_at AS occurredAt FROM identity_security_events
                WHERE user_id=? AND event IN (${visibleEvents.map(() => '?').join(',')})
                ORDER BY occurred_at DESC,id DESC LIMIT 25`).all(context.userId, ...visibleEvents);
            return { contact, canChangeEmail, canClose, events, ...(emailAuth.usesEmail(context.userId) && { signInMethod: 'email' }) };
        },

        requestSecurityCode(context, { action, ip, policy }) {
            requireDelivery(policy);
            if (!['reauthenticate', 'password', 'email', 'close', 'enable_mfa'].includes(action)) fail('invalid_request', 400);
            return tx(() => {
                assertContext(context);
                return emailAuth.send(context.userId, { action, scope: context.sessionId, ip });
            });
        },

        requestReopenCode({ login, ip, policy }) {
            requireDelivery(policy);
            const email = normalizeMailbox(login, { mode: addressMode });
            return tx(() => {
                consumeMailRequestBudget(db, { purpose: 'security_code', email, ip, now: now() });
                const row = db.prepare('SELECT id FROM accounts WHERE login=?').get(email);
                if (row && emailAuth.usesEmail(row.id) && isClosed(readAccount(row.id)) && accountAllowed(row.id, { allowClosed: true })) {
                    emailAuth.send(row.id, { action: 'reopen', scope: digest(ip), ip, budgetReserved: true });
                }
                return { accepted: true };
            });
        },

        async setupAuthenticator(context, input) {
            return proveSession(context, input, 'enable_mfa', account => {
                if (!emailAuth.usesEmail(account.id)) fail();
                const setup = h.material(account.id, account.login);
                const enrollmentToken = randomToken();
                const bound = digest(JSON.stringify(['enable_mfa', account.id, context.sessionId, enrollmentToken]));
                db.prepare('UPDATE identity_enrollments SET used_at=?,mfa_cipher=NULL,recovery_digests=NULL WHERE user_id=? AND used_at IS NULL').run(now(), account.id);
                db.prepare(`INSERT INTO identity_enrollments(token_digest,user_id,kind,expires_at,mfa_cipher,recovery_digests,displayed)
                    VALUES(?,?,'invited',?,?,?,1)`).run(bound, account.id, now() + 300_000, setup.cipher, JSON.stringify(setup.digests));
                return { secret: setup.secret, uri: setup.uri, recoveryCodes: setup.recoveryCodes, enrollmentToken };
            });
        },

        enableAuthenticator(context, { enrollmentToken, totp, recoveryAcknowledged, ip }) {
            assertContext(context);
            h.ack(recoveryAcknowledged);
            if (!h.tokenValid(enrollmentToken)) fail();
            const id = context.userId;
            const bound = digest(JSON.stringify(['enable_mfa', id, context.sessionId, enrollmentToken]));
            const subject = 'enable-mfa:' + id;
            throttle(subject, ip);
            const confirmed = tx(() => {
                assertContext(context);
                if (!emailAuth.usesEmail(id)) fail();
                const enrollment = db.prepare(`SELECT * FROM identity_enrollments WHERE token_digest=? AND user_id=? AND kind='invited'
                    AND displayed=1 AND used_at IS NULL AND attempts<5 AND expires_at>?`).get(bound, id, now());
                if (!enrollment) return false;
                const accepted = step(decrypt(enrollment.mfa_cipher, id), totp);
                if (accepted === null) {
                    db.prepare('UPDATE identity_enrollments SET attempts=attempts+1 WHERE token_digest=?').run(bound);
                    return false;
                }
                db.prepare('DELETE FROM identity_email_signin WHERE user_id=?').run(id);
                db.prepare('UPDATE accounts SET mfa_cipher=?,last_totp_step=? WHERE id=?').run(enrollment.mfa_cipher, accepted, id);
                for (const code of JSON.parse(enrollment.recovery_digests))
                    db.prepare('INSERT INTO identity_recovery_codes(user_id,code_digest) VALUES(?,?)').run(id, code);
                revokeOnlineAuthority(id);
                event('mfa_enrolled', id);
                return true;
            });
            if (!confirmed) {
                failure(subject, ip, id);
                fail();
            }
            return { enrolled: true, requiresLogin: true };
        },

        async reauthenticateAccount(context, input) {
            return proveSession(context, input, 'reauthenticate', account => {
                db.prepare('UPDATE identity_sessions SET verified_at=? WHERE id=? AND user_id=?').run(now(), context.sessionId, account.id);
                event('reauthenticated', account.id);
                return { verified: true };
            });
        },

        async changeAccountPassword(context, input) {
            if (!passwordValid(input.newPassword) || input.currentPassword === input.newPassword) fail('identity_password_invalid', 400);
            return proveSession(context, input, 'password', (account, record) => {
                db.prepare('UPDATE accounts SET password_record=? WHERE id=?').run(record, account.id);
                revokeOnlineAuthority(account.id);
                event('password_changed', account.id);
                notify(account, 'security_notice', { event: 'password_changed', occurredAt: now() });
                return { changed: true, requiresLogin: true };
            }, () => makePasswordRecord(input.newPassword, { signal: input.signal }));
        },

        async requestEmailChange(context, input) {
            requireDelivery(input.policy);
            const target = normalizeMailbox(input.email, { mode: addressMode });
            return proveSession(context, input, 'email', account => {
                if (!deliverable(account.email)) fail('identity_contact_required', 403);
                consumeMailRequestBudget(db, { purpose: 'email_change', email: target, ip: input.ip, now: now() });
                cancelLiveProofs(account.id, true);
                if (emailRegistered(target)) return { accepted: true };
                const code = String(randomInt(1_000_000)).padStart(6, '0');
                const tokenDigest = digest(randomToken());
                const binding = `${currentKey}:${emailProof(keys.get(currentKey), account, context.sessionId, target, tokenDigest, code).toString('hex')}`;
                const expiresAt = now() + emailChangeLifetime;
                db.prepare(`INSERT INTO identity_capabilities(token_digest,purpose,subject_id,email,expires_at,binding_digest)
                    VALUES(?,'email_change',?,?,?,?)`).run(tokenDigest, account.id, target, expiresAt, binding);
                enqueueMail(db, keyring, { to: target, locale: locale(account.id), template: 'email_change', payload: { code, expiresAt },
                    capabilityKind: 'email_change', capabilityDigest: tokenDigest, now: now(), deliveryTarget: mailTarget });
                notify(account, 'email_change_notice', { event: 'email_change_requested' });
                event('email_change_requested', account.id);
                return { accepted: true };
            });
        },

        confirmEmailChange(context, { email, code, ip, policy, assertWritesAllowed }) {
            requireDelivery(policy);
            assertContext(context);
            const target = normalizeMailbox(email, { mode: addressMode });
            const subject = 'email-change:' + context.userId;
            throttle(subject, ip);
            if (typeof code !== 'string' || !/^[0-9]{6}$/u.test(code)) fail('invalid_request', 400);
            const confirmed = tx(() => {
                assertWritesAllowed?.();
                assertContext(context);
                const account = readAccount(context.userId);
                const proof = db.prepare(`SELECT * FROM identity_capabilities WHERE purpose='email_change' AND subject_id=? AND email=?
                    AND revoked_at IS NULL AND used_at IS NULL AND expires_at>? AND attempts<5`).get(context.userId, target, now());
                if (!proof || !matchEmailProof(proof, account, context.sessionId, code) || emailRegistered(proof.email)) {
                    if (proof) {
                        db.prepare('UPDATE identity_capabilities SET attempts=attempts+1 WHERE token_digest=?').run(proof.token_digest);
                        if (proof.attempts === 4) cancelCapabilityMail(db, proof.token_digest);
                    }
                    return false;
                }
                db.prepare('UPDATE identity_capabilities SET used_at=?,binding_digest=NULL WHERE token_digest=?').run(now(), proof.token_digest);
                cancelCapabilityMail(db, proof.token_digest);
                db.prepare('UPDATE accounts SET login=? WHERE id=?').run(proof.email, account.id);
                db.prepare('UPDATE identity_account_contacts SET email=?,verified_at=? WHERE user_id=?').run(proof.email, now(), account.id);
                revokeOnlineAuthority(account.id);
                notify(account, 'email_change_notice', { event: 'email_changed' });
                event('email_changed', account.id);
                return true;
            });
            if (!confirmed) {
                failure(subject, ip, context.userId);
                fail('capability_invalid');
            }
            return { changed: true, requiresLogin: true };
        },

        async closeAccount(context, input) {
            if (input.confirmClosure !== true) fail('invalid_request', 400);
            return proveSession(context, input, 'close', account => {
                if (db.prepare('SELECT 1 FROM identity_platform_roles WHERE user_id=?').get(account.id)) fail('account_closure_admin', 409);
                db.prepare(`INSERT INTO identity_account_closures(user_id,closed_at) VALUES(?,?)
                    ON CONFLICT(user_id) DO UPDATE SET closed_at=excluded.closed_at,reopened_at=NULL`).run(account.id, now());
                revokeOnlineAuthority(account.id);
                revokeAccountSyncDevices(db, { userId: account.id, workspaceId: context.workspaceId, revokedAt: now() });
                notify(account, 'account_closure', { event: 'account_closed' });
                event('account_closed', account.id);
                return { closed: true, requiresLogin: true };
            });
        },

        async reopenAccount(input) {
            const login = canonicalLogin(input.login);
            const row = login && db.prepare('SELECT id FROM accounts WHERE login=?').get(login);
            const initial = row && readAccount(row.id);
            return prove(initial, input, account => isClosed(account) && accountAllowed(account.id, { allowClosed: true }), account => {
                db.prepare('UPDATE identity_account_closures SET reopened_at=? WHERE user_id=? AND reopened_at IS NULL').run(now(), account.id);
                notify(account, 'account_closure', { event: 'account_reopened' });
                event('account_reopened', account.id);
                return { reopened: true, requiresLogin: true };
            }, null, 'reopen', digest(input.ip));
        },

        recordSignIn(userId, ip) {
            const time = now();
            const source = createHmac('sha256', keys.get(currentKey)).update(JSON.stringify(['eremite.signin-source.v1', userId, ip])).digest('hex');
            const seen = db.prepare('SELECT 1 FROM identity_login_sources WHERE user_id=? AND source_digest=? AND last_seen_at>?').get(userId, source, time - 30 * day);
            db.prepare('DELETE FROM identity_login_sources WHERE last_seen_at<=?').run(time - 30 * day);
            db.prepare(`INSERT INTO identity_login_sources(user_id,source_digest,last_seen_at) VALUES(?,?,?)
                ON CONFLICT(user_id,source_digest) DO UPDATE SET last_seen_at=excluded.last_seen_at`).run(userId, source, time);
            db.prepare(`DELETE FROM identity_login_sources WHERE user_id=? AND source_digest NOT IN (
                SELECT source_digest FROM identity_login_sources WHERE user_id=? ORDER BY last_seen_at DESC,source_digest LIMIT 20
            )`).run(userId, userId);
            if (seen) return;
            const recentNotice = db.prepare("SELECT 1 FROM identity_security_events WHERE user_id=? AND event='login_new_source' AND occurred_at>?").get(userId, time - 60 * 60_000);
            if (recentNotice) return;
            event('login_new_source', userId);
            notify(readAccount(userId), 'login_security', { occurredAt: time });
        },
    };
}
