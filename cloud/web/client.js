'use strict';
// Business drafts live only in this page's memory. No offline write queue or body storage.
const $ = id => document.getElementById(id);
const state = { csrf: null, principal: null, view: 'projects', project: undefined, folder: null, folderName: '根目录', trash: false, cursor: null, search: { query: '', types: '', tagId: '' }, challenge: null, enrollment: null, dirty: false, stale: false };
let sessionEpoch = 0, renderEpoch = 0;
let logoutPending = false;
const pendingRequests = new Set();

let allowNextPageUnload = false, resumeValidation = null, staleWarningMounted = false;
const clientRelease = document.documentElement?.dataset?.eremiteRelease ?? '';
const productEntry = document.documentElement?.dataset?.eremiteEntry === 'product';
const authText = (zh, en) => document.documentElement?.dataset?.authLocale === 'en' ? en : zh;
// Only keep the current challenge's device preparation in memory, never in a
// URL, cookie, or persistent web storage. It expires with the login challenge.
const loginChallenge = (() => {
    let prepare, expiry, cooldown, resendAt = 0;
    const isEmail = () => $('mfa-form').dataset.method === 'email';
    function clear() {
        prepare = undefined;
        state.challenge = null;
        clearTimeout(expiry);
        clearTimeout(cooldown);
        $('resend-login').disabled = true;
    }
    function refreshResend() {
        clearTimeout(cooldown);
        const seconds = Math.max(0, Math.ceil((resendAt - Date.now()) / 1000));
        const button = $('resend-login');
        button.disabled = !state.challenge || seconds > 0;
        button.textContent = seconds ? authText('重新发送（' + seconds + ' 秒）', 'Resend in ' + seconds + 's') : authText('重新发送', 'Resend code');
        if (state.challenge && seconds > 0) cooldown = setTimeout(refreshResend, 1000);
    }
    function waitToResend() {
        resendAt = Date.now() + 60_000;
        refreshResend();
    }
    function begin(result, password) {
        clear();
        state.challenge = result.challengeToken;
        $('mfa-form').dataset.method = result.method === 'email' ? 'email' : 'authenticator';
        $('use-recovery').disabled = isEmail();
        if (isEmail()) waitToResend();
        if (productEntry && globalThis.EremiteDevice) prepare = response => globalThis.EremiteDevice.prepare(password, response);
        expiry = setTimeout(() => {
            clear();
            $('mfa-form').totp.value = '';
            $('mfa-form').recoveryCode.value = '';
            $('mfa-form').querySelector('button').disabled = true;
            note(authText('验证已超时，请返回登录后重试。', 'Verification expired. Return to sign in and try again.'), true);
        }, 5 * 60_000);
    }
    async function finish(result) {
        const run = prepare;
        clear();
        if (result.authenticated && run) await run(result);
    }
    return { begin, clear, finish, isEmail, waitToResend };
})();
function setAuthLocale(locale) {
    if (!document.documentElement?.dataset) return;
    document.documentElement.dataset.authLocale = locale;
    document.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN';
    const toggle = $('auth-language-toggle');
    if (toggle) {
        toggle.textContent = locale === 'en' ? '简体中文' : 'English';
        toggle.lang = locale === 'en' ? 'zh-CN' : 'en';
    }
}
function setPasswordVisibility(visible) {
    const toggle = $('reveal-login-password');
    if (toggle) toggle.checked = visible;
    $('login-form').password.type = visible ? 'text' : 'password';
}
function useRecoveryCode(enabled) {
    const form = $('mfa-form');
    enabled = enabled && !loginChallenge.isEmail();
    $('use-recovery').checked = enabled;
    $('mfa-label').hidden = enabled;
    $('recovery-label').hidden = !enabled;
    $('recovery-warning').hidden = !enabled;
    $('mfa-instruction').hidden = enabled;
    form.totp.disabled = enabled;
    form.totp.required = !enabled;
    form.recoveryCode.disabled = !enabled;
    form.recoveryCode.required = enabled;
    (enabled ? form.totp : form.recoveryCode).value = '';
}
function authProblem(error, phase) {
    if (error.code === 'stale_response') return;
    let message;
    switch (error.code) {
    case 'identity_invalid':
        message = phase === 'password'
            ? authText('账号或密码不正确，请重新输入。', 'Sign-in failed. Check your account and password.')
            : loginChallenge.isEmail() ? authText('验证码无效或已过期。请使用最新邮件中的验证码，或返回登录。', 'The code is invalid or expired. Check the latest email or sign in again.')
            : authText('身份验证未通过。请使用最新的动态验证码或有效的恢复码。', 'Verification failed. Use a fresh authenticator code or an unused recovery code.');
        break;
    case 'access_mail_limited': message = authText('验证码发送过于频繁，请稍后重试。', 'Too many code requests. Try again later.'); break;
    case 'capability_invalid': message = authText('验证码无效或已过期，请返回登录后重试。', 'The code is invalid or expired. Return to sign in and try again.'); break;
    case 'identity_limited': message = authText('尝试次数过多，请稍后再试。', 'Too many attempts. Try again later.'); break;
    case 'identity_busy':
    case 'cloud_session_busy':
    case 'cloud_storage_busy': message = authText('服务暂时繁忙，请稍后再试。', 'The service is busy. Try again later.'); break;
    case 'network_unavailable':
    case 'response_unavailable': message = authText('暂时无法确认结果。请检查网络后再试。', 'We could not confirm the result. Check your connection and try again.'); break;
    default: problem(error); return;
    }
    note(message, true);
}
function isBusinessWrite(path, method) { return method === 'POST' && (path.startsWith('/api/core/') || path.startsWith('/api/files/') || path.startsWith('/api/tools/')); }
function markClientStale() {
    state.stale = true;
    if (typeof window.dispatchEvent === 'function' && typeof Event === 'function')
        window.dispatchEvent(new Event('eremite-client-stale'));
    if (!productEntry && $('editor-body').childElementCount && !staleWarningMounted) {
        staleWarningMounted = true;
        const warning = node('p', '服务已更新。当前输入仍在本页，请先复制需要保留的内容，再明确更新页面。', 'update-warning');
        warning.append(button('复制后更新页面', () => reloadPageForUpdate()));
        $('editor-body').append(warning);
    }
}
function reloadPageForUpdate() {
    if (state.enrollment) { note('验证器设置尚未完成。请先完成登记并保存恢复码，再更新页面。', true); return false; }
    if (logoutPending || activeFileTransfers.size || pendingRequests.size) {
        note('仍有请求尚未确认。请等待结果或查询本次操作状态后再更新，页面不会重放写入。', true);
        return false;
    }
    if (state.dirty && !confirm('服务已更新。请先复制尚未保存的输入；确认放弃这些输入并刷新页面？'))
        return false;
    allowNextPageUnload = true;
    setTimeout(() => { allowNextPageUnload = false; }, 2000);
    window.location.reload();
    return true;
}
function lockProtectedViewForResume() {
    if (!state.principal || logoutPending)
        return false;
    invalidateRequests();
    state.csrf = null;
    $('auth').hidden = true;
    if (!productEntry) {
        $('app').hidden = true;
        if ($('editor').open) $('editor').close();
    }
    $('connection').textContent = '正在重新确认会话…';
    return true;
}
async function revalidatePageSession() {
    if (!state.principal || logoutPending || resumeValidation)
        return resumeValidation;
    lockProtectedViewForResume();
    const operation = activate().catch(error => {
        if (error.code === 'stale_response')
            return;
        showAuth();
        note(error.status === 401 ? '会话已失效。未保存输入仍在本页，请重新验证同一账户后继续。' : '暂时无法确认会话。未保存输入仍在本页，页面不会恢复未验证的访问或重放写入。', true);
    });
    resumeValidation = operation;
    try { await operation; }
    finally { if (resumeValidation === operation) resumeValidation = null; }
}

