import { fetch as networkFetch } from 'undici';
import { normalizeMailbox } from './mail-address.mjs';

const transports = new WeakSet();
const endpoint = 'https://api.resend.com/emails';
const responseLimit = 8192;
const requestTimeoutMs = 8000;
export const providerMailId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
export const isResendMailTransport = value => transports.has(value);

function invalid() {
    return Object.assign(new Error('cloud_mail_provider_invalid'), { code: 'cloud_mail_provider_invalid' });
}

async function boundedResult(response) {
    if (!response.body) return null;
    const reader = response.body.getReader();
    const chunks = [];
    let length = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            length += value.byteLength;
            if (length > responseLimit) {
                void reader.cancel().catch(() => {});
                return null;
            }
            chunks.push(value);
        }
        return JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
    } catch { return null; }
    finally { reader.releaseLock(); }
}

function retryAfterMs(header, now) {
    if (!header || header.length > 120) return 0;
    const delay = /^\d{1,8}$/u.test(header) ? Number(header) * 1000 : Date.parse(header) - now;
    return Number.isSafeInteger(delay) ? Math.min(7_200_000, Math.max(0, delay)) : 0;
}

/** Keep transport configuration in the bounded deployment adapter, never in an HTTP request. */
export function createResendMailTransport({ apiKey, sender }, { fetchImpl = networkFetch, now = Date.now } = {}) {
    if (typeof apiKey !== 'string' || !/^re_[a-zA-Z0-9_-]{20,200}$/u.test(apiKey) || typeof fetchImpl !== 'function') throw invalid();
    sender = normalizeMailbox(sender, { mode: 'production' });
    const transport = Object.freeze({ async send({ messageId, to, subject, text, html }) {
        const recipient = normalizeMailbox(to, { mode: 'production' });
        if (!providerMailId.test(messageId ?? '') || typeof subject !== 'string' || subject.length > 180 || /[\r\n]/u.test(subject)
            || typeof text !== 'string' || typeof html !== 'string' || Buffer.byteLength(text) + Buffer.byteLength(html) > 32768) throw invalid();
        try {
            const response = await fetchImpl(endpoint, {
                method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(requestTimeoutMs),
                headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', 'idempotency-key': `eremite/${messageId}` },
                body: JSON.stringify({
                    from: `Eremite <${sender}>`, to: [recipient], subject, text, html,
                    tags: [{ name: 'eremite_delivery', value: messageId }],
                }),
            });
            const body = await boundedResult(response);
            if (response.ok && typeof body?.id === 'string' && providerMailId.test(body.id)) return { status: 'accepted', receipt: body.id };
            if (response.ok || response.status === 408 || response.status === 429 || response.status >= 500
                || (response.status === 409 && body?.name === 'concurrent_idempotent_requests')) {
                return { status: 'retryable', retryAfterMs: retryAfterMs(response.headers.get('retry-after'), now()) };
            }
            return { status: 'permanentFailure' };
        } catch { return { status: 'retryable' }; }
    } });
    transports.add(transport);
    return transport;
}
