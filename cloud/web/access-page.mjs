import { readFileSync } from 'node:fs';
import path from 'node:path';
import { brandAssets, accessHeader, identityBackdrop, wordmark } from './brand.mjs';
const tr=(zh,en)=>'<span data-language="zh">'+zh+'</span><span data-language="en">'+en+'</span>';
const field=(label,html)=>'<label>'+label+html+'</label>';
function organizingOption(value, title, description, icon) {
 return `<label class="organizing-option">
  <input type="radio" name="organizingPreference" value="${value}" required>
  <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icon}</svg>
  <span><strong>${title}</strong><small>${description}</small></span>
 </label>`;
}
const organizingPreference = `<fieldset class="organizing-preference">
 <legend>${tr('整理偏好 · 默认打开的页面','Organizing preference · Start page')}</legend>
 ${organizingOption('projects',tr('按专案','Projects'),tr('集中管理相关资料和行动。','Keep related materials and actions in one project.'),'<path d="M3 7v-1a2 2 0 0 1 2-2h5l3 3h6a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z M3 10h18"/>')}
 ${organizingOption('tags',tr('按标签','Tags'),tr('按主题查找跨专案的资料。','Find materials by topic across projects.'),'<path d="M4 3h8l9 9-9 9-9-9V4Z"/><circle cx="8.5" cy="8.5" r="1.2"/>')}
 ${organizingOption('later',tr('稍后决定','Decide later'),tr('可随时在账号设置中更改。','Choose a preference later in account settings.'),'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>')}
</fieldset>`;
const password=(name,label)=>field(label,'<input name="'+name+'" type="password" autocomplete="new-password" minlength="15" maxlength="128" required>');
const verificationInput = (name, disabled = false) => `<input class="verification-code" name="${name}" type="password" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required${disabled ? ' disabled' : ''}>`;
function currentCredentials(action) {
 return `${field(tr('当前密码','Current password'),'<input name="currentPassword" type="password" autocomplete="current-password" maxlength="128" required>')}
  <div data-proof="email" class="mail-proof" hidden>
   ${field(tr('邮箱验证码','Email verification code'),verificationInput('emailCode', true))}
   <button type="button" class="secondary" data-request-code="${action}">${tr('发送验证码','Send code')}</button>
   <span role="status" class="proof-status"></span>
  </div>
  <div data-proof="authenticator">${field(tr('验证器动态码','Authenticator code'),verificationInput('totp'))}</div>`;
}
const addressField=()=>field(tr('新邮箱','New email address'),'<input name="email" type="email" autocomplete="email" autocapitalize="none" spellcheck="false" maxlength="128" required>');
const securityForm=(id,action,contents,label)=>'<form id="'+id+'" method="post" action="'+action+'">'+contents+'<button type="submit">'+label+'</button></form>';
const mailbox=()=>field(tr('测试邮箱','Test email'),'<input name="email" type="email" autocomplete="email" autocapitalize="none" spellcheck="false" maxlength="128" required>');
const accountEmail = () => field(tr('邮箱地址','Email address'),'<input name="email" type="email" autocomplete="email" autocapitalize="none" spellcheck="false" maxlength="128" required>');
function mfa(accountSetup = false) {
 const endpoint = accountSetup ? '/api/account/authenticator/enable' : '/api/auth/enrollment/complete';
 return `<section id="mfa" class="access-step" hidden>
  <h2 tabindex="-1">${tr('设置验证器','Set up an authenticator')}</h2>
  <p id="mfa-guide">${tr('请使用验证器应用扫描二维码，或手动输入密钥。','Scan this QR code with an authenticator app or enter the setup key manually.')}</p>
  <canvas id="mfa-qr" role="img" aria-labelledby="mfa-guide" hidden></canvas>
  <details id="mfa-manual"><summary>${tr('手动设置','Enter a setup key')}</summary>
   ${field(tr('验证器密钥','Authenticator key'),'<input id="mfa-secret" readonly autocomplete="off" spellcheck="false">')}
   ${field(tr('设置链接','Setup link'),'<textarea id="mfa-uri" readonly rows="3" spellcheck="false"></textarea>')}
  </details>
  ${field(tr('恢复码（仅显示一次，请妥善保存）','Recovery codes (save these now, they’re shown only once)'),'<textarea id="mfa-codes" readonly rows="5" spellcheck="false"></textarea>')}
  <form id="enroll-form" method="post" action="${endpoint}">
   ${field(tr('验证器动态码','Authenticator code'),verificationInput('totp'))}
   <label class="check"><input name="ack" type="checkbox" required>${tr('我已安全保存恢复码','I have saved the recovery codes')}</label>
   <button type="submit">${tr('完成设置','Complete setup')}</button>
  </form>
  ${accountSetup ? '<a href="/account">'+tr('取消设置','Cancel setup')+'</a>' : ''}
 </section>
 <section id="enrolled" class="access-step" hidden>
  <h2 tabindex="-1">${tr('验证器设置完成','Authenticator set up')}</h2>
  <p>${tr('请重新登录，并使用验证器生成的下一组验证码。','Sign in again with your password and the next code from your authenticator.')}</p>
  <a class="access-primary-link" href="/login">${tr('前往登录','Sign in')}</a>
 </section>`;
}
function register(policy) {
 const signup = policy.registrationEnabled ? [
  '<section id="signup" class="registration-stage" hidden>',
  policy.registrationMode === 'production' ? '' : '<p class="access-context">'+tr('此体验环境仅支持以 .test 结尾的邮箱地址。请在本机收件箱查收验证码。','This preview accepts email addresses ending in .test. Check the local inbox for your code.')+'</p>',
  '<form id="signup-email-form" method="post" action="/api/auth/registration/request">',
  accountEmail(),
  '<button type="submit">'+tr('发送验证码','Send code')+'</button></form>',
  '<section id="signup-verify" hidden><h2 id="signup-verify-title" tabindex="-1">'+tr('验证邮箱地址','Verify your email address')+'</h2>',
  '<p id="signup-delivery"></p><form id="signup-code-form" method="post" action="/api/auth/registration/complete">',
  field(tr('邮箱验证码','Email verification code'),'<input class="verification-code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" spellcheck="false" aria-describedby="signup-code-hint signup-code-error" required>'),
  '<p id="signup-code-hint" class="hint">'+tr('请输入最新邮件中的 6 位验证码，有效期为 10 分钟。','Codes expire after 10 minutes. If you receive another email, use the latest code.')+'</p>',
  '<p id="signup-code-error" class="access-field-error" hidden></p>',
  password('password',tr('设置密码','Choose a password')),
  '<p class="hint">'+tr('请输入 15 至 128 个字符。','Use 15–128 characters.')+'</p>',
  '<button type="submit">'+tr('验证邮箱并创建账号','Verify email and create account')+'</button></form>',
  '<div class="registration-actions"><button id="signup-resend" class="secondary" type="button">'+tr('重新发送','Resend code')+'</button>',
  '<button id="signup-edit" class="secondary" type="button">'+tr('更改邮箱','Change email')+'</button></div>',
  '<p id="signup-countdown" class="hint"></p></section></section>',
 ].join('') : '';
 return '<div class="registration-card"><h1>'+tr('创建账号','Create account')+'</h1>'+
  '<p id="invitation-state" role="status">'+tr('正在确认注册方式…','Checking available registration options…')+'</p>'+
  signup+'<form id="register-form" method="post" action="/api/auth/register" hidden>'+
  field(tr('受邀邮箱','Invited email'),'<input id="invited-email" readonly autocomplete="off">')+
  password('password',tr('设置密码','Choose a password'))+
  '<p class="hint">'+tr('请输入 15 至 128 个字符。','Use 15–128 characters.')+'</p><button>'+
  tr('创建账号','Create account')+'</button></form>'+mfa()+
  '<div class="registration-actions"><a href="/login">'+tr('返回登录','Back to sign in')+'</a>'+
  '<a id="resume-setup" href="/resume">'+tr('继续设置验证器','Resume setup')+'</a></div></div>';
}
const application=policy=>'<p class="eyebrow">REQUEST ACCESS</p><h1>'+tr('申请访问 Eremite','Request access to Eremite')+'</h1>'+(policy.applicationsEnabled?'<p class="boundary">'+tr('体验环境仅接受以 .test 结尾的邮箱地址，邮件仅在本机投递。','This preview accepts email addresses ending in .test and delivers messages locally.')+'</p><form id="apply-form" method="post" action="/api/access/applications" data-policy="synthetic-v1">'+mailbox()+field(tr('称呼（可选）','Name (optional)'),'<input name="name" maxlength="120" autocomplete="off">')+field(tr('用途（可选）','Purpose (optional)'),'<textarea name="purpose" maxlength="1000" rows="4"></textarea>')+'<button>'+tr('提交申请','Submit request')+'</button></form>':'<section class="boundary"><h2>'+tr('申请暂未开放','Applications are not open')+'</h2><p>'+tr('访问申请暂未开放。请稍后再试。','Access requests are currently closed. Please try again later.')+'</p></section>')+'<p id="verification-state"></p>';
const resume=policy=>'<h1>'+tr('继续设置验证器','Resume setup')+'</h1><p>'+
 tr('请输入注册邮箱地址。我们将通过邮件发送验证器设置链接。','Enter your registered email address to request an authenticator setup link.')+'</p>'+
 ((policy.recoveryEnabled ?? (policy.applicationsEnabled || policy.registrationEnabled))?'<form id="resume-request-form" method="post" action="/api/auth/registration/resume/request">'+accountEmail()+
 '<button>'+tr('发送设置链接','Send a resume link')+'</button></form>':'<p class="boundary">'+tr('暂时无法通过邮件继续设置。请联系支持团队。','Setup by email is temporarily unavailable. Contact support for assistance.')+'</p>')+
 '<form id="resume-form" method="post" action="/api/auth/registration/resume" hidden>'+
 field(tr('账号密码','Account password'),'<input name="password" type="password" autocomplete="current-password" maxlength="128" required>')+
 '<button>'+tr('验证并继续设置','Verify and continue setup')+'</button></form>'+mfa();
