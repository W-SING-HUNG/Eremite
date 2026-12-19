(() => {
  'use strict';
  const page = document.documentElement.dataset.page;
  const release = document.documentElement.dataset.eremiteRelease;
  const get = id => document.getElementById(id);
  const show = (id, value = true) => { const node = get(id); if (node) node.hidden = !value; };
  const notice = text => { get('notice').textContent = text; };
  let csrfToken = null, invitationToken = null, enrollmentToken = null, resetToken = null;
  let enrollmentExpiry;
  let locale = 'zh', preferenceRevision = 0, onboardingRevision = 0, onboardingStep = 0;
  let refreshRegistrationLocale, refreshSecurityLocale, refreshSetupLocale;
  const t=(zh,en)=>locale==='en'?en:zh;
  function setLocale(value) {
    locale = value === 'en' ? 'en' : 'zh';
    document.documentElement.dataset.locale = locale;
    document.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN';
    const toggle = get('language-toggle');
    if (toggle) {
      toggle.textContent = t('English','简体中文');
      toggle.lang = t('en','zh-CN');
    }
    refreshRegistrationLocale?.();
    refreshSecurityLocale?.();
    refreshSetupLocale?.();
  }
  get('language-toggle')?.addEventListener('click',async()=>{setLocale(locale==='en'?'zh':'en');if(csrfToken)try{const saved=await api('/api/account/preferences',{locale,expectedRevision:preferenceRevision});preferenceRevision=saved.revision;}catch(error){notice(error.message);}});
  let activePage = true, refreshGeneration = 0;
  const requests = new Set();
  // Link capabilities stay in this page's memory. Clear the fragment before I/O.
  const fragment = location.hash.slice(1);
  history.replaceState(null, '', location.pathname + location.search);
  const params = new URLSearchParams(fragment);
  const capability = name => params.get(name) || (/^[A-Za-z0-9_-]{43}$/u.test(fragment) ? fragment : null);
  const failureText = code => ({
    access_intake_closed: t('申请暂未开放。','Applications are currently closed.'),
    cloud_client_stale: t('页面版本已更新。需要时请先保存输入，再刷新页面。','A new page version is available. Save any input you need, then reload.'),
    identity_reauthentication_required: t('请先在「账号安全」中重新验证身份。','Verify your identity in Security before continuing.'),
    identity_required: t('请先登录。','Sign in to continue.'),
    identity_invalid: t('身份验证未通过。请检查账号信息，并使用最新的验证码。','Verification failed. Check your account details and use the latest code.'),
    identity_password_invalid: t('新密码需要与当前密码不同，长度为 15–128 个字符。','Use a different password with 15–128 characters.'),
    identity_contact_required: t('当前账号没有可变更的已验证邮箱。','This account has no verified email address eligible for a change.'),
    account_closure_admin: t('请先移交平台管理权限。','Transfer platform administration before closing the account.'),
    platform_admin_required: t('仅平台管理员可以执行此操作。','Platform administrator access is required.'),
    capability_invalid: t('此链接无效、已使用或已过期。请重新申请链接。','This link is invalid, used, or expired. Request a new link.'),
    identity_limited: t('尝试次数过多，请稍后重试。','Too many attempts. Try again later.'),
    access_mail_limited: t('发送过于频繁，请稍后重试。','Too many email requests. Try again later.'),
    access_synthetic_email_required: t('请使用以 .test 结尾的邮箱地址。','Use an email address ending in .test.'),
    invalid_request: t('请检查所填信息后重试。','Check your details and try again.'),
  })[code] || t('请求未完成，请重试。','The request could not be completed. Try again.');
  async function api(path, body) {
    if (!activePage) throw new Error(t('请重新打开此页面。','Reopen this page to continue.'));
    const controller = new AbortController(); requests.add(controller);
    const headers = { 'X-Eremite-Client-Release': release };
    if (body !== undefined) { headers['Content-Type'] = 'application/json'; if (csrfToken) headers['X-Eremite-CSRF'] = csrfToken; }
    try {
      const response = await fetch(path, { method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store', signal: controller.signal, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const result = await response.json();
      if (!activePage) throw new Error(t('请重新打开此页面。','Reopen this page to continue.'));
      if (!response.ok) throw Object.assign(new Error(failureText(result.code)), {
        code: result.code, retryAfter: Number(response.headers.get('Retry-After')) || undefined,
      });
      return result;
    } catch (error) {
      if (error instanceof TypeError) throw new Error(t('暂时无法连接。请确认网络后重试。','Could not connect. Check your connection and try again.'));
      throw error;
    } finally { requests.delete(controller); }
  }
  function bind(form, action) {
    if (!form) return;
    form.addEventListener('submit', async event => {
      event.preventDefault(); const submit = form.querySelector('button:not([type=button])');
      if (submit.disabled) return;
      submit.disabled = true;
      form.setAttribute('aria-busy','true');
      notice(t('处理中…','Working…'));
      try { await action(new FormData(form)); }
      catch (error) { notice(error.message || failureText()); }
      finally { form.removeAttribute('aria-busy'); submit.disabled = false; }
    });
  }
  function clearMaterial() {
    clearTimeout(enrollmentExpiry);
    invitationToken = null; enrollmentToken = null; resetToken = null;
    const canvas = get('mfa-qr');
    if (canvas) { canvas.width = 0; canvas.height = 0; canvas.hidden = true; }
    if (get('mfa-manual')) get('mfa-manual').open = false;
    get('enroll-form')?.reset();
    for (const id of ['mfa-secret', 'mfa-uri', 'mfa-codes']) if (get(id)) get(id).value = '';
    for (const input of document.querySelectorAll('input[type="password"], .verification-code')) input.value = '';
  }
  window.addEventListener('pagehide', () => {
    activePage = false; refreshGeneration++;
    for (const request of requests) request.abort();
    requests.clear(); clearMaterial(); csrfToken = null;
    show('admin-panel', false); show('account-panel', false);
    for (const id of ['applications', 'invitations', 'accounts', 'sessions', 'devices']) get(id)?.replaceChildren();
    get('security-events')?.replaceChildren();
    if (get('account-contact')) get('account-contact').textContent = '';
  });
  window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });

  if (page === 'apply') {
    bind(get('apply-form'), async data => {
      await api('/api/access/applications', { email: data.get('email'), name: data.get('name'), purpose: data.get('purpose'), locale, policyVersion: get('apply-form').dataset.policy });
      get('apply-form').reset();
      notice(t('申请已记录。体验环境仅在本机投递邮件。','Your request was recorded. Preview emails are delivered locally.'));
    });
    const emailToken = capability('emailToken');
    if (emailToken) api('/api/access/applications/verify', { emailToken }).then(() => { get('verification-state').textContent = t('邮箱已验证，申请正在审核中。','Email verified. Your request is under review.'); }).catch(error => notice(error.message));
  }
  if (page === 'register') {
    invitationToken = capability('invitationToken');
    if (!invitationToken) {
      if (get('signup')) setupEmailRegistration();
      else {
        refreshRegistrationLocale = () => { get('invitation-state').textContent = t('请通过邀请邮件中的链接创建账号。','Use the link in your invitation email to create an account.'); };
        refreshRegistrationLocale();
      }
    }
    else api('/api/auth/invitations/inspect', { invitationToken }).then(result => {
      if(result.locale)setLocale(result.locale);get('invited-email').value = result.email;
      get('invitation-state').textContent = t('邀请有效。请设置密码，再配置验证器。','Invitation verified. Choose a password, then set up your authenticator.');
      show('register-form');
    }).catch(error => { invitationToken = null; get('invitation-state').textContent = error.message; });
    bind(get('register-form'), async data => {
      const registered = await api('/api/auth/register', { invitationToken, password: data.get('password'), locale });
      invitationToken = null; enrollmentToken = registered.enrollmentToken;
      get('register-form').reset(); show('register-form', false); show('invitation-state', false);
      await openEnrollment(enrollmentToken);
    });

  }

  function setupEmailRegistration() {
    const emailForm = get('signup-email-form');
    const codeForm = get('signup-code-form');
    const complete = codeForm.querySelector('button');
    const resend = get('signup-resend');
    const edit = get('signup-edit');
    const countdown = get('signup-countdown');
    const delivery = get('signup-delivery');
    const codeInput = codeForm.elements.code;
    const codeError = get('signup-code-error');
    let email = '', resendAt = 0, timer, sending = false;

    function clearCodeError() {
      codeInput.removeAttribute('aria-invalid');
      codeError.hidden = true;
      codeError.textContent = '';
    }

    function refreshResend() {
      clearTimeout(timer);
      const seconds = Math.max(0, Math.ceil((resendAt - Date.now()) / 1000));
      resend.disabled = sending || seconds > 0;
      countdown.textContent = seconds ? t(seconds + ' 秒后可重发。', 'Resend in ' + seconds + ' seconds.') : '';
      if (seconds > 0 && activePage && email) timer = setTimeout(refreshResend, 1000);
    }
    refreshRegistrationLocale = () => {
      delivery.textContent = email
        ? t('若该邮箱符合注册条件，验证码将发送至 ' + email + '。邮件送达可能需要几分钟。', 'If this address is eligible, a code will be sent to ' + email + '. Delivery may take a few minutes.')
        : '';
      refreshResend();
    };
    async function requestCode(address) {
      try {
        await api('/api/auth/registration/request', { email: address, locale });
        resendAt = Date.now() + 60_000;
      } catch (error) {
        if (error.retryAfter) resendAt = Date.now() + error.retryAfter * 1000;
        throw error;
      }
    }
    bind(emailForm, async data => {
      const address = String(data.get('email')).trim();
      await requestCode(address);
      email = address;
      show('signup-email-form', false);
      show('signup-verify');
      refreshRegistrationLocale();
      notice('');
      get('signup-verify-title').focus();
    });
    bind(codeForm, async data => {
      try {
        const password = data.get('password');
        const registered = await api('/api/auth/registration/complete', {
          email, code: data.get('code'), password, locale, startSession: true,
        });
        clearTimeout(timer);
        email = '';
        codeForm.reset(); emailForm.reset();
        if (registered.authenticated) {
          notice(t('正在打开工作区…','Opening your workspace…'));
          await globalThis.EremiteDevice?.prepare(password, registered);
          if (activePage) location.replace('/workspace');
        } else if (registered.enrollmentToken) {
          show('signup', false);
          await openEnrollment(registered.enrollmentToken);
        } else {
          show('signup', false);
          notice(t('请登录以继续。','Sign in to continue.'));
        }
      } catch (error) {
        if (error.code !== 'capability_invalid') throw error;
        codeInput.setAttribute('aria-invalid', 'true');
        codeError.hidden = false;
        codeError.textContent = t('验证码无效或已过期。请输入最新的验证码，或重新获取。','The code is invalid or expired. Check the latest email or request a new code.');
        codeInput.focus();
        notice(codeError.textContent);
      }
    });
    codeInput.addEventListener('input', clearCodeError);
    resend.addEventListener('click', async () => {
      if (sending || complete.disabled || !email || Date.now() < resendAt) return;
      sending = true; complete.disabled = true; edit.disabled = true; refreshResend();
      try { await requestCode(email); codeInput.value = ''; clearCodeError(); codeInput.focus(); notice(t('已处理验证码请求，请查收最新邮件。','Code request received. Check for the latest email.')); }
      catch (error) { notice(error.message); }
      finally { sending = false; complete.disabled = false; edit.disabled = false; refreshResend(); }
    });
    edit.addEventListener('click', () => {
      if (sending || complete.disabled) return;
      clearTimeout(timer);
      email = ''; resendAt = 0;
      codeForm.reset(); notice('');
      clearCodeError();
      show('signup-verify', false); show('signup-email-form');
      emailForm.elements.email.focus();
    });
    window.addEventListener('pagehide', () => {
      clearTimeout(timer);
      email = ''; resendAt = 0;
      emailForm.reset(); codeForm.reset();
      delivery.textContent = ''; countdown.textContent = '';
    });
    show('invitation-state', false);
    show('resume-setup', false);
    show('signup');
  }

  function drawEnrollmentQr(uri) {
    const canvas = get('mfa-qr');
    const context = canvas.getContext('2d');
    if (!context || !uri || typeof globalThis.qrcode !== 'function') return false;
    // Local-only encoding. Leave a four-module white quiet zone on every edge.
    const qr = globalThis.qrcode(0, 'M');
    qr.addData(uri, 'Byte');
    qr.make();
    const modules = qr.getModuleCount();
    const scale = 8;
    canvas.width = canvas.height = (modules + 8) * scale;
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#000';
    for (let row = 0; row < modules; row++) {
      for (let column = 0; column < modules; column++) {
        if (qr.isDark(row, column)) context.fillRect((column + 4) * scale, (row + 4) * scale, scale, scale);
      }
    }
    canvas.hidden = false;
    return true;
  }
  async function openEnrollment(token, material) {
    enrollmentToken = token;
    const setup = material ?? await api('/api/auth/enrollment', { enrollmentToken });
    get('mfa-secret').value = setup.secret;
    get('mfa-uri').value = setup.uri;
    get('mfa-codes').value = setup.recoveryCodes.join('\n');
    let hasQr = false;
    try { hasQr = drawEnrollmentQr(setup.uri); } catch { /* Manual setup remains available. */ }
    get('mfa-manual').open = !hasQr;
    if (!hasQr) get('mfa-guide').textContent = t('请在验证器应用中手动添加账号，并输入下方密钥。','Enter this key manually in your authenticator app.');
    show('mfa'); notice('');
    if (page === 'account') {
      enrollmentExpiry = setTimeout(() => {
        clearMaterial();
        show('mfa', false);
        show('account-panel');
        get('authenticator-details').open = true;
        get('authenticator-setup-form').elements.currentPassword.focus();
        notice(t('设置已超时，验证器尚未启用。请重新验证身份。','Setup expired. Your authenticator was not enabled. Verify your identity again.'));
      }, 5 * 60_000);
    }
    const heading = get('mfa').querySelector('h2');
    heading.tabIndex = -1;
    heading.focus();
  }
  function showEnrollmentComplete(message) {
    clearMaterial(); show('mfa', false); show('account-panel', false); show('enrolled');
    get('enrolled').querySelector('h2').focus();
    notice(message);
  }
  bind(get('enroll-form'), async data => {
    const endpoint = page === 'account' ? '/api/account/authenticator/enable' : '/api/auth/enrollment/complete';
    await api(endpoint, { enrollmentToken, totp: data.get('totp'), recoveryAcknowledged: data.get('ack') === 'on' });
    csrfToken = null;
    showEnrollmentComplete('');
  });
  if(page==='resume'){
    bind(get('resume-request-form'),async data=>{await api('/api/auth/registration/resume/request',{email:data.get('email'),locale});get('resume-request-form').reset();notice(t('若该账号尚未完成设置，您将收到一封包含设置链接的邮件。','If this account can resume setup, you will receive an email.'));});
    const resumeToken=capability('resumeToken');
    if (resumeToken) { show('resume-request-form',false); show('resume-form'); }
    bind(get('resume-form'),async data=>{const result=await api('/api/auth/registration/resume',{resumeToken,password:data.get('password')});get('resume-form').reset();show('resume-form',false);await openEnrollment(result.enrollmentToken);});
  }
  if (page === 'recover') {
    const emailToken = capability('emailToken');
    const requestForm = get('recovery-request-form');
    const proofForm = get('recovery-proof-form');
    const resetForm = get('password-reset-form');
    const promptReset = () => {
      show('recovery-proof-form', false);
      show('password-reset-form');
      get('password-reset-title').focus();
      notice('');
    };
    bind(requestForm, async data => {
      await api('/api/auth/recovery/request', { email: data.get('email'), locale });
      requestForm.reset();
      notice(t('若该账号符合恢复条件，您将收到一封包含密码重置链接的邮件。','If this account can be recovered, you will receive an email.'));
    });
    if (emailToken) {
      show('recovery-request-form', false);
      show('recover-intro', false);
      notice(t('正在验证重置链接…','Checking your reset link…'));
      api('/api/auth/recovery/method', { emailToken }).then(result => {
        // Never consume a one-time email link just because a page was opened.
        if (result.method === 'email') promptReset();
        else {
          show('recovery-proof-form');
          get('recovery-proof-title').focus();
          notice('');
        }
      }).catch(error => {
        notice(error.message);
        show('recovery-request-form');
        show('recover-intro');
      });
    }
    bind(proofForm, async data => {
      const totp = data.get('totp');
      const recoveryCode = data.get('recoveryCode');
      if (Boolean(totp) === Boolean(recoveryCode)) throw new Error(t('请输入验证器动态码或恢复码中的一项。','Enter either an authenticator code or a recovery code.'));
      const result = await api('/api/auth/recovery/prove', { emailToken, ...(totp ? { totp } : { recoveryCode }) });
      resetToken = result.resetToken;
      proofForm.reset();
      promptReset();
    });
    bind(resetForm, async data => {
      if (!resetToken) {
        const proved = await api('/api/auth/recovery/prove', { emailToken });
        resetToken = proved.resetToken;
      }
      const result = await api('/api/auth/recovery/complete', { resetToken, newPassword: data.get('newPassword') });
      resetToken = null;
      resetForm.reset();
      show('password-reset-form', false);
      if (result.requiresMfaEnrollment || result.enrollmentToken) await openEnrollment(result.enrollmentToken);
      else {
        clearMaterial();
        show('password-updated');
        get('password-updated').querySelector('h2').focus();
        notice('');
      }
    });
  }

  function selectProof(scope, method) {
    for (const panel of scope.querySelectorAll('[data-proof]')) {
      panel.hidden = panel.dataset.proof !== method;
      const input = panel.querySelector('input');
      input.disabled = panel.hidden;
      if (panel.hidden) input.value = '';
    }
  }
  const proof = data => ({
    currentPassword: data.get('currentPassword'),
    ...(data.has('emailCode') ? { emailCode: data.get('emailCode') } : { totp: data.get('totp') }),
  });
  for (const button of document.querySelectorAll('[data-request-code]')) {
    const form = button.form;
    const action = button.dataset.requestCode;
    const status = form.querySelector('.proof-status');
    const code = form.elements.emailCode;
    let cooldown;
    button.addEventListener('click', async () => {
      if (button.disabled || code.disabled || form.hasAttribute('aria-busy')) return;
      if (action === 'reopen' && !form.elements.login.reportValidity()) return;
      const submit = form.querySelector('[type=submit]');
      button.disabled = true;
      submit.disabled = true;
      status.textContent = t('正在发送验证码…','Sending code…');
      let wait = 0;
      try {
        if (action === 'reopen') {
          await api('/api/auth/reactivate/request', { login: form.elements.login.value });
        } else {
          await api('/api/account/verification/request', { action });
        }
        wait = 60;
        status.textContent = action === 'reopen'
          ? t('若账号支持邮箱验证，您将收到一封邮件。验证码在 5 分钟内有效。','If eligible, you’ll receive an email code valid for five minutes.')
          : t('请查收当前账号邮箱中的验证码。验证码在 5 分钟内有效。','Check your current account email. The code expires in five minutes.');
        code.value = '';
        code.focus();
      } catch (error) {
        status.textContent = error.message;
        wait = error.retryAfter ?? 0;
      } finally {
        submit.disabled = false;
        const retryAt = Date.now() + wait * 1_000;
        function refresh() {
          const seconds = Math.max(0, Math.ceil((retryAt - Date.now()) / 1_000));
          button.disabled = seconds > 0;
          button.textContent = seconds > 0 ? t('重发（' + seconds + ' 秒）', 'Resend in ' + seconds + 's') : t('发送验证码', 'Send code');
          if (seconds && activePage) cooldown = setTimeout(refresh, 1_000);
        }
        refresh();
      }
    });
    window.addEventListener('pagehide', () => clearTimeout(cooldown));
  }
  if (page === 'reactivate') {
    const form = get('reactivate-form');
    const toggle = get('switch-reactivation');
    let method = 'email';
    refreshSecurityLocale = () => {
      selectProof(form, method);
      toggle.textContent = method === 'email' ? t('使用验证器','Use an authenticator') : t('使用邮箱验证码','Use an email code');
    };
    refreshSecurityLocale();
    toggle.addEventListener('click', () => {
      method = method === 'email' ? 'authenticator' : 'email';
      refreshSecurityLocale();
      form.querySelector('[data-proof]:not([hidden]) input').focus();
    });
    bind(form, async data => {
      await api('/api/auth/reactivate', { login: data.get('login'), ...proof(data) });
      form.reset();
      show('reactivate-form', false);
      notice(t('账号已重新启用，请登录。','Account reactivated. Sign in to continue.'));
    });
  }
  async function ownSession(){const session=await api('/api/session');csrfToken=session.csrfToken;return session;}
  async function loadPreferences(){const preferences=await api('/api/account/preferences');preferenceRevision=preferences.revision;setLocale(preferences.locale);return preferences;}
  if(page==='account'){
    let deviceCursor = null, loadingDevices = false, revokingDevice = false;
    let pendingEmail = '', securityEvents = [];
    const deviceList = get('devices');
    const deviceStatus = get('device-state');
    const deviceRefresh = get('refresh-devices');
    const deviceMore = get('more-devices');
    const localTime = value => new Date(value).toLocaleString(locale === 'en' ? 'en' : 'zh-CN');
    function renderActivity() {
      const activity = {
        mfa_enrolled: t('启用验证器','Authenticator enabled'),
        login_succeeded: t('登录成功','Successful sign-in'), login_new_source: t('新网络来源登录','Sign-in from a new network'),
        password_changed: t('更改密码','Password changed'), password_recovered: t('恢复密码','Password recovered'),
        email_change_requested: t('请求更改邮箱','Email change requested'), email_changed: t('更改邮箱','Email changed'),
        account_closed: t('停用账号','Account deactivated'), account_reopened: t('重新启用账号','Account reactivated'),
        reauthenticated: t('重新验证身份','Identity reverified'), session_revoked: t('撤销登录会话','Session revoked'),
        logout_all: t('退出所有会话','Signed out everywhere'), mfa_reenrolled: t('重新设置验证器','Authenticator set up again'),
        recovery_started: t('开始账号恢复','Account recovery started'),
      };
      const target = get('security-events');
      target.replaceChildren(...securityEvents.map(value => {
        const row = element('li', activity[value.event] ?? value.event);
        const time = element('time', localTime(value.occurredAt));
        time.dateTime = new Date(value.occurredAt).toISOString();
        row.append(time);
        return row;
      }));
      if (!securityEvents.length) target.append(element('li', t('暂无近期活动。','No recent activity.')));
    }
    const rowLabels = new WeakMap();
    function localizedRowText(tag, text, className) {
      const node = element(tag, text(), className);
      rowLabels.set(node, text);
      return node;
    }
    refreshSecurityLocale = () => {
      get('preferences-form').elements.locale.value = locale;
      renderActivity();
      for (const node of document.querySelectorAll('#sessions .record *, #devices .record *')) {
        const text = rowLabels.get(node);
        if (text) node.textContent = text();
      }
    };
    async function refreshSecurity() {
      try {
        const security = await api('/api/account/security');
        const email = security.signInMethod === 'email';
        selectProof(get('account-panel'), email ? 'email' : 'authenticator');
        show('authenticator-details', email);
        show('authenticator-active', !email);
        get('account-contact').textContent = security.contact || t('此账号未设置邮箱。','This account has no verified address.');
        securityEvents = security.events;
        renderActivity();
        show('security-panel');
        show('email-change-details', security.canChangeEmail);
        show('close-account-details', security.canClose);
        get('security-load-state').textContent = '';
      } catch (error) { get('security-load-state').textContent = error.message; }
    }
    const completed = message => {
      clearMaterial(); pendingEmail = ''; csrfToken = null;
      show('account-panel', false); show('account-signin');
      notice(message); get('account-signin').focus();
    };
    bind(get('authenticator-setup-form'), async data => {
      const result = await api('/api/account/authenticator/setup', proof(data));
      clearMaterial();
      show('account-panel', false);
      await openEnrollment(result.enrollmentToken, result);
    });
    bind(get('reauthenticate-form'), async data => {
      try { await api('/api/account/reauthenticate', proof(data)); await refreshSecurity(); notice(t('身份已验证。','Identity verified.')); }
      finally { get('reauthenticate-form').reset(); }
    });
    bind(get('password-change-form'), async data => {
      try {
        if (data.get('newPassword') !== data.get('newPasswordAgain')) throw new Error(t('两次输入的新密码不同。','The new passwords do not match.'));
        await api('/api/account/password/change', { ...proof(data), newPassword: data.get('newPassword') });
        completed(t('密码已更改，请重新登录。','Password changed. Sign in again.'));
      } finally { get('password-change-form').reset(); }
    });
    bind(get('email-change-request-form'), async data => {
      const email = String(data.get('email'));
      try {
        await api('/api/account/email/request', { ...proof(data), email });
        pendingEmail = email;
        show('email-change-request-form', false);
        get('email-change-confirm-form').reset();
        show('email-confirm-panel'); get('email-confirm-heading').focus();
        notice(t('如果新邮箱可用，请查收验证码。','If the address is available, check it for a verification code.'));
      } finally { get('email-change-request-form').reset(); }
    });
    bind(get('email-change-confirm-form'), async data => {
      try {
        await api('/api/account/email/confirm', { email: pendingEmail, code: data.get('code') });
        completed(t('邮箱已更改，请使用新邮箱重新登录。','Email changed. Sign in with the new address.'));
      } finally { get('email-change-confirm-form').reset(); }
    });
    bind(get('close-account-form'), async data => {
      try {
        await api('/api/account/close', { ...proof(data), confirmClosure: data.get('confirmClosure') === 'on' });
        completed(t('账号已停用，您可以通过账号恢复页面重新启用。','Account deactivated. You can reactivate it from account recovery.'));
      } finally { get('close-account-form').reset(); }
    });
    window.addEventListener('pagehide', () => { pendingEmail = ''; securityEvents = []; });
    function deviceRow(device) {
      const row = element('li', undefined, 'record');
      const identity = element('div');
      identity.append(localizedRowText('strong', () => device.label || t('未命名设备','Unnamed device')));
      identity.append(localizedRowText('p', () => t('授权于 ','Authorized ') + localTime(device.createdAt)));
      row.append(identity);
      if (device.revokedAt) {
        row.append(localizedRowText('p', () => t('已撤销 · ','Revoked · ') + localTime(device.revokedAt)));
        return row;
      }
      const revoke = localizedRowText('button', () => t('撤销设备授权','Revoke device access'), 'secondary');
      revoke.type = 'button';
      revoke.addEventListener('click', async () => {
        if (loadingDevices || revokingDevice || !window.confirm(t('要撤销此设备的同步授权吗？','Revoke this device’s sync authorization?'))) return;
        revokingDevice = true; revoke.disabled = true; deviceRefresh.disabled = true; deviceMore.disabled = true;
        try {
          await api('/api/sync/revoke', {deviceId:device.deviceId});
          await refreshDevices();
          get('device-heading').focus();
          notice(t('设备授权已撤销。','Device access revoked.'));
        } catch (error) { notice(error.message); }
        finally { revokingDevice = false; revoke.disabled = false; deviceRefresh.disabled = false; deviceMore.disabled = false; }
      });
      row.append(revoke);
      return row;
    }
    async function refreshDevices(append = false) {
      if (loadingDevices || (append && !deviceCursor)) return;
      loadingDevices = true;
      deviceRefresh.disabled = true; deviceMore.disabled = true;
      try {
        const query = append ? '?' + new URLSearchParams({after:deviceCursor}) : '';
        const result = await api('/api/sync/devices' + query);
        if (!append) deviceList.replaceChildren();
        deviceList.append(...result.devices.map(deviceRow));
        deviceCursor = result.nextCursor;
        deviceStatus.textContent = deviceList.childElementCount ? '' : t('此账号还未授权离线设备。','This account has no authorized offline devices yet.');
      } catch (error) { deviceStatus.textContent = error.message; }
      finally {
        loadingDevices = false;
        deviceRefresh.disabled = false; deviceMore.disabled = false;
        show('refresh-devices');
        show('more-devices', Boolean(deviceCursor));
      }
    }
    deviceRefresh.addEventListener('click', () => { if (!revokingDevice) void refreshDevices(); });
    deviceMore.addEventListener('click', () => { if (!revokingDevice) void refreshDevices(true); });
    function sessionRow(session) {
      const row = element('article', undefined, 'record');
      const identity = element('div');
      const label = localizedRowText('strong', () => session.current ? t('当前会话', 'Current session') : t('其他会话', 'Other session'));
      const timestamp = session.lastSeen ?? session.last_seen ?? session.createdAt;
      identity.append(label, localizedRowText('p', () => t('最近活动 · ', 'Last active · ') + localTime(timestamp)));
      row.append(identity);
      if (session.current) return row;

      const revoke = localizedRowText('button', () => t('撤销此会话', 'Revoke this session'), 'secondary');
      revoke.type = 'button';
      revoke.addEventListener('click', async () => {
        revoke.disabled = true;
        try {
          await api('/api/account/sessions/revoke', { sessionId: session.sessionId || session.id });
          await accountRefresh();
        } catch (error) {
          notice(error.message);
          revoke.disabled = false;
        }
      });
      row.append(revoke);
      return row;
    }
    const index = document.querySelector('.account-index');
    const links = Array.from(index?.querySelectorAll('a[href^="#"]') || []);
    const sections = links.map(link => get(link.hash.slice(1)));
    let initialSection = sections.find(heading => heading.id === fragment);
    function trackSection() {
      if (!sections.length || get('account-panel').hidden) return;
      const atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
      const current = atBottom ? sections.length - 1 : Math.max(0,
        sections.findLastIndex(heading => heading.getBoundingClientRect().top <= window.innerHeight * .28));
      links.forEach((link, i) => {
        if (i === current) link.setAttribute('aria-current', 'location');
        else link.removeAttribute('aria-current');
      });
    }
    window.addEventListener('scroll', trackSection, { passive: true });
    window.addEventListener('resize', trackSection);
    index?.addEventListener('click', () => { initialSection = null; });
    async function accountRefresh() {
      await ownSession();
      const preferences = await loadPreferences();
      const fields = get('preferences-form').elements;
      fields.displayName.value = preferences.displayName || '';
      fields.locale.value = preferences.locale || 'zh';
      fields.organizingPreference.value = preferences.organizingPreference || 'later';
      const result = await api('/api/account/sessions');
      get('sessions').replaceChildren(...result.items.map(sessionRow));
      get('account-state').textContent = '';
      show('account-panel');
      await Promise.all([refreshDevices(), refreshSecurity()]);
      if (initialSection && activePage && !get('account-panel').hidden) {
        initialSection.focus({ preventScroll: true });
        initialSection.scrollIntoView({ block: 'start' });
        initialSection = null;
      }
      trackSection();
    }
    bind(get('preferences-form'),async data=>{await api('/api/account/preferences',{locale:data.get('locale'),displayName:data.get('displayName'),organizingPreference:data.get('organizingPreference'),expectedRevision:preferenceRevision});await accountRefresh();notice(t('偏好已保存。','Preferences saved.'));});
    const signOut = async path => {
      await api(path, {});
      csrfToken = null;
      show('account-panel', false);
      location.replace('/login');
    };
    bind(get('account-logout'), () => signOut('/api/auth/logout'));
    bind(get('account-logout-all'), () => {
      if (window.confirm(t('要退出此账号的所有登录会话吗？','Sign out of all sessions for this account?'))) return signOut('/api/auth/logout-all');
      notice('');
    });
    accountRefresh().catch(error=>{
      get('account-state').textContent=error.message;
      show('account-panel',false);
      show('account-signin',error.code==='identity_required');
    });
  }
  if(page==='onboarding'){
    const form = get('onboarding-form');
    const next = get('onboarding-next');
    const skip = get('skip-onboarding');
    const steps = ['onboarding-name', 'onboarding-organize', 'onboarding-ready'];
    refreshSetupLocale = () => {
      get('onboarding-state').textContent = t('第 ' + (onboardingStep + 1) + ' 步，共 3 步', 'Step ' + (onboardingStep + 1) + ' of 3');
      next.textContent = onboardingStep === 2 ? t('打开工作区','Open workspace') : t('继续','Continue');
    };
    async function onboardingRefresh(focusStep = false) {
      await ownSession();
      const preferences = await loadPreferences();
      const result = await api('/api/account/onboarding');
      onboardingRevision = result.revision;
      onboardingStep = !focusStep && (result.completed || result.skipped) ? 0 : Math.min(2, Number(result.step) || 0);
      form.elements.displayName.value = preferences.displayName || '';
      form.elements.workspaceName.value = result.workspaceName || 'Personal';
      form.elements.organizingPreference.value = preferences.organizingPreference || 'later';
      steps.forEach((step, index) => show(step, index === onboardingStep));
      refreshSetupLocale();
      skip.hidden = onboardingStep === 2;
      show('onboarding-form');
      if (focusStep) get(steps[onboardingStep]).querySelector('h2').focus();
    }
    bind(form, async data => {
      if (onboardingStep === 0) {
        const changed = await api('/api/account/preferences', {displayName:data.get('displayName'),expectedRevision:preferenceRevision});
        preferenceRevision = changed.revision;
        await api('/api/account/onboarding', {workspaceName:data.get('workspaceName'),step:1,expectedRevision:onboardingRevision});
      } else if (onboardingStep === 1) {
        const changed = await api('/api/account/preferences', {organizingPreference:data.get('organizingPreference'),expectedRevision:preferenceRevision});
        preferenceRevision = changed.revision;
        await api('/api/account/onboarding', {step:2,expectedRevision:onboardingRevision});
      } else {
        await api('/api/account/onboarding', {complete:true,step:2,expectedRevision:onboardingRevision});
        location.replace('/workspace');
        return;
      }
      notice('');
      await onboardingRefresh(true);
    });
    skip.addEventListener('click', async () => {
      if (next.disabled || skip.disabled) return;
      next.disabled = true; skip.disabled = true;
      try {
        await api('/api/account/onboarding', {skip:true,expectedRevision:onboardingRevision});
        location.replace('/workspace');
      } catch (error) {
        notice(error.message);
        next.disabled = false; skip.disabled = false;
      }
    });
    onboardingRefresh().catch(error=>notice(error.message));
  }

  const element = (tag, text, className) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (className) node.className = className; return node; };
  function records(id, items, describe, actions) {
    const target = get(id); target.replaceChildren();
    if (!items.length) { target.append(element('p', '暂无记录 / No records.')); return; }
    for (const item of items) {
      const row = element('article', undefined, 'record'); row.append(element('p', describe(item)));
      if (actions) {
        const controls = element('div', undefined, 'controls'); const reason = element('input'); reason.maxLength = 1000; reason.placeholder = '原因 / Reason'; reason.setAttribute('aria-label', '操作原因 / Action reason'); controls.append(reason);
        for (const [label, action] of actions(item)) {
          const button = element('button', label); button.type = 'button';
          button.addEventListener('click', async () => {
            if (!reason.value.trim()) { notice('请填写操作原因 / Enter a reason.'); reason.focus(); return; }
            button.disabled = true;
            try { await action(reason.value); notice('已由服务器确认。/ Confirmed by the server.'); await refresh(); }
            catch (error) { notice(error.message); }
            finally { button.disabled = false; }
          }); controls.append(button);
        } row.append(controls);
      } target.append(row);
    }
  }
  const pages = { applications: [], invitations: [], accounts: [] };
  const paths = { applications: '/api/admin/applications', invitations: '/api/admin/invitations', accounts: '/api/admin/accounts' };
  async function paged(id) {
    const cursor = pages[id].at(-1);
    return api(paths[id] + '?limit=20' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
  }
  function pager(id, result) {
    const controls = element('div', undefined, 'controls');
    const previous = element('button', '上一页 / Previous'); previous.type = 'button'; previous.disabled = pages[id].length === 0;
    previous.addEventListener('click', () => { pages[id].pop(); refresh().catch(error => notice(error.message)); });
    const next = element('button', '下一页 / Next'); next.type = 'button'; next.disabled = !result.nextCursor;
    next.addEventListener('click', () => { pages[id].push(result.nextCursor); refresh().catch(error => notice(error.message)); });
    controls.append(previous, next); get(id).append(controls);
  }
  async function refresh() {
    const generation = ++refreshGeneration;
    const [applications, invitations, accounts] = await Promise.all([paged('applications'), paged('invitations'), paged('accounts')]);
    // Refuse late admin results after a cross-tab session change or newer refresh.
    const session = await api('/api/session');
    if (!csrfToken || session.csrfToken !== csrfToken) { csrfToken = null; show('admin-panel', false); for (const id of ['applications', 'invitations', 'accounts']) get(id).replaceChildren(); throw new Error('会话已变化，请重新登录。/ Session changed. Sign in again.'); }
    if (generation !== refreshGeneration || !activePage) return;
    records('applications', applications.items, item => `${item.email} · ${item.state} · ${item.purpose || ''}`, item => item.state === 'pending' ? [
      ['批准 / Approve', reason => api('/api/admin/applications/decide', { applicationId: item.applicationId || item.id, expectedRevision: item.revision, decision: 'approve', reason })],
      ['拒绝 / Reject', reason => api('/api/admin/applications/decide', { applicationId: item.applicationId || item.id, expectedRevision: item.revision, decision: 'reject', reason })],
    ] : []);
    records('invitations', invitations.items, item => `${item.email} · ${item.status}`, item => [
      ['撤销 / Revoke', reason => api('/api/admin/invitations/change', { invitationId: item.invitationId || item.id, expectedRevision: item.revision, action: 'revoke', reason })],
      ['重新邀请 / Reissue', reason => api('/api/admin/invitations/change', { invitationId: item.invitationId || item.id, expectedRevision: item.revision, action: 'reissue', reason })],
    ]);
    records('accounts', accounts.items, item => `${item.email || item.login} · ${item.status} · ${item.suspended ? '已暂停 / Suspended' : '正常 / Available'}`, item => [
      [item.suspended ? '恢复 / Resume' : '暂停 / Suspend', reason => api('/api/admin/accounts/access', { userId: item.userId, expectedRevision: item.revision, action: item.suspended ? 'resume' : 'suspend', reason })],
      ['撤销会话 / Revoke sessions', reason => api('/api/admin/accounts/access', { userId: item.userId, expectedRevision: item.revision, action: 'revokeSessions', reason })],
    ]);
    pager('applications', applications); pager('invitations', invitations); pager('accounts', accounts);
  }
  if (page === 'admin') {
    api('/api/session').then(async session => {
      csrfToken = session.csrfToken;
      await loadPreferences();await refresh(); get('admin-state').textContent = '已确认平台管理权限 / Platform administration access verified.'; show('admin-panel');
    }).catch(error => { get('admin-state').textContent = error.message; show('admin-panel', false); });
    get('refresh').addEventListener('click', () => refresh().catch(error => { notice(error.message); show('admin-panel', false); }));
    bind(get('invite-form'), async data => { await api('/api/admin/invitations/create', { email: data.get('email'), locale: 'zh', reason: data.get('reason') }); get('invite-form').reset(); await refresh(); notice('邀请已记录；没有真实邮件投递。/ Invitation recorded; no real email delivery.'); });
  }
})();
