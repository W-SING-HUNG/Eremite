import {createInvitationAuthority} from '../admission/authority.mjs';
import {createAccountLifecycle} from './lifecycle.mjs';
import { createAccountSecurity } from './account-security.mjs';
import { createEmailAuthentication } from './email-authentication.mjs';
import { createRegistration } from './registration.mjs';
import {bindRestorationKeyring,assertRestoredAccessReady} from './restoration.mjs';
import {settleReadLeases} from './read-leases.mjs';
import { createHash, createHmac, randomBytes, randomUUID, createCipheriv, createDecipheriv, timingSafeEqual } from 'node:crypto';
import { TOTP, Secret } from 'otpauth';
import { makePasswordRecord, verifyPassword } from './password.mjs';
const contexts = new WeakMap();
const DAY = 86400000, IDLE = DAY, ABSOLUTE = 7 * DAY, WINDOW = 15 * 60000;
const digest = value => createHash('sha256').update(value).digest('hex');
const randomToken = () => randomBytes(32).toString('base64url');
const tokenValid = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(value);
const error = (code = 'identity_invalid', status = 401, retryAfter) => Object.assign(new Error(code), { code, status, retryAfter });
const canonicalLogin = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._@+-]{0,127}$/u.test(value) ? value.toLowerCase() : null;
const equal = (a, b) => { if (typeof a !== 'string' || typeof b !== 'string')
    return false; const aa = Buffer.from(a), bb = Buffer.from(b); return aa.length === bb.length && timingSafeEqual(aa, bb); };
function assertForeignKeys(db) { if(db.prepare('PRAGMA foreign_keys').get().foreign_keys!==1) throw error('identity_foreign_keys_required',503); }
function guardedService(db,service) { return Object.freeze(Object.fromEntries(Object.entries(service).map(([name,call])=>[name,(...args)=>{assertForeignKeys(db);return call.apply(service,args);}]))); }
function hasTable(db,name){return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));}
function accountAllowed(db,userId,{allowClosed=false}={}){
 try{assertRestoredAccessReady(db);}catch{return false;}
 if(!hasTable(db,'identity_account_access'))return true;
 const row=db.prepare('SELECT suspended_at FROM identity_account_access WHERE user_id=?').get(userId);
 if(!row||row.suspended_at!==null)return false;
 return allowClosed||!hasTable(db,'identity_account_closures')||!db.prepare('SELECT 1 FROM identity_account_closures WHERE user_id=? AND reopened_at IS NULL').get(userId);
}
function live(db, ctx, now) { if(!accountAllowed(db,ctx.userId))return null; return db.prepare(`SELECT s.id FROM identity_sessions s JOIN accounts a ON a.id=s.user_id JOIN memberships m ON m.id=s.membership_id WHERE s.id=? AND s.user_id=? AND m.id=? AND m.user_id=s.user_id AND m.workspace_id=? AND m.active=1 AND a.status='active' AND s.revoked_at IS NULL AND s.absolute_expires>? AND s.last_seen>?`).get(ctx.sessionId, ctx.userId, ctx.membershipId, ctx.workspaceId, now, now - IDLE); }
/** Only session resolution in this module can mint a context. Each repository call revalidates it. */
export function assertCloudContext(context, connection) { const scope = context && contexts.get(context); if (!scope || (connection && scope.db !== connection)  )
    throw error('identity_required'); assertForeignKeys(scope.db); if(!live(scope.db,context,scope.now()))throw error('identity_required'); return context; }