const recover=policy=>'<h1>'+tr('重置密码','Reset password')+'</h1><p id="recover-intro">'+
 tr('请输入账号绑定的邮箱地址。收到邮件后，请通过重置链接验证身份。','Enter the email address associated with your account. Follow the link in the email to verify your identity.')+'</p>'+
 ((policy.recoveryEnabled ?? (policy.applicationsEnabled || policy.registrationEnabled))?'<form id="recovery-request-form" method="post" action="/api/auth/recovery/request">'+accountEmail()+
 '<button>'+tr('发送重置链接','Send reset link')+'</button></form>':'<p class="boundary">'+tr('暂时无法通过邮件恢复账号。请联系支持团队。','Password reset by email is temporarily unavailable. Contact support for assistance.')+'</p>')+
 '<form id="recovery-proof-form" method="post" action="/api/auth/recovery/prove" aria-labelledby="recovery-proof-title" hidden><h2 id="recovery-proof-title" tabindex="-1">'+tr('验证身份','Verify your identity')+'</h2>'+
 field(tr('验证器代码','Authenticator code'),'<input class="verification-code" name="totp" type="password" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6">')+
 field(tr('或输入未使用的恢复码','Or enter an unused recovery code'),'<input name="recoveryCode" type="password" autocomplete="off">')+
 '<button>'+tr('继续验证','Continue')+'</button></form><form id="password-reset-form" method="post" action="/api/auth/recovery/complete" aria-labelledby="password-reset-title" hidden><h2 id="password-reset-title" tabindex="-1">'+tr('重置密码','Reset password')+'</h2>'+
 password('newPassword',tr('设置新密码','Choose a new password'))+'<p class="hint">'+tr('请输入 15 至 128 个字符。','Use 15–128 characters.')+'</p><button>'+tr('重置密码','Reset password')+'</button></form>'+mfa()+
 '<section id="password-updated" class="access-step" hidden><h2 tabindex="-1">'+tr('密码已重置','Password reset')+'</h2><a class="access-primary-link" href="/login">'+tr('前往登录','Sign in')+'</a></section>'+
 '<p><a href="/reactivate">'+tr('重新启用账号','Reactivate account')+'</a></p>';
