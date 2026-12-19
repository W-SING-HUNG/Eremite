import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { renderProductPage, renderSupportPage } from './product.mjs';
import { brandAssets, brandIcon, identityBackdrop, wordmark } from './brand.mjs';

// The header, install manifest and offline cache share the same release graph.
const icons = {
    icon: { file: 'icon.svg', type: 'image/svg+xml', sizes: 'any', purpose: 'any' },
    brandSymbol: { file: 'mark.svg', type: 'image/svg+xml' },
    app192: { file: 'icon-192.png', type: 'image/png', sizes: '192x192', purpose: 'any' },
    app512: { file: 'icon-512.png', type: 'image/png', sizes: '512x512', purpose: 'any' },
    maskableIcon: { file: 'icon-maskable.png', type: 'image/png', sizes: '512x512', purpose: 'maskable' },
    appleIcon: { file: 'apple-touch-icon.png', type: 'image/png' },
};
const iconAssets = Object.fromEntries(Object.entries(icons).map(([name, { file, type }]) => [name, [file, type, '/assets/' + file]]));

export const webEntries = Object.freeze([
    ['/', 'product'], ['/product', 'product'], ['/download', 'download'], ['/help', 'help'],
    ['/assets/product.css', 'productStyle'], ['/assets/product-motion.js', 'productMotion'], ['/assets/product-tour.js', 'productTour'],
    ['/assets/eremite-archive-light.webp', 'productBackdrop'],
    ['/assets/eremite-folios.webp', 'productFolios'],
    ['/assets/eremite-ask.webp', 'productAsk'],
    ['/assets/product-sky.js', 'productSky'], ['/assets/brand.css', 'brandStyle'],
    ['/assets/brand-mark.woff2', 'brandMark'], ['/assets/brand-ui.woff2', 'brandText'], ['/assets/brand-cn.woff2', 'brandChinese'],
    ['/assets/eremite-wordmark.woff2', 'productWordmark'], ['/assets/eremite-account-light.webp', 'productAccountLight'],
    ['/assets/eremite-product-hero.webp', 'productHero'], ['/assets/eremite-tour-viewer.webp', 'productViewer'],
    ['/assets/eremite-tour-automation.webp', 'productAutomation'],
    ['/assets/eremite-mobile-library.webp', 'mobileLibrary'], ['/assets/eremite-mobile-viewer.webp', 'mobileViewer'],
    ['/assets/eremite-mobile-actions.webp', 'mobileActions'], ['/assets/product-feedback.js', 'productFeedback'],
    ['/assets/eremite-display.woff2', 'productDisplayFont'], ['/assets/eremite-text.woff2', 'productTextFont'],
    ['/support', 'supportPage'], ['/admin/support', 'supportAdmin'], ['/assets/support.js', 'supportScript'],
    ['/login', 'page'], ['/compatibility', 'compatibility'], ['/assets/cloud.js', 'script'], ['/assets/cloud.css', 'style'], ['/assets/identity.css', 'identityStyle'],
    ['/assets/pwa.js', 'pwa'], ['/assets/device-access.js', 'deviceAccess'], ...Object.entries(iconAssets).map(([name, asset]) => [asset[2], name]),
    ['/assets/file-viewer.js', 'viewer'], ['/assets/pdf.mjs', 'pdf'], ['/assets/pdf.worker.mjs', 'pdfWorker'],
    ['/workspace', 'workspace'], ["/assets/unified-shell.html","unifiedShell"], ["/assets/unified-app.mjs","unifiedApp"], ["/assets/unified-core.mjs","unifiedCore"], ["/assets/unified-local-actions.mjs","unifiedLocalActions"], ["/assets/unified-workspace-ask.mjs","unifiedWorkspaceAsk"], ["/assets/unified-files.mjs","unifiedFiles"], ["/assets/unified-recovery.mjs","unifiedRecovery"], ["/assets/unified-native.mjs","unifiedNative"], ["/assets/unified-vault.mjs","unifiedVault"], ["/assets/replica.mjs","unifiedReplica"], ["/assets/unified-indexed.mjs","unifiedIndexed"], ["/assets/unified-shared.mjs","unifiedShared"], ["/assets/unified-inbox-rules.mjs","unifiedRules"], ["/assets/unified-style.css","unifiedStyle"], ["/assets/unified-react.js","unifiedReact"], ["/assets/unified-react-dom.js","unifiedReactDom"],
    ['/manifest.webmanifest', 'manifest'], ['/service-worker.js', 'worker'],
].flatMap(([path, asset]) => ['GET', 'HEAD'].map(method => Object.freeze({ method, path, identity: false, csrf: false, kind: 'web', asset }))));

