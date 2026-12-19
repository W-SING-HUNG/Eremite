import {assertRestoredAccessReady} from '../identity/restoration.mjs';
import { assertPlatformAdmin } from '../identity/access.mjs';
import { assertRegistrationIntake } from '../identity/registration.mjs';
import { accountRecoveryEnabled } from '../identity/lifecycle.mjs';
import { readBoundedJson, securityHeaders, sessionCookie } from './security.mjs';

const fail = (code, status = 400) => { throw Object.assign(new Error(code), { code, status }); };
const response = (value, { clearSession = false, sessionToken } = {}) => Response.json(value, {
  headers: securityHeaders(clearSession ? { 'Set-Cookie': sessionCookie('', true) } : sessionToken ? { 'Set-Cookie': sessionCookie(sessionToken) } : {}),
});

export async function handleP2Request(request, entry, host, context, boundary) {
  // These pre-body gates are repeated by owner services at the mutation boundary.
  const restored = () => {try{assertRestoredAccessReady(host.database,host.state.keyring);return false;}catch{return true;}};
  if (restored()) fail('access_restored_instance_blocked', 503);
  const admissionPolicy = host.state.admissionPolicy;
  const registrationPolicy = host.state.registrationPolicy ?? admissionPolicy;
  const mailTarget = host.state.mailPolicy?.deliveryTarget;
  const validateIntake = () => {
    if (entry.registration) assertRegistrationIntake(registrationPolicy, mailTarget);
    else if (entry.lifecycle) {
      if (!accountRecoveryEnabled(admissionPolicy, mailTarget)) fail('access_intake_closed', 403);
    } else if (!entry.identity && !entry.closedAccount) host.admission.assertApplicationIntake();
  };
  validateIntake();
  if (entry.admin) assertPlatformAdmin(host.database, context, { recent: Boolean(entry.recent) });
  const mutation = request.method === 'POST';
  if (mutation && new URL(request.url).searchParams.size) fail('invalid_request');
  if (mutation) host.state.runtime.assertWritesAllowed();
  let input;
  if (mutation) {
    input = await readBoundedJson(request, { maxBytes: 8192, timeoutMs: 10000 });
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(field => !entry.fields.includes(field))) fail('invalid_request');
  } else {
    const query = new URL(request.url).searchParams;
    if ([...query.keys()].some(key => !entry.query?.includes(key) || query.getAll(key).length !== 1)) fail('invalid_request');
    input = Object.fromEntries(query);
    if (input.limit !== undefined) {
      if (!/^[1-9][0-9]{0,2}$/u.test(input.limit) || Number(input.limit) > 100) fail('invalid_request');
      input.limit = Number(input.limit);
    }
    if (input.cursor !== undefined && (typeof input.cursor !== 'string' || input.cursor.length > 256)) fail('invalid_request');
  }
  if (request.signal.aborted) fail('cloud_request_aborted');
  if (restored()) fail('access_restored_instance_blocked', 503);
  validateIntake();
  if (entry.admin) assertPlatformAdmin(host.database, context, { recent: Boolean(entry.recent) });
  if (mutation) host.state.runtime.assertWritesAllowed();
  const path = entry.path;
  if (path === '/api/access/applications') return response(host.admission.submitApplication({ ...input, ip: boundary.sourceIp }));
  if (path === '/api/access/applications/verify') return response(host.admission.verifyApplicationEmail({ ...input, ip: boundary.sourceIp }));
  if (path === '/api/auth/invitations/inspect') return response(host.admission.inspectInvitation(input));
  if (path === '/api/auth/register') {
    const result = await host.identity.registerInvitedAccount({ ...input, ip: boundary.sourceIp, signal: request.signal });
    return response({ enrollmentToken: result.enrollmentToken });
  }
  const lifecycleInput = { ...input, ip: boundary.sourceIp, signal: request.signal, policy: admissionPolicy };
  if (path === '/api/auth/registration/request') return response(host.identity.requestRegistrationCode({ ...lifecycleInput, policy: registrationPolicy }));
  if (path === '/api/auth/registration/complete') {
    if (input.startSession !== undefined && input.startSession !== true) fail('invalid_request');
    const result = await host.identity.completeRegistration({ ...lifecycleInput, policy: registrationPolicy });
    if (result.sessionToken) return response({ authenticated: true, csrfToken: result.csrfToken, expiresAt: result.expiresAt }, { sessionToken: result.sessionToken });
    return response({ enrollmentToken: result.enrollmentToken });
  }
  if (path === '/api/auth/registration/resume/request') return response(await host.identity.requestPendingResume(lifecycleInput));
  if (path === '/api/auth/registration/resume') return response(await host.identity.provePendingResume(lifecycleInput));
  if (path === '/api/auth/recovery/request') return response(await host.identity.requestPasswordRecovery(lifecycleInput));
  if (path === '/api/auth/recovery/method') return response(host.identity.recoveryMethod(lifecycleInput));
  if (path === '/api/auth/challenge/resend') return response(host.identity.resendLoginCode(lifecycleInput));
  if (path === '/api/auth/recovery/prove') return response(await host.identity.provePasswordRecovery(lifecycleInput));
  if (path === '/api/auth/recovery/complete') return response(await host.identity.completePasswordRecovery(lifecycleInput));
  if (path === '/api/account/preferences') return response(mutation ? host.identity.updatePreferences(context, input) : host.identity.readPreferences(context));
  if (path === '/api/account/onboarding') return response(mutation ? host.identity.advanceOnboarding(context, input) : host.identity.readOnboarding(context));
  if (path === '/api/account/sessions') return response(host.identity.listSessions(context));
  if (path === '/api/account/sessions/revoke') return response(host.identity.revokeSession(context, input));
  const securityInput = { ...lifecycleInput, assertWritesAllowed: () => host.state.runtime.assertWritesAllowed() };
  if (path === '/api/account/device-access') return response(await host.identity.deviceAccess(context, securityInput));
  if (path === '/api/auth/reactivate/request') return response(host.identity.requestReopenCode(securityInput));
  if (path === '/api/account/verification/request') return response(host.identity.requestSecurityCode(context, securityInput));
  if (path === '/api/account/authenticator/setup') return response(await host.identity.setupAuthenticator(context, securityInput));
  if (path === '/api/account/authenticator/enable') return response(host.identity.enableAuthenticator(context, securityInput), { clearSession: true });
  if (path === '/api/account/security') return response(host.identity.accountSecurity(context, securityInput.policy));
  if (path === '/api/account/reauthenticate') return response(await host.identity.reauthenticateAccount(context, securityInput));
  if (path === '/api/account/password/change') return response(await host.identity.changeAccountPassword(context, securityInput), { clearSession: true });
  if (path === '/api/account/email/request') return response(await host.identity.requestEmailChange(context, securityInput));
  if (path === '/api/account/email/confirm') return response(host.identity.confirmEmailChange(context, securityInput), { clearSession: true });
  if (path === '/api/account/close') return response(await host.identity.closeAccount(context, securityInput), { clearSession: true });
  if (path === '/api/auth/reactivate') return response(await host.identity.reopenAccount(securityInput), { clearSession: true });
  if (path === '/api/admin/applications') return response(host.admission.listApplications(context, input));
  if (path === '/api/admin/applications/decide') return response(host.admission.decideApplication(context, input));
  if (path === '/api/admin/invitations/create') return response(host.admission.createInvitation(context, input));
  if (path === '/api/admin/invitations') return response(host.admission.listInvitations(context, input));
  if (path === '/api/admin/invitations/change') return response(host.admission.changeInvitation(context, input));
  if (path === '/api/admin/accounts') return response(host.accounts.listAccounts(context, input));
  if (path === '/api/admin/accounts/access') return response(host.accounts.changeAccountAccess(context, input));
  if (path === '/api/admin/mail/retry') return response(host.admission.retryMail(context, input));
  fail('capability_disabled', 403);
}