function createIdentityService(db, keyring, { now = () => Date.now(), mailTarget = 'synthetic' } = {}) {
    if (db.prepare('PRAGMA foreign_keys').get().foreign_keys !== 1)
        throw error('identity_foreign_keys_required', 503);
    const current = keyring.currentKeyVersion ?? keyring.activeKeyId;
    const keys = new Map([...(keyring.keys instanceof Map ? keyring.keys.entries() : Object.entries(keyring.keys ?? {}))].map(([version, key]) => [version, Buffer.from(key)]));
    if (typeof current !== 'string' || !keys.has(current) || [...keys].some(([version, key]) => !/^[A-Za-z0-9_-]{1,40}$/u.test(version) || key.length !== 32))
        throw error('identity_key_invalid', 503);
    bindRestorationKeyring(db,keyring);
    function tx(fn) { assertForeignKeys(db); if (db.isTransaction)
        throw error('identity_nested_transaction', 503); db.exec('BEGIN IMMEDIATE'); try {
        const value = fn();
        if (value && typeof value.then === 'function')
            throw error('identity_async_transaction', 503);
        db.exec('COMMIT');
        settleReadLeases(db,lease=>Boolean(db.prepare("SELECT 1 FROM identity_sessions s JOIN accounts a ON a.id=s.user_id WHERE s.id=? AND s.user_id=? AND s.revoked_at IS NULL AND a.status='active'").get(lease.sessionId,lease.userId))&&accountAllowed(db,lease.userId));
        return value;
    }
    catch (cause) {
        if (db.isTransaction)
            db.exec('ROLLBACK');
        throw cause;
    } }
    function event(name, userId = null) { db.prepare('INSERT INTO identity_security_events(event,user_id,occurred_at) VALUES(?,?,?)').run(name, userId, now()); }
    function encrypt(secret, userId) { const nonce = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', keys.get(current), nonce); cipher.setAAD(Buffer.from(`eremite-cloud-totp-v1:${userId}`)); const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]); return JSON.stringify({ version: 1, key: current, nonce: nonce.toString('base64url'), tag: cipher.getAuthTag().toString('base64url'), data: data.toString('base64url') }); }
    function decrypt(record, userId) { try {
        const value = JSON.parse(record);
        if (value.version !== 1 || !keys.has(value.key))
            throw error();
        const nonce = Buffer.from(value.nonce, 'base64url'), tag = Buffer.from(value.tag, 'base64url'), data = Buffer.from(value.data, 'base64url');
        if (nonce.length !== 12 || tag.length !== 16 || data.length < 16 || data.length > 128)
            throw error();
        const cipher = createDecipheriv('aes-256-gcm', keys.get(value.key), nonce);
        cipher.setAAD(Buffer.from(`eremite-cloud-totp-v1:${userId}`));
        cipher.setAuthTag(tag);
        return Buffer.concat([cipher.update(data), cipher.final()]).toString('utf8');
    }
    catch {
        throw error('identity_mfa_unavailable', 503);
    } }
    function otp(secret, login) { return new TOTP({ issuer: 'Eremite', label: login, algorithm: 'SHA1', digits: 6, period: 30, secret: Secret.fromBase32(secret) }); }
    function step(secret, token) { if (typeof token !== 'string' || !/^\d{6}$/u.test(token))
        return null; const timestamp = now(); const delta = otp(secret, 'owner').validate({ token, timestamp, window: 1 }); return delta === null ? null : Math.floor(timestamp / 30000) + delta; }
    function material(userId, login) { const secret = new Secret({ size: 20 }).base32; const codes = Array.from({ length: 10 }, () => randomBytes(16).toString('base64url')); return { secret, uri: otp(secret, login).toString(), recoveryCodes: codes, cipher: encrypt(secret, userId), digests: codes.map(code => digest(`${userId}:${code}`)) }; }
    function buckets(login, ip) { if (typeof ip !== 'string' || ip.length === 0 || ip.length > 128)
        throw error('identity_source_invalid', 400); return [['account', digest(login ?? '<invalid>'), 5], ['ip', digest(ip), 30]]; }
    function throttle(login, ip) { const time = now(); db.prepare('DELETE FROM identity_failures WHERE occurred_at<=?').run(time - WINDOW); for (const [kind, subject, limit] of buckets(login, ip)) {
        const row = db.prepare('SELECT COUNT(*) AS count,MIN(occurred_at) AS first FROM identity_failures WHERE kind=? AND subject_digest=? AND occurred_at>?').get(kind, subject, time - WINDOW);
        if (row.count >= limit)
            throw error('identity_limited', 429, Math.max(1, Math.ceil((row.first + WINDOW - time) / 1000)));
    } }
    function reservePassword(login, ip) { return tx(() => { throttle(login, ip); const time = now(); db.prepare('DELETE FROM identity_password_attempts WHERE expires_at<=?').run(time); for (const [kind, subject, limit] of buckets(login, ip)) {
        const column = kind === 'account' ? 'account_digest' : 'ip_digest';
        const pending = db.prepare(`SELECT COUNT(*) AS count FROM identity_password_attempts WHERE ${column}=? AND expires_at>?`).get(subject, time).count;
        const failures = db.prepare('SELECT COUNT(*) AS count FROM identity_failures WHERE kind=? AND subject_digest=? AND occurred_at>?').get(kind, subject, time - WINDOW).count;
        if (pending + failures >= limit)
            throw error('identity_limited', 429, Math.ceil(WINDOW / 1000));
    } const id = randomUUID(); db.prepare('INSERT INTO identity_password_attempts(id,account_digest,ip_digest,expires_at) VALUES(?,?,?,?)').run(id, digest(login ?? '<invalid>'), digest(ip), time + WINDOW); return id; }); }
    function failure(login, ip, userId = null) { tx(() => { for (const [kind, subject] of buckets(login, ip))
        db.prepare('INSERT INTO identity_failures(kind,subject_digest,occurred_at) VALUES(?,?,?)').run(kind, subject, now()); event('authentication_failed', userId); }); }
    function revoke(userId) { db.prepare('UPDATE identity_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL').run(now(), userId); }
    function findEnrollment(token, kind) { if (!tokenValid(token))
        throw error(); const value = db.prepare('SELECT e.*,a.login,a.status FROM identity_enrollments e JOIN accounts a ON a.id=e.user_id WHERE e.token_digest=? AND e.used_at IS NULL AND e.expires_at>?').get(digest(token), now()); if (!value || (kind && value.kind !== kind))
        throw error(); if(!accountAllowed(db,value.user_id))throw error(); return value; }
    function ack(value) { if (value !== true)
        throw error('identity_recovery_ack_required', 400); }
    function csrfFor(row) { const key = keys.get(row.key_version); if (!key)
        throw error('identity_key_unavailable', 503); return createHmac('sha256', key).update(`csrf:${row.id}:${row.csrf_salt}`).digest('base64url'); }
    function recent(context) { assertCloudContext(context, db); const session = db.prepare('SELECT verified_at FROM identity_sessions WHERE id=?').get(context.sessionId); if (session.verified_at <= now() - 600000)
        throw error('identity_reauthentication_required', 403); }
    function mintSession(userId) { if(!accountAllowed(db,userId))throw error(); const memberships = db.prepare('SELECT id FROM memberships WHERE user_id=? AND active=1').all(userId); if (memberships.length !== 1)
        throw error('identity_membership_invalid'); const sessionToken = randomToken(), time = now(); const row = { id: randomUUID(), csrf_salt: randomToken(), key_version: current }; db.prepare('INSERT INTO identity_sessions(id,user_id,membership_id,token_digest,csrf_salt,key_version,created_at,last_seen,absolute_expires,verified_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(row.id, userId, memberships[0].id, digest(sessionToken), row.csrf_salt, row.key_version, time, time, time + ABSOLUTE, time); return { sessionToken, csrfToken: csrfFor(row), expiresAt: time + ABSOLUTE }; }
    const invitationAuthority=createInvitationAuthority(db,{now});
    function accountAllowedForRegistration(){try{assertRestoredAccessReady(db);return true;}catch{return false;}}
    function isEmailRegistered(email) {
        const login = canonicalLogin(email);
        return Boolean(login && (db.prepare('SELECT 1 FROM accounts WHERE login=?').get(login)
            || (hasTable(db, 'identity_account_contacts') && db.prepare('SELECT 1 FROM identity_account_contacts WHERE email=?').get(login))));
    }
    function provisionAccount(login, passwordRecord, locale, eventName, emailSignIn = false) {
        const userId = randomUUID(), workspaceId = randomUUID(), enrollmentToken = randomToken(), time = now();
        const setup = emailSignIn ? null : material(userId, login);
        db.prepare('INSERT INTO identity_private_spaces(user_id,workspace_id) VALUES(?,?)').run(userId, workspaceId);
        db.prepare("INSERT INTO accounts(id,login,password_record,status,mfa_cipher,created_at) VALUES(?,?,?,?,?,?)").run(userId, login, passwordRecord, emailSignIn ? 'active' : 'pending', setup?.cipher ?? '', time);
        db.prepare('INSERT INTO workspaces(id,name,created_at) VALUES(?,?,?)').run(workspaceId, 'Personal', time);
        db.prepare("INSERT INTO memberships(id,user_id,workspace_id,active,role) VALUES(?,?,?,1,'owner')").run(randomUUID(), userId, workspaceId);
        db.prepare('INSERT INTO identity_account_access(user_id) VALUES(?)').run(userId);
        db.prepare('INSERT INTO identity_account_contacts(user_id,email,verified_at) VALUES(?,?,?)').run(userId, login, time);
        if (hasTable(db, 'identity_account_preferences')) db.prepare('INSERT INTO identity_account_preferences(user_id,locale) VALUES(?,?)').run(userId, locale);
        if (emailSignIn) {
            db.prepare('INSERT INTO identity_email_signin(user_id) VALUES(?)').run(userId);
            db.prepare('INSERT INTO identity_onboarding(user_id,skipped) VALUES(?,1)').run(userId);
            event(eventName, userId);
            return { userId };
        }
        db.prepare("INSERT INTO identity_enrollments(token_digest,user_id,kind,expires_at) VALUES(?,?,'invited',?)").run(digest(enrollmentToken), userId, time + 600000);
        event(eventName, userId);
        return { userId, workspaceId, enrollmentToken };
    }
    const emailAuth = createEmailAuthentication(db, keyring, { now, current, keys, digest, randomToken, mailTarget });
    const { queueWelcome, ...registration } = createRegistration(db, keyring, {
        now, tx, digest, randomToken, current, keys, reservePassword, failure, mailTarget,
        allowed: accountAllowedForRegistration, registered: isEmailRegistered, provision: provisionAccount,
        start(userId, email) {
            queueWelcome(userId, email);
            event('login_succeeded', userId);
            return mintSession(userId);
        },
    });
    const { recordSignIn, ...accountSecurity } = createAccountSecurity(db, keyring, {
        now, tx, event, revoke, digest, randomToken, canonicalLogin, step, decrypt, reservePassword, throttle, failure,
        accountAllowed: (id, options) => accountAllowed(db, id, options), assertContext: ctx => assertCloudContext(ctx, db),
        emailRegistered: isEmailRegistered, currentKey: current, keys, mailTarget, emailAuth, material, ack, tokenValid,
    });
    return Object.freeze({
        ...createAccountLifecycle(db,keyring,{emailAuth,now,tx,digest,randomToken,tokenValid,event,revoke,step,decrypt,reservePassword,failure,recent,throttle,mailTarget,accountAllowed:id=>accountAllowed(db,id),assertContext:ctx=>assertCloudContext(ctx,db)}),
        ...accountSecurity,
        ...registration,
        isEmailRegistered,
        async deviceAccess(context, { currentPassword, ip, signal } = {}) {
            // A pre-upgrade session may have no automatic browser handoff.
            // Verify its password before initializing a new local replica.
            if (currentPassword !== undefined) {
                assertCloudContext(context, db);
                const account = db.prepare('SELECT login,password_record FROM accounts WHERE id=?').get(context.userId);
                const reservation = reservePassword(account.login, ip);
                try {
                    if (!await verifyPassword(currentPassword, account.password_record, { signal })) {
                        failure(account.login, ip, context.userId);
                        throw error();
                    }
                } finally {
                    db.prepare('DELETE FROM identity_password_attempts WHERE id=?').run(reservation);
                }
            }
            assertCloudContext(context, db);
            const row = db.prepare('SELECT key_version,csrf_salt FROM identity_sessions WHERE id=?').get(context.sessionId);
            const key = keys.get(row.key_version);
            if (!key) throw error('identity_key_unavailable', 503);
            const { userId: accountId, workspaceId, sessionId } = context;
            const wrappingKey = createHmac('sha256', key).update(JSON.stringify([
                'eremite.device-handoff.v1', accountId, workspaceId, sessionId, row.csrf_salt,
            ])).digest('base64');
            return { accountId, workspaceId, wrappingKey };
        },
        async registerInvitedAccount({ invitationToken, password, locale='zh', ip, signal }) {
            if(!hasTable(db,'identity_private_spaces')||!hasTable(db,'access_invitation_capabilities'))throw error('capability_disabled',403);
            const subject='invite:'+digest(typeof invitationToken==='string'?invitationToken:'invalid');
            const reservation=reservePassword(subject,ip);
            const find=()=>tokenValid(invitationToken)?invitationAuthority.inspect(digest(invitationToken)):null;
            try{
                const invitation=find();if(!invitation||!['zh','en'].includes(locale))throw error('capability_invalid');
                const login=canonicalLogin(invitation.email);if(!login||!accountAllowedForRegistration())throw error('capability_invalid');
                const passwordRecord=await makePasswordRecord(password,{signal});if(signal?.aborted)throw error('identity_cancelled');
                return tx(()=>{
                    const currentInvite=find();if(!currentInvite||currentInvite.email!==invitation.email||!accountAllowedForRegistration())throw error('capability_invalid');
                    if(isEmailRegistered(login))throw error('capability_invalid');
                    const created = provisionAccount(login, passwordRecord, locale, 'invited_account_created');
                    invitationAuthority.consume(digest(invitationToken));
                    return created;
                });
            }catch(cause){if(cause.code!=='identity_busy'&&cause.code!=='identity_cancelled')failure(subject,ip);throw cause;}
            finally{db.prepare('DELETE FROM identity_password_attempts WHERE id=?').run(reservation);}
        },
        async provisionOwner({ login, password, workspaceName = 'Personal', signal }) { const normalized = canonicalLogin(login); if (!normalized || typeof workspaceName !== 'string' || workspaceName.trim().length < 1 || workspaceName.length > 120)
            throw error('identity_owner_invalid', 400); if (db.prepare('SELECT COUNT(*) AS count FROM accounts').get().count !== 0)
            throw error('identity_owner_exists', 409); const passwordRecord = await makePasswordRecord(password, { signal }); if (signal?.aborted)
            throw error('identity_cancelled'); const userId = randomUUID(), workspaceId = randomUUID(), activationToken = randomToken(), setup = material(userId, normalized); tx(() => { if (db.prepare('SELECT COUNT(*) AS count FROM accounts').get().count !== 0)
            throw error('identity_owner_exists', 409); if(hasTable(db,'identity_private_spaces'))db.prepare('INSERT INTO identity_private_spaces(user_id,workspace_id) VALUES(?,?)').run(userId,workspaceId); db.prepare("INSERT INTO accounts(id,login,password_record,status,mfa_cipher,created_at) VALUES(?,?,?,'pending',?,?)").run(userId, normalized, passwordRecord, setup.cipher, now()); db.prepare('INSERT INTO workspaces(id,name,created_at) VALUES(?,?,?)').run(workspaceId, workspaceName.trim(), now()); db.prepare("INSERT INTO memberships(id,user_id,workspace_id,active,role) VALUES(?,?,?,1,'owner')").run(randomUUID(), userId, workspaceId); if(hasTable(db,'identity_account_access'))db.prepare('INSERT INTO identity_account_access(user_id) VALUES(?)').run(userId); for (const code of setup.digests)
            db.prepare('INSERT INTO identity_recovery_codes(user_id,code_digest) VALUES(?,?)').run(userId, code); db.prepare("INSERT INTO identity_enrollments(token_digest,user_id,kind,expires_at,mfa_cipher,recovery_digests,displayed) VALUES(?,?,'offline',?,?,?,1)").run(digest(activationToken), userId, now() + DAY, setup.cipher, JSON.stringify(setup.digests)); event('owner_provisioned', userId); }); return { userId, workspaceId, activationToken, secret: setup.secret, uri: setup.uri, recoveryCodes: setup.recoveryCodes }; },
        async resetOwner({ login, password, signal }) { if(hasTable(db,'identity_private_spaces'))throw error('identity_recovery_disabled',403); const normalized = canonicalLogin(login); const rows = db.prepare('SELECT id,login FROM accounts').all(); if (rows.length !== 1 || rows[0].login !== normalized)
            throw error('identity_owner_invalid', 400); const userId = rows[0].id, passwordRecord = await makePasswordRecord(password, { signal }); if (signal?.aborted)
            throw error('identity_cancelled'); const activationToken = randomToken(), setup = material(userId, normalized); tx(() => { db.prepare("UPDATE accounts SET password_record=?,status='pending',mfa_cipher=?,last_totp_step=-1 WHERE id=?").run(passwordRecord, setup.cipher, userId); revoke(userId); db.prepare('DELETE FROM identity_challenges WHERE user_id=?').run(userId); db.prepare('DELETE FROM identity_enrollments WHERE user_id=?').run(userId); db.prepare('DELETE FROM identity_recovery_codes WHERE user_id=?').run(userId); for (const code of setup.digests)
            db.prepare('INSERT INTO identity_recovery_codes(user_id,code_digest) VALUES(?,?)').run(userId, code); db.prepare("INSERT INTO identity_enrollments(token_digest,user_id,kind,expires_at,mfa_cipher,recovery_digests,displayed) VALUES(?,?,'offline',?,?,?,1)").run(digest(activationToken), userId, now() + DAY, setup.cipher, JSON.stringify(setup.digests)); event('owner_offline_reset', userId); }); return { userId, activationToken, secret: setup.secret, uri: setup.uri, recoveryCodes: setup.recoveryCodes }; },
        activateOwner({ activationToken, totp, recoveryAcknowledged }) { ack(recoveryAcknowledged); return tx(() => { const enrollment = findEnrollment(activationToken, 'offline'); if (enrollment.status !== 'pending')
            throw error(); const accepted = step(decrypt(enrollment.mfa_cipher, enrollment.user_id), totp); if (accepted === null)
            throw error(); db.prepare("UPDATE accounts SET status='active',last_totp_step=? WHERE id=? AND status='pending'").run(accepted, enrollment.user_id); db.prepare('UPDATE identity_enrollments SET used_at=? WHERE token_digest=?').run(now(), digest(activationToken)); event('owner_activated', enrollment.user_id); return { activated: true }; }); },
        async beginLogin({ login, password, ip, signal }) { const normalized = canonicalLogin(login); const reservation = reservePassword(normalized, ip); try {
            const account = normalized ? db.prepare('SELECT * FROM accounts WHERE login=?').get(normalized) : null;
            let valid = false;
            try {
                valid = await verifyPassword(password, account?.password_record, { signal });
            }
            catch (cause) {
                if (cause.code === 'identity_busy' || cause.code === 'identity_cancelled')
                    throw cause;
                event('password_verification_unavailable', account?.id ?? null);
                throw error('identity_unavailable', 503);
            }
            if (signal?.aborted)
                throw error('identity_cancelled');
            if (!valid || !account || account.status !== 'active' || !accountAllowed(db,account.id)) {
                failure(normalized, ip, account?.id ?? null);
                throw error();
            }
            throttle(normalized, ip);
            return tx(() => { const currentAccount = db.prepare('SELECT status,password_record FROM accounts WHERE id=?').get(account.id); if (currentAccount?.status !== 'active' || currentAccount.password_record !== account.password_record || !accountAllowed(db,account.id))
                throw error(); const challengeToken = randomToken(), time = now(); db.prepare('DELETE FROM identity_challenges WHERE expires_at<=?').run(time); if (db.prepare('SELECT COUNT(*) AS count FROM identity_challenges WHERE user_id=? AND used_at IS NULL AND expires_at>?').get(account.id, time).count >= 4)
                throw error('identity_limited', 429, 300); db.prepare('INSERT INTO identity_challenges(token_digest,user_id,ip_digest,created_at,expires_at) VALUES(?,?,?,?,?)').run(digest(challengeToken), account.id, digest(ip), time, time + 300000);
                if (emailAuth.usesEmail(account.id)) {
                    emailAuth.send(account.id, { scope: digest(challengeToken), ip, deadline: time + 300000 });
                    return { challengeToken, method: 'email', expiresAt: time + 300000 };
                }
                return { challengeToken, expiresAt: time + 300000 };
            });
        }
        finally {
            db.prepare('DELETE FROM identity_password_attempts WHERE id=?').run(reservation);
        } },
        resendLoginCode({ challengeToken, ip }) {
            if (!tokenValid(challengeToken)) throw error();
            return tx(() => {
                const scope = digest(challengeToken);
                const challenge = db.prepare('SELECT * FROM identity_challenges WHERE token_digest=? AND used_at IS NULL AND expires_at>?').get(scope, now());
                if (!challenge || !accountAllowed(db, challenge.user_id) || !equal(challenge.ip_digest, digest(ip))) throw error();
                return emailAuth.send(challenge.user_id, { scope, ip, deadline: challenge.expires_at });
            });
        },
        completeChallenge({ challengeToken, totp, recoveryCode, emailCode, ip }) { if (!tokenValid(challengeToken))
            throw error(); const challenge = db.prepare('SELECT c.*,a.login FROM identity_challenges c JOIN accounts a ON a.id=c.user_id WHERE c.token_digest=?').get(digest(challengeToken)); throttle(challenge?.login ?? null, ip); const result = tx(() => { const row = db.prepare("SELECT c.*,a.status,a.mfa_cipher,a.last_totp_step FROM identity_challenges c JOIN accounts a ON a.id=c.user_id WHERE c.token_digest=? AND c.used_at IS NULL AND c.expires_at>? AND a.status='active'").get(digest(challengeToken), now()); if (!row || !accountAllowed(db,row.user_id) || !equal(row.ip_digest, digest(ip)))
            return null;
            if (emailAuth.usesEmail(row.user_id)) {
                if (totp !== undefined || recoveryCode !== undefined ||
                    !emailAuth.consume(row.user_id, { scope: digest(challengeToken), code: emailCode })) return null;
            } else {
            if (emailCode !== undefined) return null;
            if (recoveryCode !== undefined) {
            if (totp !== undefined || typeof recoveryCode !== 'string' || !/^[A-Za-z0-9_-]{22}$/u.test(recoveryCode))
                return null;
            const update = db.prepare('UPDATE identity_recovery_codes SET used_at=? WHERE user_id=? AND code_digest=? AND used_at IS NULL').run(now(), row.user_id, digest(`${row.user_id}:${recoveryCode}`));
            if (update.changes !== 1)
                return null;
            db.prepare("UPDATE accounts SET status='recovery' WHERE id=?").run(row.user_id);
            revoke(row.user_id);
            db.prepare('UPDATE identity_challenges SET used_at=? WHERE user_id=? AND used_at IS NULL').run(now(), row.user_id);
            const enrollmentToken = randomToken();
            db.prepare("INSERT INTO identity_enrollments(token_digest,user_id,kind,expires_at) VALUES(?,?,'recovery',?)").run(digest(enrollmentToken), row.user_id, now() + 600000);
            event('recovery_started', row.user_id);
            return { requiresMfaEnrollment: true, enrollmentToken };
        } const accepted = step(decrypt(row.mfa_cipher, row.user_id), totp); if (accepted === null || accepted <= row.last_totp_step)
            return null; const update = db.prepare("UPDATE accounts SET last_totp_step=? WHERE id=? AND last_totp_step<? AND status='active'").run(accepted, row.user_id, accepted); if (update.changes !== 1)
            return null;
            }
            db.prepare('UPDATE identity_challenges SET used_at=? WHERE token_digest=? AND used_at IS NULL').run(now(), digest(challengeToken)); event('login_succeeded', row.user_id); recordSignIn(row.user_id,ip); return mintSession(row.user_id); }); if (!result) {
            failure(challenge?.login ?? null, ip, challenge?.user_id ?? null);
            throw error();
        } return result; },
        beginMfaEnrollment({ enrollmentToken }) { return tx(() => { const enrollment = findEnrollment(enrollmentToken); if (!['recovery','invited'].includes(enrollment.kind) || enrollment.status !== (enrollment.kind==='invited'?'pending':'recovery') || enrollment.displayed !== 0)
            throw error(); const setup = material(enrollment.user_id, enrollment.login); db.prepare('UPDATE identity_enrollments SET mfa_cipher=?,recovery_digests=?,displayed=1 WHERE token_digest=?').run(setup.cipher, JSON.stringify(setup.digests), digest(enrollmentToken)); return { secret: setup.secret, uri: setup.uri, recoveryCodes: setup.recoveryCodes }; }); },
        completeMfaEnrollment({ enrollmentToken, totp, recoveryAcknowledged }) { ack(recoveryAcknowledged); const result = tx(() => { const enrollment = findEnrollment(enrollmentToken); if (!['recovery','invited'].includes(enrollment.kind) || enrollment.status !== (enrollment.kind==='invited'?'pending':'recovery') || enrollment.displayed !== 1 || enrollment.attempts >= 5)
            throw error(); db.prepare('UPDATE identity_enrollments SET attempts=attempts+1 WHERE token_digest=?').run(digest(enrollmentToken)); const accepted = step(decrypt(enrollment.mfa_cipher, enrollment.user_id), totp); if (accepted === null)
            return null; db.prepare("UPDATE accounts SET mfa_cipher=?,last_totp_step=?,status='active' WHERE id=? AND status=?").run(enrollment.mfa_cipher, accepted, enrollment.user_id,enrollment.kind==='invited'?'pending':'recovery'); db.prepare('DELETE FROM identity_recovery_codes WHERE user_id=?').run(enrollment.user_id); for (const code of JSON.parse(enrollment.recovery_digests))
            db.prepare('INSERT INTO identity_recovery_codes(user_id,code_digest) VALUES(?,?)').run(enrollment.user_id, code); db.prepare('UPDATE identity_enrollments SET used_at=? WHERE user_id=? AND used_at IS NULL').run(now(), enrollment.user_id); revoke(enrollment.user_id); db.prepare('UPDATE identity_enrollments SET mfa_cipher=NULL,recovery_digests=NULL WHERE user_id=?').run(enrollment.user_id); event(enrollment.kind==='invited'?'invited_mfa_enrolled':'mfa_reenrolled', enrollment.user_id); if (enrollment.kind === 'invited') queueWelcome(enrollment.user_id, enrollment.login); return enrollment.kind==='invited'?{enrolled:true,requiresLogin:true}:{reenrolled: true}; }); if (!result)
            throw error(); return result; },
        resolveSession(sessionToken, { requestId = randomUUID() } = {}) { if (!tokenValid(sessionToken) || typeof requestId !== 'string' || requestId.length > 128 || requestId.length === 0)
            throw error('identity_required'); const rows = db.prepare("SELECT s.id AS sessionId,s.user_id AS userId,m.id AS membershipId,m.workspace_id AS workspaceId FROM identity_sessions s JOIN accounts a ON a.id=s.user_id JOIN memberships m ON m.id=s.membership_id AND m.user_id=s.user_id WHERE s.token_digest=? AND s.revoked_at IS NULL AND s.absolute_expires>? AND s.last_seen>? AND m.active=1 AND a.status='active'").all(digest(sessionToken), now(), now() - IDLE); if (rows.length !== 1)
            throw error('identity_required'); const context = Object.freeze({ ...rows[0], requestId }); contexts.set(context, { db, now }); assertCloudContext(context, db); db.prepare('UPDATE identity_sessions SET last_seen=? WHERE id=? AND revoked_at IS NULL').run(now(), context.sessionId); return context; },
        assertContext(context) { return assertCloudContext(context, db); },
        csrfToken(context) { assertCloudContext(context, db); return csrfFor(db.prepare('SELECT id,csrf_salt,key_version FROM identity_sessions WHERE id=?').get(context.sessionId)); },
        validateCsrf(context, token) { assertCloudContext(context, db); if (!equal(this.csrfToken(context), token))
            throw error('identity_csrf_invalid', 403); },
        logout(context) { assertCloudContext(context, db); tx(()=>{db.prepare('UPDATE identity_sessions SET revoked_at=? WHERE id=?').run(now(), context.sessionId); event('logout', context.userId);}); },
        logoutAll(context) { recent(context); tx(() => { revoke(context.userId); event('logout_all', context.userId); }); },
        settleRestoration(){
            if(!db.isTransaction)throw error('identity_restore_transaction_required',503);
            for(const row of db.prepare('SELECT id,mfa_cipher FROM accounts').all())if (!emailAuth.usesEmail(row.id)) decrypt(row.mfa_cipher,row.id);
            for(const row of db.prepare('SELECT user_id,mfa_cipher FROM identity_enrollments WHERE mfa_cipher IS NOT NULL').all())decrypt(row.mfa_cipher,row.user_id);
            const sessions=db.prepare('UPDATE identity_sessions SET revoked_at=? WHERE revoked_at IS NULL').run(now()).changes;
            db.prepare('UPDATE identity_challenges SET used_at=? WHERE used_at IS NULL').run(now());
            db.prepare('UPDATE identity_enrollments SET used_at=? WHERE used_at IS NULL').run(now());
            db.prepare('DELETE FROM identity_password_attempts').run();event('isolated_restoration_sessions_revoked');return{revokedSessions:sessions};
        },
        requireRecent(context) { recent(context); },
    });
}

/** Business composition deliberately has no owner provisioning or reset authority. */
export function createIdentity(...args) {
 const {provisionOwner,activateOwner,resetOwner,settleRestoration,...business}=createIdentityService(...args);
 return guardedService(args[0],business);
}
/** The offline CLI is the only production importer of this controlled interface. */
export function createOwnerMaintenance(...args) {
 const service=createIdentityService(...args);
 return guardedService(args[0],{provisionOwner:service.provisionOwner,activateOwner:service.activateOwner,resetOwner:service.resetOwner});
}


/** Isolated replica only; the HTTP import gate rejects this authority. */
export function createIdentityRestoration(...args){const service=createIdentityService(...args);return guardedService(args[0],{settleRestoration:service.settleRestoration});}
export const identityRestorationTables=Object.freeze(['identity_sessions','identity_challenges','identity_enrollments','identity_password_attempts','identity_security_events']);

export function inspectRestoredCloudIdentity(database){assertForeignKeys(database);if(database.prepare('SELECT 1 FROM identity_sessions WHERE revoked_at IS NULL').get()||database.prepare('SELECT 1 FROM identity_challenges WHERE used_at IS NULL').get()||database.prepare('SELECT 1 FROM identity_enrollments WHERE used_at IS NULL').get()||database.prepare('SELECT 1 FROM identity_password_attempts').get())throw error('identity_restored_state_invalid',503);return true;}