const authLanguage = (zh, en) => `<span data-auth-language="zh">${zh}</span><span data-auth-language="en" lang="en">${en}</span>`;
// Only the recovery route mounts the historical online workspace.
const compatibilityHeader = `  <a class="compatibility-only" href="/workspace">${authLanguage('统一工作区','Workspace')}</a>
  <a id="account-link" href="/account" hidden>账号与安全 / Account</a>
  <a id="onboarding-link" href="/onboarding" hidden>首次引导 / First steps</a>
  <button id="logout" hidden>退出</button><button id="logout-all" hidden>退出全部会话</button>`;
const compatibilityWorkspace = `<section id="app" hidden><nav aria-label="在线兼容入口"><button data-view="projects">专案与文件夹</button><button data-view="inbox">资料</button><button data-view="actions">行动</button><button data-view="tags">标签</button><button data-view="search">搜索</button></nav>
<p class="capabilities">在线兼容入口中，文件、链接资料、组织、行动与搜索在线可用。此入口的 AI、外部工具与离线写入暂不可用。</p>
<div id="scope" class="toolbar"></div><section id="content" aria-live="polite"></section></section>
<dialog id="editor"><div class="dialog-head"><h2 id="editor-title"></h2><button id="editor-close" type="button" aria-label="关闭编辑">×</button></div><div id="editor-body"></div></dialog>`;

