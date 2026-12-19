// Only the derived wrapping key crosses the sign-in navigation. Its envelope
// can be opened only with the live session that created it. The password and
// the server's per-session secret never enter browser storage or a URL.
(() => {
  'use strict';
  const text = new TextEncoder();
  const domain = ({ accountId, workspaceId }) =>
    JSON.stringify(['eremite.account-key.v1', location.origin, accountId, workspaceId]);
  const slot = profile => 'eremite:device-access:' + domain(profile);
  const aesKey = bytes => crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
  const decode = value => Uint8Array.from(atob(value), char => char.charCodeAt(0));
  const encode = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));

  async function derive(password, profile) {
    const secret = await crypto.subtle.importKey('raw', text.encode(password), 'PBKDF2', false, ['deriveBits']);
    return new Uint8Array(await crypto.subtle.deriveBits({
      name: 'PBKDF2', hash: 'SHA-256', iterations: 600000, salt: text.encode(domain(profile)),
    }, secret, 256));
  }
  async function authority(csrfToken) {
    const reply = await fetch('/api/account/device-access', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'X-Eremite-CSRF': csrfToken,
        'X-Eremite-Client-Release': document.documentElement.dataset.eremiteRelease },
      body: '{}', signal: AbortSignal.timeout(10000),
    });
    if (!reply.ok) {
      if (reply.status === 401 || reply.status === 403) throw new Error('identity_required');
      throw new Error('device_access_unavailable');
    }
    const { accountId, workspaceId, wrappingKey } = await reply.json();
    return { accountId, workspaceId, key: await aesKey(decode(wrappingKey)) };
  }
  async function prepare(password, session) {
    if (!session?.authenticated || !password) return false;
    try {
      const profile = await authority(session.csrfToken);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const bytes = await derive(password, profile);
      try {
        const wrapped = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: text.encode(domain(profile)) }, profile.key, bytes);
        localStorage.setItem(slot(profile), JSON.stringify([encode(iv), encode(wrapped)]));
        return true;
      } finally { bytes.fill(0); }
    } catch { return false; } // A storage failure must not repeat a completed registration.
  }
  async function resume(session) {
    const profile = { accountId: session.principal.userId, workspaceId: session.principal.workspaceId };
    const value = localStorage.getItem(slot(profile));
    if (!value) return null;
    const current = await authority(session.csrfToken);
    try {
      const [iv, wrapped] = JSON.parse(value);
      if (domain(profile) !== domain(current) || value !== localStorage.getItem(slot(profile))) return null;
      const bytes = new Uint8Array(await crypto.subtle.decrypt({
        name: 'AES-GCM', iv: decode(iv), additionalData: text.encode(domain(profile)),
      }, current.key, decode(wrapped)));
      try { return await aesKey(bytes); } finally { bytes.fill(0); }
    } catch { return null; }
  }
  async function offlineKey(password, profile) {
    const bytes = await derive(password, profile);
    try { return await aesKey(bytes); } finally { bytes.fill(0); }
  }
  globalThis.EremiteDevice = Object.freeze({ prepare, resume, offlineKey, forget: profile => localStorage.removeItem(slot(profile)) });
})();
