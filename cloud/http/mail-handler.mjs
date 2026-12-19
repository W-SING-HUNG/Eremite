import { drainMail } from '../admission/mail.mjs';
import { readBoundedJson, readBoundedJsonBytes, securityHeaders } from './security.mjs';

const fail = (code, status) => { throw Object.assign(new Error(code), { code, status }); };
const json = result => Response.json(result, { headers: securityHeaders() });

export async function handleMailRequest(request, entry, host, boundary) {
  const { state, database } = host;
  const { mailPolicy, keyring, runtime } = state;
  if (mailPolicy?.deliveryTarget !== 'provider') fail('capability_disabled', 403);
  if (new URL(request.url).searchParams.size) fail('invalid_request', 400);
  if (entry.operation === 'feedback') {
    const raw = await readBoundedJsonBytes(request, { maxBytes: 32768, timeoutMs: 5000 });
    runtime.assertWritesAllowed();
    return json(mailPolicy.recordFeedback(database, raw, request.headers));
  }
  if (!['127.0.0.1', '::1'].includes(boundary.sourceIp) || !mailPolicy.authorizeDrain(request.headers.get('authorization'))) {
    fail('cloud_mail_operator_required', 401);
  }
  const { limit, ...unknown } = await readBoundedJson(request, { maxBytes: 1024, timeoutMs: 5000 });
  if (Object.keys(unknown).length || !Number.isSafeInteger(limit) || limit < 1 || limit > 10) fail('invalid_request', 400);
  runtime.assertWritesAllowed();
  return json(await drainMail(database, keyring, mailPolicy.transport, {
    allowProvider: true, limit, origin: host.http.publicOrigin, assertWritable: () => runtime.assertWritesAllowed(),
  }));
}
