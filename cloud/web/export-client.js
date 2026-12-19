const get = id => document.getElementById(id);
const copy = {
  zh: { back: '返回账号设置', title: '导出工作区数据', scope: '导出包含已同步的资料、历史版本原件、专案、行动、标签、AI 对话和工具记录。仅保存在设备、尚未同步的内容需先同步。', format: '使用任意支持 TAR 的工具解开下载档案。文件会从服务器流式传输。导出期间请暂停修改工作区。', download: '下载 TAR 档案', login: '退出并重新验证', signin: '请登录并通过两步验证后继续。', old: '此操作需要十分钟内完成两步验证。', ready: '下载已开始。请确认下载完成且档案内包含 complete.json。', busy: '当前有其他导出正在运行，请稍后再试。', failed: '暂时无法准备导出，请稍后重试。' },
  en: { back: 'Account settings', title: 'Export workspace data', scope: 'Export synced records, historical originals, projects, actions, tags, AI conversations and tool history. Sync any changes that are still on your devices first.', format: 'Open the download with an app that supports TAR. The server streams the archive. Pause edits to your workspace while the export runs.', download: 'Download TAR archive', login: 'Sign out and verify again', signin: 'Sign in and complete two-step verification to continue.', old: 'This action requires two-step verification within the last ten minutes.', ready: 'Download started. Wait for it to finish and check that the archive includes complete.json.', busy: 'Another export is running. Try again in a moment.', failed: 'The export is unavailable right now. Try again later.' },
};
let locale = /^zh(?:-|$)/iu.test(navigator.language) ? 'zh' : 'en';
let message;
let session;
let verifyByEmail = false;
let retryAt = 0, cooldown;
const labels = ['back', 'title', 'scope', 'format', 'download', 'login'];
const securityCopy = {
  zh: { login: '前往登录', password: '当前密码', totp: '验证器动态码', email: '邮箱验证码', send: '发送验证码', sent: '请查收账号邮箱中的验证码。验证码在 5 分钟内有效。', limited: '请求过于频繁，请稍后重试。', verify: '验证身份', denied: '验证未通过。请检查密码并使用最新的验证码。' },
  en: { login: 'Sign in', password: 'Current password', totp: 'Authenticator code', email: 'Email verification code', send: 'Send code', sent: 'Check your account email. The code expires in five minutes.', limited: 'Too many requests. Please try again later.', verify: 'Verify identity', denied: 'Verification failed. Check your password and use the latest code.' },
};

function render() {
  document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
  document.title = copy[locale].title + ' · Eremite';
  for (const id of labels) get(id).textContent = copy[locale][id];
  const security = securityCopy[locale];
  get('login').textContent = security.login;
  get('password-label').textContent = security.password;
  get('totp-label').textContent = verifyByEmail ? security.email : security.totp;
  get('request-code').textContent = security.send;
  get('verify').textContent = security.verify;
  get('status').textContent = message ? copy[locale][message] ?? security[message] : '';
}
function announce(value) { message = value; render(); }
get('locale').addEventListener('click', () => { locale = locale === 'zh' ? 'en' : 'zh'; render(); });
render();

async function loadSession() {
  try {
    const response = await fetch('/api/session', { cache: 'no-store', redirect: 'error' });
    if (!response.ok) { get('login').hidden = false; announce('signin'); return; }
    session = await response.json();
    get('download').disabled = false;
  } catch { announce('failed'); }
}

function send(path, body) {
  return fetch(path, { method: 'POST', cache: 'no-store', redirect: 'error',
    headers: { 'Content-Type': 'application/json', 'X-Eremite-CSRF': session.csrfToken, 'X-Eremite-Client-Release': document.documentElement.dataset.eremiteRelease },
    body: JSON.stringify(body),
  });
}

async function download() {
  get('download').disabled = true;
  try {
    const response = await send('/api/account/export/prepare', { confirmed: true });
    if (response.ok) {
      location.assign('/api/account/export/archive');
      announce('ready');
    } else if (response.status === 401) {
      get('login').hidden = false;
      announce('signin');
    } else if (response.status === 403) {
      const security = await fetch('/api/account/security', { cache: 'no-store', redirect: 'error' });
      if (!security.ok) { announce('failed'); return; }
      verifyByEmail = (await security.json()).signInMethod === 'email';
      get('totp').name = verifyByEmail ? 'emailCode' : 'totp';
      get('verification-input').classList.toggle('mail-proof', verifyByEmail);
      get('request-code').hidden = !verifyByEmail;
      get('reauth').hidden = false;
      get('password').focus();
      announce('old');
    } else announce(response.status === 429 ? 'busy' : 'failed');
  } catch { announce('failed'); }
  finally { get('download').disabled = false; }
}
get('download').addEventListener('click', download);

get('request-code').addEventListener('click', async event => {
  const button = event.currentTarget;
  if (!verifyByEmail || button.disabled || get('verify').disabled || Date.now() < retryAt) return;
  button.disabled = true;
  get('verify').disabled = true;
  try {
    const response = await send('/api/account/verification/request', { action: 'reauthenticate' });
    if (!response.ok) { announce(response.status === 429 ? 'limited' : 'failed'); return; }
    get('totp').value = '';
    get('totp').focus();
    retryAt = Date.now() + 60_000;
    announce('sent');
  } catch { announce('failed'); }
  finally {
    get('verify').disabled = false;
    function tick() {
      const seconds = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
      button.disabled = seconds > 0;
      button.textContent = seconds ? (locale === 'zh' ? '重发（' + seconds + ' 秒）' : 'Resend in ' + seconds + 's') : securityCopy[locale].send;
      if (seconds) cooldown = setTimeout(tick, 1000);
    }
    tick();
  }
});
window.addEventListener('pagehide', () => {
  clearTimeout(cooldown);
  session = undefined;
  get('reauth').reset();
  get('reauth').hidden = true;
});
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });

get('reauth').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  get('verify').disabled = true;
  try {
    const response = await send('/api/account/reauthenticate', Object.fromEntries(new FormData(form)));
    form.reset();
    if (!response.ok) { announce(response.status === 429 ? 'limited' : 'denied'); get('password').focus(); return; }
    form.hidden = true;
    await download();
  } catch { form.reset(); announce('failed'); }
  finally { get('verify').disabled = false; }
});
void loadSession();