const activeFileTransfers = new Set(), filePreviews = new Set(), previewControllers = new Set();
function staleResponse() { return Object.assign(new Error('stale response discarded'), { code: 'stale_response' }); }
function invalidateRequests() { disposeFilePreviews(); sessionEpoch++; renderEpoch++; for (const controller of pendingRequests)
    controller.abort(); pendingRequests.clear(); }
const labels = { draft: '草稿', active: '进行中', done: '已完成', cancelled: '已取消', archived: '已归档', inbox: '新资料', processed: '已处理', low: '低', normal: '普通', high: '高' };
const messages = { cloud_client_stale: '服务版本已更新，尚未保存的输入仍保留。请先复制输入，再明确更新页面；旧页面不会重放写入。', cloud_session_busy: '服务暂时繁忙，请保留输入后重试。', cloud_storage_busy: '服务暂时繁忙，请保留输入后重试。', file_too_large: '文件超过 512 MiB 或安全文本上限。', file_text_too_large: '文本超过 5 MiB 编辑上限，可下载后处理。', file_quota_exceeded: '工作区文件配额不足；历史版本和等待安全回收的文件也计入用量。', file_insufficient_space: '服务器磁盘空间不足，操作未发布。请联系 owner 检查空间后再试。', file_upload_busy: '文件接收资源繁忙；每个工作区同时接收一个文件，请稍后再试。', file_read_busy: '预览或下载资源繁忙，请稍后再试。', file_sha_mismatch: '收到的文件 SHA-256 不匹配，文件未发布。', file_length_mismatch: '传输长度不完整，文件未发布。', file_upload_timeout: '文件传输超时；请查询操作结果后再决定重试。', file_idempotency_conflict: '本次操作标识对应的文件或选项已改变。请关闭并重新建立上传操作。', file_not_editable: '仅 TXT 和 Markdown 文本文件可直接编辑。', file_unrepresentable_text: '原编码无法表示输入字符。请保留输入，并明确选择转换为 UTF-8 后重试。', file_integrity_error: '文件完整性检查未通过，服务端拒绝继续操作。', file_trashed: '资料已在回收站，请先恢复资料。', mixed_projects: '元数据规则只接受同一专案内的资料。', project_mismatch: '元数据规则目标专案必须与来源资料一致。', revision_conflict: '资料已被其他页面更新。请保留当前输入，刷新核对后重新编辑。', name_conflict: '名称已存在，请换一个名称。', not_found: '对象不存在或当前不可访问。', identity_reauthentication_required: '此操作需要重新登录并完成双因子验证。', identity_limited: '尝试过于频繁，请稍后再试。', identity_busy: '认证繁忙，请稍后再试。', identity_invalid: '验证未通过。请检查密码或代码；已使用的验证器代码不能再次使用。', identity_required: '会话已失效，请重新登录。', identity_csrf_invalid: '页面验证已失效，请刷新并重新登录。', capability_disabled: '此能力在当前 Cloud 版本中不可用。', draft_confirmation_required: '草稿需要单独确认才能启用。', project_unavailable: '目标专案不可接收新成员。', invalid_cursor: '分页位置已失效，请从第一页重新查找。' };
function node(tag, text, className) { const el = document.createElement(tag); if (text !== undefined && text !== null)
    el.textContent = String(text); if (className)
    el.className = className; return el; }
function note(text, error = false) { $('notice').textContent = text; $('notice').className = error ? 'error' : 'ok'; }
function problem(error) { if (error.code === 'stale_response')
    return; if (error.code === 'cloud_client_stale') markClientStale(); note(messages[error.code] ?? error.message ?? '操作未完成，请刷新核对后重试。', true); if (error.code === 'identity_reauthentication_required')
    $('notice').append(button('重新验证', async () => { await request('/api/auth/logout', { method: 'POST', body: {} }); state.csrf = null; showAuth(); $('login-form').hidden = false; $('mfa-form').hidden = true; })); }
function button(text, action, className) { const el = node('button', text, className); el.type = 'button'; el.addEventListener('click', async () => { el.disabled = true; try {
    await action();
}
catch (error) {
    problem(error);
}
finally {
    el.disabled = false;
} }); return el; }
function option(select, value, text) { const el = node('option', text); el.value = value; select.append(el); return el; }
function field(form, name, title, { type = 'text', value = '', required = false, maxLength, options } = {}) { const label = node('label', title); const input = options ? document.createElement('select') : document.createElement(type === 'textarea' ? 'textarea' : 'input'); input.name = name; if (!options && type !== 'textarea')
    input.type = type; if (options)
    for (const [key, text] of options)
        option(input, key, text); input.value = value ?? ''; input.required = required; if (maxLength)
    input.maxLength = maxLength; label.append(input); form.append(label); return input; }
function cleanEditor(force = false) { if (!force && state.dirty && !confirm('放弃当前尚未保存的输入？'))
    return false; for (const transfer of activeFileTransfers) transfer.abort(); disposeFilePreviews(); state.dirty = false; $('editor').close(); $('editor-body').replaceChildren(); staleWarningMounted = false; return true; }
function openEditor(title) { if (!cleanEditor())
    return null; $('editor-title').textContent = title; const form = document.createElement('form'); form.method = 'post'; form.action = '/'; $('editor-body').append(form); form.addEventListener('input', () => { state.dirty = true; }); $('editor').showModal(); return form; }