const page = `<!doctype html><html lang="zh-CN" data-auth-locale="zh" data-eremite-entry="__EREMITE_ENTRY__" data-eremite-lifecycle="1" data-eremite-release="__EREMITE_RELEASE__"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="color-scheme" content="light"><title>Eremite · 私人工作区</title><meta name="theme-color" content="#222428"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Eremite"><link rel="manifest" href="/manifest.webmanifest?v=__EREMITE_RELEASE__"><link rel="stylesheet" href="/assets/release/__EREMITE_RELEASE__/cloud.css">${brandAssets('__EREMITE_RELEASE__', { identity: true, motion: true })}<script src="/assets/release/__EREMITE_RELEASE__/device-access.js" defer></script><script src="/assets/release/__EREMITE_RELEASE__/cloud.js" defer></script><script src="/assets/release/__EREMITE_RELEASE__/pwa.js" defer></script></head><body class="__IDENTITY_PAGE__">
<header>
  <a class="brand" href="/">${brandIcon('__EREMITE_RELEASE__')}<span>Eremite</span></a>
  <span id="connection">连接中…</span>
  <a href="/help">${authLanguage('帮助中心','Help')}</a>
  <button id="auth-language-toggle" class="auth-text-button" type="button" lang="en">English</button>
  <button id="install-app" class="compatibility-only" type="button" hidden>安装应用</button>
  <button id="update-app" type="button" hidden>更新页面</button>
__COMPATIBILITY_HEADER__
</header>
<main>
<div id="notice" role="status" aria-live="polite" aria-atomic="true"></div>
<section id="auth" class="card narrow" hidden>
${wordmark}
<form id="login-form" method="post" action="/api/auth/login" aria-labelledby="login-title">
  <div class="auth-intro"><h1 id="login-title">${authLanguage('账号登录','Sign in')}</h1></div>
  <label>${authLanguage('邮箱地址或用户名','Email address or username')}<input name="login" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="128" required></label>
  <div class="auth-password">
    <label for="login-password">${authLanguage('密码','Password')}</label>
    <div class="auth-password-field">
      <input id="login-password" name="password" type="password" autocomplete="current-password" required>
      <label class="auth-reveal"><input id="reveal-login-password" type="checkbox" aria-controls="login-password">
        <span class="show-label"><svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-eye" aria-hidden="true"><path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"></path><circle cx="12" cy="12" r="3"></circle></svg></span><span class="hide-label"><svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-eye-off" aria-hidden="true"><path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49"></path><path d="M14.084 14.158a3 3 0 0 1-4.242-4.242"></path><path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143"></path><path d="m2 2 20 20"></path></svg></span>
        <span class="auth-reveal-text">${authLanguage('显示密码','Show password')}</span>
      </label>
    </div>
  </div>
  <button type="submit">${authLanguage('下一步','Continue')}</button>
  <div class="auth-links"><a href="/recover">${authLanguage('找回密码','Reset password')}</a><a href="/register">__EREMITE_SIGNUP_LABEL__</a></div>
</form>
<form id="mfa-form" method="post" action="/api/auth/challenge" aria-labelledby="mfa-title" hidden>
  <div class="auth-intro">
    <h1 id="mfa-title"><span data-authenticator>${authLanguage('两步验证','Two-step verification')}</span><span data-mail-code>${authLanguage('请查收邮件','Check your email')}</span></h1>
    <p id="mfa-instruction"><span data-authenticator>${authLanguage('请输入验证器生成的 6 位验证码。','Enter the six-digit code from your authenticator app.')}</span><span data-mail-code>${authLanguage('请输入发送至账号邮箱的 6 位验证码。验证码在 5 分钟内有效。','Enter the six-digit code sent to your account email. It expires in five minutes.')}</span></p>
  </div>
  <label id="mfa-label"><span data-authenticator>${authLanguage('动态验证码','Authenticator code')}</span><span data-mail-code>${authLanguage('邮箱验证码','Email verification code')}</span><input class="auth-code" name="totp" type="password" inputmode="numeric" maxlength="6" pattern="[0-9]{6}" autocomplete="one-time-code" aria-describedby="mfa-instruction" required></label>
  <label id="recovery-label" hidden>${authLanguage('恢复码','Recovery code')}<input class="auth-code" name="recoveryCode" type="password" autocomplete="off" maxlength="96" disabled></label>
  <label class="check" data-authenticator><input id="use-recovery" type="checkbox">${authLanguage('使用恢复码','Use a recovery code')}</label>
  <p id="recovery-warning" hidden>${authLanguage('使用恢复码后，需要重新设置验证器。','After using a recovery code, you’ll need to set up a new authenticator.')}</p>
  <button type="submit">${authLanguage('登录','Sign in')}</button>
  <div class="auth-links"><button class="auth-text-button" type="button" id="restart-login">${authLanguage('返回登录','Back to sign in')}</button><a data-authenticator href="/recover">${authLanguage('恢复账号访问','Recover account access')}</a><button class="auth-text-button" type="button" id="resend-login" data-mail-code>${authLanguage('重新发送','Resend code')}</button></div>
</form>
<section id="enrollment" aria-labelledby="login-enrollment-title" hidden><div class="auth-intro"><h2 id="login-enrollment-title" tabindex="-1">${authLanguage('重新设置验证器','Set up a new authenticator')}</h2><p>${authLanguage('此前的登录会话已结束。请将下方密钥添加到验证器，并妥善保存新的 10 个恢复码。','Previous sessions have ended. Add the key to your authenticator and save all 10 new recovery codes.')}</p></div>
  <label>${authLanguage('验证器密钥','Authenticator key')}<input id="enrollment-secret" readonly autocomplete="off"></label>
  <label>${authLanguage('恢复码（仅显示一次）','Recovery codes shown once')}<textarea id="enrollment-codes" readonly rows="10"></textarea></label>
  <form id="enrollment-form" method="post" action="/api/auth/enrollment/complete">
    <label>${authLanguage('动态验证码','New six-digit code')}<input class="auth-code" name="totp" type="password" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" required></label>
    <label class="check"><input name="ack" type="checkbox" required>${authLanguage('我已安全保存全部新恢复码','I have saved all the new recovery codes')}</label>
    <button type="submit">${authLanguage('完成设置','Finish setup')}</button>
  </form>
</section></section>
__COMPATIBILITY_WORKSPACE__</main>
<p id="pwa-status" class="pwa-status" role="status" aria-live="polite"></p><dialog id="install-help" aria-labelledby="install-help-title"><h2 id="install-help-title">安装 Eremite</h2><p>在 iPhone 的 Safari 中打开分享菜单，然后选择“添加到主屏幕”。其他支持的浏览器可使用地址栏或浏览器菜单中的安装入口。</p><p>首次登录需要联网。完成设备授权和同步后，您可离线访问保存在此设备上的资料。</p><button id="install-help-close" type="button">关闭</button></dialog>${identityBackdrop}</body></html>`;


