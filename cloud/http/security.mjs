import { createHash, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';

export class HttpSecurityError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.name = 'HttpSecurityError';
    this.code = code;
    this.status = status;
  }
}
const fail = (code, status) => { throw new HttpSecurityError(code, status); };

export const sessionCookieName = '__Host-eremite_session';
export const sessionCookie = (token, clear = false) => `${sessionCookieName}=${token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${clear ? '0' : '604800'}`;

function canonicalOrigin(value) {
  if (typeof value !== 'string' || value !== value.trim() || /[\\\u0000-\u0020\u007f]/u.test(value)) fail('cloud_public_origin_invalid');
  let parsed;
  try { parsed = new URL(value); } catch { fail('cloud_public_origin_invalid'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.pathname !== '/' ||
      parsed.search || parsed.hash || parsed.hostname.endsWith('.') ||
      ![parsed.origin, parsed.origin + '/'].includes(value)) fail('cloud_public_origin_invalid');
  return parsed;
}

function validToken(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
}

export function validateHttpConfiguration(environment = process.env) {
  const origin = canonicalOrigin(environment.PUBLIC_ORIGIN);
  const filename = environment.EREMITE_CLOUD_PROXY_TOKEN_FILE;
  if (typeof filename !== 'string' || !path.isAbsolute(filename)) fail('cloud_proxy_token_file_invalid');
  let token;
  try {
    const absolute = path.resolve(filename);
    if (realpathSync(absolute) !== absolute) fail('cloud_proxy_token_file_invalid');
    for (let current = absolute;; current = path.dirname(current)) {
      const info = lstatSync(current);
      if (info.isSymbolicLink() || (current === absolute && (!info.isFile() || info.nlink !== 1 || info.size > 1024 || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)))) fail('cloud_proxy_token_file_invalid');
      if (current === path.dirname(current)) break;
    }
    token = readFileSync(absolute, 'utf8');
  } catch { fail('cloud_proxy_token_file_invalid'); }
  // Operators generate 32 random bytes and encode them as lowercase hex.
  // One conventional final newline is accepted; no arbitrary whitespace.
  token = token.replace(/\r?\n$/u, '');
  if (!validToken(token)) fail('cloud_proxy_token_file_invalid');
  return Object.freeze({ publicOrigin: origin.origin, publicHost: origin.host, publicPort: origin.port || '443', proxyToken: token });
}

function canonicalIp(value) {
  if (typeof value !== 'string' || value.length > 45 || value.trim() !== value) fail('cloud_proxy_chain_invalid');
  if (isIP(value) === 4) {
    if (value.split('.').some(part => String(Number(part)) !== part)) fail('cloud_proxy_chain_invalid');
    return value;
  }
  if (isIP(value) === 6 && !value.includes('%') && !value.includes('.')) {
    let normalized;
    try { normalized = new URL('https://[' + value + ']').hostname.slice(1, -1); } catch { fail('cloud_proxy_chain_invalid'); }
    if (normalized === value) return value;
  }
  fail('cloud_proxy_chain_invalid');
}

export function validateBoundary(request, configuration, { mutation = false } = {}) {
  const origin = canonicalOrigin(configuration.publicOrigin);
  if (!validToken(configuration.proxyToken)) fail('cloud_proxy_configuration_invalid', 503);
  const supplied = request.headers.get('x-eremite-proxy-token') ?? '';
  // Fixed-size digests keep comparison constant-time even for malformed lengths.
  const digest = value => createHash('sha256').update(value).digest();
  if (supplied.length > 256 || !timingSafeEqual(digest(supplied), digest(configuration.proxyToken))) fail('cloud_proxy_authentication_required', 401);
  // The server must bind exclusively to loopback. A prescribed local reverse
  // proxy removes client forwarding/token headers, then writes these five
  // values. Next Web Request has no peer socket address: this secret authenticates
  // that prescribed proxy path; forwarded headers alone never grant authority.
  const allowedForwarding = new Set(['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port']);
  for (const [name] of request.headers) {
    if (name === 'forwarded' || name.startsWith('x-forwarded-') && !allowedForwarding.has(name) ||
        ['x-real-ip', 'true-client-ip', 'cf-connecting-ip'].includes(name)) fail('cloud_proxy_chain_invalid');
  }
  if (request.headers.get('host') !== origin.host ||
      request.headers.get('x-forwarded-host') !== origin.host ||
      request.headers.get('x-forwarded-proto') !== 'https' ||
      request.headers.get('x-forwarded-port') !== (origin.port || '443')) fail('cloud_proxy_chain_invalid');
  const sourceIp = canonicalIp(request.headers.get('x-forwarded-for'));
  if (mutation && request.headers.get('origin') !== origin.origin) fail('cloud_origin_rejected', 403);
  return Object.freeze({ sourceIp });
}

export function securityHeaders(extra, { workspacePreview = false } = {}) {
  const headers = new Headers(extra);
  headers.set('Cache-Control', 'no-store, private');
  headers.set('Vary', 'Cookie, Origin');
  headers.set('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self'; worker-src 'self'; manifest-src 'self'; font-src 'self'; connect-src 'self'; frame-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'");
  if (workspacePreview) headers.set('Content-Security-Policy', headers.get('Content-Security-Policy')
    .replace("img-src 'self' data:", "img-src 'self' data: blob:")
    .replace("media-src 'self'", "media-src 'self' blob:"));
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  headers.set('Strict-Transport-Security', 'max-age=31536000');
  return headers;
}

export async function readBoundedJsonBytes(request, { maxBytes = 65536, timeoutMs = 10000 } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1048576 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) fail('cloud_body_configuration_invalid', 500);
  const contentType = request.headers.get('content-type') ?? '';
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(contentType)) fail('cloud_json_content_type_required', 415);
  const declared = request.headers.get('content-length');
  if (declared !== null && !/^(?:0|[1-9][0-9]*)$/u.test(declared)) fail('cloud_content_length_invalid');
  if (declared !== null && (!Number.isSafeInteger(Number(declared)) || Number(declared) > maxBytes)) fail('cloud_body_too_large', 413);
  if (!request.body || request.bodyUsed) fail('cloud_json_invalid');
  if (request.signal.aborted) fail('cloud_request_aborted');
  const reader = request.body.getReader();
  let timer;
  let abort;
  let size = 0;
  let complete = false;
  const chunks = [];
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new HttpSecurityError('cloud_body_timeout', 408)), timeoutMs);
    abort = () => reject(new HttpSecurityError('cloud_request_aborted', 400));
    request.signal.addEventListener('abort', abort, { once: true });
  });
  try {
    while (true) {
      const part = await Promise.race([reader.read(), deadline]);
      if (part.done) break;
      if (!(part.value instanceof Uint8Array)) fail('cloud_json_invalid');
      size += part.value.byteLength;
      if (size > maxBytes) fail('cloud_body_too_large', 413);
      chunks.push(part.value);
    }
    if (declared !== null && size !== Number(declared)) fail('cloud_content_length_mismatch');
    complete = true;
    return Buffer.concat(chunks, size);
  } catch (error) {
    if (error instanceof HttpSecurityError) throw error;
    fail('cloud_json_invalid');
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener('abort', abort);
    if (!complete) void reader.cancel().catch(() => {});
    try { reader.releaseLock(); } catch { /* Pending cancelled read owns its lock until settlement. */ }
  }
}

export async function readBoundedJson(request, options) {
  const bytes = await readBoundedJsonBytes(request, options);
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { fail('cloud_json_invalid'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('cloud_json_object_required');
  return value;
}
