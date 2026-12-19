import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { entries } from '../cloud/http/entries.mjs';
import { coreEntries } from '../cloud/http/core-entries.mjs';
import { findWebEntry, renderWeb, webAssetRejection, webEntries } from '../cloud/web/page.mjs';
import { readPublicRelease, renderProductPage } from '../cloud/web/product.mjs';
import { renderAccessWeb } from '../cloud/web/access-page.mjs';
import { securityHeaders } from '../cloud/http/security.mjs';
import { assertDraftContentLimit } from '../src/modules/actions/rules.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(root, 'package.json'));
const { parse } = require('next/dist/compiled/acorn');
const client = parse(readFileSync(path.join(root, 'cloud/web/client.js'), 'utf8'), { ecmaVersion: 'latest', sourceType: 'script' });
const actions = parse(readFileSync(path.join(root, 'cloud/modules/actions.mjs'), 'utf8'), { ecmaVersion: 'latest', sourceType: 'module' });
const handler = parse(readFileSync(path.join(root, 'cloud/http/handler.mjs'), 'utf8'), { ecmaVersion: 'latest', sourceType: 'module' });
let checks = 0;
const equal = (actual, expected, label) => { assert.deepEqual(actual, expected, label); checks++; };
const ok = (value, label) => { assert.ok(value, label); checks++; };
function descendants(node) {
  const result = [];
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    if (typeof value.type === 'string') result.push(value);
    for (const child of Object.values(value)) {
      if (Array.isArray(child)) child.forEach(visit);
      else if (child && typeof child === 'object') visit(child);
    }
  }
  visit(node); return result;
}
const nodes = descendants(client);
const property = node => {
  if (node?.type !== 'MemberExpression') return undefined;
  if (!node.computed) return node.property.name;
  if (node.property.type === 'Literal') return node.property.value;
  const values = literalStrings(node.property);
  return values.length === 1 ? values[0] : undefined;
};
const member = (node, object, name) => node?.type === 'MemberExpression' && node.object.type === 'Identifier' && node.object.name === object && property(node) === name;
const namedCall = (node, name) => node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === name;
const functionByName = name => {
  const value = nodes.find(node => node.type === 'FunctionDeclaration' && node.id.name === name);
  ok(value, `required UI behavior ${name}`); return value;
};
const assignments = node => descendants(node).filter(value => value.type === 'AssignmentExpression');
function assignedState(node) {
  return new Map(assignments(node).filter(value => value.left.type === 'MemberExpression' && value.left.object.type === 'Identifier' && value.left.object.name === 'state').map(value => [property(value.left), value.right]));
}
function stateReset(node, expected) {
  const values = assignedState(node);
  for (const [key, value] of Object.entries(expected)) {
    const actual = values.get(key);
    ok(actual, `private state ${key} is explicitly reset`);
    if (value === undefined) equal(actual.type === 'Identifier' && actual.name === 'undefined', true, key);
    else equal(actual.type === 'Literal' ? actual.value : undefined, value, key);
  }
  const search = values.get('search');
  equal(search?.type, 'ObjectExpression');
  equal(Object.fromEntries(search.properties.map(item => [item.key.name ?? item.key.value, item.value.value])), { query: '', types: '', tagId: '' });
}
const domId = node => namedCall(node, '$') && node.arguments[0]?.type === 'Literal' ? node.arguments[0].value : undefined;
const clearsChildren = (node, id) => descendants(node).some(value => value.type === 'CallExpression' && value.callee.type === 'MemberExpression' && property(value.callee) === 'replaceChildren' && domId(value.callee.object) === id && value.arguments.length === 0);
const clearsValue = (node, id) => assignments(node).some(value => property(value.left) === 'value' && domId(value.left.object) === id && value.right.type === 'Literal' && value.right.value === '');
const forcesCleanEditor = node => descendants(node).some(value => namedCall(value, 'cleanEditor') && value.arguments[0]?.value === true);