const reactivate='<h1>'+tr('重新启用账号','Reactivate account')+'</h1><p>'+tr('请使用原账号和密码验证身份。重新启用后，请登录并重新授权设备。','Verify your identity with your original account and password. Then sign in and authorize your devices again.')+'</p>'+
 securityForm('reactivate-form','/api/auth/reactivate',field(tr('邮箱地址或用户名','Email address or username'),'<input name="login" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="128" required>')+
 currentCredentials('reopen')+'<button class="secondary" id="switch-reactivation" type="button">'+tr('使用验证器','Use an authenticator')+'</button>',tr('重新启用账号','Reactivate account'))+
 '<a href="/login">'+tr('前往登录','Sign in')+'</a>';
function accountSecurityPanel(){
 return '<section id="account-security" class="account-section" aria-labelledby="security-heading"><h2 id="security-heading" tabindex="-1">'+tr('账号安全','Security')+'</h2><p id="security-load-state" role="status"></p><div id="security-panel" hidden>'+
  '<p>'+tr('已验证的邮箱','Verified email address')+' <strong id="account-contact"></strong></p>'+
  '<p id="authenticator-active" hidden>'+tr('已启用验证器。登录和重要操作需要验证器生成的动态码。','Authenticator enabled. Use your app to verify sign-ins and sensitive changes.')+'</p>'+
  '<details class="security-details" id="authenticator-details" hidden><summary>'+tr('启用验证器','Set up an authenticator')+'</summary><p>'+tr('启用后，登录和重要操作将使用验证器动态码代替邮箱验证码。请先验证当前账号。','Your authenticator will replace email codes for sign-in and sensitive changes. First, verify your account.')+'</p>'+
  securityForm('authenticator-setup-form','/api/account/authenticator/setup',currentCredentials('enable_mfa'),tr('继续设置','Continue setup'))+'</details>'+
  '<details class="security-details" id="reauthentication"><summary>'+tr('重新验证身份','Verify your identity')+'</summary><p>'+tr('验证后，您可以管理设备、结束其他会话或导出工作区资料。验证结果在 10 分钟内有效。','Verify to manage devices and sessions or export your data. Verification lasts 10 minutes.')+'</p>'+
  securityForm('reauthenticate-form','/api/account/reauthenticate',currentCredentials('reauthenticate'),tr('立即验证','Verify identity'))+'</details>'+
  '<details class="security-details"><summary>'+tr('更改密码','Change password')+'</summary><p>'+tr('更改后，所有登录会话都会结束。','Changing your password ends all active sign-in sessions.')+'</p>'+
  securityForm('password-change-form','/api/account/password/change',currentCredentials('password')+password('newPassword',tr('新密码','New password'))+password('newPasswordAgain',tr('确认新密码','Confirm new password')),tr('更改密码并退出会话','Change password and sign out'))+'</details>'+
  '<details id="email-change-details" class="security-details" hidden><summary>'+tr('更改邮箱','Change email address')+'</summary><p>'+tr('先确认账号凭据，再验证新邮箱。原邮箱会收到安全通知，更改后所有当前登录会话结束。','Confirm your credentials, then verify your new address. Your old address is notified and current sessions end after the change.')+'</p>'+
  securityForm('email-change-request-form','/api/account/email/request',addressField()+currentCredentials('email'),tr('发送验证邮件','Send verification email'))+
  '<section id="email-confirm-panel" hidden><h3 id="email-confirm-heading" tabindex="-1">'+tr('验证新邮箱','Verify new email')+'</h3><p>'+tr('使用最新的六位验证码。验证码有效期为十分钟。','Use the latest six-digit code within ten minutes.')+'</p>'+
  securityForm('email-change-confirm-form','/api/account/email/confirm',field(tr('邮箱验证码','Email verification code'),'<input name="code" class="verification-code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" required>'),tr('确认邮箱变更','Confirm email change'))+'</section></details>'+
  '<details class="security-details security-history"><summary>'+tr('近期账号活动','Recent account activity')+'</summary><ul id="security-events"></ul></details></div></section>';
}
// Keep the forms mounted so that moving between sections never resets input.
const accountIndex = [
 ['security-heading', tr('账号安全','Security')],
 ['preferences-heading', tr('个人偏好','Preferences')],
 ['sessions-heading', tr('登录会话','Sessions')],
 ['device-heading', tr('离线设备','Offline devices')],
 ['data-heading', tr('数据与账号','Account data')],
 ['/support', tr('支持工单','Support tickets')],
].map(([id, label]) => '<a href="' + (id.startsWith('/') ? id : '#' + id) + '">' + label + '</a>').join('');
const account='<h1 id="account-title">'+tr('账号与安全','Account and security')+'</h1><p id="account-state" role="status">'+tr('正在确认会话…','Checking your session…')+'</p><a id="account-signin" href="/login" hidden>'+tr('前往登录','Sign in')+'</a><section id="account-panel" hidden>'+
 '<nav class="account-index" aria-labelledby="account-title">'+accountIndex+'</nav><div class="account-sections">'+
 accountSecurityPanel()+
 '<form id="preferences-form" method="post" action="/api/account/preferences"><h2 id="preferences-heading" tabindex="-1">'+tr('个人偏好','Preferences')+'</h2>'+
 field(tr('显示名称','Display name'),'<input name="displayName" maxlength="120">')+
 field(tr('账号与邮件语言','Account and email language'),'<select name="locale"><option value="zh">中文</option><option value="en">English</option></select>')+
 organizingPreference+
 '<button>'+tr('保存偏好','Save preferences')+'</button><a href="/onboarding">'+tr('设置工作区名称与整理偏好','Review workspace preferences')+'</a></form>'+
 '<section class="account-section" aria-labelledby="sessions-heading"><h2 id="sessions-heading" tabindex="-1">'+tr('登录会话','Sessions')+'</h2><p>'+tr('如需退出其他设备或结束所有会话，请先验证身份。','Verify your identity before ending other sessions or signing out everywhere.')+'</p>'+
 '<div id="sessions"></div><div class="account-actions">'+
 '<form id="account-logout" method="post" action="/api/auth/logout"><button class="secondary">'+tr('退出当前会话','Sign out')+'</button></form>'+
 '<form id="account-logout-all" method="post" action="/api/auth/logout-all"><button class="secondary">'+tr('退出所有会话','Sign out everywhere')+'</button></form></div></section>'+
 '<section class="account-section" aria-labelledby="device-heading"><h2 id="device-heading" tabindex="-1">'+tr('离线设备','Offline devices')+'</h2>'+
 '<p>'+tr('撤销设备授权后，服务器会在该设备下次联网时拒绝同步。设备离线期间，本机副本可能仍可使用。','Revoking a device blocks sync when it next connects. Its local copy may remain accessible while the device is offline.')+'</p>'+
 '<p id="device-state" role="status"></p><ul id="devices" class="device-list"></ul><button id="refresh-devices" type="button" class="secondary" hidden>'+tr('重新加载设备','Reload devices')+'</button>'+
 '<button id="more-devices" type="button" class="secondary" hidden>'+tr('查看更多设备','More devices')+'</button></section>'+
 '<section class="account-section" aria-labelledby="data-heading"><h2 id="data-heading" tabindex="-1">'+tr('数据与账号状态','Data and account status')+'</h2><p><a href="/account/export">'+tr('导出工作区数据','Export workspace data')+'</a></p>'+
 '<details id="close-account-details" class="security-details" hidden><summary>'+tr('停用账号','Deactivate account')+'</summary><p>'+tr('停用账号后，所有会话和同步授权将被撤销。您的资料将保留，验证身份后可重新启用账号。离线设备可能仍可访问本机资料。','Deactivation revokes all sessions and sync authorization. Your data is retained. Verify your identity to reactivate your account. Offline copies may remain accessible on disconnected devices.')+'</p>'+
 securityForm('close-account-form','/api/account/close',currentCredentials('close')+'<label class="check"><input name="confirmClosure" type="checkbox" required>'+tr('我确认停用此账号','I confirm that I want to deactivate this account')+'</label>',tr('确认停用账号','Deactivate account'))+'</details></section></div></section>'+mfa(true);
