const variants = {
    zh: {
        language: 'zh-CN', brand: 'Eremite · 私人工作区', code: '验证码',
        expiry: '验证码有效期为 10 分钟，请使用最近一次收到的验证码。',
        securityExpiry: '验证码最长 5 分钟内有效，请在当前验证结束前输入。重新发送后，原验证码将失效。',
        codeSafety: '请勿向任何人透露验证码。若非本人操作，请勿输入验证码，并及时检查账号安全设置。',
        securityActions: {
            reauthenticate: '请在 Eremite 中输入验证码，确认您的身份。',
            password: '您正在更改 Eremite 账号密码。请输入验证码以确认更改。',
            email: '您正在更改 Eremite 登录邮箱。请输入验证码以验证当前邮箱。',
            close: '您正在申请停用 Eremite 账号。请输入验证码以确认停用。',
            reopen: '您正在申请恢复使用 Eremite 账号。请输入验证码以确认恢复。',
            enable_mfa: '您正在为 Eremite 账号启用验证器。请输入验证码以继续设置。',
        },
        safety: '请不要把验证码或验证链接告诉他人。如果这不是您的操作，可以忽略此邮件。',
        accountSafety: '如果这不是您的操作，请尽快检查账号安全设置和已登录的会话。',
        labels: {
            registration_code: ['验证邮箱地址', '请在注册页面输入以下验证码，完成邮箱验证。'],
            login_code: ['Eremite 登录验证码', '请在 Eremite 登录页面输入以下验证码。'],
            security_code: ['Eremite 安全验证码'],
            application_verify: ['验证申请邮箱', '请确认您用于申请 Eremite 的邮箱。', '验证邮箱'],
            invitation: ['您的 Eremite 邀请', '接受邀请后，可以创建账号和私人工作区。', '接受邀请'],
            pending_resume: ['继续设置您的账号', '完成邮箱验证后，请使用原密码继续设置验证器。', '继续账号设置'],
            password_recovery: ['继续恢复您的账号', '请打开恢复页面。如果已启用验证器，请准备好验证器或未使用的恢复码。', '继续恢复'],
            welcome: ['欢迎使用 Eremite', '您的私人工作区已准备好。登录后即可开始整理自己的资料。', '打开 Eremite'],
            security_notice: ['账号密码已更改', '您的账号已更新密码，原有登录会话已撤销。', '检查账号安全'],
            login_security: ['新的 Eremite 登录', '您的账号有一次新的登录。您可以查看登录会话及已授权的设备。', '检查账号安全'],
            email_change: ['验证新的邮箱地址', '请在账号安全设置中输入以下验证码，确认新邮箱地址。'],
            email_change_notice: ['Eremite 邮箱变更通知', '您的账号收到了更改邮箱的请求。', '检查账号安全'],
            data_export: ['数据导出已完成', '您的账号已生成一次数据导出。导出内容通过发起请求的会话交付。', '检查账号安全'],
            account_closure: ['账号状态已更新', '请查看您的 Eremite 账号状态。', '查看账号状态'],
        },
        noticeEvents: {
            email_changed: '您的 Eremite 登录邮箱已更改。',
            account_closed: '您的 Eremite 账号已停用，现有登录会话已撤销。',
            account_reopened: '您的 Eremite 账号已恢复。',
        },
    },
    en: {
        language: 'en', brand: 'Eremite · Private workspace', code: 'Verification code',
        expiry: 'The code expires in 10 minutes. Use the most recent code you received.',
        securityExpiry: 'This code is valid for up to 5 minutes. Enter it before verification expires. Resending invalidates the previous code.',
        codeSafety: 'Never share this code. If you did not request it, do not enter it. Review your account security settings.',
        securityActions: {
            reauthenticate: 'Enter this code in Eremite to verify your identity.',
            password: 'Enter this code in Eremite to confirm your password change.',
            email: 'Enter this code in Eremite to verify your current email address before changing your sign-in email.',
            close: 'Enter this code in Eremite to confirm that you want to deactivate your account.',
            reopen: 'Enter this code in Eremite to confirm that you want to reactivate your account.',
            enable_mfa: 'Enter this code in Eremite to continue setting up an authenticator app.',
        },
        safety: 'Keep codes and verification links private. If you did not request this, you can ignore this email.',
        accountSafety: 'If you did not make this change, review your account security settings and active sessions promptly.',
        labels: {
            registration_code: ['Verify your email', 'Enter this code on the registration page to verify your email address.'],
            login_code: ['Your Eremite sign-in code', 'Enter this code on the Eremite sign-in page.'],
            security_code: ['Your Eremite security code'],
            application_verify: ['Verify your application email', 'Confirm the email address you used to apply for Eremite.', 'Verify email'],
            invitation: ['Your Eremite invitation', 'Accept this invitation to create your account and private workspace.', 'Accept invitation'],
            pending_resume: ['Finish setting up your account', 'Verify your email, then use your original password to finish setting up your authenticator.', 'Continue account setup'],
            password_recovery: ['Continue recovering your account', 'Open the recovery page. If you have enabled an authenticator app, have it or an unused recovery code ready.', 'Continue recovery'],
            welcome: ['Welcome to Eremite', 'Your private workspace is ready. Sign in to start organizing your material.', 'Open Eremite'],
            security_notice: ['Your Eremite password has changed', 'Your password was updated and your previous sessions were revoked.', 'Review account security'],
            login_security: ['New Eremite sign-in', 'Someone signed in to your account. You can review active sessions and authorized devices.', 'Review account security'],
            email_change: ['Verify your new email address', 'Enter this code in your security settings to confirm your new email address.', ''],
            email_change_notice: ['Eremite email address change', 'An email address change was requested for your account.', 'Review account security'],
            data_export: ['Your Eremite data export was generated', 'An export was generated for your account and delivered through the session that requested it.', 'Review account security'],
            account_closure: ['Your account closure status has changed', 'Check Eremite for your latest account closure status.', 'Check account status'],
        },
        noticeEvents: {
            email_changed: 'The sign-in email address for your Eremite account was changed.',
            account_closed: 'Your Eremite account was deactivated and your existing sessions were revoked.',
            account_reopened: 'Your Eremite account was reopened.',
        },
    },
};