const assets = Object.freeze({
    script: ['client.js', 'text/javascript; charset=utf-8', '/assets/cloud.js'],
    style: ['cloud.css', 'text/css; charset=utf-8', '/assets/cloud.css'],
    identityStyle: ['identity.css', 'text/css; charset=utf-8', '/assets/identity.css'],
    deviceAccess: ['device-access.js', 'text/javascript; charset=utf-8', '/assets/device-access.js'],
    pwa: ['pwa.js', 'text/javascript; charset=utf-8', '/assets/pwa.js'],
    ...iconAssets,
    productStyle: ['product.css', 'text/css; charset=utf-8', '/assets/product.css'],
    productMotion: ['vendor/product-motion.js', 'text/javascript; charset=utf-8', '/assets/product-motion.js'],
    productTour: ['product-tour.js', 'text/javascript; charset=utf-8', '/assets/product-tour.js'],
    productBackdrop: ['eremite-archive-light.webp', 'image/webp', '/assets/eremite-archive-light.webp'],
    productFolios: ['eremite-folios.webp', 'image/webp', '/assets/eremite-folios.webp'],
    productAsk: ['eremite-ask.webp', 'image/webp', '/assets/eremite-ask.webp'],
    productSky: ['product-sky.js', 'text/javascript; charset=utf-8', '/assets/product-sky.js'],
    brandStyle: ['brand.css', 'text/css; charset=utf-8', '/assets/brand.css'],
    brandMark: ['fonts/eremite-wordmark.woff2', 'font/woff2', '/assets/brand-mark.woff2'],
    brandText: ['fonts/eremite-text.woff2', 'font/woff2', '/assets/brand-ui.woff2'],
    brandChinese: ['fonts/eremite-display.woff2', 'font/woff2', '/assets/brand-cn.woff2'],
    productWordmark: ['fonts/eremite-wordmark.woff2', 'font/woff2', '/assets/eremite-wordmark.woff2'],
    productAccountLight: ['eremite-account-light.webp', 'image/webp', '/assets/eremite-account-light.webp'],
    productHero: ['eremite-product-hero.webp', 'image/webp', '/assets/eremite-product-hero.webp'],
    productViewer: ['eremite-tour-viewer.webp', 'image/webp', '/assets/eremite-tour-viewer.webp'],
    productAutomation: ['eremite-tour-automation.webp', 'image/webp', '/assets/eremite-tour-automation.webp'],
    mobileLibrary: ['eremite-mobile-library.webp', 'image/webp', '/assets/eremite-mobile-library.webp'],
    mobileViewer: ['eremite-mobile-viewer.webp', 'image/webp', '/assets/eremite-mobile-viewer.webp'],
    mobileActions: ['eremite-mobile-actions.webp', 'image/webp', '/assets/eremite-mobile-actions.webp'],
    productFeedback: ['product-feedback.js', 'text/javascript; charset=utf-8', '/assets/product-feedback.js'],
    productDisplayFont: ['fonts/eremite-display.woff2', 'font/woff2', '/assets/eremite-display.woff2'],
    productTextFont: ['fonts/eremite-text.woff2', 'font/woff2', '/assets/eremite-text.woff2'],
    viewer: ['file-viewer.js', 'text/javascript; charset=utf-8', '/assets/file-viewer.js'],
    pdf: ['vendor/pdf.mjs', 'text/javascript; charset=utf-8', '/assets/pdf.mjs'],
    pdfWorker: ['vendor/pdf.worker.mjs', 'text/javascript; charset=utf-8', '/assets/pdf.worker.mjs'],
    unifiedShell: ["cloud/web/unified-shell.html","text/html; charset=utf-8","/assets/unified-shell.html",true],
    unifiedRecovery: ["cloud/web/unified-recovery.mjs","text/javascript; charset=utf-8","/assets/unified-recovery.mjs",true],
    unifiedFiles: ["cloud/web/unified-files.mjs","text/javascript; charset=utf-8","/assets/unified-files.mjs",true],
    unifiedNative: ["cloud/web/unified-native.mjs","text/javascript; charset=utf-8","/assets/unified-native.mjs",true],
    unifiedWorkspaceAsk: ["cloud/web/vendor/workspace-ask.mjs","text/javascript; charset=utf-8","/assets/unified-workspace-ask.mjs",true],
    unifiedLocalActions: ["cloud/web/vendor/local-actions.mjs","text/javascript; charset=utf-8","/assets/unified-local-actions.mjs",true],
    unifiedCore: ["cloud/web/unified-core.mjs","text/javascript; charset=utf-8","/assets/unified-core.mjs",true],
    unifiedApp: ["cloud/web/unified-app.mjs","text/javascript; charset=utf-8","/assets/unified-app.mjs",true],
    unifiedVault: ["cloud/web/unified-vault.mjs","text/javascript; charset=utf-8","/assets/unified-vault.mjs",true],
    unifiedReplica: ["cloud/sync/replica.mjs","text/javascript; charset=utf-8","/assets/replica.mjs",true],
    unifiedIndexed: ["cloud/sync/indexed-replica.mjs","text/javascript; charset=utf-8","/assets/unified-indexed.mjs",true],
    unifiedShared: ["src/app/_components/inbox-shared.mjs","text/javascript; charset=utf-8","/assets/unified-shared.mjs",true],
    unifiedRules: ["src/modules/inbox/rules.mjs","text/javascript; charset=utf-8","/assets/unified-inbox-rules.mjs",true],
    unifiedStyle: ["src/app/styles.css","text/css; charset=utf-8","/assets/unified-style.css",true],
    unifiedReact: ["cloud/web/vendor/unified-react.js","text/javascript; charset=utf-8","/assets/unified-react.js",true],
    unifiedReactDom: ["cloud/web/vendor/unified-react-dom.js","text/javascript; charset=utf-8","/assets/unified-react-dom.js",true],
    worker: ['service-worker.js', 'text/javascript; charset=utf-8', '/service-worker.js'],
});
const cachedPdfLimits = Object.freeze({ pdf: 512 * 1024, pdfWorker: 1280 * 1024 });
const cachedAssets = Object.freeze([
    'script', 'style', 'deviceAccess', 'identityStyle', 'brandStyle', 'brandMark', 'brandText', 'brandChinese',
    'productAccountLight', 'productSky', 'pwa', ...Object.keys(iconAssets), 'viewer', 'pdf', 'pdfWorker',
    'unifiedShell', 'unifiedApp', 'unifiedCore', 'unifiedLocalActions', 'unifiedWorkspaceAsk', 'unifiedNative',
    'unifiedFiles', 'unifiedRecovery', 'unifiedVault', 'unifiedReplica', 'unifiedIndexed', 'unifiedShared', 'unifiedRules',
    'unifiedStyle', 'unifiedReact', 'unifiedReactDom',
]);
const releaseAssetPaths = new Set(cachedAssets.map(name => assets[name][2]));
const binaryAssetTypes = new Set(['image/png', 'image/webp', 'font/woff2']);
function releaseAssetPath(release, pathname) { return '/assets/release/' + release + '/' + pathname.slice('/assets/'.length); }

