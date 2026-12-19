'use strict';
// Installation and static-resource updates carry no account or document data.
(() => {
    if (document.documentElement.dataset.eremiteHost === 'native') return;
    const workspace = document.documentElement.dataset.eremiteWorkspace === 'true' ? document.getElementById('pwa-workspace-update') : null;
    const install = document.getElementById('install-app');
    const update = document.getElementById('update-app');
    const status = document.getElementById('pwa-status');
    const help = document.getElementById('install-help');
    const closeHelp = document.getElementById('install-help-close');
    if (!update || !status || (!workspace && (!install || !help || !closeHelp))) return;
    let prompt = null, registration = null, updating = false, stale = false;
    const tell = text => { status.textContent = text; };
    const standalone = () => window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;
    const network = () => {
        if (navigator.onLine === false) tell('网络离线。若此设备已设置离线访问，可打开工作区并在本机解锁。');
        else if (!updating && registration?.waiting) available();
        else if (!updating && !stale) tell('');
    };
    const available = text => {
        if (workspace) workspace.hidden = false;
        update.hidden = false;
        tell(text || (workspace ? '有可用更新。启用新版的离线资源后，当前页面仍会保留。' : '有可用更新。保存或复制输入后，可明确更新页面。'));
    };
    const workspaceUpdated = () => {
        workspace.hidden = false;
        update.hidden = true;
        tell('新版离线资源已就绪。当前页面和输入仍保留，可在完成编辑后重新打开工作区。');
    };
    function waitForActivation(worker) {
        return new Promise((resolve, reject) => {
            let timer;
            const dispose = () => { clearTimeout(timer); worker.removeEventListener('statechange', changed); };
            const changed = () => {
                if (worker.state === 'activated') { dispose(); resolve(); }
                else if (worker.state === 'redundant') { dispose(); reject(new Error('update_failed')); }
            };
            worker.addEventListener('statechange', changed);
            timer = setTimeout(() => { dispose(); reject(new Error('update_timeout')); }, 10000);
            try { worker.postMessage({ type: 'ACTIVATE_UPDATE' }); changed(); }
            catch (error) { dispose(); reject(error); }
        });
    }
    // An installed worker has already verified its public assets. A browser
    // can report offline on a reachable private network. Only probe the
    // uncached, same-origin worker script, never a session or business URL.
    async function updateReachable() {
        if (navigator.onLine !== false) return true;
        if (!workspace || !registration?.waiting) return false;
        try {
            const response = await fetch('/service-worker.js', {
                mode: 'same-origin', credentials: 'omit', cache: 'no-store',
                redirect: 'error', signal: AbortSignal.timeout(6000),
            });
            const valid = response.ok && /javascript/i.test(response.headers.get('Content-Type') || '');
            await response.body?.cancel();
            return valid;
        } catch { return false; }
    }
    async function requestUpdate() {
        if (updating) return;
        updating = true; update.disabled = true;
        try {
            const candidate = registration?.waiting;
            if (!await updateReachable()) { network(); return; }
            if (workspace && (!candidate || candidate !== registration?.waiting)) {
                if (candidate?.state === 'activated') workspaceUpdated();
                else available('更新版本已变更，请重新检查。');
                return;
            }
            // Activating only replaces the public-resource worker. No tab is
            // reloaded by controllerchange; the current editor decides below.
            if (registration?.waiting) await waitForActivation(registration.waiting);
            if (workspace) workspaceUpdated();
            else window.dispatchEvent(new Event('eremite-reload-page'));
        } catch {
            available('更新尚未确认；未刷新页面，未保存输入仍保留。请联网后重试。');
        } finally { updating = false; update.disabled = false; }
    }
    closeHelp?.addEventListener('click', () => help.close());
    help?.addEventListener('cancel', event => { event.preventDefault(); help.close(); });
    install?.addEventListener('click', async () => {
        if (!prompt) { help.showModal(); return; }
        const current = prompt; prompt = null;
        try {
            await current.prompt();
            const choice = await current.userChoice;
            if (choice?.outcome === 'accepted') tell('安装已请求；打开应用后仍需联网登录。');
            else tell('安装已取消，当前页面与输入保持不变。');
        } catch { tell('浏览器未完成安装；可使用浏览器菜单，当前输入保持不变。'); }
        install.hidden = standalone();
    });
    update.addEventListener('click', () => requestUpdate());
    window.addEventListener('eremite-request-update', () => { requestUpdate(); });
    window.addEventListener('eremite-client-stale', () => {
        if (!workspace) {
            available('服务版本已更新。请先保存或复制输入，再更新页面；旧写入不会重放。');
        } else if (!stale) {
            stale = true;
            workspace.hidden = false;
            tell('服务版本已更新。待同步修改保留在本机，请先完成编辑，再重新打开工作区。');
            void registration?.update().catch(() => {});
        }
    });
    if (!workspace) {
        window.addEventListener('beforeinstallprompt', event => { event.preventDefault(); prompt = event; install.hidden = false; });
        window.addEventListener('appinstalled', () => { prompt = null; install.hidden = true; tell('Eremite 已安装，可从应用列表直接打开工作区。'); });
        install.hidden = standalone();
    }
    window.addEventListener('online', () => {
        network();
        void registration?.update().catch(() => {});
    });
    window.addEventListener('offline', network);
    network();
    if (!window.isSecureContext || !navigator.serviceWorker) {
        tell('安装与安全更新需要支持的安全浏览器；当前在线页面可继续使用。');
        return;
    }
    navigator.serviceWorker.addEventListener('controllerchange', () => {
        // Other tabs may still contain drafts. Never reload or clear them here.
        stale = false;
        if (workspace) workspaceUpdated();
        else available('更新已准备。当前页面和输入保持不变，确认后可刷新。');
    });
    navigator.serviceWorker.register('/service-worker.js', { scope: '/', updateViaCache: 'none' }).then(result => {
        registration = result;
        if (result.waiting) available();
        result.addEventListener('updatefound', () => {
            const worker = result.installing;
            if (!worker) return;
            worker.addEventListener('statechange', () => {
                if (worker.state === 'installed' && navigator.serviceWorker.controller) available();
                if (worker.state === 'redundant') tell('更新未完成；当前页面和输入保持不变。');
            });
        });
        result.update().catch(() => { if (navigator.onLine === false) network(); });
    }).catch(() => tell('浏览器未启用安装与静态更新；在线业务仍可使用，私人响应不会缓存。'));
})();