const destinations = Object.freeze({
    application_verify: ['/apply', 'emailToken'],
    invitation: ['/register', 'invitationToken'],
    pending_resume: ['/resume', 'resumeToken'],
    password_recovery: ['/recover', 'emailToken'],
    welcome: ['/'],
    security_notice: ['/account'],
    login_security: ['/account'],
    email_change_notice: ['/account'],
    data_export: ['/account'],
    account_closure: ['/account'],
});

const htmlEscape = value => value.replace(/[&<>"']/gu, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);

function destination(template, payload, origin) {
    if (!Object.hasOwn(destinations, template)) return '';
    const [path, capability] = destinations[template];
    const base = new URL(origin);
    if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
        throw new TypeError('invalid_transactional_mail_origin');
    }
    const url = new URL(path, base);
    if (capability) {
        const token = payload[capability];
        if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(token)) throw new TypeError('invalid_transactional_mail_capability');
        url.hash = new URLSearchParams({ [capability]: token }).toString();
    }
    return url.href;
}

/** Render the provider-neutral text and HTML parts. The renderer never performs I/O. */
export function renderTransactionalMail({ template, locale, payload = {} }, { origin }) {
    const copy = Object.hasOwn(variants, locale) && variants[locale];
    if (!copy || !Object.hasOwn(copy.labels, template)) throw new TypeError('invalid_transactional_mail_template');

    const [subject, defaultDescription, action] = copy.labels[template];
    const event = payload.event;
    const eventMatchesTemplate = template === 'email_change_notice' && event === 'email_changed'
        || template === 'account_closure' && (event === 'account_closed' || event === 'account_reopened');
    let description = eventMatchesTemplate ? copy.noticeEvents[event] : defaultDescription;
    if (template === 'security_code') {
        if (typeof payload.action !== 'string' || !Object.hasOwn(copy.securityActions, payload.action)) {
            throw new TypeError('invalid_transactional_mail_action');
        }
        description = copy.securityActions[payload.action];
    }
    const url = destination(template, payload, origin);
    const securityCode = template === 'login_code' || template === 'security_code';
    const hasCode = securityCode || template === 'registration_code' || template === 'email_change';
    const code = hasCode ? payload.code : '';
    if (hasCode && (typeof code !== 'string' || !/^[0-9]{6}$/u.test(code))) throw new TypeError('invalid_transactional_mail_code');
    const expiry = securityCode ? copy.securityExpiry : copy.expiry;
    const accountNotice = ['security_notice', 'login_security', 'email_change_notice', 'data_export', 'account_closure'].includes(template);
    const notice = template === 'welcome' ? '' : securityCode ? copy.codeSafety : accountNotice ? copy.accountSafety : copy.safety;
    const text = [copy.brand, subject, description, code && `${copy.code}\n${code}\n${expiry}`, url && `${action}\n${url}`, notice].filter(Boolean).join('\n\n');
    const codeBlock = code ? `<p style="margin:24px 0 8px"><strong>${htmlEscape(copy.code)}</strong></p><p dir="ltr" style="display:inline-block;margin:0 0 12px;padding:12px 16px;background:#f3f0e9;border:1px solid #ded7ca;border-radius:6px;font:600 28px/1.3 'SFMono-Regular',Consolas,monospace;font-variant-numeric:tabular-nums;letter-spacing:4px">${htmlEscape(code)}</p><p style="margin:0;font-size:14px;color:#4a574f">${htmlEscape(expiry)}</p>` : '';
    const link = url ? `<p style="margin:24px 0"><a href="${htmlEscape(url)}" style="display:inline-block;background:#254437;color:#fff;padding:12px 18px;border-radius:6px;font-weight:bold;text-decoration:underline">${htmlEscape(action)}</a></p>` : '';
    const footer = notice ? `<p style="margin:24px 0 0;padding-top:16px;border-top:1px solid #ded7ca;color:#4a574f;font-size:14px">${htmlEscape(notice)}</p>` : '';
    const html = `<!doctype html><html lang="${copy.language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${htmlEscape(subject)}</title></head>
<body style="margin:0;background:#f3f0e9;color:#202b25;font:400 16px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei','Noto Sans CJK SC',Arial,sans-serif">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td style="padding:16px 12px">
<table role="presentation" align="center" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#fffdf8;border:1px solid #ded7ca;border-top:4px solid #254437;border-radius:8px"><tr><td style="padding:24px">
<p style="margin:0 0 16px;font-size:14px;color:#324a3e">${htmlEscape(copy.brand)}</p><h1 style="margin:0 0 12px;font-size:24px;font-weight:600;line-height:1.35;text-wrap:balance">${htmlEscape(subject)}</h1>
<p style="margin:0">${htmlEscape(description)}</p>${codeBlock}${link}${footer}</td></tr></table></td></tr></table></body></html>`;
    return { subject, text, html };
}
