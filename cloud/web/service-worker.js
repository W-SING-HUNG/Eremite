'use strict';
// The Host replaces these compile-time placeholders using its verified artifact.
const RELEASE = "__EREMITE_RELEASE__";
const ASSETS = {}; // __EREMITE_ASSETS__
const PREFIX = 'eremite-public-static-v1-';
const CACHE = PREFIX + RELEASE;
const MAX_BYTES = 262144;
function publicAsset(request) {
    if (request.method !== 'GET') return null;
    const url = new URL(request.url);
    if (url.origin !== self.location.origin || url.href !== url.origin + url.pathname || !Object.hasOwn(ASSETS, url.pathname)) return null;
    return { url: url.href, ...ASSETS[url.pathname] };
}
async function verified(response, asset) {
    if (!response || !response.ok || response.type !== 'basic' ||
        response.headers.get('X-Eremite-Public-Asset') !== RELEASE ||
        response.headers.get('X-Eremite-Asset-Sha256') !== asset.sha256) return false;
    if (!Number.isSafeInteger(asset.byteSize) || asset.byteSize < 0 ||
        asset.byteSize > (asset.maximumBytes ?? MAX_BYTES)) return false;
    const reader = response.clone().body?.getReader();
    if (!reader) return false;
    const bytes = new Uint8Array(asset.byteSize);
    let offset = 0;
    try {
        for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            if (offset + chunk.value.byteLength > bytes.byteLength) {
                void reader.cancel().catch(() => {});
                return false;
            }
            bytes.set(chunk.value, offset);
            offset += chunk.value.byteLength;
        }
    } finally { reader.releaseLock(); }
    if (offset !== bytes.byteLength) return false;
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const actual = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    return actual === asset.sha256;
}
async function staticResponse(request, asset, complete) {
    let writing = false;
    try {
    try {
        const response = await fetch(request, { cache: 'no-store', credentials: 'omit' });
        if (await verified(response, asset)) {
            writing = true;
            (async () => { try { const cache = await caches.open(CACHE); await cache.put(asset.url, response.clone()); } catch {} finally { complete(); } })();
            return response;
        }
        // The old release may have stopped serving its versioned public bytes.
        // A previously verified same-version public response is a safe fallback.
        if (!response.ok && response.status !== 409) return response;
    } catch {}
    try { const cache = await caches.open(CACHE); const cached = await cache.match(asset.url, { ignoreVary: true }); if (await verified(cached, asset)) return cached; } catch {}
    return new Response('Static resource unavailable; reconnect and update the page.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
    } finally { if (!writing) complete(); }
}
const workspaceViews = new Set(['library', 'projects', 'actions', 'tags', 'search', 'trash', 'ai', 'automation']);
const workspaceLinks = new Set(['action', 'material', 'project', 'folder']);
const workspaceId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function isOfflineWorkspaceNavigation(request, url) {
    if (request.method !== 'GET' || request.mode !== 'navigate' || url.origin !== self.location.origin || url.pathname !== '/workspace') {
        return false;
    }
    const seen = new Set();
    for (const [key, value] of url.searchParams) {
        if (seen.has(key)) return false;
        if (key === 'tab') {
            if (!['content', 'actions', 'automations', 'settings'].includes(value)) return false;
        } else if (key === 'view' ? !workspaceViews.has(value) : !workspaceLinks.has(key) || !workspaceId.test(value)) return false;
        seen.add(key);
    }
    if (seen.has('tab') || seen.has('folder')) {
        if (url.searchParams.get('view') !== 'projects' || !seen.has('project') || seen.has('material') || seen.has('action')) return false;
        if (seen.has('folder') && url.searchParams.has('tab') && url.searchParams.get('tab') !== 'content') return false;
    }
    return true;
}

async function privateNetwork(request) {
    try { return await fetch(request); }
    catch {
        const url = new URL(request.url);
        if (isOfflineWorkspaceNavigation(request, url)) {
            // Route state selects only the verified public shell. Authentication and local unlock stay in the app.
            const path = '/assets/release/' + RELEASE + '/unified-shell.html';
            const template = ASSETS[path];
            const cachedUrl = new URL(path, self.location.origin).href;
            try {
                const cache = await caches.open(CACHE);
                const response = await cache.match(cachedUrl);
                if (template && await verified(response, template))
                    return new Response((await response.text()).replaceAll('__UNIFIED_SHELL_RELEASE__', RELEASE),
                        { headers: response.headers });
            } catch {}
        }
        if (request.mode === 'navigate')
            return new Response('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>需要联网 · Eremite</title><h1>需要联网</h1><p>请恢复网络后重试。已设置离线访问的设备可以<a href="/workspace">打开工作区</a>并在本机解锁。</p></html>', { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store, private', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'" } });
        return new Response('{"code":"network_unavailable"}', { status: 503, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store, private' } });
    }
}
self.addEventListener('install', event => {
    event.waitUntil((async () => {
        const cache = await caches.open(CACHE);
        try {
            for (const [pathname, asset] of Object.entries(ASSETS)) {
                const url = new URL(pathname, self.location.origin);
                const request = new Request(url.href, { cache: 'no-store', credentials: 'omit' });
                const response = await fetch(request);
                if (!(await verified(response, asset))) throw new Error('static_integrity_failed');
                await cache.put(url.href, response);
            }
        } catch (error) { await caches.delete(CACHE); throw error; }
    })());
});
self.addEventListener('activate', event => {
    event.waitUntil((async () => {
        const versions = (await caches.keys()).filter(name => /^eremite-public-static-v1-[0-9a-f]{64}$/u.test(name));
        const keep = new Set([CACHE, ...versions.filter(name => name !== CACHE).slice(-1)]);
        for (const name of versions) if (!keep.has(name)) await caches.delete(name);
        // No clients.claim or reload message: existing tabs retain their forms.
    })());
});
self.addEventListener('message', event => {
    if (event.data?.type !== 'ACTIVATE_UPDATE' || typeof event.source?.url !== 'string') return;
    let source; try { source = new URL(event.source.url); } catch { return; }
    if (source.origin === self.location.origin && ['/', '/login', '/compatibility', '/workspace'].includes(source.pathname)) event.waitUntil(self.skipWaiting());
});
self.addEventListener('fetch', event => {
    const asset = publicAsset(event.request);
    if (!asset) { event.respondWith(privateNetwork(event.request)); return; }
    let complete;
    const cached = new Promise(resolve => { complete = resolve; });
    event.waitUntil(cached);
    event.respondWith(staticResponse(event.request, asset, complete));
});
