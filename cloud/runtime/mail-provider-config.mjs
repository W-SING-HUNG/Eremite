import { createHash, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { createResendMailTransport } from '../admission/mail-resend.mjs';
import { decodeMailFeedbackSecret, recordResendFeedback } from '../admission/mail-feedback.mjs';

const fail = () => Object.assign(new Error('cloud_mail_provider_configuration_invalid'), { code: 'cloud_mail_provider_configuration_invalid' });
const digest = value => createHash('sha256').update(value).digest();
const providerPolicies = new WeakSet();

export function createMailProviderPolicy(record, { fetchImpl, now } = {}) {
    if (!record || typeof record !== 'object' || Array.isArray(record)
        || Object.keys(record).sort().join(',') !== 'apiKey,delivery,operatorToken,provider,sender,version,webhookSecret'
        || record.version !== 1 || record.provider !== 'resend' || record.delivery !== 'approved'
        || typeof record.operatorToken !== 'string' || !/^[a-f0-9]{64}$/u.test(record.operatorToken)) throw fail();
    const transport = createResendMailTransport({ apiKey: record.apiKey, sender: record.sender }, { fetchImpl, now });
    const secret = decodeMailFeedbackSecret(record.webhookSecret);
    const operatorDigest = digest(`Bearer ${record.operatorToken}`);
    const policy = Object.freeze({
        deliveryTarget: 'provider', transport,
        authorizeDrain(header) {
            return typeof header === 'string' && header.length <= 100 && timingSafeEqual(operatorDigest, digest(header));
        },
        recordFeedback(db, rawBody, headers) {
            return recordResendFeedback(db, { rawBody, headers, secret, now: now?.() });
        },
    });
    providerPolicies.add(policy);
    return policy;
}

/** Public signup requires separate consent from the operator's mail configuration. */
export function createProductionRegistrationPolicy(setting, mailPolicy, { syntheticReview = false } = {}) {
    if (setting === undefined) return undefined;
    if (setting !== 'enabled' || syntheticReview || !providerPolicies.has(mailPolicy)) {
        throw Object.assign(new Error('cloud_production_registration_invalid'), { code: 'cloud_production_registration_invalid' });
    }
    return Object.freeze({ mode: 'production', registrationEnabled: true, policyVersion: 'production-v1' });
}

export function loadMailProviderConfiguration(filename, { dataRoot, artifactRoot, publicOrigin, syntheticReview }) {
    if (filename === undefined) return undefined;
    try {
        const origin = new URL(publicOrigin);
        if (syntheticReview || origin.protocol !== 'https:' || !origin.hostname.includes('.') || isIP(origin.hostname)
            || /\.(test|local|localhost|invalid|example)$/u.test(origin.hostname) || !path.isAbsolute(filename)) throw fail();
        const absolute = path.resolve(filename);
        for (const root of [dataRoot, artifactRoot]) {
            const relative = path.relative(path.resolve(root), absolute);
            if (!relative || (relative !== '..' && !relative.startsWith('..'+path.sep) && !path.isAbsolute(relative))) throw fail();
        }
        for (let current = absolute; ; current = path.dirname(current)) {
            if (lstatSync(current).isSymbolicLink()) throw fail();
            if (path.dirname(current) === current) break;
        }
        const stat = lstatSync(absolute);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096 || realpathSync(absolute) !== absolute
            || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) throw fail();
        return createMailProviderPolicy(JSON.parse(readFileSync(absolute, 'utf8')));
    } catch { throw fail(); }
}