export function findWebEntry(method, pathname) {
    const scoped = /^\/assets\/release\/([0-9a-f]{64}|source-tree)\/([\w.-]+)$/u.exec(pathname);
    if (!scoped) return webEntries.find(entry => entry.method === method && entry.path === pathname);
    const [, assetRelease, filename] = scoped;
    const path = '/assets/' + filename;
    if (!releaseAssetPaths.has(path)) return undefined;
    const entry = webEntries.find(entry => entry.method === method && entry.path === path);
    return entry && { ...entry, assetRelease };
}

export function webAssetRejection(url, entry, release) {
    if (entry.assetRelease) {
        if (url.href !== url.origin + url.pathname) return 'invalid_asset_query';
        return entry.assetRelease === (release ?? 'source-tree') ? undefined : 'cloud_client_stale';
    }
    // The public landing page never interpolates the query. Campaign links and
    // old bookmarks therefore resolve to the same public document.
    if (entry.asset === 'product') return undefined;
    if (!['page', 'workspace'].includes(entry.asset) && (url.searchParams.size > 1 || [...url.searchParams.keys()].some(key => key !== 'v')))
        return 'invalid_asset_query';
    const requested = url.searchParams.get('v');
    if (entry.asset !== 'page' && requested !== null && requested !== (release ?? 'source-tree')) return 'cloud_client_stale';
    // Old workers may request an explicitly versioned flat URL and fall back to their verified cache on 409.
    // A flat, unversioned graph request cannot safely identify its owning document after activation.
    if (release && requested === null && releaseAssetPaths.has(entry.path)) return 'cloud_client_stale';
}

