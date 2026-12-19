import { createInterface } from 'node:readline';
import { once } from 'node:events';

// The launcher passes a public service binding from the executable resource.
// The account password and one-time proof travel only on its anonymous pipe.
export function readAccountService(env) {
  if (!env.EREMITE_NATIVE_ACCOUNT_SERVICE) return null;
  if (process.platform !== 'win32' || env.EREMITE_NATIVE_REVIEW_ROOT || !env.EREMITE_NATIVE_DESKTOP_ARTIFACT ||
      !/^[a-f0-9-]{36}$/.test(env.EREMITE_NATIVE_INSTALLATION_ID ?? '')) throw Error('native_service_scope_invalid');
  const { origin, testCa } = JSON.parse(Buffer.from(env.EREMITE_NATIVE_ACCOUNT_SERVICE, 'base64').toString('utf8'));
  const url = new URL(origin);
  const test = /^https:\/\/localhost:[0-9]{4,5}$/u.test(origin);
  if (origin !== url.origin || url.protocol !== 'https:' || test !== Boolean(testCa) ||
      (!test && (!url.hostname.includes('.') || /(?:^[0-9.]+$|\.(?:localhost|test|local|invalid|example)$)/iu.test(url.hostname))))
    throw Error('native_service_origin_invalid');
  return { publicOrigin: origin, ca: testCa, reviewId: env.EREMITE_NATIVE_INSTALLATION_ID,
    artifactRoot: env.EREMITE_NATIVE_DESKTOP_ARTIFACT };
}

export async function connectLauncher() {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const iterator = input[Symbol.asyncIterator]();
  const next = async () => {
    const line = await iterator.next();
    if (line.done || !line.value || line.value.length > 8192) throw Error('native_installed_launch_required');
    return line.value;
  };
  if (await next() !== 'EREMITE-LAUNCH-2') throw Error('native_installed_launch_required');
  return {
    async prompt(step) {
      if (!process.stdout.write(JSON.stringify({ event: 'account_proof', step }) + '\n')) await once(process.stdout, 'drain');
      return JSON.parse(Buffer.from(await next(), 'base64').toString('utf8'));
    },
    close() { input.close(); process.stdin.pause(); },
  };
}

export async function signInAccount(api, launcher, release) {
  let credentials = await launcher.prompt('password');
  const { result: challenge } = await api('/api/auth/login', { login: credentials.login, password: credentials.password });
  credentials = null;
  const email = challenge.method === 'email';
  const { code } = await launcher.prompt(email ? 'email' : 'authenticator');
  const login = await api('/api/auth/challenge', { challengeToken: challenge.challengeToken,
    ...(email ? { emailCode: code } : { totp: code }) });
  if (!login.result.authenticated || !login.cookie?.startsWith('__Host-eremite_session=') ||
      !login.result.csrfToken || !(login.result.expiresAt > Date.now())) throw Error('native_login_incomplete');
  const auth = { cookie: login.cookie, csrfToken: login.result.csrfToken, release, expiresAt: login.result.expiresAt };
  const { result: session } = await api('/api/session', undefined, auth);
  if (!session.principal?.userId || !session.principal.workspaceId || session.csrfToken !== auth.csrfToken)
    throw Error('native_account_mismatch');
  return { credentials: auth, session, profile: null };
}
