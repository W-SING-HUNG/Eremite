import { createHmac, timingSafeEqual } from 'node:crypto';
import { admissionTransaction, mailDigest } from './mail.mjs';
import { normalizeMailbox } from './mail-address.mjs';
import { providerMailId } from './mail-resend.mjs';

const maxBodyBytes = 32768;
const toleranceSeconds = 300;
const suppressionKinds = new Set(['hard_bounce', 'complaint', 'provider_suppressed']);

function invalid(code = 'cloud_mail_feedback_invalid', status = 400) {
    return Object.assign(new Error(code), { code, status });
}

export function decodeMailFeedbackSecret(value) {
    if (typeof value !== 'string' || !/^whsec_[a-zA-Z0-9+/]{43,86}={0,2}$/u.test(value)) throw invalid();
    const encoded = value.slice('whsec_'.length);
    const secret = Buffer.from(encoded, 'base64');
    if (secret.length < 32 || secret.length > 64 || secret.toString('base64').replace(/=+$/u, '') !== encoded.replace(/=+$/u, '')) throw invalid();
    return secret;
}

function verifiedEvent(rawBody, headers, secret, now) {
    if (!(rawBody instanceof Uint8Array) || rawBody.byteLength > maxBodyBytes || rawBody.byteLength < 2) throw invalid();
    const id = headers.get('svix-id');
    const timestampText = headers.get('svix-timestamp');
    const supplied = headers.get('svix-signature');
    const signatureDenied = () => invalid('cloud_mail_feedback_unauthorized', 401);
    if (!/^[a-zA-Z0-9_-]{8,160}$/u.test(id ?? '') || !/^[0-9]{10,12}$/u.test(timestampText ?? '')
        || !supplied || supplied.length > 2048) throw signatureDenied();
    const timestamp = Number(timestampText);
    if (Math.abs(Math.floor(now / 1000) - timestamp) > toleranceSeconds) throw signatureDenied();
    const expected = createHmac('sha256', secret).update(`${id}.${timestampText}.`).update(rawBody).digest();
    const matches = supplied.split(' ').some(signature => {
        if (!/^v1,[a-zA-Z0-9+/]{43}=$/u.test(signature)) return false;
        return timingSafeEqual(Buffer.from(signature.slice(3), 'base64'), expected);
    });
    if (!matches) throw signatureDenied();
    try {
        const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBody));
        if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.type !== 'string') throw invalid();
        return { id, body };
    } catch { throw invalid(); }
}

function classifyFeedback(type, data) {
    switch (type) {
        case 'email.delivered': return 'delivered';
        case 'email.delivery_delayed': return 'delayed';
        case 'email.complained': return 'complaint';
        case 'email.suppressed': return 'provider_suppressed';
        case 'email.bounced': return data?.bounce?.type === 'Permanent' ? 'hard_bounce' : 'soft_bounce';
        default: return null;
    }
}

/** Store only an authenticated event receipt, never the provider's raw message or metadata. */
export function recordResendFeedback(db, { rawBody, headers, secret, now = Date.now() }) {
    const { id, body: { type, data } } = verifiedEvent(rawBody, headers, secret, now);
    const eventKind = classifyFeedback(type, data);
    if (!eventKind) return { accepted: true };
    const receipt = data?.email_id;
    if (typeof receipt !== 'string' || !providerMailId.test(receipt) || !Array.isArray(data.to) || data.to.length !== 1) throw invalid();
    const email = normalizeMailbox(data.to[0], { mode: 'production' });
    const deliveryId = data.tags?.eremite_delivery;
    return admissionTransaction(db, () => {
        if (db.prepare('SELECT 1 FROM identity_mail_provider_feedback WHERE event_id=?').get(id)) return { accepted: true };
        const byReceipt = db.prepare("SELECT id,to_email FROM identity_mail_outbox WHERE delivery_target='provider' AND provider_message_id=?").get(receipt);
        // Provider feedback can race the normal HTTP response. This tag is only
        // trusted in the signed event and only for a previously attempted row.
        const delivery = byReceipt ?? (typeof deliveryId === 'string' && providerMailId.test(deliveryId)
            ? db.prepare("SELECT id,to_email FROM identity_mail_outbox WHERE delivery_target='provider' AND provider_message_id IS NULL AND first_attempt_at IS NOT NULL AND id=?").get(deliveryId)
            : null);
        if (!delivery || delivery.to_email !== email) return { accepted: true };
        db.prepare(`INSERT INTO identity_mail_provider_feedback(event_id,message_id,event_kind,received_at) VALUES(?,?,?,?)`).run(id, delivery.id, eventKind, now);
        db.prepare(`UPDATE identity_mail_outbox SET provider_message_id=?,
          state=CASE WHEN state='cancelled' THEN state ELSE 'sent' END,
          last_code=CASE WHEN state='cancelled' THEN last_code ELSE 'accepted' END,
          sent_at=COALESCE(sent_at,?),payload_cipher=NULL,lease_owner=NULL,lease_expires_at=NULL WHERE id=?`).run(receipt, now, delivery.id);
        if (suppressionKinds.has(eventKind)) {
            db.prepare(`INSERT INTO identity_mail_suppressions(recipient_digest,reason,updated_at) VALUES(?,?,?)
              ON CONFLICT(recipient_digest) DO UPDATE SET reason=excluded.reason,updated_at=excluded.updated_at
              WHERE identity_mail_suppressions.reason!='complaint' OR excluded.reason='complaint'`).run(mailDigest(email), eventKind, now);
            db.prepare(`UPDATE identity_mail_outbox SET state='cancelled',payload_cipher=NULL,lease_owner=NULL,lease_expires_at=NULL,last_code='recipient_suppressed'
              WHERE delivery_target='provider' AND to_email=? AND state IN('pending','retry','sending','failed')`).run(email);
        }
        return { accepted: true };
    });
}