const failure = code => Object.assign(new Error(code), { code, status: 503 });
function verifiedAsset(asset, artifactRoot, release, artifactSha256) {
    const entry = assets[asset];
    if (!entry) throw failure('unregistered_asset');
    const relative = entry[3] ? entry[0] : 'cloud/web/' + entry[0];
    const bytes = readFileSync(path.join(artifactRoot, relative));
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (release) {
        const manifest = JSON.parse(readFileSync(path.join(artifactRoot, 'build-info.json'), 'utf8'));
        const mapDigest = createHash('sha256').update(JSON.stringify(Object.entries(manifest.files ?? {}).sort())).digest('hex');
        if (manifest.sourceSha256 !== release || manifest.artifactSha256 !== artifactSha256 || mapDigest !== artifactSha256 || manifest.files?.[relative] !== digest)
            throw failure('cloud_asset_integrity_invalid');
    }
    return { body: binaryAssetTypes.has(entry[1]) ? bytes : bytes.toString('utf8'), type: entry[1], sha256: digest, byteSize: bytes.length };
}
export function renderWeb(asset, artifactRoot, { release, artifactSha256, publicRelease, registrationEnabled = false } = {}) {
    if (release !== undefined && !/^[0-9a-f]{64}$/u.test(release))
        throw failure('cloud_web_release_required');
    if (release && !/^[0-9a-f]{64}$/u.test(artifactSha256 ?? '')) throw failure('cloud_web_release_required');
    const version = release ?? 'source-tree';
    if (['product', 'download', 'help'].includes(asset)) return renderProductPage(asset, publicRelease, { registrationEnabled, version });
    if (asset === 'supportPage' || asset === 'supportAdmin') return renderSupportPage(asset === 'supportAdmin', version);
    if (asset === 'supportScript') return { body: readFileSync(path.join(artifactRoot, 'cloud/web/support.js')), type: 'text/javascript; charset=utf-8' };
    if (asset === 'page' || asset === 'compatibility') {
        const signupLabel = registrationEnabled ? authLanguage('创建账号', 'Create an account') : authLanguage('注册须知', 'Registration information');
        const body = page.replace('__EREMITE_ENTRY__', asset === 'page' ? 'product' : 'compatibility')
            .replace('__COMPATIBILITY_HEADER__', asset === 'compatibility' ? compatibilityHeader : '')
            .replace('__COMPATIBILITY_WORKSPACE__', asset === 'compatibility' ? compatibilityWorkspace : '')
            .replace('__IDENTITY_PAGE__', asset === 'page' ? 'identity-signin' : 'identity-compat')
            .replace('__EREMITE_SIGNUP_LABEL__', signupLabel).replaceAll('__EREMITE_RELEASE__', version);
        return { body, type: 'text/html; charset=utf-8' };
    }
    if (asset === 'workspace') {
        const shell = verifiedAsset('unifiedShell', artifactRoot, release, artifactSha256);
        return { body: shell.body.replaceAll('__UNIFIED_SHELL_RELEASE__', version), type: shell.type };
    }
    if (asset === 'manifest') {
        const manifest = {
            id: '/', name: 'Eremite', short_name: 'Eremite', lang: 'zh-CN', start_url: '/workspace',
            scope: '/', display: 'standalone', background_color: '#f7f7f8', theme_color: '#222428',
            description: '跨设备同步的私人资料工作区。',
            icons: Object.entries(icons).filter(([, icon]) => icon.purpose).map(([name, { sizes, type, purpose }]) => ({
                src: releaseAssetPath(version, assets[name][2]), sizes, type, purpose,
            })),
        };
        return { body: JSON.stringify(manifest), type: 'application/manifest+json; charset=utf-8' };
    }
    if (asset === 'worker') {
        if (!release) throw failure('cloud_web_release_required');
        const inventory = {};
        for (const name of cachedAssets) {
            const resource = verifiedAsset(name, artifactRoot, release, artifactSha256);
            const maximumBytes = cachedPdfLimits[name];
            if (resource.byteSize > (maximumBytes ?? 262144)) throw failure('cloud_asset_size_invalid');
            inventory[releaseAssetPath(release, assets[name][2])] = { sha256: resource.sha256, byteSize: resource.byteSize,
                ...(maximumBytes ? { maximumBytes } : {}), };
        }
        let script = verifiedAsset('worker', artifactRoot, release, artifactSha256).body;
        script = script.replace('"__EREMITE_RELEASE__"', JSON.stringify(release)).replace('{}; // __EREMITE_ASSETS__', JSON.stringify(inventory) + ';');
        if (script.includes('__EREMITE_')) throw failure('cloud_worker_template_invalid');
        return { body: script, type: 'text/javascript; charset=utf-8', headers: { 'Service-Worker-Allowed': '/' } };
    }
    const resource = verifiedAsset(asset, artifactRoot, release, artifactSha256);
    return { body: resource.body, type: resource.type, headers: release ? { 'X-Eremite-Public-Asset': release, 'X-Eremite-Asset-Sha256': resource.sha256 } : {} };
}