const onboarding='<h1>'+tr('设置工作区','Set up your workspace')+'</h1><p id="onboarding-state" role="status">'+tr('正在载入引导…','Loading your first steps…')+'</p><form id="onboarding-form" method="post" action="/api/account/onboarding" hidden>'+
 '<section id="onboarding-name"><h2 tabindex="-1">'+tr('设置名称','Choose display names')+'</h2>'+
 field(tr('显示名称','Display name'),'<input name="displayName" maxlength="120">')+
 field(tr('工作区名称','Workspace name'),'<input name="workspaceName" maxlength="120">')+'</section>'+
 '<section id="onboarding-organize" hidden><h2 tabindex="-1">'+tr('选择整理方式','Choose an organizing preference')+'</h2>'+
 organizingPreference+'</section>'+
 '<section id="onboarding-ready" hidden><h2 tabindex="-1">'+tr('工作区设置完成','Your workspace is ready')+'</h2><p>'+tr('您可以随时在「账号与安全」中更改设置。','You can change these preferences anytime in Account and security.')+'</p></section>'+
 '<button id="onboarding-next">'+tr('继续','Continue')+'</button><button id="skip-onboarding" class="secondary" type="button">'+tr('跳过并进入工作区','Skip and open workspace')+'</button></form>';
const admin='<p class="eyebrow">RESTRICTED ADMINISTRATION</p><h1>'+tr('邀请与账号管理','Invitations and account access')+'</h1><p class="boundary">'+tr('管理员只管理邀请与访问状态，不能查看私人资料或模拟登录。真实邮件未启用。','Administrators cannot inspect private materials or impersonate users. Real mail delivery is disabled.')+'</p><p><a href="/admin/support">支持工单 / Support</a></p><p id="admin-state">'+tr('正在验证权限…','Checking access…')+'</p><section id="admin-panel" hidden><form id="invite-form" method="post" action="/api/admin/invitations/create"><h2>'+tr('主动邀请','Invite')+'</h2>'+mailbox()+field(tr('原因','Reason'),'<input name="reason" maxlength="1000" required>')+'<button>'+tr('创建邀请','Create invitation')+'</button></form><button id="refresh" type="button">'+tr('刷新列表','Refresh lists')+'</button><section><h2>'+tr('申请','Applications')+'</h2><div id="applications"></div></section><section><h2>'+tr('邀请','Invitations')+'</h2><div id="invitations"></div></section><section><h2>'+tr('账号','Accounts')+'</h2><div id="accounts"></div></section></section>';
const accessTitles = {register:'创建账号',apply:'申请访问',resume:'继续设置验证器',recover:'重置密码',reactivate:'恢复账号访问',account:'账号与安全',onboarding:'设置工作区',admin:'邀请与账号管理'};
const accessFlow = new Set(['register','resume','recover','reactivate','onboarding']);
function shell(kind, release, content) {
 const focused = accessFlow.has(kind);
 const deviceScript = kind === 'register' ? `<script defer src="/assets/release/${release}/device-access.js"></script>` : '';
 const qrScript = ['register', 'account', 'resume', 'recover'].includes(kind) ? `<script defer src="/assets/authenticator-qr.js?v=${release}"></script>` : '';
 return `<!doctype html><html lang="zh-CN" data-locale="zh" data-page="${kind}" data-eremite-release="${release}"><head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow"><title>${accessTitles[kind]} · Eremite</title><link rel="stylesheet" href="/assets/access.css?v=${release}">${brandAssets(release, { identity: focused, motion: true })}${deviceScript}${qrScript}<script defer src="/assets/access.js?v=${release}"></script>
  </head><body class="access-body${focused?' access-flow':''}">${accessHeader(release, `<a href="${focused?'/help':'/workspace'}">${focused?tr('帮助中心','Help'):tr('返回工作区','Back to workspace')}</a><button id="language-toggle" type="button" lang="en">English</button>`)}
  <main class="access-main">${focused ? wordmark : ''}<div id="notice" role="status" aria-live="polite" aria-atomic="true"></div>${focused&&kind!=='register'?`<article class="registration-card">${content}${['reactivate','onboarding'].includes(kind)?'':`<p class="registration-actions"><a href="/login">${tr('返回登录','Back to sign in')}</a></p>`}</article>`:content}</main>${identityBackdrop}</body></html>`;
}
export function renderAccessWeb(asset,artifactRoot,{release,policy={}}={}){
 if(!/^[0-9a-f]{64}$/u.test(release??''))throw Object.assign(new Error('cloud_client_identity_unavailable'),{code:'cloud_client_identity_unavailable',status:503});
 if(asset==='authenticator-qr')return{type:'text/javascript; charset=utf-8',body:readFileSync(path.join(artifactRoot,'cloud/web/vendor/qrcode-generator.js'))};
 if(asset==='access-script')return{type:'text/javascript; charset=utf-8',body:readFileSync(path.join(artifactRoot,'cloud/web/access-client.js'))};
 if(asset==='access-style')return{type:'text/css; charset=utf-8',body:readFileSync(path.join(artifactRoot,'cloud/web/access.css'))};
 const content={register:register(policy),apply:application(policy),resume:resume(policy),recover:recover(policy),reactivate,account,onboarding,admin}[asset];
 if(!content)throw Object.assign(new Error('capability_disabled'),{code:'capability_disabled',status:403});
 return{type:'text/html; charset=utf-8',body:shell(asset,release,content)};
}