function saveForm(form, work, text = '保存') { const save = node('button', text, 'primary'); save.type = 'submit'; form.append(save); form.addEventListener('submit', async (event) => { event.preventDefault(); if (!form.reportValidity())
    return; const epoch = sessionEpoch; save.disabled = true; try {
    await work();
    if (epoch !== sessionEpoch)
        throw staleResponse();
    if (form.parentElement === $('editor-body'))
        cleanEditor(true);
    note('已保存。当前尚未提交的其他编辑内容会继续保留。');
    await render();
}
catch (error) {
    problem(error);
}
finally {
    save.disabled = false;
} }); }
async function request(path, { method = 'GET', body } = {}) {
    const epoch = sessionEpoch, controller = new AbortController();
    pendingRequests.add(controller);
    const timeout = setTimeout(() => controller.abort(), 20000);
    try {
        if (state.stale && isBusinessWrite(path, method)) throw Object.assign(new Error(messages.cloud_client_stale), { code: 'cloud_client_stale' });
        const result = await fetch(path, { method, credentials: 'same-origin', cache: 'no-store', signal: controller.signal, headers: { ...(method === 'POST' ? { 'X-Eremite-Client-Release': clientRelease } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json', ...(state.csrf ? { 'X-Eremite-CSRF': state.csrf } : {}) }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        let value;
        try {
            value = await result.json();
        }
        catch {
            if (epoch !== sessionEpoch)
                throw staleResponse();
            throw Object.assign(new Error('服务暂不可用，操作结果尚未确认。'), { code: 'response_unavailable' });
        }
        if (epoch !== sessionEpoch)
            throw staleResponse();
        if (!result.ok) {
            if (value.code === 'cloud_client_stale') markClientStale();
            const error = Object.assign(new Error(messages[value.code] ?? '请求未完成，请检查输入或刷新核对。'), { code: value.code, status: result.status });
            if (result.status === 401 && (path.startsWith('/api/core/') || path.startsWith('/api/files/') || path.startsWith('/api/tools/')))
                showAuth();
            throw error;
        }
        return value;
    }
    catch (error) {
        if (epoch !== sessionEpoch)
            throw staleResponse();
        if (typeof error.code === 'string')
            throw error;
        throw Object.assign(new Error('网络不可用，操作结果尚未确认。请联网刷新核对，页面不会自动重放写入。'), { code: 'network_unavailable' });
    }
    finally {
        clearTimeout(timeout);
        pendingRequests.delete(controller);
    }
}
function core(owner, operation, input = {}, write = false) { const path = '/api/core/' + owner + '/' + operation; if (write)
    return request(path, { method: 'POST', body: input }); const query = new URLSearchParams(); for (const [key, value] of Object.entries(input))
    if (value !== undefined)
        query.set(key, value === null ? 'null' : Array.isArray(value) ? value.join(',') : String(value)); return request(path + '?' + query); }
function revision(row) { return { id: row.id, expectedRevision: row.revision }; }
async function mutate(owner, operation, input, message) { if (message && !confirm(message))
    return; await core(owner, operation, input, true); note('操作已完成。'); await render(); }
function showAuth() {
    state.csrf = null;
    invalidateRequests();
    for (const id of ['login-form', 'mfa-form', 'enrollment-form'])
        $(id).querySelector('button').disabled = false;
    $('auth').hidden = false;
    $('connection').textContent = '需要登录';
    if (!productEntry) {
        for (const id of ['account-link', 'onboarding-link', 'app', 'logout', 'logout-all'])
            if ($(id)) $(id).hidden = true;
        if ($('editor').open) $('editor').close();
    }
}
async function activateLifecycle(){
    if(document.documentElement?.dataset?.eremiteLifecycle!=='1')return true;
    const preferences=await request('/api/account/preferences');
    const locale=preferences.locale==='en'?'en':'zh';setAuthLocale(locale);
    for(const id of ['account-link','onboarding-link'])if($(id))$(id).hidden=false;
    if(locale==='en'){
      const labels={projects:'Projects & folders',inbox:'Materials',actions:'Actions',tags:'Tags',search:'Search'};
      for(const button of document.querySelectorAll('[data-view]'))if(labels[button.dataset.view])button.textContent=labels[button.dataset.view];
      if($('account-link'))$('account-link').textContent='Account & security';if($('onboarding-link'))$('onboarding-link').textContent='First steps';
    }
    const onboarding=await request('/api/account/onboarding');
    if(!onboarding.completed&&!onboarding.skipped){if(state.dirty||activeFileTransfers.size){note('首次引导可稍后继续；当前输入与传输已保留。 / Finish onboarding after saving your current work.');return true;}window.location.assign('/onboarding');return false;}
    return true;
}
async function activate() { const session = await request('/api/session'); const principal = JSON.stringify(session.principal); if (state.principal && state.principal !== principal) {
    invalidateRequests();
    state.project = undefined;
    state.folder = null;
    state.folderName = '根目录';
    state.search = { query: '', types: '', tagId: '' };
    state.view = 'projects';
    state.cursor = null;
    state.trash = false;
    if (!productEntry) {
        cleanEditor(true);
        $('editor-title').textContent = '';
        $('scope').replaceChildren();
        $('content').replaceChildren();
    }
} state.principal = principal; state.csrf = session.csrfToken; $('auth').hidden = true; $('connection').textContent = '已连接私人工作区'; $('login-form').password.value = ''; $('mfa-form').totp.value = ''; $('mfa-form').recoveryCode.value = ''; state.challenge = null; if(!await activateLifecycle())return;
    if (productEntry) { window.location.replace('/workspace'); return; }
    $('app').hidden = false; $('logout').hidden = false; $('logout-all').hidden = false; await render(); if (state.dirty && $('editor-body').childElementCount && !$('editor').open)
    $('editor').showModal(); }
function resetAuthForms() {
    loginChallenge.clear();
    $('login-form').setAttribute('aria-busy', 'false');
    $('mfa-form').setAttribute('aria-busy', 'false');
    $('login-form').login.value = '';
    $('login-form').password.value = '';
    setPasswordVisibility(false);
    $('mfa-form').totp.value = '';
    $('mfa-form').recoveryCode.value = '';
    $('enrollment-form').totp.value = '';
    $('enrollment-form').ack.checked = false;
    useRecoveryCode(false);
    $('login-form').hidden = false;
    $('mfa-form').hidden = true;
    $('enrollment').hidden = true;
}
async function logout(all = false) {
    if (logoutPending)
        return;
    const confirmation = all
        ? (state.dirty ? '撤销全部设备的会话，并在退出确认后放弃尚未保存的输入？' : '确认撤销全部设备的会话？')
        : (state.dirty ? '退出确认后放弃尚未保存的输入？' : null);
    if (confirmation && !confirm(confirmation))
        return;
    logoutPending = true;
    invalidateRequests();
    const attempt = sessionEpoch;
    // Hide private views while the outcome is pending, but retain the actual
    // editor and dirty state until the server confirms the requested logout.
    $('app').hidden = true;
    $('auth').hidden = true;
    if ($('editor').open)
        $('editor').close();
    $('logout').disabled = true;
    $('logout-all').disabled = true;
    $('connection').textContent = '正在确认退出…';
    note('正在确认退出，未保存输入仍保留在本页。');
    try {
        await request('/api/auth/' + (all ? 'logout-all' : 'logout'), { method: 'POST', body: {} });
        if (attempt !== sessionEpoch)
            return;
        state.csrf = null;
        state.principal = null;
        state.project = undefined;
        state.folder = null;
        state.folderName = '根目录';
        state.search = { query: '', types: '', tagId: '' };
        state.view = 'projects';
        state.cursor = null;
        state.trash = false;
        state.challenge = null;
        state.enrollment = null;
        state.dirty = false;
        cleanEditor(true);
        $('editor-title').textContent = '';
        $('content').replaceChildren();
        $('scope').replaceChildren();
        $('enrollment-secret').value = '';
        $('enrollment-codes').value = '';
        resetAuthForms();
        showAuth();
        note(all ? '全部会话已退出。' : '已退出。');
    }
    catch (error) {
        if (error.code === 'stale_response' || attempt !== sessionEpoch)
            return;
        // A lost response may follow a committed revocation. Do not restore
        // authenticated access or replay a write. Keep the draft private until
        // activate() validates the same principal; another principal clears it.
        state.csrf = null;
        state.challenge = null;
        state.enrollment = null;
        $('enrollment-secret').value = '';
        $('enrollment-codes').value = '';
        resetAuthForms();
        showAuth();
        note('退出结果未确认，原会话可能已经在服务端撤销。未保存输入仍保留在本页，请重新验证同一账户后继续。页面不会自动重放退出或保存。', true);
    }
    finally {
        logoutPending = false;
        $('logout').disabled = false;
        $('logout-all').disabled = false;
    }
}
async function projectPicker(form, current = null) {
    const box = node('div', null, 'picker');
    const label = node('label', '归属专案');
    const select = document.createElement('select');
    option(select, '', '未分配专案');
    label.append(select);
    box.append(label);
    form.append(box);
    let cursor;
    const seen = new Set();
    if (current) {
        const row = await core('projects', 'get', { id: current });
        option(select, row.id, row.name + (row.archived_at || row.trashed_at ? '（原归属不可接收新成员）' : ''));
        seen.add(row.id);
        select.value = current;
    }
    const more = button('更多专案', async () => { const page = await core('projects', 'list', { limit: 50, cursor }); for (const row of page.items)
        if (!seen.has(row.id)) {
            option(select, row.id, row.name);
            seen.add(row.id);
        } cursor = page.nextCursor; more.hidden = !cursor; });
    box.append(more);
    await moreAction();
    async function moreAction() { const page = await core('projects', 'list', { limit: 50 }); for (const row of page.items)
        if (!seen.has(row.id)) {
            option(select, row.id, row.name);
            seen.add(row.id);
        } cursor = page.nextCursor; more.hidden = !cursor; }
    return { box, select, value: () => select.value || null };
}
async function locationPicker(form, projectId = null, folderId = null) {
    const project = await projectPicker(form, projectId);
    const caption = node('p');
    const folderSelect = document.createElement('select');
    const navigation = node('div', null, 'picker-nav');
    let folder = folderId, cursor;
    const up = button('上一级', async () => { if (!folder)
        return; const current = await core('folders', 'get', { id: folder }); folder = current.parent_id; state.dirty = true; await load(); });
    const enter = button('进入所选文件夹', async () => { if (!folderSelect.value)
        return; folder = folderSelect.value; state.dirty = true; await load(); });
    const more = button('更多文件夹', async () => { const page = await core('folders', 'list', { projectId: project.value(), parentId: folder, limit: 50, cursor }); for (const row of page.items)
        option(folderSelect, row.id, row.name); cursor = page.nextCursor; more.hidden = !cursor; });
    navigation.append(up, enter, more);
    project.box.append(caption, folderSelect, navigation);
    async function load() { folderSelect.replaceChildren(); option(folderSelect, '', '选择子文件夹'); cursor = null; up.disabled = !folder; enter.disabled = !project.value(); if (!project.value()) {
        folder = null;
        caption.textContent = '当前位置：未分配专案';
        more.hidden = true;
        return;
    } caption.textContent = '当前位置：' + (folder ? (await core('folders', 'get', { id: folder })).name : '专案根目录'); const page = await core('folders', 'list', { projectId: project.value(), parentId: folder, limit: 50 }); for (const row of page.items)
        option(folderSelect, row.id, row.name); cursor = page.nextCursor; more.hidden = !cursor; }
    project.select.addEventListener('change', () => { folder = null; load().catch(problem); });
    await load();
    return { value: () => ({ projectId: project.value(), folderId: folder }) };
}
async function tagPicker(form, currentId) { const select = field(form, 'tag', '标签', { options: [['', '选择标签']], required: true }); let cursor; const seen = new Set(); async function load() { const page = await core('tags', 'list', { limit: 50, cursor }); for (const tag of page.items)
    if (!seen.has(tag.id)) {
        option(select, tag.id, tag.name);
        seen.add(tag.id);
    } cursor = page.nextCursor; more.hidden = !cursor; } const more = button('更多标签', load); form.append(more); await load(); if (currentId && !seen.has(currentId)) {
    const tag = await core('tags', 'get', { id: currentId });
    option(select, tag.id, tag.name);
} if (currentId)
    select.value = currentId; return select; }
async function editProject(row) { const form = openEditor(row ? '编辑专案' : '新建专案'); if (!form)
    return; const name = field(form, 'name', '名称', { value: row?.name, required: true, maxLength: 120 }); const description = field(form, 'description', '说明', { value: row?.description, type: 'textarea', maxLength: 2000 }); saveForm(form, () => core('projects', row ? 'update' : 'create', { ...(row ? revision(row) : {}), name: name.value, description: description.value }, true)); }
async function editFolder(row, move = false) { const form = openEditor(move ? '移动文件夹及其资料' : row ? '重命名文件夹' : '新建文件夹'); if (!form)
    return; if (move) {
    const location = await locationPicker(form, row.project_id, row.parent_id);
    saveForm(form, () => { const target = location.value(); if (!target.projectId)
        throw Error('文件夹必须归属一个专案。'); return core('folders', 'move', { ...revision(row), targetProjectId: target.projectId, targetParentId: target.folderId }, true); });
    return;
} const name = field(form, 'name', '名称', { value: row?.name, required: true, maxLength: 255 }); saveForm(form, () => core('folders', row ? 'rename' : 'create', { ...(row ? revision(row) : { projectId: state.project, parentId: state.folder }), name: name.value }, true)); }
async function editContent(row, move = false) { const form = openEditor(move ? '移动资料' : row ? (row.kind === 'file' ? '编辑文件资料' : '编辑链接资料') : '保存链接资料'); if (!form)
    return; if (move) {
    const location = await locationPicker(form, row.project_id, row.folder_id);
    saveForm(form, () => core('inbox', 'move', { ids: [revision(row)], ...location.value() }, true));
    return;
} const title = field(form, 'title', '标题', { value: row?.title, required: true, maxLength: 500 }); const url = !row ? field(form, 'url', '链接 URL', { type: 'url', required: true, maxLength: 12000 }) : null; const status = row ? field(form, 'status', '状态', { value: row.status, options: [['inbox', '新资料'], ['processed', '已处理'], ['archived', '已归档']] }) : null; const location = row ? null : await locationPicker(form, state.project ?? null, state.folder); saveForm(form, () => core('inbox', row ? 'update' : 'create', row ? { ...revision(row), title: title.value, status: status.value } : { title: title.value, url: url.value, ...location.value() }, true)); }
async function editAction(row, source) { const form = openEditor(row ? '编辑行动' : source ? '从资料建立草稿行动' : '新建行动'); if (!form)
    return; const title = field(form, 'title', '标题', { value: row?.title ?? source?.title, required: true, maxLength: 500 }); const priority = field(form, 'priority', '优先级', { value: row?.priority ?? 'normal', options: [['high', '高'], ['normal', '普通'], ['low', '低']] }); const due = field(form, 'dueDate', '截止日期', { type: 'date', value: row?.due_date ?? '' }); const project = await projectPicker(form, row?.project_id ?? source?.project_id ?? state.project ?? null); const draft = !row && !source ? field(form, 'draft', '创建方式', { options: [['false', '创建为进行中的行动'], ['true', '先保存为草稿']] }) : null; saveForm(form, () => core('actions', row ? 'update' : 'create', { ...(row ? revision(row) : {}), title: title.value, priority: priority.value, dueDate: due.value, projectId: project.value(), ...(!row ? { draft: source ? true : draft.value === 'true', contentItemIds: source ? [source.id] : [] } : {}) }, true)); }
async function actionSources(row) {
    const current = await core('actions', 'get', { id: row.id });
    const form = openEditor('关联行动来源资料');
    if (!form)
        return;
    const selected = new Set(current.contentItemIds ?? []), seen = new Set();
    const list = node('div');
    let cursor;
    form.append(node('p', '最多关联一百条资料。现有关联会保留显示，移除后不会改变原资料。'), list);
    function add(item, existing = false) { if (seen.has(item.id))
        return; seen.add(item.id); const label = node('label', null, 'check'), check = document.createElement('input'); check.type = 'checkbox'; check.checked = selected.has(item.id); check.addEventListener('change', () => { check.checked ? selected.add(item.id) : selected.delete(item.id); state.dirty = true; }); label.append(check, node('span', item.title + (existing ? '（现有关联）' : ''))); list.append(label); }
    for (const id of selected) {
        try {
            add(await core('inbox', 'get', { id }), true);
        }
        catch (error) {
            if (error.status !== 404)
                throw error;
            add({ id, title: '当前不可用的资料' }, true);
        }
    }
    async function load() { const page = await core('inbox', 'list', { limit: 50, cursor }); for (const item of page.items)
        add(item); cursor = page.nextCursor; more.hidden = !cursor; }
    const more = button('更多可用资料', load);
    form.append(more);
    await load();
    saveForm(form, () => { if (selected.size > 100)
        throw Error('最多关联一百条资料。'); return core('actions', 'replaceLinks', { ...revision(current), contentItemIds: [...selected] }, true); });
}
async function editTag(row) { const form = openEditor(row ? '编辑标签' : '新建标签'); if (!form)
    return; const name = field(form, 'name', '名称', { value: row?.name, required: true, maxLength: 64 }); saveForm(form, () => core('tags', row ? 'rename' : 'create', { ...(row ? revision(row) : {}), name: name.value }, true)); }
async function objectTags(type, row) { const form = openEditor('管理标签'); if (!form)
    return; const tags = await core('tags', 'forObject', { type, objectId: row.id }); const current = node('div'); for (const tag of tags) {
    const line = node('div', null, 'toolbar');
    line.append(node('span', tag.name, 'badge'), button('移除', async () => { await core('tags', 'remove', { type, objectId: row.id, tagId: tag.id }, true); line.remove(); note('标签已移除。'); }));
    current.append(line);
} form.append(current); const select = await tagPicker(form); saveForm(form, () => core('tags', 'assign', { type, objectId: row.id, tagId: select.value }, true), '添加标签'); }
function card(row, owner) {
    const item = node('article', null, 'item');
    const top = node('div', null, 'item-top');
    top.append(node('h3', row.name ?? row.title), node('span', labels[row.status] ?? (row.trashed_at ? '回收站' : row.archived_at ? '已归档' : '可用'), 'badge'));
    item.append(top);
    if (row.description)
        item.append(node('p', row.description));
    if (owner === 'inbox' && row.source_url) {
        const line = node('p');
        let safe = false;
        try {
            safe = ['http:', 'https:'].includes(new URL(row.source_url).protocol);
        }
        catch { }
        if (safe) {
            const link = node('a', row.source_url);
            link.href = row.source_url;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            line.append(link);
        }
        else
            line.textContent = row.source_url;
        item.append(line);
    }
    if (owner === 'actions')
        item.append(node('p', (labels[row.priority] ?? '普通') + '优先级' + (row.due_date ? ' · ' + row.due_date : '') + ' · ' + row.source_count + ' 条来源'));
    if (owner === 'tags')
        item.append(node('p', (row.content_count ?? 0) + ' 条资料 · ' + (row.action_count ?? 0) + ' 个行动'));
    const actions = node('div', null, 'row-actions');
    item.append(actions);
    if (row.trashed_at && owner !== 'tags') {
        actions.append(button('恢复', () => mutate(owner, 'restore', revision(row))));
        if (owner === 'inbox' && row.kind === 'file') actions.append(button('永久删除文件', async () => { if (!confirm('永久删除资料与全部版本引用？操作不可撤销，物理文件将在安全等待期后回收。')) return; await fileWrite('delete', { contentId: row.id, expectedRevision: row.revision }); note('文件资料已永久删除。'); await render(); }, 'danger'));
        return item;
    }
    if (owner === 'projects') {
        actions.append(button('打开', async () => { state.project = row.id; state.folder = null; state.folderName = '根目录'; state.trash = false; state.cursor = null; await render(); }), button('编辑', () => editProject(row)), button(row.pinned_at ? '取消置顶' : '置顶', () => mutate(owner, 'pin', { ...revision(row), pinned: !row.pinned_at })), button(row.archived_at ? '取消归档' : '归档', () => mutate(owner, row.archived_at ? 'unarchive' : 'archive', revision(row))));
    }
    if (owner === 'folders') {
        actions.append(button('进入', async () => { state.folder = row.id; state.folderName = row.name; state.cursor = null; await render(); }), button('重命名', () => editFolder(row)), button('移动', () => editFolder(row, true)));
    }
    if (owner === 'inbox') {
        if (row.kind === 'file') actions.append(button('预览 / 下载', () => previewFile(row)), button('版本历史', () => fileVersions(row)), button('替换文件', () => uploadFile(row)), button('编辑文本', () => editFileText(row)));
        actions.append(button('元数据生成行动草稿', () => databaseDraft(row)));
        actions.append(button('编辑', () => editContent(row)), button('移动', () => editContent(row, true)), button('标签', () => objectTags('content', row)), button('创建行动草稿', () => editAction(null, row)));
        if (row.status === 'inbox')
            actions.append(button('标记已处理', () => mutate(owner, 'process', revision(row))));
    }
    if (owner === 'actions') {
        actions.append(button('编辑', () => editAction(row)), button('来源资料', () => actionSources(row)), button('标签', () => objectTags('action', row)));
        if (row.status === 'draft')
            actions.append(button('确认启用', () => mutate(owner, 'confirm', revision(row), '确认将这个草稿启用为行动？')), button('拒绝草稿', () => mutate(owner, 'reject', revision(row), '确认拒绝此草稿？')));
        else
            for (const status of ['active', 'done', 'cancelled', 'archived'])
                if (status !== row.status)
                    actions.append(button(labels[status], () => mutate(owner, 'status', { ...revision(row), status })));
    }
    if (owner === 'tags')
        actions.append(button('编辑', () => editTag(row)), button('按此标签搜索', async () => { state.search.tagId = row.id; state.search.query = ''; state.view = 'search'; state.cursor = null; await render(); }), button('删除', () => mutate(owner, 'delete', { id: row.id }, '删除标签并移除其关联？资料与行动会保留。'), 'danger'));
    else
        actions.append(button('移到回收站', () => mutate(owner, 'trash', revision(row), '确认移到回收站？'), 'danger'));
    return item;
}
function pager(container, page, pageStillCurrent = () => true) { const controls = node('div', null, 'toolbar'); controls.append(node('span', '共 ' + page.total + ' 项')); if (state.cursor)
    controls.append(button('回到第一页', async () => { state.cursor = null; await render(); })); if (page.nextCursor)
    controls.append(button('下一页', async () => { state.cursor = pageStillCurrent() ? page.nextCursor : null; await render(); })); container.append(controls); }
async function render() {
    if (!state.csrf)
        return;
    const epoch = sessionEpoch, generation = ++renderEpoch;
    const view = state.view, search = { ...state.search }, projectId = state.project, cursor = state.cursor;
    const current = () => epoch === sessionEpoch && generation === renderEpoch;
    const read = async operation => {
        try { return await operation; }
        catch (error) { if (!current()) throw staleResponse(); throw error; }
    };
    const content = node('div'), scope = node('div');
    // Build offscreen. A previous session/render can never commit its response.
    const commit = () => { if (epoch !== sessionEpoch || generation !== renderEpoch)
        return; $('content').replaceChildren(...content.childNodes); $('scope').replaceChildren(...scope.childNodes); };
    for (const nav of document.querySelectorAll('[data-view]'))
        nav.setAttribute('aria-current', nav.dataset.view === state.view ? 'page' : 'false');
    if (state.project) {
        const project = await read(core('projects', 'get', { id: projectId }));
        scope.append(node('strong', '当前专案：' + project.name), button('清除专案范围', async () => { state.project = undefined; state.folder = null; state.cursor = null; await render(); }));
    }
    const toolbar = node('div', null, 'toolbar');
    toolbar.append(node('h1', { projects: '专案与文件夹', inbox: '资料', actions: '行动', tags: '标签', search: '搜索' }[state.view]));
    content.append(toolbar);
    if (view === 'search') {
        const form = document.createElement('form');
        const query = field(form, 'query', '关键词', { value: search.query, maxLength: 256 });
        const types = field(form, 'types', '类型', { value: search.types, options: [['', '全部核心类型'], ['content', '资料'], ['action', '行动'], ['project', '专案'], ['folder', '文件夹']] });
        const tag = await read(tagPicker(form, search.tagId));
        tag.required = false;
        const liveForm = () => epoch === sessionEpoch && state.view === 'search' && form.parentElement === $('content');
        const rememberSearch = () => {
            if (liveForm()) {
                state.search = { query: query.value, types: types.value, tagId: tag.value };
                state.cursor = null;
                // Typing is newer intent even before another submit. An in-flight
                // response must not replace this form, its draft, or the visible list.
                renderEpoch++;
            }
        };
        form.addEventListener('input', rememberSearch);
        form.addEventListener('change', rememberSearch);
        const submit = node('button', '搜索', 'primary');
        form.append(submit);
        form.addEventListener('submit', async (event) => { event.preventDefault(); if (liveForm()) { state.search = { query: query.value, types: types.value, tagId: tag.value }; state.cursor = null; try {
            await render();
        }
        catch (error) {
            problem(error);
        } } });
        content.append(form);
        const page = await read(core('search', 'search', { query: search.query, types: search.types ? [search.types] : undefined, tagId: search.tagId || undefined, projectId, limit: 30, cursor: cursor ?? undefined }));
        for (const row of page.items) {
            const item = node('article', null, 'item');
            item.append(node('h3', row.title), node('p', ({ content: '资料', action: '行动', project: '专案', folder: '文件夹' })[row.type] + ' · ' + (labels[row.status] ?? '')));
            item.append(button('查看', async () => { state.cursor = null; if (row.type === 'project') {
                state.view = 'projects';
                state.project = row.id;
                state.folder = null;
            }
            else if (row.type === 'folder') {
                state.view = 'projects';
                state.project = row.project_id;
                state.folder = row.id;
                state.folderName = row.title;
            }
            else {
                state.view = row.type === 'content' ? 'inbox' : 'actions';
                const record = await core(state.view, 'get', { id: row.id });
                if (row.type === 'content')
                    record.kind === 'file' ? await previewFile(record) : await editContent(record);
                else
                    await editAction(record);
                return;
            } await render(); }));
            content.append(item);
        }
        if (!page.items.length)
            content.append(node('p', '输入关键词或选择标签查找当前 Workspace 内的资料。', 'empty'));
        pager(content, page, () => state.project === projectId && ['query', 'types', 'tagId'].every(key => state.search[key] === search[key]));
        commit();
        return;
    }
    if (state.view === 'projects' && state.project) {
        const project = await core('projects', 'get', { id: state.project });
        toolbar.append(button('专案列表', async () => { state.project = undefined; state.folder = null; state.trash = false; state.cursor = null; await render(); }));
        if (!project.archived_at && !project.trashed_at) {
            toolbar.append(button('新建文件夹', () => editFolder()), button('在此保存链接', () => editContent()), button('在此上传文件', () => uploadFile()));
        }
        const pathBar = node('div', null, 'toolbar');
        pathBar.append(node('span', '当前位置：' + (state.folder ? (await core('folders', 'get', { id: state.folder })).name : '专案根目录')));
        if (state.folder)
            pathBar.append(button('上一级', async () => { const current = await core('folders', 'get', { id: state.folder }); state.folder = current.parent_id; state.cursor = null; await render(); }));
        const mode = document.createElement('select');
        option(mode, 'live', '可用文件夹');
        option(mode, 'trash', '文件夹回收站');
        mode.value = state.trash ? 'trash' : 'live';
        mode.addEventListener('change', () => { state.trash = mode.value === 'trash'; state.cursor = null; render().catch(problem); });
        pathBar.append(mode);
        content.append(pathBar);
        const page = await core('folders', 'list', { projectId: state.project, ...(!state.trash ? { parentId: state.folder } : {}), trashOnly: state.trash, limit: 30, cursor: state.cursor ?? undefined });
        for (const row of page.items)
            content.append(card(row, 'folders'));
        if (!page.items.length)
            content.append(node('p', '这里还没有文件夹。', 'empty'));
        pager(content, page);
        if (!state.trash) {
            const links = await core('inbox', 'list', { projectId: state.project, folderId: state.folder, limit: 30 });
            content.append(node('h2', '当前目录的资料'));
            for (const row of links.items)
                content.append(card(row, 'inbox'));
            if (links.nextCursor)
                content.append(button('查看此专案的更多资料', async () => { state.view = 'inbox'; state.cursor = null; await render(); }));
        }
        commit();
        return;
    }
    const owner = state.view;
    const create = { projects: () => editProject(), inbox: () => editContent(), actions: () => editAction(), tags: () => editTag() };
    toolbar.append(button('新建', create[owner], 'primary'));
    if (owner === 'inbox') toolbar.append(button('上传文件', () => uploadFile()), button('元数据规则执行历史', databaseRuns));
    if (owner !== 'tags') {
        const mode = document.createElement('select');
        option(mode, 'live', '可用项目');
        option(mode, 'trash', '回收站');
        mode.value = state.trash ? 'trash' : 'live';
        mode.addEventListener('change', () => { state.trash = mode.value === 'trash'; state.cursor = null; render().catch(problem); });
        toolbar.append(mode);
    }
    const input = { limit: 30, cursor: state.cursor ?? undefined, ...(owner === 'tags' ? {} : { trashOnly: state.trash }), ...(owner === 'projects' ? { includeArchived: true } : owner === 'inbox' || owner === 'actions' ? { projectId: state.project } : {}) };
    const page = await core(owner, 'list', input);
    for (const row of page.items)
        content.append(card(row, owner));
    if (!page.items.length)
        content.append(node('p', '这里还没有项目。', 'empty'));
    pager(content, page);
    commit();
}
function fileRead(operation,input={}) { const query=new URLSearchParams();for(const [key,value]of Object.entries(input))if(value!==undefined)query.set(key,String(value));return request('/api/files/'+operation+(query.size?'?'+query:'')); }
function fileWrite(operation,input) { return request('/api/files/'+operation,{method:'POST',body:input}); }
function bytesLabel(value){return Number(value).toLocaleString()+' 字节';}
function disposeFilePreviews(){for(const controller of previewControllers)controller.abort();previewControllers.clear();for(const dispose of filePreviews)dispose();filePreviews.clear();}
function transferFile(operation,body,headers,onProgress) {
  if(!state.csrf)return Promise.reject(Object.assign(new Error('请重新登录。'),{code:'identity_required'}));
  if(state.stale)return Promise.reject(Object.assign(new Error(messages.cloud_client_stale),{code:'cloud_client_stale'}));
  const epoch=sessionEpoch,xhr=new XMLHttpRequest();let settled=false,idle;
  const controller={abort:()=>xhr.abort()};pendingRequests.add(controller);activeFileTransfers.add(controller);
  return new Promise((resolve,reject)=>{
    const finish=(error,value)=>{if(settled)return;settled=true;clearTimeout(idle);pendingRequests.delete(controller);activeFileTransfers.delete(controller);if(epoch!==sessionEpoch)reject(staleResponse());else if(error){if(error.code==='cloud_client_stale')markClientStale();if(error.status===401)showAuth();reject(error);}else resolve(value);};
    const unknown=()=>Object.assign(new Error('传输结果尚未确认。文件选择与输入仍保留；请查询本次操作结果后再决定重试。'),{code:'file_result_unknown'});
    const resetIdle=()=>{clearTimeout(idle);idle=setTimeout(()=>xhr.abort(),60000);};
    xhr.open('POST','/api/files/'+operation);xhr.withCredentials=true;xhr.timeout=30*60*1000;
    xhr.setRequestHeader('X-Eremite-CSRF',state.csrf);xhr.setRequestHeader('X-Eremite-Client-Release',clientRelease);for(const[name,value]of Object.entries(headers))if(value!==undefined)xhr.setRequestHeader(name,String(value));
    xhr.upload.addEventListener('progress',event=>{resetIdle();if(epoch===sessionEpoch)onProgress?.(event.loaded,event.lengthComputable?event.total:null);});
    xhr.upload.addEventListener('load',()=>{clearTimeout(idle);if(epoch===sessionEpoch)onProgress?.(body.size??new Blob([body]).size,body.size??new Blob([body]).size,true);});
    xhr.addEventListener('load',()=>{let value;try{value=JSON.parse(xhr.responseText);}catch{finish(unknown());return;}if(xhr.status<200||xhr.status>=300){finish(Object.assign(new Error(messages[value.code]??'文件操作未完成，请保留输入并核对后重试。'),{code:value.code,status:xhr.status}));return;}finish(null,value);});
    for(const event of ['abort','error','timeout'])xhr.addEventListener(event,()=>finish(unknown()));
    resetIdle();try{xhr.send(body);}catch(error){finish(error);}
  });
}
function operationStatusControl(form,getKey) {
  const line=node('p');form.append(line,button('查询本次操作结果',async()=>{const key=getKey();if(!key){line.textContent='尚未发送文件操作。';return;}const result=await fileRead('operation',{idempotencyKey:key});if(form.parentElement!==$('editor-body'))return;line.textContent=result.state==='committed'?'服务端已确认完成；可关闭此窗口并刷新列表。':'服务端状态：'+result.state+(result.errorCode?' · '+(messages[result.errorCode]??'未完成'):'');}));
}
async function uploadFile(row) {
  const expected=row?await fileRead('descriptor',{contentId:row.id}):null;
  const form=openEditor(row?'替换文件（保留历史版本）':'上传文件');if(!form)return;
  const chosen=field(form,'file','选择文件',{type:'file',required:true}),title=row?null:field(form,'title','资料标题（留空采用文件名）',{maxLength:500});
  form.append(node('p','最大 512 MiB。每个工作区同时接收一个文件；服务端计算 SHA-256 并检查配额。替换需匹配当前版本，失败时历史版本保留。'));
  const location=row?null:await locationPicker(form,state.project??null,state.folder);let key;
  const quota=await fileRead('quota');form.append(node('p','文件配额：已用 '+bytesLabel(quota.usedBytes)+' / '+bytesLabel(quota.limitBytes)+'；已预留 '+bytesLabel(quota.reservedBytes)+'；等待回收 '+bytesLabel(quota.pendingGcBytes)+'。'));
  chosen.addEventListener('change',()=>{key=null;});const progress=node('progress');progress.max=100;progress.value=0;const caption=node('p');form.append(progress,caption);
  form.append(button('取消正在进行的传输',()=>{for(const transfer of activeFileTransfers)transfer.abort();}));operationStatusControl(form,()=>key);
  saveForm(form,async()=>{const file=chosen.files?.[0];if(!file)throw Error('请选择文件。');if(file.size>512*1024*1024)throw Error('文件超过 512 MiB。');key??=crypto.randomUUID();const target=location?.value();await transferFile(row?'replace':'upload',file,{'Content-Type':'application/octet-stream','Idempotency-Key':key,'X-Eremite-File-Name':encodeURIComponent(file.name),...(!row?{'X-Eremite-File-Title':title.value?encodeURIComponent(title.value):undefined,'X-Eremite-Project-Id':target.projectId??'null','X-Eremite-Folder-Id':target.folderId??'null'}:{'X-Eremite-Content-Id':row.id,'X-Eremite-Expected-Version-Id':expected.versionId})},(loaded,total,published)=>{if(form.parentElement!==$('editor-body'))return;progress.value=total?Math.floor(loaded/total*100):0;caption.textContent=published?'已传输，等待服务端校验和确认…':'已传输 '+bytesLabel(loaded)+(total?' / '+bytesLabel(total):'');});},row?'确认替换':'上传');
}
async function editFileText(row) {
  const source=await fileRead('text',{contentId:row.id}),form=openEditor('编辑文本文件');if(!form)return;let key;
  form.append(node('p','当前版本 '+source.versionNumber+' · '+(source.encoding??'检测编码')+'。保存会创建新版本；并发修改时保留当前输入。'));
  const text=field(form,'text','文件内容',{type:'textarea',value:source.text});text.rows=18;const convert=field(form,'convert','保存编码',{options:[['false','保留原编码与换行'],['true','明确转换为 UTF-8']]});
  text.addEventListener('input',()=>{key=null;});convert.addEventListener('change',()=>{key=null;});operationStatusControl(form,()=>key);
  saveForm(form,async()=>{key??=crypto.randomUUID();await transferFile('text',text.value,{'Content-Type':'text/plain; charset=utf-8','Idempotency-Key':key,'X-Eremite-Content-Id':row.id,'X-Eremite-Expected-Version-Id':source.versionId,'X-Eremite-Convert-To-Utf8':convert.value},()=>{});});
}
async function previewFile(row,versionId) {
  const form=openEditor('预览文件');if(!form)return;const epoch=sessionEpoch,controller=new AbortController();pendingRequests.add(controller);previewControllers.add(controller);
  const box=node('div',null,'file-preview');form.append(box);
  try{const descriptor=await fileRead('preview',{contentId:row.id,versionId});if(epoch!==sessionEpoch||form.parentElement!==$('editor-body'))return;const link=node('a','下载此版本');link.href=descriptor.downloadUrl;link.setAttribute('download','');form.append(node('p',descriptor.fileName+' · v'+descriptor.versionNumber+' · '+bytesLabel(descriptor.byteSize)),link);const viewer=await import('./file-viewer.js');if(epoch!==sessionEpoch||form.parentElement!==$('editor-body'))return;const dispose=await viewer.mountFilePreview(box,descriptor,{signal:controller.signal,isCurrent:()=>epoch===sessionEpoch&&form.parentElement===$('editor-body'),onError:error=>{if(epoch!==sessionEpoch||form.parentElement!==$('editor-body'))return;if(error.status===401)showAuth();problem(error);}});if(epoch!==sessionEpoch||form.parentElement!==$('editor-body'))dispose();else filePreviews.add(dispose);}finally{pendingRequests.delete(controller);previewControllers.delete(controller);}
}
async function fileVersions(row) {
  const current=await fileRead('descriptor',{contentId:row.id}),form=openEditor('文件版本历史');if(!form)return;let cursor;
  const list=node('div');form.append(node('p','历史版本不可变。恢复会创建编号更高的新版本，保留全部历史。'),list);
  async function load(){const page=await fileRead('versions',{contentId:row.id,limit:20,cursor});if(form.parentElement!==$('editor-body'))return;for(const version of page.items){const line=node('div',null,'item');line.append(node('strong','v'+version.versionNumber+' · '+version.fileName),node('p',bytesLabel(version.byteSize)+' · '+version.createdAt),button('预览此版本',()=>previewFile(row,version.versionId)));const link=node('a','下载');link.href='/api/files/download?'+new URLSearchParams({contentId:row.id,versionId:version.versionId});link.setAttribute('download','');line.append(link);if(version.versionId!==current.versionId)line.append(button('恢复为新版本',async()=>{if(!confirm('将此历史版本恢复为一个新的当前版本？'))return;await fileWrite('restore',{contentId:row.id,versionId:version.versionId,expectedVersionId:current.versionId,idempotencyKey:crypto.randomUUID()});if(form.parentElement!==$('editor-body'))return;cleanEditor(true);note('历史内容已恢复为新版本。');await render();}));list.append(line);}cursor=page.nextCursor;more.hidden=!cursor;}
  const more=button('更多版本',load);form.append(more);await load();
}
async function databaseDraft(row){if(!confirm('仅使用此资料的标题与元数据生成行动草稿？不会读取文件正文或调用 AI。'))return;const result=await request('/api/tools/content-to-action-drafts/execute',{method:'POST',body:{idempotencyKey:crypto.randomUUID(),contentItemIds:[row.id],projectId:row.project_id}});note('元数据规则已完成：创建 '+result.created.length+' 个草稿，跳过 '+result.skipped.length+' 项。请在行动中逐项确认。');await render();}
async function databaseRuns(){const form=openEditor('元数据规则执行历史');if(!form)return;let cursor;const list=node('div');form.append(list);async function load(){const query=new URLSearchParams({limit:'20',...(cursor?{cursor}:{})});const page=await request('/api/tools/content-to-action-drafts/runs?'+query);if(form.parentElement!==$('editor-body'))return;for(const run of page.items){const line=node('article',null,'item');line.append(node('strong',run.toolId+' v'+run.toolVersion),node('p',run.status+' · '+run.createdAt),button('查看执行快照',async()=>{const detail=await request('/api/tools/content-to-action-drafts/run?id='+encodeURIComponent(run.id));if(form.parentElement!==$('editor-body'))return;line.append(node('pre',JSON.stringify(detail.output,null,2)));}));list.append(line);}cursor=page.nextCursor;more.hidden=!cursor;}const more=button('更多执行记录',load);form.append(more);await load();}

window.addEventListener('beforeunload', event => { if ((state.dirty || state.enrollment) && !allowNextPageUnload) {
    event.preventDefault();
    event.returnValue = '';
} });

window.addEventListener('eremite-reload-page', () => { reloadPageForUpdate(); });
window.addEventListener('pagehide', event => {
    setPasswordVisibility(false);
    $('login-form').password.value = '';
    if (state.challenge || state.enrollment) {
        invalidateRequests();
        state.enrollment = null;
        $('enrollment-secret').value = '';
        $('enrollment-codes').value = '';
        resetAuthForms();
    }
    if (event.persisted) lockProtectedViewForResume();
});
window.addEventListener('pageshow', event => { if (event.persisted) revalidatePageSession().catch(problem); });
if (typeof document.addEventListener === 'function')
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') { setPasswordVisibility(false); lockProtectedViewForResume(); }
        else if (document.visibilityState === 'visible') revalidatePageSession().catch(problem);
    });
if (!productEntry) {
    $('editor-close').addEventListener('click', () => cleanEditor());
    $('editor').addEventListener('cancel', event => { event.preventDefault(); cleanEditor(); });
    for (const nav of document.querySelectorAll('[data-view]'))
        nav.addEventListener('click', () => { state.view = nav.dataset.view; state.cursor = null; state.trash = false; render().catch(problem); });
    $('logout').addEventListener('click', () => { logout().catch(problem); });
    $('logout-all').addEventListener('click', () => { logout(true).catch(problem); });
}
$('auth-language-toggle')?.addEventListener('click', () => {
    const locale = document.documentElement.dataset.authLocale === 'en' ? 'zh' : 'en';
    setAuthLocale(locale);
    note('');
});
$('reveal-login-password')?.addEventListener('change', event => setPasswordVisibility(event.target.checked));
$('use-recovery').addEventListener('change', event => {
    useRecoveryCode(event.target.checked);
    const form = $('mfa-form');
    (event.target.checked ? form.recoveryCode : form.totp).focus();
});
$('restart-login').addEventListener('click', () => {
    invalidateRequests(); $('login-form').querySelector('button').disabled = false; $('mfa-form').querySelector('button').disabled = false;
    const account = $('login-form').login.value;
    state.challenge = null; resetAuthForms(); $('login-form').login.value = account; $('login-form').password.focus();
    note('');
});
$('resend-login').addEventListener('click', async event => {
    const resend = event.currentTarget;
    const form = $('mfa-form');
    const submit = form.querySelector('button');
    const challengeToken = state.challenge;
    if (resend.disabled || submit.disabled || !challengeToken || !loginChallenge.isEmail()) return;
    submit.disabled = true;
    resend.disabled = true;
    try {
        await request('/api/auth/challenge/resend', { method: 'POST', body: { challengeToken } });
        if (state.challenge !== challengeToken) return;
        loginChallenge.waitToResend();
        form.totp.value = '';
        form.totp.focus();
        note(authText('请使用最新邮件中的验证码。登录验证的有效期保持不变。', 'Use the latest email code. Your sign-in deadline is unchanged.'));
    } catch (error) {
        if (state.challenge !== challengeToken) return;
        resend.disabled = false;
        authProblem(error, 'code');
    } finally {
        if (state.challenge === challengeToken) submit.disabled = false;
    }
});
$('login-form').addEventListener('submit', async (event) => { event.preventDefault(); invalidateRequests(); state.csrf = null; const attempt = sessionEpoch; const form = event.currentTarget; const save = form.querySelector('button'); save.disabled = true; try {
    form.setAttribute('aria-busy', 'true');
    loginChallenge.clear();
    note(authText('正在验证账号…', 'Checking your account…'));
    const password = form.password.value;
    setPasswordVisibility(false);
    const length = [...password].length;
    if (length < 15 || length > 128) {
        note(authText('密码长度应为 15 至 128 个字符。', 'Enter a password with 15–128 characters.'), true);
        form.password.focus();
        return;
    }
    const result = await request('/api/auth/login', { method: 'POST', body: { login: form.login.value, password } });
    loginChallenge.begin(result, password);
    form.password.value = '';
    form.hidden = true;
    useRecoveryCode(false);
    $('mfa-form').hidden = false;
    $('mfa-form').querySelector('button').disabled = false;
    $('mfa-form').totp.focus();
    note('');
}
catch (error) {
    authProblem(error, 'password');
}
finally {
    if (attempt === sessionEpoch) {
        form.setAttribute('aria-busy', 'false');
        save.disabled = false;
    }
} });
$('mfa-form').addEventListener('submit', async (event) => { event.preventDefault(); const attempt = sessionEpoch; const form = event.currentTarget, save = form.querySelector('button'); if (!state.challenge || save.disabled) return; save.disabled = true; try {
    form.setAttribute('aria-busy', 'true');
    note(authText('正在验证身份…', 'Checking your code…'));
    const proof = loginChallenge.isEmail() ? { emailCode: form.totp.value }
        : $('use-recovery').checked ? { recoveryCode: form.recoveryCode.value } : { totp: form.totp.value };
    const body = { challengeToken: state.challenge, ...proof };
    const result = await request('/api/auth/challenge', { method: 'POST', body });
    form.totp.value = '';
    form.recoveryCode.value = '';
    if (result.requiresMfaEnrollment) {
        loginChallenge.clear();
        state.enrollment = result.enrollmentToken;
        const material = await request('/api/auth/enrollment', { method: 'POST', body: { enrollmentToken: state.enrollment } });
        $('enrollment-secret').value = material.secret;
        $('enrollment-codes').value = material.recoveryCodes.join('\n');
        form.hidden = true;
        $('enrollment').hidden = false;
        $('login-enrollment-title')?.focus();
        note('');
    }
    else {
        state.csrf = result.csrfToken;
        note(authText('正在打开工作区…', 'Opening your workspace…'));
        $('restart-login').disabled = true;
        try { await loginChallenge.finish(result); }
        finally { $('restart-login').disabled = false; }
        if (attempt !== sessionEpoch) return;
        await activate();
        if (!productEntry) note(authText('登录成功。', 'Signed in.'));
    }
}
catch (error) {
    authProblem(error, 'code');
    if (attempt === sessionEpoch && state.challenge) {
        const field = $('use-recovery').checked ? form.recoveryCode : form.totp;
        field.focus();
        field.select?.();
    }
}
finally {
    if (attempt === sessionEpoch) {
        form.setAttribute('aria-busy', 'false');
        save.disabled = false;
    }
} });
$('enrollment-form').addEventListener('submit', async (event) => { event.preventDefault(); const attempt = sessionEpoch; const form = event.currentTarget, save = form.querySelector('button'); save.disabled = true; try {
    await request('/api/auth/enrollment/complete', { method: 'POST', body: { enrollmentToken: state.enrollment, totp: form.totp.value, recoveryAcknowledged: form.ack.checked } });
    state.enrollment = null;
    form.totp.value = '';
    form.ack.checked = false;
    $('enrollment-secret').value = '';
    $('enrollment-codes').value = '';
    $('enrollment').hidden = true;
    $('login-form').hidden = false;
    note(authText('验证器已启用。请重新登录，使用下一组动态验证码。', 'Authenticator enabled. Sign in again with the next code.'));
}
catch (error) {
    problem(error);
}
finally {
    if (attempt === sessionEpoch)
        save.disabled = false;
} });
activate().catch(error => { if (error.code === 'stale_response')
    return; showAuth(); if (error.status !== 401)
    problem(error); });