// Native HTML form behavior is checked from the real static page renderer. No
// DOM, database, Host, or browser is simulated by this contract suite.
const page = renderWeb('page', root);
equal(page.type, 'text/html; charset=utf-8');
equal(findWebEntry('GET','/')?.asset,'product','root is the public product introduction');
equal(findWebEntry('GET','/product')?.asset,'product','product remains a working alias');
equal(findWebEntry('GET','/login')?.asset,'page','the login route serves the product sign-in entry');
ok(page.body.includes('data-eremite-entry="product"'), 'the sign-in screen opens the product workspace');
ok(page.body.includes('注册须知') && !page.body.includes('创建账号'), 'closed signup is labeled accurately from the sign-in screen');
ok(renderWeb('page', root, { registrationEnabled: true }).body.includes('创建账号'), 'open signup offers the account creation entry');
const compatibility = renderWeb('compatibility', root);
ok(compatibility.body.includes('data-eremite-entry="compatibility"'), 'historical workspace stays at its explicit compatibility entry');
equal(JSON.parse(renderWeb('manifest', root).body).start_url, '/workspace', 'installed app opens the unified workspace');
function tags(html) {
  const result = [];
  for (const token of html.matchAll(/<([a-z][a-z0-9-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/giu)) {
    const attrs = {};
    for (const attribute of token[2].matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu)) attrs[attribute[1].toLowerCase()] = attribute[2] ?? attribute[3] ?? attribute[4] ?? '';
    result.push({ name: token[1].toLowerCase(), attrs });
  }
  return result;
}
const htmlTags = tags(page.body);
const compatibilityTags = tags(compatibility.body);
for (const id of ['app', 'editor', 'scope', 'content', 'logout', 'logout-all', 'account-link', 'onboarding-link']) {
    ok(!htmlTags.some(tag => tag.attrs.id === id), 'product sign-in does not mount ' + id);
    equal(compatibilityTags.filter(tag => tag.attrs.id === id).length, 1, 'explicit compatibility owns ' + id);
}
equal(htmlTags.filter(tag => tag.attrs['data-view']).length, 0);
equal(compatibilityTags.filter(tag => tag.attrs['data-view']).length, 5);
const register = policy => tags(renderAccessWeb('register', root, { release: 'a'.repeat(64), policy }).body);
const hasForm = (tags, id) => tags.some(tag => tag.name === 'form' && tag.attrs.id === id);
ok(!hasForm(register({}), 'signup-email-form'), 'ordinary closed registration exposes no email collection form');
const signup = register({ registrationEnabled: true });
ok(hasForm(signup, 'register-form'), 'synthetic registration keeps the invitation flow');
for (const [id, pathname] of [['signup-email-form', '/api/auth/registration/request'], ['signup-code-form', '/api/auth/registration/complete']]) {
    const form = signup.find(tag => tag.name === 'form' && tag.attrs.id === id);
    equal(form?.attrs.method, 'post');
    equal(form?.attrs.action, pathname);
}
const emailCode = signup.find(tag => tag.attrs.name === 'code');
equal(emailCode?.attrs.autocomplete, 'one-time-code');
equal(emailCode?.attrs.inputmode, 'numeric');
equal(emailCode?.attrs.pattern, '[0-9]{6}');
const authForms = new Map(htmlTags.filter(tag => tag.name === 'form').map(tag => [tag.attrs.id, tag.attrs]));
const expectedForms = { 'login-form': '/api/auth/login', 'mfa-form': '/api/auth/challenge', 'enrollment-form': '/api/auth/enrollment/complete' };
equal([...authForms.keys()].sort(), Object.keys(expectedForms).sort());
for (const [id, pathname] of Object.entries(expectedForms)) {
  const attrs = authForms.get(id);
  equal(attrs.method.toLowerCase(), 'post', `${id} never places credentials into a fallback GET URL`);
  const target = new URL(attrs.action, 'https://cloud.example.test');
  equal(target.origin, 'https://cloud.example.test');
  equal(target.pathname, pathname);
  equal(target.search + target.hash + target.username + target.password, '');
  ok(entries.some(entry => entry.method === 'POST' && entry.path === pathname));
}
for (const tag of htmlTags) {
  ok(!Object.keys(tag.attrs).some(name => name.startsWith('on') || name === 'formaction' || name === 'formmethod'), 'no inline handler or form fallback override');
  if (tag.name === 'input' && ['password', 'totp', 'recoveryCode'].includes(tag.attrs.name)) equal(tag.attrs.type, 'password');
  if (tag.name === 'script') {
    ok(tag.attrs.src, 'script is an external same-origin asset');
    const asset = new URL(tag.attrs.src, 'https://cloud.example.test');
    equal(asset.origin, 'https://cloud.example.test');
    equal(findWebEntry('GET',asset.pathname)?.assetRelease,'source-tree');
  }
  if (tag.name === 'link' && tag.attrs.rel === 'stylesheet') {
    const asset = new URL(tag.attrs.href, 'https://cloud.example.test');
    equal(asset.origin, 'https://cloud.example.test');
    equal(findWebEntry('GET',asset.pathname)?.assetRelease,'source-tree');
  }
}

// Security header construction overrides caller attempts to loosen the policy.
const headers = securityHeaders({ 'Content-Security-Policy': 'default-src *', 'Cache-Control': 'public, max-age=99999' });
const csp = new Map(headers.get('content-security-policy').split(';').map(value => value.trim().split(/\s+/u)).filter(value => value[0]).map(([name, ...sources]) => [name, sources]));
for (const directive of ['default-src', 'frame-src', 'frame-ancestors', 'object-src', 'base-uri']) equal(csp.get(directive), ["'none'"]);
for (const directive of ['script-src', 'style-src', 'connect-src', 'font-src', 'form-action']) equal(csp.get(directive), ["'self'"]);
equal(csp.get('img-src'), ["'self'", 'data:']);
equal(headers.get('cache-control'), 'no-store, private');
equal(headers.get('vary'), 'Cookie, Origin');
equal(headers.get('referrer-policy'), 'no-referrer');
equal(headers.get('x-content-type-options'), 'nosniff');
equal(headers.get('cross-origin-resource-policy'), 'same-origin');

// Recent MFA must still be recent when an awaited body has finished. The real
// Host suite exercises dispatch; this guards the two declared composition gates.
const handlerNodes = descendants(handler);
const bodyRead = handlerNodes.find(node => namedCall(node, 'readBoundedJson'));
const transaction = handlerNodes.find(node => node.type === 'CallExpression' && property(node.callee) === 'transaction');
const recentChecks = handlerNodes.filter(node => node.type === 'CallExpression' && property(node.callee) === 'requireRecent');
ok(bodyRead && transaction);
ok(recentChecks.some(node => node.start < bodyRead.start), 'recent MFA is checked before body admission');
ok(recentChecks.some(node => node.start > bodyRead.end && node.end < transaction.start), 'recent MFA is checked again after the awaited body and before the write transaction');

const maintenanceGuards = handlerNodes.filter(node => node.type === 'CallExpression' && property(node.callee) === 'assertWritesAllowed');
equal(maintenanceGuards.length, 2, 'Core writes declare admission and transaction maintenance checks');
ok(maintenanceGuards.some(node => node.end < bodyRead.start), 'maintenance rejects Core writes before body admission');
const transactionWork = transaction.arguments[0];
ok(maintenanceGuards.some(node => node.start > transactionWork.start && node.end < transactionWork.end), 'maintenance is rechecked inside the same UoW as the Core mutation');

const releaseHeader = handlerNodes.find(node => node.type === 'CallExpression' && property(node.callee) === 'get' && node.arguments[0]?.value === 'x-eremite-client-release');
const resolveIdentity = handlerNodes.find(node => namedCall(node, 'resolveHttpSession'));
ok(releaseHeader && resolveIdentity && releaseHeader.end < resolveIdentity.start && releaseHeader.end < bodyRead.start, 'business build version is rejected before identity/body admission');
equal(csp.get('manifest-src'), ["'self'"], 'PWA manifest stays same origin');
for (const entry of webEntries.filter(entry => entry.method === 'GET')) {
    const counterpart = webEntries.filter(candidate => candidate.method === 'HEAD' && candidate.path === entry.path);
    equal(counterpart.length, 1, 'one explicit HEAD entry for ' + entry.path);
    equal(counterpart[0].asset, entry.asset);
}

const forbiddenProperties = new Set(['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'localStorage', 'sessionStorage', 'indexedDB', 'caches', 'serviceWorker', 'eval']);
const forbiddenGlobals = new Set(['eval', 'Function', 'localStorage', 'sessionStorage', 'indexedDB', 'caches', 'Cache', 'CacheStorage', 'ServiceWorker', 'ServiceWorkerContainer']);
equal([...new Set(nodes.filter(node => node.type === 'Identifier' && forbiddenGlobals.has(node.name)).map(node => node.name))], [], 'no executable or persistent-body storage globals');
equal([...new Set(nodes.filter(node => node.type === 'MemberExpression' && forbiddenProperties.has(property(node))).map(property))], [], 'no HTML injection or persistent-body storage sinks');
equal(nodes.filter(node => node.type === 'MemberExpression' && (member(node, 'document', 'write') || member(node, 'document', 'writeln'))).length, 0, 'no document stream writes');
equal(nodes.filter(node => node.type === 'MemberExpression' && node.computed && ['window', 'globalThis', 'navigator'].includes(node.object.name) && property(node) === undefined).length, 0, 'global authority cannot use computed runtime lookup');
equal(nodes.filter(node => node.type === 'ImportDeclaration').length, 0, 'classic bootstrap has no ambient module imports');
equal(nodes.filter(node => node.type === 'ImportExpression').map(node => node.source.type === 'Literal' ? node.source.value : null), ['./file-viewer.js'], 'only the fixed bounded preview renderer can be imported');
equal(webEntries.filter(entry => entry.method === 'GET' && entry.kind === 'web' && !['page','compatibility'].includes(entry.asset)).map(entry => entry.path), [
    '/', '/product', '/download', '/help', '/assets/product.css', '/assets/product-motion.js', '/assets/product-tour.js', '/assets/eremite-archive-light.webp',
    '/assets/eremite-folios.webp', '/assets/eremite-ask.webp',
    '/assets/product-sky.js', '/assets/brand.css', '/assets/brand-mark.woff2', '/assets/brand-ui.woff2', '/assets/brand-cn.woff2',
    '/assets/eremite-wordmark.woff2', '/assets/eremite-account-light.webp',
    '/assets/eremite-product-hero.webp', '/assets/eremite-tour-viewer.webp', '/assets/eremite-tour-automation.webp',
    '/assets/eremite-mobile-library.webp', '/assets/eremite-mobile-viewer.webp', '/assets/eremite-mobile-actions.webp',
    '/assets/product-feedback.js', '/assets/eremite-display.woff2', '/assets/eremite-text.woff2', '/support', '/admin/support', '/assets/support.js',
    '/assets/cloud.js', '/assets/cloud.css', '/assets/identity.css', '/assets/pwa.js', '/assets/device-access.js', '/assets/icon.svg',
    '/assets/mark.svg', '/assets/icon-192.png', '/assets/icon-512.png', '/assets/icon-maskable.png', '/assets/apple-touch-icon.png',
    '/assets/file-viewer.js', '/assets/pdf.mjs', '/assets/pdf.worker.mjs',
    '/workspace', '/assets/unified-shell.html', '/assets/unified-app.mjs', '/assets/unified-core.mjs', '/assets/unified-local-actions.mjs', '/assets/unified-workspace-ask.mjs', '/assets/unified-files.mjs', '/assets/unified-recovery.mjs', '/assets/unified-native.mjs', '/assets/unified-vault.mjs',
    '/assets/replica.mjs', '/assets/unified-indexed.mjs', '/assets/unified-shared.mjs',
    '/assets/unified-inbox-rules.mjs', '/assets/unified-style.css', '/assets/unified-react.js',
    '/assets/unified-react-dom.js', '/manifest.webmanifest', '/service-worker.js'
], 'fixed browser asset inventory');
const browserRelease = 'd'.repeat(64);
const releasePrefix = '/assets/release/'+browserRelease+'/';
const networkOnlyAssets = new Set(['productStyle', 'productMotion', 'productTour', 'productBackdrop', 'productFolios', 'productAsk', 'productHero', 'productViewer', 'productAutomation',
    'productWordmark',
    'mobileLibrary', 'mobileViewer', 'mobileActions',
    'productDisplayFont', 'productTextFont', 'productFeedback', 'supportScript']);
for (const entry of webEntries.filter(entry => entry.path.startsWith('/assets/'))) {
    const scoped = findWebEntry(entry.method,releasePrefix+entry.path.slice('/assets/'.length));
    if (networkOnlyAssets.has(entry.asset)) {
        equal(scoped, undefined, 'website and support assets stay outside the PWA cache graph');
        continue;
    }
    equal(scoped?.asset,entry.asset,'release alias uses the same fixed asset inventory');
    equal(scoped?.assetRelease,browserRelease);
    equal(webAssetRejection(new URL(entry.path, 'https://cloud.example.test'), entry, browserRelease),
        'cloud_client_stale', 'a release-bound dependency is never served without its release');
}
const versionedPage = asset => renderWeb(asset, root, { release: browserRelease, artifactSha256: 'f'.repeat(64) }).body;
const manifest = JSON.parse(versionedPage('manifest'));
equal(manifest.icons, [
    { src: releasePrefix + 'icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
    { src: releasePrefix + 'icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: releasePrefix + 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: releasePrefix + 'icon-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
], 'only mask-safe artwork is eligible for the platform mask');
for (const asset of ['page', 'compatibility']) {
    const parsed = tags(versionedPage(asset));
    for (const [rel, filename] of [['icon', 'icon.svg'], ['apple-touch-icon', 'apple-touch-icon.png']]) {
        equal(parsed.filter(tag => tag.name === 'link' && tag.attrs.rel === rel).map(tag => tag.attrs.href),
            [releasePrefix + filename], 'the page has one release-bound ' + rel);
    }
    ok(parsed.some(tag => tag.name === 'img' && tag.attrs.src === releasePrefix + 'mark.svg'), 'header uses the foreground mark');
}
for (const [file, size] of [['icon-192.png', 192], ['icon-512.png', 512], ['icon-maskable.png', 512], ['apple-touch-icon.png', 180]]) {
    const entry = findWebEntry('GET', releasePrefix + file);
    const { type, body } = renderWeb(entry.asset, root);
    equal(type, 'image/png');
    equal(body, readFileSync(path.join(root, 'cloud/web', file)), 'icon response preserves the original PNG bytes');
    equal([body.readUInt32BE(16), body.readUInt32BE(20)], [size, size], 'PNG dimensions match the declared size');
}
for (const asset of ['brandStyle', 'identityStyle']) {
    const { body } = renderWeb(asset, root);
    ok(body.includes("url('./eremite-account-light.webp')"), 'background inherits the owning stylesheet release');
}
// The public feature index is scoped to the page, including when signup is closed.
for (const registrationEnabled of [false, true]) {
    const home = renderProductPage('product', null, { registrationEnabled, version: browserRelease }).body;
    const elements = tags(home);
    const anchors = elements.filter(tag => tag.name === 'a').map(tag => tag.attrs.href);
    const ids = elements.map(tag => tag.attrs.id).filter(Boolean);
    equal(ids.length, new Set(ids).size, 'product section IDs are unique');
    for (const link of anchors.filter(href => href?.startsWith('#'))) ok(ids.includes(link.slice(1)), 'working internal destination ' + link);
    for (const link of ['/login', '/download', '/help', '/help#offline-files', '/support']) ok(anchors.includes(link), 'public entry ' + link);
    equal(anchors.includes('/register'), registrationEnabled, 'signup follows the registration setting');
    ok(!home.includes('id="login-form"') && !elements.some(tag => tag.attrs.type === 'password'), 'the introduction never collects credentials');
    for (const text of ['跨设备个人信息管理软件','资料库','文件预览','行动台','模型服务','单次授权','设备授权','离线访问','数据导出','工作区实拍，使用示例资料']) {
        ok(home.includes(text), 'product explanation includes ' + text);
    }
    equal(elements.filter(tag => tag.name === 'input' && tag.attrs.type === 'search').length, 1, 'one feature search');
    equal(elements.filter(tag => tag.name === 'a' && tag.attrs['data-keywords'] !== undefined).length, 8, 'eight indexed product features');
    equal(elements.filter(tag => tag.name === 'button' && tag.attrs['data-tour-tab']).length, 3, 'three switchable product views');
    const help = renderProductPage('help', null, { registrationEnabled, version: browserRelease }).body;
    ok(help.includes('id="offline-files"'), 'the AI example links to a real answer in Help');
    ok(help.includes('id="install-web"') && help.includes('id="file-service"'), 'download assistance links have destinations');
    ok(help.includes('class="product-button primary" href="/support"') && help.includes('不会提交给支持团队'), 'separate actual support from a local text download');
}

// Exercise the real feature search binding with a controlled set of link targets.
{
    const js = readFileSync(path.join(root,'cloud/web/product-tour.js'),'utf8');
    const install = runInNewContext(js + '\nmountFeatureIndex', {
        window: { matchMedia: () => ({matches: false}) },
        document: { addEventListener() {} },
    });
    const events = {};
    let destination = null;
    const field = { value: '', closest: () => label, addEventListener(type, handler) { events[type] = handler; } };
    const label = { hidden: true }, title = {}, empty = {};
    const links = [
        { textContent: '资料管理', dataset: { keywords: '资料库 标签' } },
        { textContent: '文件工具', dataset: { keywords: 'PDF 合并' }, hidden: true },
    ];
    for (const link of links) link.click = () => { destination = link.textContent; };
    const results = { addEventListener() {} };
    const dom = { input: field, '[role="status"]': title, '.index-empty': empty, '.index-matches': results };
    install({ querySelector: selector => dom[selector], querySelectorAll: () => links, addEventListener() {} });
    equal(results.hidden, true, 'the actual library capture is visible before search');
    events.focus();
    equal(results.hidden, false, 'focus offers feature destinations');
    equal(label.hidden, false, 'show search only after initialization');
    equal(links.map(link => link.hidden), [false, true], 'initially show the primary features');
    field.value = 'ｐＤＦ 合并';
    events.input();
    equal(links.map(link => link.hidden), [true, false], 'fold width, whitespace and case');
    events.keydown({key:'Enter',isComposing:true});
    equal(destination, null, 'do not navigate during Chinese composition');
    events.keydown({key:'Enter',preventDefault(){}});
    equal(destination, '文件工具', 'open a matching destination from the keyboard');
    field.value = '<unrecognized>';
    events.input();
    equal(empty.hidden, false, 'unknown features offer help');
    events.keydown({key:'Escape',preventDefault(){}});
    equal(results.hidden, true, 'Escape restores the workspace preview');
    equal([field.value, empty.hidden, ...links.map(link => link.hidden)], ['',true,false,true], 'reset the local index');
}

const skyRuntime = readFileSync(path.join(root, 'cloud/web/product-sky.js'), 'utf8');
const { skyAt, palettes } = runInNewContext(skyRuntime + '\n({ skyAt, palettes })', {
    document: { querySelectorAll: () => [] },
});
for (const [hour, before, after] of [[5, 'night', 'dawn'], [8, 'dawn', 'day'], [17, 'day', 'sunset'], [19, 'sunset', 'night']]) {
    const sample = seconds => skyAt(new Date(2026, 0, 14, hour, 0, seconds));
    equal(sample(-1800).colors, palettes[before], 'transition starts at the preceding palette');
    equal(sample(1800).colors, palettes[after], 'transition ends at the following palette');
    equal(sample(0).colors, palettes[before].map((channel, index) => (channel + palettes[after][index]) / 2),
        'each local boundary is the midpoint of a continuous blend');
    for (const second of [-1800, 0, 1800]) {
        const previous = sample(second - 1).colors;
        ok(sample(second + 1).colors.every((channel, i) => Math.abs(channel - previous[i]) < 0.25),
            'no hard palette change at the start, midpoint or end');
    }
}
// A compositor stall at first paint used to consume almost the entire trace.
// Exercise the actual opening clock with deterministic frame times.
function openingFixture(markWidth) {
    const element = { dataset: {} };
    const controls = {};
    const requests = new Map();
    const events = new Map();
    const parts = ['signature-weave', 'signature-align', 'product-arrive'].map(animationName => ({
        animationName, effect: { getComputedTiming: () => ({ endTime: 1440 }) }, currentTime: 0,
    }));
    const intro = {
        getAnimations: () => parts,
        querySelector: selector => selector === '.product-actions' ? controls : { getBBox: () => ({ width: markWidth }) },
    };
    let now = 0;
    let serial = 0;
    runInNewContext(readFileSync(path.join(root, 'cloud/web/product-tour.js'), 'utf8'), {
        AbortController, Element: class { getAnimations() {} }, location: { hash: '' },
        performance: { now: () => now, getEntriesByType: () => [{ type: 'navigate' }] },
        sessionStorage: { getItem: () => null, setItem() {} },
        document: {
            currentScript: { hasAttribute: name => name === 'data-home' },
            documentElement: element, querySelector: () => intro, readyState: 'interactive', addEventListener() {},
        },
        window: {
            matchMedia: () => ({ matches: true, addEventListener() {} }),
            addEventListener: (event, listener) => events.set(event, listener),
        },
        requestAnimationFrame: callback => { requests.set(++serial, callback); return serial; },
        cancelAnimationFrame: key => requests.delete(key),
    });
    return {
        frame(time) {
            now = time;
            const pending = [...requests.values()];
            requests.clear();
            pending.forEach(callback => callback(time));
        },
        parts, events, requests, attributes: element.dataset,
    };
}
{
    const opening = openingFixture(204);
    opening.frame(0);
    opening.frame(16);
    opening.frame(416);
    const elapsed = opening.parts[0].currentTime;
    ok(elapsed > 0 && elapsed <= 1000 / 30, 'a dropped frame does not skip the mark');
    ok(opening.parts.every(part => part.currentTime === elapsed), 'all components use the same clock');
    opening.events.get('pointerdown')();
    ok(!('opening' in opening.attributes) && !opening.requests.size, 'interaction immediately exposes the finished page');
    const missing = openingFixture(0);
    missing.frame(0);
    missing.frame(1200);
    ok(!('opening' in missing.attributes) && !missing.requests.size, 'unavailable artwork cannot block access');
}
for (const filename of ['cloud.js/extra','%63loud.js','build-info.json','support.js']) {
    equal(findWebEntry('GET',releasePrefix+filename),undefined,'release prefix never serves undeclared paths');
}
equal(findWebEntry('POST',releasePrefix+'cloud.js'),undefined,'release graph is read only');
for (const directive of ['worker-src','media-src']) equal(csp.get(directive), ["'self'"]);
equal(nodes.filter(node => node.type === 'CallExpression' && node.callee.type === 'Identifier' && ['setTimeout', 'setInterval'].includes(node.callee.name) && node.arguments[0]?.type === 'Literal' && typeof node.arguments[0].value === 'string').length, 0, 'no string-evaluated timer');
equal(nodes.filter(node => node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && node.callee.computed && property(node.callee) === undefined).length, 0, 'no opaque computed method execution');
equal(nodes.filter(node => node.type === 'AssignmentExpression' && node.left.type === 'MemberExpression' && node.left.computed && property(node.left) === undefined).length, 0, 'no opaque computed DOM/property writes');
const request = functionByName('request');
const fetches = descendants(request).filter(node => namedCall(node, 'fetch'));
equal(nodes.filter(node => namedCall(node, 'fetch')).length, 1, 'all browser calls pass one request boundary');
equal(fetches.length, 1);
const options = new Map(fetches[0].arguments[1].properties.filter(node => node.type === 'Property').map(node => [node.key.name ?? node.key.value, node.value]));
equal(options.get('credentials')?.value, 'same-origin');
equal(options.get('cache')?.value, 'no-store');
ok(descendants(request).some(node => node.type === 'CallExpression' && member(node.callee, 'JSON', 'stringify')), 'outbound mutation payloads use JSON bodies');
const safeText = functionByName('node');
ok(assignments(safeText).some(node => property(node.left) === 'textContent'), 'business labels use text nodes');
const saveForm = functionByName('saveForm');
const currentEditor = descendants(saveForm).find(node => node.type === 'IfStatement' && node.test.type === 'BinaryExpression' && node.test.operator === '===' && member(node.test.left, 'form', 'parentElement') && domId(node.test.right) === 'editor-body');
ok(currentEditor, 'an older save completion verifies that its form is still the current editor');
const saveCleanup = descendants(saveForm).filter(node => namedCall(node, 'cleanEditor') && node.arguments[0]?.value === true);
equal(saveCleanup.length, 1);
ok(saveCleanup.every(node => node.start >= currentEditor.consequent.start && node.end <= currentEditor.consequent.end), 'an old completion cannot force-close another dirty form');

// Request and render generations are privacy boundaries: a successful old
// response must not become visible after logout, a new principal or navigation.
const isEpochDifference = node => node?.type === 'BinaryExpression' && node.operator === '!==' && node.left.type === 'Identifier' && node.left.name === 'epoch' && node.right.type === 'Identifier' && node.right.name === 'sessionEpoch';
const throwsStale = node => descendants(node).some(value => value.type === 'ThrowStatement' && namedCall(value.argument, 'staleResponse'));
const requestVariables = descendants(request).filter(node => node.type === 'VariableDeclarator');
ok(requestVariables.some(node => node.id.name === 'epoch' && node.init?.type === 'Identifier' && node.init.name === 'sessionEpoch'));
ok(requestVariables.some(node => node.id.name === 'controller' && node.init?.type === 'NewExpression' && node.init.callee.name === 'AbortController'));
equal(property(options.get('signal')), 'signal');
equal(options.get('signal').object.name, 'controller');
const requestTry = request.body.body.find(node => node.type === 'TryStatement');
ok(requestTry);
const guardedReturn = requestTry.block.body.findIndex(node => node.type === 'IfStatement' && isEpochDifference(node.test) && throwsStale(node.consequent));
const returnBody = requestTry.block.body.findIndex(node => node.type === 'ReturnStatement' && node.argument?.name === 'value');
ok(guardedReturn >= 0 && returnBody > guardedReturn, 'the response epoch is checked before returning private body data');
const catchStatements = requestTry.handler.body.body;
ok(catchStatements[0]?.type === 'IfStatement' && isEpochDifference(catchStatements[0].test) && throwsStale(catchStatements[0].consequent), 'stale epoch is classified before preserving another error code');
ok(descendants(requestTry.finalizer).some(node => node.type === 'CallExpression' && member(node.callee, 'pendingRequests', 'delete') && node.arguments[0]?.name === 'controller'));
ok(descendants(requestTry.finalizer).some(node => namedCall(node, 'clearTimeout')));
const abort = new AbortController(); abort.abort();
equal(abort.signal.reason.name, 'AbortError');
equal(abort.signal.reason.code, 20, 'native abort errors have a truthy numeric code and must not bypass stale classification');
const invalidate = functionByName('invalidateRequests');
for (const name of ['sessionEpoch', 'renderEpoch']) ok(descendants(invalidate).some(node => node.type === 'UpdateExpression' && node.operator === '++' && node.argument.name === name));
ok(descendants(invalidate).some(node => node.type === 'ForOfStatement' && node.right.name === 'pendingRequests' && descendants(node.body).some(value => value.type === 'CallExpression' && property(value.callee) === 'abort')));
ok(descendants(invalidate).some(node => node.type === 'CallExpression' && member(node.callee, 'pendingRequests', 'clear')));
function invalidatesBeforeRequest(node) {
  const invalidation = descendants(node).find(value => namedCall(value, 'invalidateRequests'));
  const outbound = descendants(node).filter(value => namedCall(value, 'request')).sort((a, b) => a.start - b.start)[0];
  ok(invalidation && (!outbound || invalidation.start < outbound.start), 'authentication transition invalidates pending responses first');
}
invalidatesBeforeRequest(functionByName('logout'));
invalidatesBeforeRequest(functionByName('showAuth'));
const listener = (id, event) => nodes.find(node => node.type === 'CallExpression' && property(node.callee) === 'addEventListener' && domId(node.callee.object) === id && node.arguments[0]?.value === event)?.arguments[1];
for (const [id, event] of [['login-form', 'submit'], ['restart-login', 'click']]) {
  const callback = listener(id, event); ok(callback); invalidatesBeforeRequest(callback);
}
for (const id of ['login-form', 'mfa-form', 'enrollment-form']) {
  const callback = listener(id, 'submit'); ok(callback);
  const attempt = descendants(callback).find(node => node.type === 'VariableDeclarator' && node.id.name === 'attempt' && node.init?.name === 'sessionEpoch');
  ok(attempt, 'each authentication attempt has a generation');
  const finalizer = descendants(callback).find(node => node.type === 'TryStatement' && node.finalizer)?.finalizer;
  ok(descendants(finalizer).some(node => node.type === 'IfStatement' && node.test.type === 'BinaryExpression' && node.test.operator === '===' && node.test.left.name === 'attempt' && node.test.right.name === 'sessionEpoch'), 'an old auth attempt cannot enable controls for a newer attempt');
}
const problem = functionByName('problem');
ok(problem.body.body[0]?.type === 'IfStatement' && descendants(problem.body.body[0].test).some(node => node.type === 'Literal' && node.value === 'stale_response') && problem.body.body[0].consequent.type === 'ReturnStatement', 'discarded responses never display obsolete errors');
function lexicalNodes(node) {
  const result = [];
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    if (typeof value.type === 'string') result.push(value);
    if (value !== node && ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(value.type)) return;
    for (const child of Object.values(value)) {
      if (Array.isArray(child)) child.forEach(visit);
      else if (child && typeof child === 'object') visit(child);
    }
  }
  visit(node); return result;
}
const render = functionByName('render');
const renderNodes = lexicalNodes(render);
for (const name of ['content', 'scope']) {
  ok(renderNodes.some(node => node.type === 'VariableDeclarator' && node.id.name === name && namedCall(node.init, 'node') && node.init.arguments[0]?.value === 'div'), 'render builds detached containers');
}
const commit = renderNodes.find(node => node.type === 'VariableDeclarator' && node.id.name === 'commit')?.init;
ok(commit?.type === 'ArrowFunctionExpression');
const commitGuard = commit.body.body[0];
ok(commitGuard?.type === 'IfStatement' && commitGuard.consequent.type === 'ReturnStatement');
ok(descendants(commitGuard.test).some(isEpochDifference));
ok(descendants(commitGuard.test).some(node => node.type === 'BinaryExpression' && node.operator === '!==' && node.left.name === 'generation' && node.right.name === 'renderEpoch'));
const realRenderWrites = descendants(render).filter(node => node.type === 'CallExpression' && property(node.callee) === 'replaceChildren' && ['content', 'scope'].includes(domId(node.callee.object)));
equal(realRenderWrites.length, 2);
ok(realRenderWrites.every(node => node.start >= commitGuard.end && node.end < commit.end), 'all visible render replacement happens after the generation guard');
const commitCalls = renderNodes.filter(node => namedCall(node, 'commit'));
equal(commitCalls.length, 3, 'search, selected Project and normal-list branches each commit');
const renderReturns = renderNodes.filter(node => node.type === 'ReturnStatement' && node.start > commit.end);
equal(renderReturns.length, 2, 'only the two explicit render branches return after building content');
for (const statement of renderReturns) {
  const block = renderNodes.find(node => node.type === 'BlockStatement' && node.body.includes(statement));
  const preceding = block?.body[block.body.indexOf(statement) - 1];
  ok(preceding?.type === 'ExpressionStatement' && namedCall(preceding.expression, 'commit'), 'each early render return commits through the guarded boundary');
}
ok(namedCall(render.body.body.at(-1)?.expression, 'commit'), 'the ordinary list branch ends with the guarded commit');

// Check the literal API surface represented by simple literal branches, not a
// source substring: both sides of create/update and archive/unarchive count.
function literalStrings(expression) {
  if (!expression) return [];
  if (expression.type === 'Literal') return typeof expression.value === 'string' ? [expression.value] : [];
  if (expression.type === 'ConditionalExpression') return [...new Set([...literalStrings(expression.consequent), ...literalStrings(expression.alternate)])];
  if (expression.type === 'LogicalExpression') return [...new Set([...literalStrings(expression.left), ...literalStrings(expression.right)])];
  if (expression.type === 'BinaryExpression' && expression.operator === '+') return literalStrings(expression.left).flatMap(left => literalStrings(expression.right).map(right => left + right));
  return [];
}
let literalRoutes = 0;
for (const call of nodes.filter(node => namedCall(node, 'core') || namedCall(node, 'mutate'))) {
  const owners = literalStrings(call.arguments[0]);
  const operations = literalStrings(call.arguments[1]);
  if (!operations.length) continue;
  const method = namedCall(call, 'mutate') || call.arguments[3]?.value === true ? 'POST' : 'GET';
  for (const operation of operations) {
    if (!owners.length) ok(coreEntries.some(entry => entry.method === method && entry.path.endsWith('/' + operation)), `dynamic owner uses registered ${method} ${operation}`);
    for (const owner of owners) {
      ok(coreEntries.some(entry => entry.method === method && entry.path === `/api/core/${owner}/${operation}`), `UI uses registered ${method} ${owner}/${operation}`);
      literalRoutes++;
    }
  }
}
ok(literalRoutes >= 20, 'business operation coverage must include the full current UI, not just authentication');
for (const call of nodes.filter(node => namedCall(node, 'request'))) {
  const paths = literalStrings(call.arguments[0]);
  const methodProperty = call.arguments[1]?.properties?.find(node => node.type === 'Property' && (node.key.name ?? node.key.value) === 'method');
  const method = methodProperty?.value?.value ?? 'GET';
  for (const pathname of paths.filter(value => value.startsWith('/api/'))) ok(entries.some(entry => entry.method === method && entry.path === pathname), `auth/session UI uses registered ${method} ${pathname}`);
}

const activate = functionByName('activate');
const changedPrincipal = descendants(activate).find(node => node.type === 'IfStatement' && descendants(node.test).some(value => value.type === 'BinaryExpression' && value.operator === '!==' && member(value.left, 'state', 'principal')));
ok(changedPrincipal, 'a changed principal has an explicit private UI reset branch');
stateReset(changedPrincipal.consequent, { project: undefined, folder: null, view: 'projects', cursor: null, trash: false });
ok(forcesCleanEditor(changedPrincipal.consequent));
ok(clearsChildren(changedPrincipal.consequent, 'content'));
for (const [form, field] of [['login-form', 'password'], ['mfa-form', 'totp'], ['mfa-form', 'recoveryCode']]) {
  ok(assignments(activate).some(node => property(node.left) === 'value' && property(node.left.object) === field && domId(node.left.object.object) === form && node.right.value === ''), `activation clears ${field}`);
}
const logout = functionByName('logout');
stateReset(logout, { csrf: null, principal: null, project: undefined, folder: null, view: 'projects', cursor: null, trash: false, challenge: null, enrollment: null, dirty: false });
ok(forcesCleanEditor(logout));
for (const id of ['content', 'scope']) ok(clearsChildren(logout, id));
for (const id of ['enrollment-secret', 'enrollment-codes']) ok(clearsValue(logout, id));

// Legacy/current relation editing allows 100 IDs, while the explicit Draft
// creation contract remains 10. These are distinct operations in the service.
const sources = functionByName('actionSources');
ok(descendants(sources).some(node => node.type === 'BinaryExpression' && node.operator === '>' && member(node.left, 'selected', 'size') && node.right.value === 100));
ok(descendants(sources).some(node => namedCall(node, 'core') && node.arguments[0]?.value === 'actions' && node.arguments[1]?.value === 'replaceLinks'));
ok(descendants(sources).some(node => node.type === 'ForOfStatement' && node.right.type === 'Identifier' && node.right.name === 'selected' && descendants(node.body).some(value => namedCall(value, 'core') && value.arguments[0]?.value === 'inbox' && value.arguments[1]?.value === 'get')), 'existing selected relations are shown independently of available-list pagination');
const actionNodes = descendants(actions);
const create = actionNodes.find(node => node.type === 'Property' && node.key.name === 'create' && node.value.type === 'FunctionExpression');
ok(create);
ok(descendants(create).some(node => node.type === 'IfStatement' && member(node.test, 'input', 'draft') && descendants(node.consequent).some(value => namedCall(value, 'assertDraftContentLimit'))));
const replace = actionNodes.find(node => node.type === 'Property' && node.key.name === 'replaceLinks' && node.value.type === 'FunctionExpression');
ok(replace);
equal(descendants(replace).some(node => namedCall(node, 'assertDraftContentLimit')), false);
assertDraftContentLimit(Array.from({ length: 10 }, (_, index) => 'id-' + index)); checks++;
assert.throws(() => assertDraftContentLimit(Array.from({ length: 11 }, (_, index) => 'id-' + index))); checks++;

console.log(JSON.stringify({ event: 'cloud_web_contract_pass', checks, literalRoutes, coverage: 'static UI contract plus real pure rule/header functions', parser: 'real acorn', realBrowser: false, databaseHost: false }));

// Execute the shipped client and its real event callbacks under controlled failures.
await import('./cloud-web-logout.test.mjs');

await import('./cloud-web-files.test.mjs');
const configuredDownload = { download:'https://downloads.example.test/Eremite.msix',sha256:'9'.repeat(64),version:'1.2.3' };
assert.match(renderProductPage('download', readPublicRelease(JSON.stringify(configuredDownload))).body, /https:\/\/downloads\.example\.test\/Eremite\.msix/u);
assert.doesNotMatch(renderProductPage('download', null).body, /https:\/\/downloads\.example\.test/u);
for (const download of ['http://downloads.example.test/Eremite.msix','https://x:y@downloads.example.test/Eremite.zip','https://downloads.example.test/Eremite.zip?q=x','javascript:void(0)']) {
  assert.throws(() => readPublicRelease(JSON.stringify({ ...configuredDownload, download })), { code:'cloud_public_release_invalid' });
}
