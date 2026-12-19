import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { launchIsolatedBrowser } from './isolated-browser.mjs';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, linkSync, unlinkSync } from 'node:fs';
import { createServer as createProviderServer } from 'node:http';
import { createServer, request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TOTP, Secret } from '../cloud/node_modules/otpauth/dist/otpauth.node.mjs';
import { createOwnerMaintenance } from '../cloud/identity/identity.mjs';
import { createPlatformMaintenance } from '../cloud/identity/access.mjs';
import { createSyntheticMailTransport, drainMail } from '../cloud/admission/mail.mjs';
import { handleCloudRequest } from '../cloud/http/handler.mjs';
import { artifactFiles, verifyCloudArtifact } from '../scripts/cloud-start.mjs';
import { securityHeaders } from '../cloud/http/security.mjs';
import { startNativeHost } from '../cloud/sync/native-host.mjs';
import { syntheticReplicaRoot } from '../cloud/sync/sqlite-replica.mjs';
import { acceptanceProvider, acceptanceWorkspace } from './unified-acceptance-workspace.mjs';
import { acceptanceFiles } from './unified-acceptance-files.mjs';
import { syntheticOfflineRoot } from '../cloud/sync/offline-files.mjs';
import { managedToolFixture } from './managed-native-tool-fixture.mjs';
import { checkManagedToolsBrowser, seedManagedBrowserFiles } from './unified-managed-tools-browser.mjs';
import { makePdfFixture } from './viewer-fixtures.mjs';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const artifactRoot = process.env.EREMITE_ACCEPTANCE_ARTIFACT ? realpathSync(process.env.EREMITE_ACCEPTANCE_ARTIFACT) : path.join(source, '.next-cloud');
const reproduce = process.argv.includes('--acceptance-reproduce');
const viewerDeltaOnly = process.argv.includes('--viewer-delta');
const focused = reproduce || viewerDeltaOnly || process.argv.includes('--acceptance');
const offlineWorkspaceOnly = process.argv.includes('--offline-workspace');
const interactive = process.argv.includes('--preview-workspace');
const captureWorkspace = process.argv.includes('--capture-workspace');
const publicProductOnly = process.argv.includes('--public-product');
const recoveryOnly = process.argv.includes('--workspace-recovery');
const entryAndRegistration = recoveryOnly || publicProductOnly || process.argv.includes('--entry-and-registration');
const managedToolsBrowser=process.argv.includes('--managed-tools');
const manifest = verifyCloudArtifact(artifactRoot);
const pwaUpgrade = process.argv.includes('--pwa-upgrade');
let predecessor;
if (pwaUpgrade) {
  const root = realpathSync(process.env.EREMITE_PWA_PREDECESSOR_ARTIFACT);
  const expectedDigest = process.env.EREMITE_PWA_PREDECESSOR_SHA256;
  const identity = JSON.parse(readFileSync(path.join(root,'build-info.json'),'utf8'));
  assert.match(expectedDigest, /^[0-9a-f]{64}$/u);
  assert.equal(identity.artifactSha256, expectedDigest);
  assert.notEqual(identity.sourceSha256, manifest.sourceSha256, 'predecessor is a distinct published graph');
  const sortedFiles = files => JSON.stringify(Object.entries(files).sort());
  assert.equal(sortedFiles(artifactFiles(root)), sortedFiles(identity.files), 'all historical artifact files match its manifest');
  assert.equal(createHash('sha256').update(sortedFiles(identity.files)).digest('hex'), expectedDigest);
  const web = await import(pathToFileURL(path.join(root,'cloud/web/page.mjs')).href);
  predecessor = { root, identity, ...web };
}
const opensslPath = ['C:/Program Files/Git/mingw64/bin/openssl.exe', 'D:/Program Files/Git/mingw64/bin/openssl.exe'].find(existsSync);
assert(process.env.EREMITE_BROWSER_WSL_DISTRO, 'Configure isolated Linux browser tests, Windows Chrome is prohibited.');
assert.ok(opensslPath, 'A verified local OpenSSL generates disposable localhost TLS material');
const parent = realpathSync(process.env.EREMITE_TEST_TMPDIR || tmpdir());
const temporary = mkdtempSync(path.join(parent, 'eremite-unified-browser-'));
const db = new DatabaseSync(path.join(temporary, 'synthetic.sqlite'));
const keyring = { activeKeyId: 'synthetic', keys: new Map([['synthetic', Buffer.alloc(32, 81)]]) };
const mailbox = createSyntheticMailTransport(), proxyToken = 'b'.repeat(64);
const password = 'Synthetic browser account password 2026';
const phrase = password;
const title = 'Browser synchronized link ' + randomUUID();
const editedTitle = title + ' edited offline';
const hostKey = Symbol.for('eremite.cloud.host.v1'), previousHost = globalThis[hostKey];
const realNow = Date.now;
let clock = realNow(), origin, server, chrome, cdp, fixtureCertificate, checks = 0;
const browserErrors = [], serverErrors = [];
let browserClosed = false;
let disconnected = false, disconnectedRequests = 0;
let sessionUnavailable = false;
let aiProvider, aiProviderCalls=0;
const provider = acceptanceProvider();
let nativeDisconnected = false, nativeHost, nativeDirectory, nativeFilesDirectory;
const nativeResponses = [];
let peerResets = 0;
let managedWorker;
Date.now = () => clock;
const check = (condition, message) => { assert.ok(condition, message); checks++; };
const equal = (actual, expected, message) => { assert.deepEqual(actual, expected, message); checks++; };
const otp = secret => new TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret: Secret.fromBase32(secret) }).generate({ timestamp: clock });
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
async function until(work, description, timeout = 20000) {
  const started = performance.now(); let last;
  while (performance.now() - started < timeout) {
    try { last = await work(); if (last) return last; } catch (error) { last = error.message; }
    await pause(100);
  }
  throw new Error(`${description}: timeout; last=${String(last).slice(0, 600)}`);
}

// The Linux browser can create the target in the shared directory before
// publishing its contents. Read a complete document in the same polling step.
async function recoveryDownload(filename) {
  return until(() => {
    if (!existsSync(filename)) return false;
    const document = JSON.parse(readFileSync(filename, 'utf8'));
    return document?.complete === true && document;
  }, 'complete local recovery archive');
}

class DevTools {
  constructor(socket) {
    this.socket = socket; this.serial = 0; this.pending = new Map();
    socket.addEventListener('close', () => this.close());
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id); clearTimeout(pending.timer);
        if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
        else pending.resolve(message.result);
      } else if (message.method === 'Runtime.exceptionThrown') {
        browserErrors.push(message.params.exceptionDetails?.exception?.description || message.params.exceptionDetails?.text || 'browser exception');
      }
    });
  }
  send(method, params = {}, sessionId) {
    params = this.socket.files(method, params);
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 20000);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  async evaluate(sessionId, expression) {
    const value = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId);
    if (value.exceptionDetails) throw new Error(value.exceptionDetails.exception?.description || value.exceptionDetails.text);
    return value.result.value;
  }
  close() { for (const value of this.pending.values()) { clearTimeout(value.timer); value.reject(new Error('CDP closed')); } this.pending.clear(); this.socket.close(); }
}

async function api(route, body, session, expected = 200) {
  const release = globalThis[hostKey].runtime.applicationIdentity.sourceSha256;
  return new Promise((resolve, reject) => {
    const outgoing = httpsRequest(origin + route, {
      method: body === undefined ? 'GET' : 'POST', ca: fixtureCertificate, family: 4,
      headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Eremite-Client-Release': release,
        ...(session ? { Cookie: session.cookie, 'X-Eremite-CSRF': session.csrfToken } : {}) },
    }, incoming => {
      const chunks = [];
      incoming.on('data', chunk => chunks.push(chunk)); incoming.on('error', reject);
      incoming.on('end', () => {
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          assert.equal(incoming.statusCode, expected, `${route}: ${JSON.stringify(value)}`);
          resolve({ value, cookie: incoming.headers['set-cookie']?.[0]?.split(';')[0] });
        } catch (error) { reject(error); }
      });
    });
    outgoing.on('error', reject); outgoing.setTimeout(15000, () => outgoing.destroy(new Error('synthetic API timeout')));
    outgoing.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
async function login(loginName, secret) {
  clock += 30000;
  const { value: challenge } = await api('/api/auth/login', { login: loginName, password });
  const result = await api('/api/auth/challenge', { challengeToken: challenge.challengeToken, totp: otp(secret) });
  check(result.cookie?.startsWith('__Host-eremite_session='), 'real password/MFA login issues the secure session');
  return { cookie: result.cookie, csrfToken: result.value.csrfToken };
}
async function otherAccount(admin) {
  const email = 'other@unified-browser.test';
  await api('/api/admin/invitations/create', { email, locale: 'en', reason: 'Synthetic browser account isolation' }, admin);
  await drainMail(db, keyring, mailbox);
  const invitation = mailbox.messages.findLast(message => message.to === email && message.template === 'invitation');
  assert.ok(invitation);
  const { value: enrollment } = await api('/api/auth/register', { invitationToken: invitation.payload.invitationToken, password, locale: 'en' });
  const { value: material } = await api('/api/auth/enrollment', enrollment);
  await api('/api/auth/enrollment/complete', { ...enrollment, totp: otp(material.secret), recoveryAcknowledged: true });
  return login(email, material.secret);
}
async function cookie(sessionId, session) {
  const index = session.cookie.indexOf('=');
  const result = await cdp.send('Network.setCookie', { name: session.cookie.slice(0, index), value: session.cookie.slice(index + 1), url: origin, path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }, sessionId);
  check(result.success, 'Chrome accepts the isolated secure session');
}
async function browserTab(browserContextId) {
  browserContextId ??= (await cdp.send('Target.createBrowserContext')).browserContextId;
  const target = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const attached = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const id = attached.sessionId;
  for (const method of ['Page.enable', 'Runtime.enable', 'Network.enable']) await cdp.send(method, {}, id);
  return id;
}
async function device(session) {
  const id = await browserTab();
  await cookie(id, session);
  await cdp.send('Page.navigate', { url: origin + '/workspace' }, id);
  await until(() => cdp.evaluate(id, 'Boolean(document.querySelector("input[name=phrase]"))'), 'workspace unlock form');
  return id;
}
async function fill(sessionId, name, value, formLabel) {
  const prefix = formLabel ? 'form[aria-label="' + formLabel + '"] ' : '';
  const inputSelector = prefix + 'input[name="' + name + '"], ' + prefix + 'textarea[name="' + name + '"]';
  await until(() => cdp.evaluate(sessionId, `(() => { const input = document.querySelector(${JSON.stringify(inputSelector)}); if (!input || input.disabled || input.closest("[inert]")) return false; Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, ${JSON.stringify(value)}); input.dispatchEvent(new Event('input', {bubbles:true})); input.dispatchEvent(new Event('change', {bubbles:true})); return true; })()`), 'editable input ' + inputSelector);
}
async function press(sessionId, text, formLabel) {
  const selector = formLabel ? 'form[aria-label="' + formLabel + '"] button' : 'button';
  await until(() => cdp.evaluate(sessionId, `(() => {
    const label = ${JSON.stringify(text)};
    const matches = [...document.querySelectorAll(${JSON.stringify(selector)})].filter(button =>
      button.getClientRects().length && !button.closest('[inert]') &&
      (button.getAttribute('aria-label') === label || button.innerText.trim() === label));
    const button = matches.findLast(node => node.closest('.ui-dialog')) ?? matches[0];
    if (!button || button.disabled) return false;
    button.click(); return true;
  })()`), 'button ' + text);
}
async function pressSecondary(sessionId, text) {
  const narrow = await cdp.evaluate(sessionId, 'Boolean(document.querySelector(".unified-mobile-menu summary")?.getClientRects().length)');
  if (narrow) {
    await cdp.evaluate(sessionId, `(() => {
      const menu = document.querySelector('.unified-mobile-menu');
      if (!menu.open) menu.querySelector('summary').click();
    })()`);
  }
  await press(sessionId, text);
  if (narrow) check(await cdp.evaluate(sessionId, "!document.querySelector('.unified-mobile-menu').open"), 'secondary navigation closes the mobile menu');
}
const textIncludes = (sessionId, text) => cdp.evaluate(sessionId, `document.body.innerText.includes(${JSON.stringify(text)})`);
const hasPendingCount = (sessionId, expected) => cdp.evaluate(sessionId, `(() => {
  const status = document.querySelector('.unified-sync[role="status"]');
  if (!status?.getClientRects().length) return false;
  const count = status.innerText.match(/ · ([0-9]+) 项待同步$/u);
  return (count ? Number(count[1]) : 0) === ${JSON.stringify(expected)};
})()`);
const rowIncludes = (sessionId, text) => cdp.evaluate(sessionId, `[...document.querySelectorAll('button.content-row strong')].some(row => row.textContent === ${JSON.stringify(text)})`);
async function unlock(sessionId, value = phrase) {
  await fill(sessionId, 'phrase', value); await press(sessionId, '解锁资料库');
}

async function checkPwaUpgrade(session, runtime, browserVersion) {
  const oldRelease = predecessor.identity.sourceSha256;
  const newRelease = manifest.sourceSha256;
  const offline = async (id, value) => {
    disconnected = value;
    await cdp.send('Network.emulateNetworkConditions', {
      offline: value, latency: 0, downloadThroughput: value ? 0 : -1, uploadThroughput: value ? 0 : -1,
    }, id);
  };
  const pageRelease = async id => cdp.evaluate(id, 'document.documentElement.dataset.eremiteRelease');
  const waiting = async id => cdp.evaluate(id, 'navigator.serviceWorker.getRegistration().then(value => value?.waiting?.state ?? null)');
  const cachesFor = async id => cdp.evaluate(id, 'caches.keys().then(keys => keys.filter(key => key.startsWith("eremite-public-static-v1-")))');
  const oldTab = await device(session);
  await until(() => cdp.evaluate(oldTab, 'navigator.serviceWorker.getRegistration().then(value => value?.active?.state === "activated")'), 'legacy service worker activated');
  await cdp.send('Page.reload', { ignoreCache: false }, oldTab);
  await until(() => cdp.evaluate(oldTab, 'Boolean(navigator.serviceWorker.controller && document.querySelector("input[name=phrase]"))'), 'old worker controls the old document');
  equal(await pageRelease(oldTab), oldRelease);
  equal(await cachesFor(oldTab), ['eremite-public-static-v1-' + oldRelease]);
  const legacyPhrase = 'Synthetic offline device phrase 2026';
  await unlock(oldTab, legacyPhrase);
  await until(() => textIncludes(oldTab, '已同步'), 'old release syncs before disconnect');
  await offline(oldTab,true);
  const queued = 'Queued under the predecessor ' + randomUUID();
  await press(oldTab,'行动台'); await press(oldTab,'新建行动');
  await fill(oldTab,'title',queued); await press(oldTab,'创建行动');
  await until(() => hasPendingCount(oldTab,1), 'predecessor durably queues an action offline');
  await press(oldTab,'取消');
  const draft = 'Unsaved predecessor draft';
  await press(oldTab,'新建行动'); await fill(oldTab,'title',draft);
  const oldDocument = await cdp.evaluate(oldTab,'performance.timeOrigin');

  runtime.applicationIdentity = manifest;
  const { targetInfo } = await cdp.send('Target.getTargetInfo', {}, oldTab);
  const newTab = await browserTab(targetInfo.browserContextId);
  await offline(newTab,false);
  await cdp.send('Page.navigate', { url: origin+'/workspace?view=actions' }, newTab);
  await until(() => cdp.evaluate(newTab, 'Boolean(navigator.serviceWorker.controller && document.querySelector("input[name=phrase]"))'), 'new graph mounts under the old controlling worker');
  equal(await pageRelease(newTab), newRelease);
  await until(async () => (await waiting(newTab)) === 'installed', 'new verified worker is waiting while old worker controls');
  const base = '/assets/release/' + newRelease + '/';
  const graph = await cdp.evaluate(newTab,`performance.getEntriesByType("resource").map(({name})=>new URL(name).pathname).filter(path=>path.startsWith("/assets/"))`);
  for (const asset of ['unified-app.mjs','unified-core.mjs','replica.mjs','unified-vault.mjs','unified-indexed.mjs','file-viewer.js','unified-workspace-ask.mjs']) {
    check(graph.includes(base+asset), 'under the old worker the entry used the new path for ' + asset);
  }
  check(graph.every(asset => asset.startsWith(base)), 'old controller did not supply a versionless workspace dependency');
  const pdf = makePdfFixture('Release-scoped PDF renderer',2);
  const renderedPdf = await cdp.evaluate(newTab,`(async () => {
    const viewer = await import(${JSON.stringify(base+'file-viewer.js')});
    const container = document.body.appendChild(document.createElement('div'));
    const bytes = Uint8Array.from(atob(${JSON.stringify(pdf.toString('base64'))}), char => char.charCodeAt(0));
    const abort = new AbortController();
    const errors = [];
    const dispose = await viewer.mountFilePreview(container,
      {availability:'ready',kind:'pdf',fileName:'isolated.pdf',contentUrl:'/synthetic.pdf',byteSize:bytes.length},
      {signal:abort.signal,onError:error=>errors.push(error.message),
        fetchContent:async()=>new Response(bytes,{headers:{'Content-Length':String(bytes.length),'Content-Type':'application/pdf'}})});
    try {
      const engine = await import(${JSON.stringify(base+'pdf.mjs')});
      return { rendered:container.textContent.includes('1 / 2') && container.querySelector('canvas')?.width > 0,
        worker:new URL(engine.GlobalWorkerOptions.workerSrc).pathname,errors };
    } finally { dispose(); container.remove(); }
  })()`);
  equal(renderedPdf,{rendered:true,worker:base+'pdf.worker.mjs',errors:[]},'real lazy PDF renderer and worker follow the same path while old worker controls');
  const activatedDocument = await cdp.evaluate(newTab,'performance.timeOrigin');
  await fill(newTab,'phrase','Unsubmitted new page input');
  await press(newTab,'启用离线更新');
  await until(() => textIncludes(newTab,'新版离线资源已就绪'), 'real Workspace update activates verified public resources');
  equal(await waiting(newTab),null,'worker is no longer waiting');
  equal(await cdp.evaluate(newTab,'performance.timeOrigin'),activatedDocument,'update did not reload activated tab');
  equal(await cdp.evaluate(newTab,'document.querySelector("input[name=phrase]").value'),'Unsubmitted new page input');
  equal(await cdp.evaluate(oldTab,'performance.timeOrigin'),oldDocument,'update did not reload predecessor tab');
  equal(await cdp.evaluate(oldTab,'document.querySelector(".action-create-dialog input[name=title]").value'),draft);
  equal(await cachesFor(newTab),[oldRelease,newRelease].map(value=>'eremite-public-static-v1-'+value),'verified previous release cache is retained');

  await offline(newTab,true);
  await cdp.send('Page.reload', { ignoreCache: false }, newTab);
  await until(() => cdp.evaluate(newTab, 'document.documentElement.dataset.eremiteRelease && !navigator.onLine && Boolean(document.querySelector("input[name=phrase]"))'), 'new worker opens a locked Workspace offline');
  equal(await pageRelease(newTab), newRelease);
  await unlock(newTab, legacyPhrase);
  await until(() => hasPendingCount(newTab,1), 'new offline graph unlocks the action queued under the predecessor');
  const count = title => db.prepare('SELECT count(*) n FROM actions WHERE title=?').get(title).n;
  equal(count(queued),0,'queued action never reached server while offline');
  await offline(newTab,false);
  await cdp.evaluate(newTab, 'window.dispatchEvent(new Event("online"))');
  await until(async () => count(queued) === 1 && await hasPendingCount(newTab,0), 'reconnect publishes predecessor operation once and clears its receipt');
  equal(count(draft),0,'unsaved draft never became a server mutation');
  await cdp.send('Page.navigate', { url: origin + '/workspace' }, newTab);
  await until(() => cdp.evaluate(newTab, 'location.pathname === "/workspace" && !!document.querySelector("input[name=phrase]")'), 'legacy session keeps the existing locked replica');
  check(await cdp.evaluate(newTab, '(async () => EremiteDevice.prepare(' + JSON.stringify(password) + ', await (await fetch("/api/session")).json()))()'), 'the current session can prepare account-bound access');
  await cdp.send('Page.reload', { ignoreCache: false }, newTab);
  await until(() => cdp.evaluate(newTab, 'document.querySelector(".identity-unlock")?.dataset.unlockState === "legacy"'), 'old replica explicitly requests the original passphrase before rewrapping');
  await unlock(newTab, 'Incorrect previous password');
  await until(() => textIncludes(newTab, '无法解锁本机副本'), 'incorrect migration proof never replaces the old key');
  await unlock(newTab, legacyPhrase);
  await until(() => textIncludes(newTab, '已同步'), 'successfully rewraps the same replica after proof');
  await offline(newTab,true);
  await cdp.send('Page.reload', { ignoreCache: false }, newTab);
  await until(() => cdp.evaluate(newTab, '!navigator.onLine && !!document.querySelector("input[name=phrase]")'), 'migrated replica remains locked offline');
  await unlock(newTab, legacyPhrase);
  await until(() => textIncludes(newTab, '无法解锁本机副本'), 'old passphrase alone cannot unlock the migrated replica');
  await unlock(newTab, password);
  await until(() => textIncludes(newTab, '离线'), 'the same account password opens the migrated replica offline');
  await press(newTab, '行动台');
  await until(() => textIncludes(newTab, queued), 'the original action remains readable after key migration');
  equal(count(queued),1,'the rewrap never duplicated the offline write');
  equal(browserErrors,[]);
  equal(serverErrors,[]);
  console.log(JSON.stringify({test:'unified-pwa-upgrade',checks,browser:browserVersion.product,
    predecessorSourceSha256:oldRelease,predecessorArtifactSha256:predecessor.identity.artifactSha256,
    sourceSha256:newRelease,artifactSha256:manifest.artifactSha256,coherentGraphUnderOldWorker:true,
    releaseScopedPdfRendered:true,currentAndPreviousDraftsStayMounted:true,offlineQueueMigratesAndReplaysOnce:true,legacyRewrapAndOfflineAccountPassword:true,syntheticOnly:true}));
}

// Wait for the actual fonts and finite entry animations even when no screenshots
// are requested. The sky and unrelated background activity must not delay this.
async function checkWorkspaceLayout(id, view, { populated = false } = {}) {
  const layout = await cdp.evaluate(id, `(async () => {
    const content = document.getElementById('workspace-content');
    const section = content.querySelector('.unified-section:not([hidden])');
    const header = section.querySelector('.workspace-toolbar');
    const title = header.querySelector('h1'), description = header.querySelector('p');
    await document.fonts.ready;
    const finite = content.getAnimations({subtree:true}).filter(a => a.effect?.getTiming().iterations !== Infinity);
    await Promise.allSettled(finite.map(a => a.finished));
    await new Promise(requestAnimationFrame);
    const bounds = content.getBoundingClientRect(), top = header.getBoundingClientRect();
    const h = title.getBoundingClientRect(), p = description.getBoundingClientRect();
    const control = header.querySelector('.primary-button')?.getBoundingClientRect();
    const tools = section.querySelector('.resource-list-toolbar, .action-view-toolbar')?.getBoundingClientRect();
    const row = section.querySelector('button.content-row')?.getBoundingClientRect();
    const tabs = [...section.querySelectorAll('.action-view-toolbar button')];
    const style = getComputedStyle(section);
    return {
      destination: document.querySelector('.unified-nav-primary [aria-pressed=true]')?.dataset.view,
      header: [h.left - bounds.left, parseFloat(getComputedStyle(title).fontSize), parseFloat(getComputedStyle(description).fontSize)],
      aligned: h.width > 0 && p.width > 0 && Math.abs(h.left - p.left) <= 1 && p.top >= h.bottom + 2 &&
        h.top >= top.top + 12 && top.bottom >= p.bottom + 12,
      primary: control && control.height >= (innerWidth < 840 ? 44 : 40) && control.right <= bounds.right - 16 &&
        (control.left >= Math.max(h.right, p.right) + 4 || control.top >= p.bottom + 4),
      tabs: tabs.length === 4 && tabs.every(tab => tab.offsetWidth >= 44 && tab.offsetHeight >= 44),
      toolbar: tools && tools.top >= top.bottom - 1,
      list: row && tools && row.height >= 44 && row.top >= tools.bottom - 1 && row.right <= bounds.right - 16,
      readable: style.opacity === '1' && style.transform === 'none' && document.documentElement.scrollWidth <= innerWidth + 1,
      animation: style.animationName
    };
  })()`);
  equal(layout.destination, view, 'workspace navigation matches the visible section');
  const [inset, titleSize, detailSize] = layout.header;
  check(layout.aligned && layout.readable && inset >= 16 && detailSize >= 13 && titleSize >= detailSize + 6,
    view + ' keeps a readable, aligned title and description inside the page: ' + JSON.stringify(layout));
  if (view !== 'search') check(layout.primary, view + ' keeps its primary action clear of the title and the edge');
  if (view === 'actions') check(layout.tabs, 'all action filters meet the phone touch target');
  if (view === 'library' || view === 'actions') check(layout.toolbar, view + ' toolbar starts below the heading');
  if (populated) check(layout.list, 'the first material row clears its toolbar and the right edge');
  return layout;
}

async function checkProductEntry(browserVersion) {
  const id = await browserTab();
  const email = 'signup@unified-browser.test';
  const output = process.env.EREMITE_ENTRY_SCREENSHOTS;
  const click = selector => until(() => cdp.evaluate(id, '(() => { const control = document.querySelector(' +
    JSON.stringify(selector) + '); if (!control?.getClientRects().length || control.disabled) return false; control.click(); return true; })()'),
  'usable control ' + selector);
  async function capture(name) {
    if (!output) return;
    await cdp.evaluate(id, `(async () => {
      await document.fonts.ready;
      await Promise.allSettled(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished));
      return true;
    })()`);
    const directory = realpathSync(output);
    assert.equal(directory, output, 'acceptance screenshots use an explicitly designated directory');
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, id);
    writeFileSync(path.join(directory, name + '.png'), Buffer.from(data, 'base64'), { flag: 'wx' });
  }
  async function checkDownloadLink(state) {
    check(await cdp.evaluate(id, `(() => {
      const link = document.querySelector('.product-end a[href="/download"]');
      const label = getComputedStyle(link).color;
      return label === 'rgb(255, 255, 255)' && getComputedStyle(link.querySelector('svg')).stroke === label &&
        getComputedStyle(document.querySelector('.product-end .primary')).color !== label &&
        getComputedStyle(document.querySelector('.product-questions .site-link')).color !== label;
    })()`), 'download label and arrow remain white while light surfaces keep dark text: ' + state);
  }
  async function checkInterfaceFonts(selectors) {
    await cdp.send('DOM.enable', {}, id);
    await cdp.send('CSS.enable', {}, id);
    await cdp.evaluate(id, 'document.fonts.ready.then(() => true)');
    const { root } = await cdp.send('DOM.getDocument', {}, id);
    for (const selector of selectors) {
      const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector }, id);
      const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId }, id);
      const displayed = fonts.filter(face => face.glyphCount > 0);
      check(displayed.some(face => face.familyName === 'Eremite Display SC') &&
        displayed.every(face => face.isCustomFont), 'complete local UI glyph coverage at ' + selector);
    }
  }
  async function checkStepHeading(selector) {
    const heading = await cdp.evaluate(id, `(() => {
      const node = document.querySelector(${JSON.stringify(selector)});
      if (!node || document.activeElement !== node) return null;
      const style = getComputedStyle(node);
      return { outline: style.outlineStyle, decoration: style.textDecorationLine, shadow: style.boxShadow };
    })()`);
    equal(heading, { outline: 'none', decoration: 'none', shadow: 'none' }, 'programmatic focus announces the step without drawing a control around ' + selector);
  }
  async function checkIdentityHeader() {
    check(await cdp.evaluate(id, `(async () => {
      await document.fonts.ready;
      const background = getComputedStyle(document.body);
      const wordmark = getComputedStyle(document.querySelector('.identity-wordmark'));
      const backdrop = '/assets/release/${manifest.sourceSha256}/eremite-account-light.webp';
      if (!background.backgroundImage.includes(backdrop) ||
          !wordmark.fontFamily.includes('Eremite Wordmark') || parseFloat(wordmark.fontSize) < 70 ||
          wordmark.color !== 'rgb(255, 255, 255)') return false;
      const sky = document.querySelector('canvas[data-sky]');
      if (!sky || sky.dataset.running !== 'true' || sky.getBoundingClientRect().height < innerHeight - 1 ||
          getComputedStyle(document.querySelector('main')).backgroundColor !== 'rgba(0, 0, 0, 0)') return false;
      const activePixels = sky.getContext('2d').getImageData(0, 0, 1, sky.height).data;
      const greens = Array.from({length: sky.height}, (_, row) => activePixels[row * 4 + 1]);
      if (activePixels[3] !== 255 || Math.max(...greens) - Math.min(...greens) < 20) return false;
      if (document.querySelector('header .compatibility-only')?.getClientRects().length) return false;
      const panel = document.querySelector('main').getBoundingClientRect();
      if (panel.left < 12 || Math.abs(panel.left - (innerWidth - panel.right)) > 2 || panel.width > 464) return false;
      const illustration = new Image();
      illustration.src = backdrop;
      await illustration.decode();
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d');
      context.drawImage(illustration, 0, 0, 1, 8);
      const samples = context.getImageData(0, 0, 1, 8).data;
      return Array.from({length: 8}, (_, i) => samples[4*i+1]).every(green => green > 20);
    })()`), 'mobile identity uses the shared wordmark, live sky and a complete static fallback');
  }
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 940, deviceScaleFactor: 1, mobile: false }, id);
  await cdp.send('Page.navigate', { url: origin + '/' }, id);
  await until(() => cdp.evaluate(id, `location.pathname === '/' && Boolean(document.querySelector('main h1') && document.querySelector('header a[href="/login"]')?.getClientRects().length) && !document.querySelector('#login-form')`), 'the root opens the product introduction with a visible sign-in entry');
  await until(() => cdp.evaluate(id, 'Array.from(document.images).some(image => image.currentSrc.endsWith("/eremite-product-hero.webp") && image.naturalWidth > 800)'), 'the actual browser decodes the product screenshot asset');
  check(await cdp.evaluate(id, `document.fonts.ready.then(() => {
    const loaded = Array.from(document.fonts).filter(face => face.status === 'loaded').map(face => face.family.replace(/^['"]|['"]$/g, ''));
    return loaded.includes('Eremite Display') && loaded.includes('Eremite Text');
  })`), 'desktop Chrome renders the actual same-origin heading and text fonts');
  await until(() => cdp.evaluate(id, `document.querySelector('[data-product-story]')?.dataset.motionReady === '1' &&
    !document.documentElement.hasAttribute('data-opening') &&
    Array.from(document.querySelectorAll('[data-motion-line]')).every(element => element.getAnimations().every(animation => animation.playState === 'finished'))`), 'the same-origin Motion asset initializes and hero entrance settles before visual capture');
  check(await cdp.evaluate(id, `sessionStorage.getItem('eremite.introduced') === '1' &&
    document.querySelectorAll('.product-signature .signature-mark g use').length === 3 &&
    document.querySelectorAll('.product-device-art .signature-mark g use').length === 3 &&
    [...document.querySelectorAll('.signature-mark use')].every(use => use.getBBox().width > 0) &&
    getComputedStyle(document.querySelector('#product-title')).maskImage === 'none' &&
    getComputedStyle(document.querySelector('.product-signature')).transform === 'none' &&
    [...document.querySelectorAll('[data-motion-line]')].every(node => getComputedStyle(node).opacity === '1')`),
    'the one-time introduction leaves visible, interactive controls without residual layers');
  await until(() => cdp.evaluate(id, `document.querySelector('canvas[data-sky]')?.dataset.running === 'true' &&
    !document.querySelector('[data-sky-mode], .product-sky-controls') &&
    getComputedStyle(document.querySelector('[data-sky-pause]')).clipPath !== 'none' &&
    document.querySelector('.product-hero').dataset.scene === ((hour) => hour < 5 || hour >= 19 ? 'night' : hour < 8 ? 'dawn' : hour < 17 ? 'day' : 'sunset')(new Date().getHours())`), 'ambient homepage starts in local time mode');
  await capture('00-product-desktop');
  check(await cdp.evaluate(id, 'document.querySelector(".intro-promise").textContent.includes("跨设备个人信息管理软件") && !!document.querySelector("#feature-results")'), 'the introduction explains the actual product and offers feature lookup');
  const lookup = async value => cdp.evaluate(id, `(() => {
    const field = document.querySelector('.index-search input');
    field.value = ${JSON.stringify(value)};
    field.dispatchEvent(new Event('input', {bubbles:true}));
    return [...document.querySelectorAll('#feature-results a:not([hidden])')].map(link=>link.getAttribute('href'));
  })()`);
  equal(await lookup('PDF 合并'), ['#file-tools'], 'find the file processing information without a session');
  equal(await lookup('离线'), ['#devices'], 'locate offline device information');
  equal(await lookup('unavailable-lookup-fixture'), [], 'a miss does not reveal an unrelated result');
  equal((await lookup('')).length, 4, 'clearing the feature search restores the home page');
  const desktopWidth = () => cdp.evaluate(id, `({
    width:document.documentElement.clientWidth, viewport:innerWidth,
    center:Math.round(document.querySelector('.product-nav').getBoundingClientRect().left +
      document.querySelector('.product-nav').getBoundingClientRect().width/2)
  })`);
  const initialWidth = await desktopWidth();
  equal(initialWidth, {width:1440, viewport:1440, center:720}, 'the floating scrollbar leaves the entire desktop width available');
  const grip = await cdp.evaluate(id, `(() => {
    const r = document.querySelector('.page-scroll > div').getBoundingClientRect();
    return {x: r.left + r.width / 2, y: r.top + r.height / 2};
  })()`);
  await cdp.send('Input.dispatchMouseEvent', { type:'mousePressed', button:'left', buttons:1, clickCount:1, ...grip }, id);
  check(await cdp.evaluate(id, "document.querySelector('.page-scroll').hasAttribute('data-dragging')"), 'the floating grip accepted the pointer');
  await cdp.send('Input.dispatchMouseEvent', { type:'mouseMoved', buttons:1, x:grip.x, y:grip.y + 120 }, id);
  await cdp.send('Input.dispatchMouseEvent', { type:'mouseReleased', button:'left', buttons:0, clickCount:1, x:grip.x, y:grip.y + 120 }, id);
  await until(() => cdp.evaluate(id, 'scrollY > 120'), 'the captured drag actually moves the page');
  await cdp.send('Input.dispatchMouseEvent', { type:'mouseMoved', x:320, y:420 }, id);
  await until(() => cdp.evaluate(id, `scrollY > 120 && !document.querySelector('.page-scroll').hasAttribute('data-dragging') &&
    getComputedStyle(document.querySelector('.page-scroll')).opacity === '0'`), 'the released grip disappears after the pointer leaves');
  equal(await desktopWidth(), initialWidth, 'dragging the scrollbar cannot resize the content');
  await cdp.evaluate(id, "window.scrollTo({top:0,behavior:'instant'})");
  await until(() => cdp.evaluate(id, "scrollY === 0 && document.querySelector('[data-sky]').dataset.running === 'true'"), 'return to the live hero');
  await click('[data-sky-pause]');
  check(await cdp.evaluate(id, `document.querySelector('canvas[data-sky]').dataset.running === 'false' &&
    document.querySelector('[data-sky-pause]').getAttribute('aria-pressed') === 'true'`), 'pause stops the ambient animation');
  await click('[data-sky-pause]');
  await until(() => cdp.evaluate(id, `document.querySelector('canvas[data-sky]').dataset.running === 'true'`), 'ambient animation resumes on demand');
  await click('.product-explore');
  await until(() => cdp.evaluate(id, `location.hash === '#features' && Math.abs(document.querySelector('#features').getBoundingClientRect().top - 86) < 2`), 'explore jumps to the visible tour below the header');
  check(await cdp.evaluate(id, `(() => {
    const section = document.querySelector('#features');
    const bounds = section.getBoundingClientRect();
    const title = section.querySelector('#story-title').getBoundingClientRect();
    const nav = document.querySelector('.product-nav-layout').getBoundingClientRect();
    const page = document.documentElement;
    return bounds.left === 0 && bounds.right === page.clientWidth && page.scrollWidth === page.clientWidth &&
      getComputedStyle(section).backgroundImage.includes('radial-gradient') && Math.abs(title.left - nav.left) < 1;
  })()`), 'the tour background reaches both page edges without shifting the title or causing horizontal scroll');
  await click('#tour-tab-viewer');
  await until(() => cdp.evaluate(id, `document.querySelector('#tour-tab-viewer').getAttribute('aria-selected') === 'true' && document.querySelector('#tour-panel-viewer img').naturalWidth > 800 && document.querySelectorAll('[data-tour-panel]:not([hidden])').length === 1`), 'product tour switches to the real file preview capture and announces its current panel');
  await until(() => cdp.evaluate(id, `document.querySelector('#tour-panel-viewer img').getAnimations().every(animation => animation.playState === 'finished')`), 'the selected Viewer reveal settles before capture');
  await capture('00-product-tour-viewer');
  check(await cdp.evaluate(id, `document.querySelector('[data-tour-chapter="viewer"]').getAttribute('aria-current') === 'step' &&
    document.querySelector('[data-tour-chapter="viewer"] h3').getBoundingClientRect().top < innerHeight &&
    !document.querySelector('[data-tour-chapter="library"] h3').getClientRects().length`), 'manual changes keep the visible chapter and preview together');
  await click('[data-tour-expand]');
  await until(() => cdp.evaluate(id, `document.querySelector('dialog[open] img')?.naturalWidth === 1440 &&
    document.querySelector('dialog[open] img').currentSrc.endsWith('/eremite-tour-viewer.webp')`), 'the detail dialog opens the full selected scene');
  equal(await desktopWidth(), initialWidth, 'opening a full-size preview does not shift the layout');
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, id);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, id);
  await until(() => cdp.evaluate(id, `!document.querySelector('dialog[open]')`), 'Escape closes the product image dialog');
  equal(await desktopWidth(), initialWidth, 'closing the preview preserves the alignment');
  await cdp.evaluate(id, `document.querySelector('#tour-tab-viewer').focus()`);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 }, id);
  check(await cdp.evaluate(id, `document.activeElement.id === 'tour-tab-actions' && document.querySelector('#tour-tab-viewer').getAttribute('aria-selected') === 'true'`), 'arrow navigation moves focus without prematurely replacing the current screenshot');
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, id);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, id);
  await until(() => cdp.evaluate(id, `document.querySelector('#tour-tab-actions').getAttribute('aria-selected') === 'true' && !document.querySelector('#tour-panel-actions').hidden`), 'keyboard activates the workflow tab');
  await until(() => cdp.evaluate(id, `document.querySelector('#tour-panel-actions img').naturalWidth > 800`), 'the task panel loads its full illustration');
  await cdp.evaluate(id, `document.activeElement.blur(); document.querySelector('[data-tour-chapter="viewer"]').scrollIntoView({block:'center',behavior:'instant'})`);
  await until(() => cdp.evaluate(id, `document.querySelector('[data-tour-chapter="viewer"]').getAttribute('aria-current') === 'step' &&
    document.querySelector('#tour-tab-viewer').getAttribute('aria-selected') === 'true' &&
    Math.abs(document.querySelector('[data-product-tour]').getBoundingClientRect().top - 105) <= 2 &&
    document.querySelector('#tour-panel-viewer img').getAnimations().every(animation => animation.playState === 'finished')`), 'native desktop scroll pins the stage and selects the matching Viewer scene');
  await capture('00-product-scroll-desktop');
  await cdp.evaluate(id, `document.querySelector('.product-end').scrollIntoView({block:'center',behavior:'instant'})`);
  await until(() => cdp.evaluate(id, `document.querySelector('.product-end').hasAttribute('data-arrived') &&
    !document.querySelector('.product-end').getAnimations({subtree:true}).length`), 'closing panel finishes its entrance');
  await checkDownloadLink('desktop');
  await capture('00-product-end-desktop');
  const downloadPoint = await cdp.evaluate(id, `(() => {
    const rect = document.querySelector('.product-end .site-link').getBoundingClientRect();
    return {x:rect.left + rect.width / 2, y:rect.top + rect.height / 2};
  })()`);
  await cdp.send('Input.dispatchMouseEvent', { type:'mouseMoved', ...downloadPoint }, id);
  await until(() => cdp.evaluate(id, `document.querySelector('.product-end .site-link').matches(':hover')`), 'pointer reaches download link');
  await checkDownloadLink('hover');
  await capture('00-product-end-hover');
  await cdp.send('Input.dispatchMouseEvent', { type:'mouseMoved', x:1, y:1 }, id);
  await cdp.evaluate(id, `document.querySelector('.product-end .primary').focus({preventScroll:true})`);
  for (const type of ['keyDown','keyUp']) await cdp.send('Input.dispatchKeyEvent', {type, key:'Tab', code:'Tab', windowsVirtualKeyCode:9}, id);
  check(await cdp.evaluate(id, `document.activeElement.matches('.product-end .site-link:focus-visible') &&
    getComputedStyle(document.activeElement).outlineColor === 'rgb(255, 255, 255)'`), 'keyboard focus stays visible on the download link');
  await checkDownloadLink('keyboard focus');
  await capture('00-product-end-focus');
  await cdp.evaluate(id, "window.scrollTo({top:0,behavior:'instant'});document.querySelector('.index-search input').focus()");
  equal(await lookup('PDF 合并'), ['#file-tools'], 'search again after browsing the tour');
  await click('#feature-results a[href="#file-tools"]');
  await until(() => cdp.evaluate(id, `(() => {
    const target = document.querySelector('#file-tools');
    const b = target.getBoundingClientRect();
    const section = target.closest('.product-uses').getBoundingClientRect();
    const header = document.querySelector('header').getBoundingClientRect();
    return location.hash === '#file-tools' && target.open && Math.abs((section.top+section.bottom)/2 - (innerHeight+header.height)/2) < 5 &&
      section.top >= header.bottom + 12 && section.bottom < innerHeight &&
      b.top > document.querySelector('header').getBoundingClientRect().bottom && b.bottom < innerHeight &&
      document.activeElement === target.querySelector('summary');
  })()`), 'the expanded file tools group and its focused summary remain clear of the fixed header');
  await capture('00-product-files');
  await cdp.evaluate(id, "document.querySelector('#intelligence').scrollIntoView({block:'center',behavior:'instant'})");
  await until(() => cdp.evaluate(id, "document.querySelector('.answer-scene img').naturalWidth === 780"), 'Ask demonstration uses the captured conversation');
  await capture('00-product-ask');
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }, id);
  await cdp.evaluate(id, `document.querySelector('#tour-tab-actions').click()`);
  check(await cdp.evaluate(id, `document.querySelector('#tour-tab-actions').getAttribute('aria-selected') === 'true' &&
    getComputedStyle(document.querySelector('[data-product-tour]')).position !== 'sticky' &&
    !document.querySelector('.product-tour-previous, [data-opening]') &&
    !document.querySelector('.product-signature').getAnimations({subtree:true}).length &&
    getComputedStyle(document.querySelector('[data-tour-tabs]'), '::before').transitionDuration === '0s' &&
    Array.from(document.querySelectorAll('[data-motion-line], [data-tour-panel] img')).every(element =>
      element.getAnimations().every(animation => animation.playState === 'finished'))`), 'reduced motion disables the sticky story and animation while keeping manual selection available');
  await cdp.send('Emulation.setEmulatedMedia', { features: [] }, id);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: true }, id);
  await cdp.send('Page.navigate', { url: origin + '/' }, id);
  await until(() => cdp.evaluate(id, `innerWidth === 375 && location.hash === '' && document.querySelector('#tour-panel-library img')?.naturalWidth === 560 &&
    document.querySelector('#tour-panel-library img').currentSrc.endsWith('/eremite-mobile-library.webp') &&
    document.querySelector('canvas[data-sky]')?.dataset.running === 'true' &&
    document.querySelector('[data-product-story]')?.dataset.motionReady === '1' &&
    Array.from(document.querySelectorAll('[data-motion-line]')).every(element => element.getAnimations().every(animation => animation.playState === 'finished'))`), 'the mobile product introduction settles in its initial state');
  await cdp.evaluate(id, 'document.fonts.ready.then(() => true)');
  check(await cdp.evaluate(id, 'innerWidth === 375 && document.documentElement.scrollWidth <= 376'), 'product overview fits the mobile viewport');
  await until(() => cdp.evaluate(id, `document.querySelector('.index-preview img').naturalWidth === 560 &&
    document.querySelector('.index-preview img').currentSrc.endsWith('/eremite-mobile-library.webp')`), 'phone introduction uses the real phone capture');
  await capture('00-product-mobile');
  await click('.product-nav-toggle');
  check(await cdp.evaluate(id, `document.querySelector('.product-nav-toggle').getAttribute('aria-expanded') === 'true' &&
    document.querySelector('header a[href="/help"]').getClientRects().length > 0`), 'mobile navigation exposes the real help route');
  await click('.product-nav-toggle');
  await cdp.evaluate(id, `document.querySelector('.product-chapters').scrollIntoView({block:'center',behavior:'instant'})`);
  check(await cdp.evaluate(id, `getComputedStyle(document.querySelector('[data-product-tour]')).position !== 'sticky' &&
    document.querySelector('#tour-tab-library').getAttribute('aria-selected') === 'true'`), 'the phone viewport keeps manual scene selection during scroll');
  await cdp.evaluate(id, `document.querySelector('[data-product-tour]').scrollIntoView({block:'start',behavior:'instant'})`);
  await click('#tour-tab-viewer');
  await until(() => cdp.evaluate(id, `document.querySelector('#tour-panel-viewer img').currentSrc.endsWith('/eremite-mobile-viewer.webp') &&
    document.querySelector('#tour-panel-viewer img').naturalWidth === 560 &&
    document.querySelector('[data-tour-chapter="viewer"]').getClientRects().length > 0 &&
    !document.querySelector('[data-tour-chapter="library"]').getClientRects().length &&
    document.querySelector('#tour-panel-viewer img').getAnimations().every(animation => animation.playState === 'finished')`), 'phone shows the captured document viewer');
  await capture('00-product-detail-mobile');
  await click('[data-tour-expand]');
  await until(() => cdp.evaluate(id, `document.querySelector('dialog[open] img')?.naturalWidth === 560 &&
    document.querySelector('dialog[open] img').currentSrc.endsWith('/eremite-mobile-viewer.webp') &&
    document.querySelector('dialog[open] [data-device=mobile]').getAttribute('aria-pressed') === 'true'`), 'phone opens its current capture');
  await capture('00-product-mobile-expanded');
  await click('dialog[open] [data-device=desktop]');
  await until(() => cdp.evaluate(id, `document.querySelector('dialog[open] img')?.naturalWidth === 1440 &&
    document.querySelector('.product-image-scroll').scrollWidth > innerWidth`), 'phone can open and pan across the entire original scene');
  await click('dialog[open] form button');
  await cdp.evaluate(id, "window.scrollTo({top:0,behavior:'instant'})");
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 812, deviceScaleFactor: 1, mobile: true }, id);
  await until(() => cdp.evaluate(id, 'innerWidth === 320 && document.documentElement.scrollWidth <= 321'), 'product overview reflows to 320 CSS pixels');
  await cdp.evaluate(id, `document.querySelector('.product-end').scrollIntoView({block:'center',behavior:'instant'})`);
  await checkDownloadLink('narrow mobile');
  await capture('00-product-end-mobile');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: true }, id);
  sessionUnavailable = true;
  await cdp.send('Page.navigate', { url: origin + '/workspace' }, id);
  await until(() => cdp.evaluate(id, '!!document.querySelector(".identity-unlock[data-unlock-state=retry]")'), 'temporary session failure offers retry');
  check(await cdp.evaluate(id, '!document.querySelector("input[type=password]")'), 'service failures do not ask for credentials');
  sessionUnavailable = false;
  await press(id, '重试');
  await until(() => cdp.evaluate(id, 'document.querySelector(".identity-unlock[data-unlock-state=signin] #auth a.access-primary-link")?.pathname === "/login"'), 'anonymous workspace offers sign-in');
  check(await cdp.evaluate(id, '!document.querySelector("input[name=phrase]") && !document.querySelector(".unified-shell")'), 'signed-out navigation cannot show a local password prompt or private content');
  await cdp.send('Page.navigate', { url: origin + '/help' }, id);
  await until(() => cdp.evaluate(id, 'Boolean(document.querySelector("#feedback textarea"))'), 'help includes the local feedback form');
  check(await cdp.evaluate(id, `document.querySelector('.product-feedback > .primary').pathname === '/support' &&
    !document.querySelector('.feedback-draft').open`), 'support leads to a ticket, and local notes are optional');
  await cdp.evaluate(id, "document.querySelector('.product-feedback').scrollIntoView({block:'center',behavior:'instant'})");
  await capture('00-product-help');
  await cdp.send('Page.navigate', { url: origin + '/download' }, id);
  await until(() => textIncludes(id, 'Windows 版暂未开放下载。您可以先使用网页版。'), 'unconfigured Host describes download availability');
  await capture('00-product-download');
  await click('a[href="/help#install-web"]');
  await until(() => cdp.evaluate(id, 'document.querySelector("#install-web")?.open'), 'phone installation advice opens directly');
  await cdp.send('Page.navigate', { url: origin + '/support' }, id);
  await until(() => cdp.evaluate(id, 'document.querySelector("#new-ticket button")?.disabled === true'), 'anonymous visitors cannot send ticket details');
  if (publicProductOnly) {
    console.log(JSON.stringify({ test:'public-product-browser',artifactSha256:manifest.artifactSha256,browser:browserVersion.product,viewport:375,product:true,help:true,download:true,support:true,syntheticOnly:true }));
    return;
  }
  await cdp.send('Page.navigate', { url: origin + '/' }, id);
  await click('.product-intro a[href="/register"]');
  await until(() => cdp.evaluate(id, 'document.querySelector("#signup")?.hidden === false'), 'synthetic self-registration is exposed');
  await checkIdentityHeader();
  await capture('01-register-mobile');
  await fill(id, 'email', email);
  await click('#signup-email-form button[type=submit]');
  await until(() => cdp.evaluate(id, 'document.activeElement.id === "signup-verify-title"'), 'verification step announces its heading');
  check(await cdp.evaluate(id, 'document.querySelector("#signup-resend").disabled'), 'resend is disabled during the cooldown');
  check(await cdp.evaluate(id, 'document.querySelector("input[name=code]").autocomplete === "one-time-code"'), 'one full-code field exposes the Autofill hint');
  await checkStepHeading('#signup-verify-title');
  await capture('02-email-code-mobile');
  await drainMail(db, keyring, mailbox);
  const message = mailbox.messages.findLast(item => item.to === email && item.template === 'registration_code');
  check(/^[0-9]{6}$/u.test(message?.payload?.code), 'the actual synthetic transport receives a six-digit registration code');
  const code = message.payload.code;
  await fill(id, 'code', code === '000000' ? '999999' : '000000');
  await fill(id, 'password', password);
  await click('#signup-code-form button[type=submit]');
  await until(() => textIncludes(id, '验证码无效或已过期'), 'invalid verification code shows a recoverable message');
  check(await cdp.evaluate(id, 'document.activeElement.getAttribute("aria-invalid") === "true"'), 'the invalid code regains focus');
  await cdp.evaluate(id, 'document.activeElement.select()');
  await cdp.send('Input.insertText', { text: code }, id);
  await click('#signup-code-form button[type=submit]');
  const synchronized = () => cdp.evaluate(id, 'location.pathname === "/workspace" && document.querySelector(".unified-sync")?.dataset.status === "synced" && !document.querySelector("input[name=phrase]")');
  await until(synchronized, 'registration opens a synchronized Workspace without an authenticator or another password');
  check(await cdp.evaluate(id, 'document.querySelector(".unified-shell").dataset.ready === "true"'), 'the private workspace reached its ready state');
  await cdp.evaluate(id, 'window.dispatchEvent(new PageTransitionEvent("pagehide", {persisted:true}))');
  await until(() => cdp.evaluate(id, '!!document.querySelector(".identity-unlock") && !document.querySelector(".unified-shell")'), 'a retained page drops its private DOM before navigation');
  await cdp.evaluate(id, 'window.dispatchEvent(new PageTransitionEvent("pageshow", {persisted:true}))');
  await until(synchronized, 'restored page revalidates the session and reopens without another prompt');
  const setField = (selector, value) => cdp.evaluate(id, 'document.querySelector(' + JSON.stringify(selector) + ').value=' + JSON.stringify(value) + ';true');
  await cdp.send('Page.navigate', { url: origin + '/account' }, id);
  await click('#authenticator-details > summary');
  await click('#authenticator-setup-form [data-request-code]');
  await until(async () => {
    await drainMail(db, keyring, mailbox);
    return mailbox.messages.some(item => item.to === email && item.template === 'security_code');
  }, 'the owner can request an email code to opt in to an authenticator');
  const setupCode = mailbox.messages.findLast(item => item.to === email && item.template === 'security_code');
  await setField('#authenticator-setup-form [name=currentPassword]', password);
  await setField('#authenticator-setup-form [name=emailCode]', setupCode.payload.code);
  await click('#authenticator-setup-form button[type=submit]');
  const secret = await until(() => cdp.evaluate(id, 'document.querySelector("#mfa-secret")?.value'), 'authenticated owner starts optional MFA enrollment');
  check(await cdp.evaluate(id, 'document.querySelector("#mfa-qr").width > 100 && !document.querySelector("#mfa-qr").hidden'), 'the local setup QR is displayed');
  await setField('#enroll-form input[name=totp]', otp(secret));
  await click('#enroll-form input[name=ack]');
  await click('#enroll-form button');
  await until(() => textIncludes(id, '验证器设置完成'), 'MFA enrollment completes');
  check(await cdp.evaluate(id, '!document.querySelector("#mfa-secret").value && !document.querySelector("#mfa-codes").value'), 'one-time enrollment material is cleared after setup');

  await cdp.send('Page.navigate', { url: origin + '/' }, id);
  await click('a[href="/login"]');
  await until(() => cdp.evaluate(id, 'location.pathname === "/login" && document.querySelector("#auth")?.hidden === false'), 'website sign-in entry exposes the real password form');
  check(await cdp.evaluate(id, 'document.documentElement.scrollWidth <= 376 && !document.querySelector("#install-app").getClientRects().length'), 'mobile sign-in stays within the viewport and stays focused on account access');
  await checkIdentityHeader();
  check(await cdp.evaluate(id, `(() => {
    const status = document.getElementById('pwa-status');
    const original = status.textContent;
    try {
      if (!original) status.textContent = '网络离线';
      const style = getComputedStyle(status);
      const rect = status.getBoundingClientRect();
      const parts = style.backgroundColor.match(/[0-9.]+/g).map(Number);
      const [red, green, blue, alpha = 1] = parts;
      // White is the lightest possible backdrop under the moving sky.
      const linear = value => {
        const channel = 1 - alpha + alpha * value / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      };
      const luminance = 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
      return style.color === 'rgb(255, 255, 255)' && style.opacity === '1' && 1.05 / (luminance + 0.05) >= 4.5 &&
        rect.height > 0 && rect.left >= 16 && rect.right <= innerWidth - 16 && status.scrollWidth <= status.clientWidth;
    } finally { if (!original) status.textContent = ''; }
  })()`), 'mobile account status stays readable and inset even over the brightest sky');
  await capture('03-sign-in-mobile');
  await fill(id, 'login', email);
  await fill(id, 'password', password);
  await press(id, '下一步');
  await until(() => cdp.evaluate(id, 'document.activeElement.name === "totp"'), 'sign-in moves focus to MFA');
  clock += 30_000;
  await fill(id, 'totp', otp(secret));
  await press(id, '登录');
  await until(synchronized, 'returning owner signs in without setting a separate local password');
  await cdp.send('Page.navigate', { url: origin + '/onboarding' }, id);
  await until(() => cdp.evaluate(id, 'location.pathname === "/onboarding" && document.querySelector("#onboarding-form")?.hidden === false'), 'the owner can choose to personalize the workspace after signing in');
  await checkIdentityHeader();
  await click('#onboarding-next');
  await until(() => cdp.evaluate(id, 'document.querySelectorAll("#onboarding-organize input[type=radio]").length === 3 && !document.querySelector("#onboarding-organize").hidden'), 'organizing options are visible together without a native dropdown');
  await checkStepHeading('#onboarding-organize h2');
  check(await cdp.evaluate(id, `[...document.querySelectorAll('#onboarding-organize small')].every(node =>
    node.clientHeight <= Math.ceil(parseFloat(getComputedStyle(node).lineHeight)))`), 'phone descriptions fit without orphaned last characters');
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }, id);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }, id);
  check(await cdp.evaluate(id, `(() => {
    const option = document.activeElement.closest('#onboarding-form .organizing-option');
    return option && getComputedStyle(option).outlineStyle === 'solid' && parseFloat(getComputedStyle(option).outlineWidth) >= 2;
  })()`), 'keyboard focus is visible on the interactive option');
  await until(() => cdp.evaluate(id, 'document.querySelector("#onboarding-organize").getAnimations().every(a => a.playState === "finished")'), 'organizing step has settled');
  const tagPoint = await cdp.evaluate(id, `(() => {
    const rect = document.querySelector('#onboarding-form input[value=tags]').closest('label').getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, ...tagPoint, button: 'left', clickCount: 1 }, id);
  check(await cdp.evaluate(id, 'document.querySelector("#onboarding-form").elements.organizingPreference.value === "tags"'), 'preferences retain radio selection');
  await checkInterfaceFonts(['#onboarding-organize h2 [data-language=zh]', '#onboarding-organize .organizing-option small [data-language=zh]']);
  await capture('04-onboarding-mobile');
  await click('#skip-onboarding');
  await until(synchronized, 'onboarding returns to the same device without another password');
  await press(id, '锁定本机');
  await until(() => cdp.evaluate(id, 'Boolean(document.querySelector("input[name=phrase]"))'), 'manual lock requires the account password');
  await until(() => cdp.evaluate(id, `document.querySelector('.identity-unlock .identity-wordmark') && document.querySelector('.identity-sky canvas')?.dataset.running === 'true'`), 'unlock uses the same interactive backdrop');
  await capture('04-unlock-mobile');
  await unlock(id);
  await until(() => cdp.evaluate(id, `document.querySelector('.unified-sync[role="status"][data-status="synced"]')?.innerText.includes('已同步') &&
    document.querySelector('.unified-mobile-menu summary')?.getClientRects().length > 0 &&
    !document.querySelector('.identity-unlock')`), 'new account activates the encrypted device and synchronizes');
  check(await cdp.evaluate(id, 'innerWidth === 375 && document.documentElement.scrollWidth <= 376'), 'unified workspace reflows into the 375 CSS-pixel viewport');
  const library = await checkWorkspaceLayout(id, 'library');
  await capture('05-workspace-mobile');
  await click('.library-start button:last-child');
  await until(() => cdp.evaluate(id, '!!document.querySelector(".ui-dialog input[name=url]")'), 'empty library opens the link form directly');
  await click('.ui-dialog .ui-dialog__header button');
  await until(() => cdp.evaluate(id, '!document.querySelector(".ui-dialog input[name=url]")'), 'cancel returns to library');
  check(await cdp.evaluate(id, `(() => {
    const bar = document.querySelector('.unified-nav-primary');
    const items = Array.from(bar.querySelectorAll('button'));
    const rect = bar.getBoundingClientRect();
    return rect.left > 0 && rect.right < innerWidth && rect.bottom <= innerHeight &&
      items.length === 5 && items.every(item => item.offsetHeight >= 44 && item.offsetWidth >= 44) &&
      bar.dataset.active === 'library' && items.filter(item => item.getAttribute('aria-pressed') === 'true').length === 1;
  })()`), 'phone navigation exposes all five touch targets and one selected destination');
  check(await cdp.evaluate(id, `document.querySelector('.identity-sky canvas')?.dataset.running === 'true' &&
    document.querySelector('.identity-sky canvas')?.getBoundingClientRect().height >= innerHeight - 1 &&
    !document.querySelector('[data-sky-mode]')`), 'unlock keeps the same active full-screen background in the workspace');
  await cdp.evaluate(id, '(() => { const menu = document.querySelector(".unified-mobile-menu summary"); menu.focus(); menu.click(); })()');
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, id);
  check(await cdp.evaluate(id, '!document.querySelector(".unified-mobile-menu").open && document.activeElement.tagName === "SUMMARY"'), 'Escape closes mobile navigation and returns focus');

  await cdp.evaluate(id, `(() => {
    const probe = window.workspaceMotionProbe = { starts: [], stop: new AbortController() };
    document.addEventListener('animationstart', event => {
      if (event.target.matches('.unified-workspace-content, .unified-section')) probe.starts.push(event.animationName);
    }, { signal: probe.stop.signal });
    return true;
  })()`);
  await press(id, '行动台');
  await until(() => cdp.evaluate(id, '!!document.querySelector(".actions-view .workspace-toolbar p")'), 'action workspace loaded');
  const actions = await checkWorkspaceLayout(id, 'actions');
  equal(actions.header, library.header, 'actions and library use the same mobile inset and type scale');
  equal(await cdp.evaluate(id, 'window.workspaceMotionProbe.starts'), ['workspace-introduce'], 'navigation animates the section once without replaying the shell');
  await checkInterfaceFonts(['.actions-view .workspace-toolbar p', '.actions-view .unified-empty p', '.action-view-toolbar button.selected']);
  check(await cdp.evaluate(id, `(() => {
    const group = document.querySelector('.actions-view');
    const actions = [...group.querySelectorAll('button')].filter(el => el.innerText.trim() === '新建行动');
    const content = document.getElementById('workspace-content').getBoundingClientRect();
    const box = actions[0]?.getBoundingClientRect();
    const selected = document.querySelector('.unified-nav-primary [aria-pressed="true"]');
    return actions.length === 1 && box.top - content.top >= 16 && content.right - box.right >= 16 &&
      getComputedStyle(selected).mixBlendMode === 'normal';
  })()`), 'one inset create action and a stable foreground on the selected mobile label');
  await capture('05-actions-mobile');
  await cdp.evaluate(id, 'document.querySelector(".action-view-toolbar button").focus()');
  // Chrome dispatches the native button click on the Enter character event.
  await cdp.send('Input.dispatchKeyEvent', { type:'keyDown', key:'Enter', code:'Enter', windowsVirtualKeyCode:13, text:'\r' }, id);
  await cdp.send('Input.dispatchKeyEvent', { type:'keyUp', key:'Enter', code:'Enter', windowsVirtualKeyCode:13 }, id);
  await until(() => cdp.evaluate(id, 'document.querySelector(".action-view-toolbar button").getAttribute("aria-pressed") === "true"'), 'the keyboard changes the action filter');
  await checkWorkspaceLayout(id, 'actions');
  check(await cdp.evaluate(id, 'document.activeElement.matches(".action-view-toolbar button.selected:focus-visible")'), 'focus stays on the activated keyboard filter');
  equal(await cdp.evaluate(id, 'window.workspaceMotionProbe.starts'), ['workspace-introduce'], 'filtering keeps the current page in place');
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }, id);
  await click('.unified-nav-primary button[data-view=projects]');
  await until(() => cdp.evaluate(id, '!!document.querySelector(".projects-view .workspace-toolbar")'), 'projects open with reduced motion');
  const projects = await checkWorkspaceLayout(id, 'projects');
  equal(projects.header, library.header, 'projects and library align');
  equal(projects.animation, 'none', 'reduced motion disables the section transition');
  equal(await cdp.evaluate(id, `(() => {
    const probe = window.workspaceMotionProbe;
    probe.stop.abort();
    delete window.workspaceMotionProbe;
    return probe.starts;
  })()`), ['workspace-introduce'], 'reduced navigation starts neither a shell nor a section animation');
  await press(id, '资料库');
  await until(() => cdp.evaluate(id, '!!document.querySelector(".library-view")'), 'back in the library');
  await cdp.send('Emulation.setEmulatedMedia', { features: [] }, id);
  const witness = path.join(temporary, 'mobile-statistics.txt');
  writeFileSync(witness, 'A\nB\n', { flag: 'wx' });
  await press(id, '新建资料');
  await press(id, '上传文件');
  const { root } = await cdp.send('DOM.getDocument', {}, id);
  const input = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '.ui-dialog input[name="file"]' }, id);
  await cdp.send('DOM.setFileInputFiles', { nodeId: input.nodeId, files: [witness] }, id);
  await press(id, '保存资料');
  await until(() => rowIncludes(id, 'mobile-statistics.txt'), 'mobile upload publishes the document');
  await checkWorkspaceLayout(id, 'library', { populated: true });
  await click('button.content-row');
  await press(id, '快速预览');
  await press(id, '统计文本');
  await until(() => textIncludes(id, '2 行 · 4 个 Unicode 字符 · 4 字节'), 'mobile browser receives exact fixed-version statistics from the shared Host');
  checks++;
  await press(id, '关闭预览');
  await press(id, '关闭详情');
  const beforeCommands = await cdp.evaluate(id, `(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const summary = document.querySelector('.unified-mobile-menu summary');
    summary.focus();
    return { focused: document.activeElement === summary, visible: Boolean(summary.getClientRects().length) };
  })()`);
  assert.deepEqual(beforeCommands, { focused: true, visible: true }, 'the mobile command trigger has focus before recording it');
  const openCommands = () => cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown', modifiers: 2, key: 'k', code: 'KeyK', windowsVirtualKeyCode: 75,
  }, id);
  await openCommands();
  await until(() => cdp.evaluate(id, 'document.querySelector(".unified-command-dialog")?.open && document.activeElement.name === "command-search"'), 'Ctrl+K opens the unified palette and focuses its search');
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, id);
  try {
    await until(() => cdp.evaluate(id, '!document.querySelector(".unified-command-dialog")?.open && document.activeElement.tagName === "SUMMARY"'), 'command dismissal restores keyboard focus');
  } catch (error) {
    const focus = await cdp.evaluate(id, `(() => {
      const current = document.activeElement;
      return {dialogOpen:document.querySelector('.unified-command-dialog')?.open, tag:current.tagName,
        control:current.getAttribute('aria-label'), name:current.getAttribute('name')};
    })()`);
    throw new Error(error.message + ' ' + JSON.stringify(focus));
  }
  await openCommands();
  await fill(id, 'command-search', 'mobile-statistics');
  await until(() => cdp.evaluate(id, "document.querySelector('.command-results strong')?.innerText === 'mobile-statistics.txt'"), 'the local title match is available before a full search');
  await cdp.evaluate(id, "document.querySelector('.unified-command-dialog').dispatchEvent(new Event('close'))");
  await cdp.evaluate(id, "new Promise(resolve => requestAnimationFrame(() => resolve(true)))");
  check(await cdp.evaluate(id, "document.querySelector('.unified-command-dialog')?.open && document.activeElement.name === 'command-search' && document.activeElement.value === 'mobile-statistics'"), 'a delayed close notification preserves the reopened search and its focus');
  for (const [key,code] of [['ArrowDown',40], ['ArrowUp',38]]) {
    await cdp.send('Input.dispatchKeyEvent', {type:'keyDown',key,code:key,windowsVirtualKeyCode:code}, id);
    check(await cdp.evaluate(id, key === 'ArrowDown' ? "document.activeElement.matches('.command-results button')" :
      "document.activeElement.name === 'command-search'"), 'keyboard navigation between matches and query');
    await cdp.send('Input.dispatchKeyEvent', {type:'keyUp',key,code:key,windowsVirtualKeyCode:code}, id);
  }
  await capture('05-command-mobile');
  await press(id, '搜索“mobile-statistics”');
  await until(() => cdp.evaluate(id, 'document.querySelector(".unified-search-results")?.textContent.includes("mobile-statistics.txt")'), 'palette delegates searches to the authorized Workspace search');
  const search = await checkWorkspaceLayout(id, 'search');
  equal(search.header, library.header, 'search and library align');
  checks++;

  await cdp.send('Page.navigate', { url: origin + '/support' }, id);
  await until(() => cdp.evaluate(id, 'document.querySelector("#new-ticket button")?.disabled === false'), 'owner can open the mobile support form');
  check(await cdp.evaluate(id, "document.getElementById('support-access').pathname === '/workspace'"), 'signed-in support returns to the workspace');
  await capture('06-support-form-mobile');
  await fill(id, 'subject', 'Synthetic mobile support ticket');
  const reference = 'SYNTHETIC-' + '0123456789'.repeat(12);
  await fill(id, 'body', 'Please check the synthetic device record.\n' + reference);
  await click('#new-ticket button');
  await until(() => textIncludes(id, 'Synthetic mobile support ticket'), 'support ticket returns in the owner history');
  check(await cdp.evaluate(id, 'innerWidth === 375 && document.documentElement.scrollWidth <= 376'), 'support fits the mobile viewport');
  await cdp.evaluate(id, 'document.querySelector("#tickets").scrollIntoView()');
  await capture('07-support-history-mobile');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width:320, height:812, deviceScaleFactor:1, mobile:true }, id);
  check(await cdp.evaluate(id, `(() => {
    const text = document.querySelector('#tickets article pre');
    return text.innerText.includes(${JSON.stringify(reference)}) && text.scrollWidth <= text.clientWidth &&
      innerWidth === 320 && document.documentElement.scrollWidth === innerWidth;
  })()`), 'an unbroken ticket reference wraps without horizontal overflow or text loss');
  await capture('07-support-narrow');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width:375, height:812, deviceScaleFactor:1, mobile:true }, id);

  await cdp.send('Page.navigate', { url: origin + '/account' }, id);
  await until(() => cdp.evaluate(id, 'Boolean(document.querySelector("#devices li"))'), 'account settings show the authorized device');
  await until(() => textIncludes(id, '导出工作区数据'), 'account settings expose the real export entry');
  check(await cdp.evaluate(id, `(() => {
    const links = [...document.querySelectorAll('.account-index a[href^="#"]')];
    return links.length === 5 && links.every(link => link.offsetHeight >= 44 && document.querySelector(link.hash)?.matches('h2')) &&
      document.documentElement.scrollWidth <= innerWidth;
  })()`), 'each settings destination is present, touch-sized and linked to a heading');
  await capture('08-settings-index');
  await click('.account-index a[href="#data-heading"]');
  await until(() => cdp.evaluate(id, 'document.activeElement?.id === "data-heading"'), 'account navigation moves focus to the requested section');
  await cdp.evaluate(id, 'document.querySelector("a[href=\\"/account/export\\"]").scrollIntoView()');
  await capture('08-account-lifecycle-mobile');
  await click('a[href="/account/export"]');
  await until(() => cdp.evaluate(id, 'location.pathname === "/account/export" && document.querySelector("#download")?.disabled === false'), 'export is enabled for the owner');
  const downloads = path.join(temporary, 'exchange', 'browser-downloads');
  mkdirSync(downloads);
  const { targetInfo } = await cdp.send('Target.getTargetInfo', {}, id);
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, browserContextId: targetInfo.browserContextId });
  await capture('09-export-mobile');
  await click('#download');
  let downloaded;
  try {
    downloaded = await until(() => {
      const name = readdirSync(downloads).find(item => /^Eremite-.*\.tar$/u.test(item));
      if (!name) return false;
      const bytes = readFileSync(path.join(downloads, name));
      return bytes.length >= 1024 && bytes.length % 512 === 0 && bytes.subarray(-1024).equals(Buffer.alloc(1024)) &&
        bytes.includes(Buffer.from('complete.json')) && bytes;
    }, 'owner downloads a portable TAR archive');
  } catch (error) {
    const screenStatus = await cdp.evaluate(id, 'document.querySelector("#status")?.textContent ?? document.body?.innerText.slice(0,200)');
    throw Error(error.message + ': ' + screenStatus);
  }
  check(downloaded.includes(Buffer.from('complete.json')) && downloaded.includes(Buffer.from(email)), 'download contains a complete owner export');
  await cdp.send('Page.navigate', { url: origin + '/account' }, id);
  await until(() => cdp.evaluate(id, 'Boolean(document.querySelector("#devices li"))'), 'return to authenticated settings');
  equal(await cdp.evaluate(id, 'document.querySelector("#preferences-form .organizing-option strong").innerText'), '按专案', 'organizing preference shows only the current Chinese label');
  await click('.account-index a[href="#device-heading"]');
  await until(() => cdp.evaluate(id, 'document.activeElement?.id === "device-heading"'), 'device settings are keyboard reachable');
  await cdp.evaluate(id, 'document.querySelector("#device-heading").scrollIntoView()');
  check(await cdp.evaluate(id, "document.querySelector('#sessions strong') && document.querySelector('#sessions .record p').innerText.includes('最近活动') && document.documentElement.scrollWidth <= innerWidth"), 'device and session metadata remain readable without horizontal overflow');
  await capture('06-devices-mobile');
  await click('#language-toggle');
  equal(await cdp.evaluate(id, 'document.querySelector("#preferences-form .organizing-option strong").innerText'), 'Projects', 'the shared option reflects the language toggle');
  check(await cdp.evaluate(id, `document.querySelector('#sessions .record p').innerText.includes('Last active') &&
    document.querySelector('#devices li p').innerText.includes('Authorized') &&
    document.querySelector('#devices button').innerText.includes('Revoke')`), 'session and device rows update with the account language');
  check(await cdp.evaluate(id, `document.querySelector('#preferences-form [name=locale]').value === 'en' &&
    document.querySelector('.account-index a[href="#device-heading"]').innerText === 'Offline devices' &&
    document.documentElement.scrollWidth <= innerWidth`), 'preference and navigation follow the account language');
  await capture('06-devices-english');
  await cdp.send('Page.navigate', { url: origin + '/compatibility' }, id);
  await until(() => cdp.evaluate(id, 'location.pathname === "/compatibility" && document.querySelector("#app")?.hidden === false'), 'explicit compatibility entry retains its historical workspace');
  await cdp.send('Page.navigate', { url: origin + '/' }, id);
  await click('a[href="/login"]');
  await until(() => cdp.evaluate(id, 'location.pathname === "/workspace" && Boolean(document.querySelector("input[name=phrase]"))'), 'a manually locked browser stays locked even with a live session');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1366, height: 900, deviceScaleFactor: 1, mobile: false }, id);
  await unlock(id);
  await until(() => textIncludes(id, '已同步'), 'the same device reopens the desktop workspace');
  await checkWorkspaceLayout(id, 'library', { populated: true });
  await capture('07-workspace-desktop');
  await cdp.send('Page.navigate', { url: origin + '/account' }, id);
  await until(() => cdp.evaluate(id, 'Boolean(document.querySelector("#devices li"))'), 'account settings reload before user sign-out');
  const revoke = cdp.evaluate(id, 'document.querySelector("#devices button").click()');
  await until(async () => {
    await cdp.send('Page.handleJavaScriptDialog', { accept: true }, id);
    return true;
  }, 'approve the synthetic device revocation confirmation');
  await revoke;
  await until(() => cdp.evaluate(id, '/Revoked|已撤销/u.test(document.querySelector("#devices").innerText)'), 'device settings reconcile the confirmed revocation');
  checks++;
  await cdp.send('Page.navigate', { url: origin + '/workspace' }, id);
  await unlock(id);
  await until(() => textIncludes(id, '设备授权已失效'), 'revoked device is blocked by the shared workspace');
  await cdp.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 }, id);
  await cdp.send('Page.reload', { ignoreCache: false }, id);
  await unlock(id);
  await until(() => textIncludes(id, '设备授权已失效'), 'known revocation survives offline reload');
  check(await cdp.evaluate(id, 'Boolean(document.querySelector("input[name=phrase]"))'), 'browser did not reopen a known revoked vault offline');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, id);
  await unlock(id);
  await until(() => textIncludes(id, '重新授权此浏览器'), 'same-account online session can request a fresh device binding');
  await fill(id, 'phrase', phrase);
  await press(id, '导出旧副本的修改');
  const recovered = await recoveryDownload(path.join(downloads, 'eremite-pending-operations.json'));
  check(typeof recovered.epoch === 'string' && Array.isArray(recovered.pending), 'old offline queue is exported in readable form');
  await fill(id, 'phrase', phrase);
  await press(id, '重新授权此浏览器');
  await until(() => textIncludes(id, '已同步'), 'new browser binding completes a separate sync');
  await cdp.send('Page.navigate', { url: origin + '/account' }, id);
  await until(() => cdp.evaluate(id, 'document.querySelectorAll("#devices li").length === 2'), 'account shows both the old revoked and new authorized device');
  checks++;
  await click('#account-logout button');
  await until(() => cdp.evaluate(id, 'location.pathname === "/login" && document.querySelector("#auth")?.hidden === false'), 'account sign-out invalidates the ordinary session and returns to sign-in');
  equal(serverErrors, []);
  equal(browserErrors, []);
  console.log(JSON.stringify({ test:'unified-product-entry', checks, browser:browserVersion.product,
    sourceSha256:manifest.sourceSha256, artifactSha256:manifest.artifactSha256, mobileViewportWidth:375,
    syntheticOnly:true, realMailDelivery:false }));
}

try {
  db.exec('PRAGMA foreign_keys=ON');
  for (const filename of readdirSync(path.join(source, 'cloud/migrations')).filter(name => name.endsWith('.sql')).sort()) db.exec(readFileSync(path.join(source, 'cloud/migrations', filename), 'utf8'));
  const datasetId = randomUUID();
  db.prepare("INSERT INTO cloud_dataset_identity VALUES(1,'cloud',?,'eremite-cloud-v1','synthetic')").run(datasetId);
  const fileRoot = path.join(temporary, 'synthetic-file-store');
  mkdirSync(fileRoot);
  writeFileSync(path.join(fileRoot, '.eremite-root.json'), JSON.stringify({ target: 'cloud', datasetId, schemaLineage: 'eremite-cloud-v1' }));
  const runtime = { database: db, datasetId, dataDirectory: fileRoot, applicationIdentity: predecessor?.identity ?? manifest,
    owner: { datasetId, token: randomUUID(), pid: process.pid, processIdentity: 'synthetic-browser' },
    withWriterLease: work => work(), ownerState: () => 'alive', assertWriter() {},
    assertFinalDeletionAllowed() {}, additionalReservedBytes: () => 0, assertWritesAllowed() {} };
  const tls = spawnSync(opensslPath, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(temporary, 'localhost.key'), '-out', path.join(temporary, 'localhost.crt'), '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { windowsHide: true, encoding: 'utf8', timeout: 30000 });
  assert.equal(tls.status, 0, `Disposable TLS generation failed: ${tls.error?.code || tls.stderr}`);
  fixtureCertificate=readFileSync(path.join(temporary,'localhost.crt'));
  const certificatePin=createHash('sha256').update(new X509Certificate(fixtureCertificate).publicKey.export({format:'der',type:'spki'})).digest('base64');
  server = createServer({ key: readFileSync(path.join(temporary, 'localhost.key')), cert: fixtureCertificate }, async (incoming, outgoing) => {
    try {
      if (disconnected) { disconnectedRequests++; incoming.destroy(); return; }
      if (sessionUnavailable && incoming.url === '/api/session') {
        outgoing.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        outgoing.end(JSON.stringify({ code: 'identity_unavailable' }));
        return;
      }
      // This loopback-only bridge is the synthetic trusted reverse proxy. It
      // discards caller forwarding fields before supplying the complete chain.
      const requestHeaders = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (name.startsWith('x-forwarded-') || ['forwarded', 'x-real-ip', 'true-client-ip', 'cf-connecting-ip', 'x-eremite-proxy-token', 'host'].includes(name)) continue;
        if (value !== undefined) requestHeaders.set(name, Array.isArray(value) ? value.join(', ') : value);
      }
      const url = new URL(origin);
      for (const [name, value] of Object.entries({ host: url.host, 'x-forwarded-host': url.host, 'x-forwarded-proto': 'https', 'x-forwarded-port': url.port, 'x-forwarded-for': '192.0.2.87', 'x-eremite-proxy-token': proxyToken })) requestHeaders.set(name, value);
      const mutating = !['GET', 'HEAD'].includes(incoming.method);
      const request = new Request(origin + incoming.url, { method: incoming.method, headers: requestHeaders, ...(mutating ? { body: Readable.toWeb(incoming), duplex: 'half' } : {}) });
      const requestUrl = new URL(request.url);
      const legacyEntry = predecessor && runtime.applicationIdentity === predecessor.identity &&
        (predecessor.findWebEntry ? predecessor.findWebEntry(request.method, requestUrl.pathname) :
          predecessor.webEntries.find(entry => entry.method === request.method && entry.path === requestUrl.pathname));
      let response;
      if (legacyEntry) {
        const rejection = predecessor.webAssetRejection?.(requestUrl, legacyEntry, predecessor.identity.sourceSha256);
        if (rejection) {
          outgoing.writeHead(rejection === 'cloud_client_stale' ? 409 : 400, Object.fromEntries(securityHeaders({ 'Content-Type': 'application/json' })));
          outgoing.end(JSON.stringify({ code: rejection }));
          return;
        }
        const asset = predecessor.renderWeb(legacyEntry.asset,predecessor.root,{
          release:predecessor.identity.sourceSha256,artifactSha256:predecessor.identity.artifactSha256,
        });
        response = new Response(request.method === 'HEAD' ? null : asset.body, { headers:securityHeaders({
          ...asset.headers,'Content-Type':asset.type,
        },{workspacePreview:['workspace','unifiedShell'].includes(legacyEntry.asset)})});
      } else response = await handleCloudRequest(request);
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.headers.get("content-type")?.includes("text/event-stream")) {
        const bridge = new PassThrough();
        outgoing.once('close', () => bridge.destroy());
        bridge.pipe(outgoing);
        const runId = response.headers.get('X-Eremite-Run-Id');
        await pipeline(response.body, bridge).catch(error => {
          // A successful explicit Stop persists cancellation before closing the SSE binding.
          if (focused && runId && error.message === 'ai_binding_lost' &&
              db.prepare('SELECT status FROM ai_runs WHERE id=?').get(runId)?.status === 'cancelled') {
            outgoing.end(); return;
          }
          if (!outgoing.destroyed) throw error;
        });
      } else outgoing.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) { serverErrors.push(String(error?.message || error)); outgoing.destroy(); }
  });
  server.on('clientError', (error, socket) => {
    // Browser cancellation and simulated offline can reset an idle TCP socket.
    // Parser failures remain assertions and may reveal a bad request body length.
    if (error.code === 'ECONNRESET') { peerResets++; socket.destroy(); return; }
    serverErrors.push(error.code ?? ('http_parse_error: '+error.name+' '+error.message));
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  origin = `https://localhost:${server.address().port}`;
  globalThis[hostKey] = { target: 'cloud', keyring, admissionPolicy: { mode: 'synthetic', applicationsEnabled: true, registrationEnabled: entryAndRegistration, policyVersion: 'synthetic-v1' }, artifactRoot,
    http: { publicOrigin: origin, proxyToken }, runtime };
  if(managedToolsBrowser){
    managedWorker=await managedToolFixture(temporary,{dataRoot:fileRoot,artifactRoot});
    globalThis[hostKey].managedNativeTools=managedWorker.executor;
  }
  const owner = createOwnerMaintenance(db, keyring), setup = await owner.provisionOwner({ login: 'operator', password });
  owner.activateOwner({ activationToken: setup.activationToken, totp: otp(setup.secret), recoveryAcknowledged: true });
  createPlatformMaintenance(db).grantAdmin({ userId: setup.userId, reason: 'Synthetic browser bootstrap' });
  aiProvider = createProviderServer(async (incoming,outgoing) => {
    try {
      assert.equal(incoming.url,'/v1/chat/completions');
      assert.equal(incoming.headers.authorization,'Bearer workspace-test-browser');
      const chunks=[];
      for await(let chunk of incoming)chunks.push(chunk);
      const body=JSON.parse(Buffer.concat(chunks));
      const user=body.messages.filter(row=>row.role==='user').at(-1);
      const prompt=typeof user?.content==='string'?user.content:user?.content?.filter(part=>part.type==='text').map(part=>part.text).join('');
      if(focused && await provider.respond(prompt,outgoing))return;
      assert.match(prompt,/^(Browser|Windows) Workspace AI witness$/u);
      aiProviderCalls++;
      outgoing.writeHead(200,{'Content-Type':'text/event-stream'});
      const emit=(delta,finish_reason=null)=>outgoing.write('data: '+JSON.stringify({
        id:'browser-workspace-run',object:'chat.completion.chunk',created:1,model:'workspace-browser-fixture',
        choices:[{index:0,delta,finish_reason}],
      })+'\n\n');
      emit({role:'assistant',content:'Workspace AI stream '});
      await pause(160);
      emit({content:'through the bound Host. '+prompt});
      emit({},'stop');
      outgoing.end('data: [DONE]\n\n');
    } catch(error) { serverErrors.push('synthetic_provider_contract_failed'); outgoing.destroy(); }
  });
  await new Promise(resolve=>aiProvider.listen(0,'127.0.0.1',resolve));
  globalThis[hostKey].workspaceAiProviders=new Map([[setup.workspaceId,{baseURL:'http://127.0.0.1:'+aiProvider.address().port+'/v1',
    apiKey:'workspace-test-browser',model:'workspace-browser-fixture'}]]);
  const sessionA = await login('operator', setup.secret), sessionB = await login('operator', setup.secret);
  if(managedToolsBrowser)await seedManagedBrowserFiles(temporary,runtime,sessionA);
  const outsider = await otherAccount(sessionA);

  chrome = launchIsolatedBrowser(temporary, certificatePin, { interactive });
  chrome.closed.then(() => { browserClosed = true; });
  await chrome.connectFixture(origin);
  cdp = new DevTools(chrome);
  const browserVersion = await cdp.send('Browser.getVersion');
  assert.match(browserVersion.userAgent, /Linux x86_64/u);
  assert.match(browserVersion.product, /^Chrome\/159\.0\.8154\.107$/u);
  if (interactive || captureWorkspace) {
    const { previewWorkspace } = await import('./workspace-preview.mjs');
    await previewWorkspace({ interactive, session:outsider, api, chrome, cdp, origin, cookie, unlock,
      browserTab, press, pressSecondary, rowIncludes, until, textIncludes, manifest, runtime, browserVersion });
    equal(serverErrors, []);
    equal(browserErrors, []);
  } else if (recoveryOnly) {
    const { checkWorkspaceRecovery } = await import('./workspace-recovery.mjs');
    const id = await browserTab();
    const email = 'recovery@unified-browser.test';
    await checkWorkspaceRecovery({ id, email, password, cdp, origin, until, temporary, fill, press,
      pressSecondary, unlock, manifest, browser: browserVersion.product,
      setOffline: async value => {
        disconnected = value;
        await cdp.send('Network.emulateNetworkConditions', { offline:value, latency:0,
          downloadThroughput:value?0:-1, uploadThroughput:value?0:-1 }, id);
      },
      inbox: template => until(async () => {
        await drainMail(db,keyring,mailbox);
        return mailbox.messages.findLast(row => row.to === email && row.template === template)?.payload;
      }, 'synthetic mail ' + template),
    });
    equal(serverErrors, []); equal(browserErrors, []);
  } else if (pwaUpgrade) {
    await checkPwaUpgrade(sessionA,runtime,browserVersion);
  } else if (entryAndRegistration) {
    await checkProductEntry(browserVersion);
  } else {
  const a = await device(sessionA), b = await device(sessionB);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1366, height: 900, deviceScaleFactor: 1, mobile: false }, a);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: true }, b);
  await unlock(a); await unlock(b);
  async function nativeDeviceBrowser(){
  const nativeDevice = randomUUID();
  await api('/api/sync/device', { deviceId: nativeDevice, label: 'Synthetic native React' }, sessionB);
  nativeDirectory = path.join(syntheticReplicaRoot, 'replica-browser-' + randomUUID());
  nativeFilesDirectory = path.join(syntheticOfflineRoot, 'files-browser-' + randomUUID());
  nativeHost = await startNativeHost({ directory: nativeDirectory, filesDirectory: nativeFilesDirectory,
    profile: { accountId: setup.userId, workspaceId: setup.workspaceId, deviceId: nativeDevice },
    serverOrigin: origin, credentials: () => ({ ...sessionB, release: manifest.sourceSha256 }),
    reviewArtifact: artifactRoot, syncIntervalMs: 0,
    ...(focused ? { protectionKey: Buffer.alloc(32, 54) } : {}),
    fetchImpl(url, options) {
      if (nativeDisconnected) throw TypeError('synthetic native offline');
      return new Promise((resolve, reject) => {
        const request = httpsRequest(url, { method: options.method, headers: Object.fromEntries(new Headers(options.headers)),
          family: 4, ca: fixtureCertificate, signal: options.signal }, response => {
          if (url.pathname.startsWith('/api/files/')) nativeResponses.push({ path: url.pathname, status: response.statusCode, type: response.headers['content-type'] });
          resolve(new Response(Readable.toWeb(response), { status: response.statusCode, headers: response.headers }));
        });
        request.on('error', reject);
        if (!options.body || typeof options.body === 'string') request.end(options.body);
        else void pipeline(options.body, request).catch(reject);
      });
    },
  });
  const nativeContext = await cdp.send('Target.createBrowserContext');
  const nativeTab = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId: nativeContext.browserContextId });
  const desktop = (await cdp.send('Target.attachToTarget', { targetId: nativeTab.targetId, flatten: true })).sessionId;
  for (const method of ['Page.enable', 'Runtime.enable', 'Network.enable']) await cdp.send(method, {}, desktop);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1366, height: 900, deviceScaleFactor: 1, mobile: false }, desktop);
  await chrome.connectFixture(nativeHost.origin);
  await cdp.send('Page.navigate', { url: nativeHost.launchUrl }, desktop);
  await until(() => cdp.evaluate(desktop,"Boolean(document.querySelector('.unified-shell [aria-label=工作区导航], [aria-label=本机原件]'))"), 'native React workspace');
  return desktop;
  }

  if(managedToolsBrowser){
    await checkManagedToolsBrowser({desktop:a,mobile:b,cdp,press,until,db,workspaceId:setup.workspaceId,manifest,browserVersion});
    equal(serverErrors,[]);
    equal(browserErrors,[]);
  }else if(focused){
    const desktop=await nativeDeviceBrowser();
    await acceptanceFiles({reproduce,viewerDeltaOnly,temporary,nativeHost,desktop,cdp,press,rowIncludes,until,db,workspaceId:setup.workspaceId,responseLog:nativeResponses});
    const capture = process.argv.includes('--capture-review') ? async (tab, name) => {
      assert.match(name, /^[a-z-]+$/u);
      const directory = path.resolve(source, '../finish-review/evidence');
      mkdirSync(directory, { recursive: true });
      assert.equal(realpathSync(directory), directory);
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, tab);
      writeFileSync(path.join(directory, name + '.png'), Buffer.from(data, 'base64'));
    } : undefined;
    let recording, record = false;
    const recordScene = capture ? async (tab, start) => {
      if (!start) { record = false; await recording; return; }
      const directory = path.resolve(source, '../finish-review/ask-frames');
      mkdirSync(directory, {recursive:true}); assert.equal(realpathSync(directory),directory);
      const began=performance.now(), frames=[]; record=true;
      recording=(async()=>{
        while(record && performance.now()-began<90000){
          const {data}=await cdp.send('Page.captureScreenshot',{format:'jpeg',quality:80,captureBeyondViewport:false},tab);
          const file=String(frames.length).padStart(4,'0')+'.jpg';
          frames.push({file,ms:Math.round(performance.now()-began)});
          writeFileSync(path.join(directory,file),Buffer.from(data,'base64'));
          await pause(130);
        }
        writeFileSync(path.join(directory,'frames.json'),JSON.stringify(frames));
      })();
    } : undefined;
    try {
      if(!reproduce&&!viewerDeltaOnly) await acceptanceWorkspace({a,b,outsider,sessionA,sessionB,device,unlock,api,cdp,press,until,textIncludes,db,workspaceId:setup.workspaceId,provider,capture,recordScene});
    } finally { if(record) await recordScene(b,false); }
    equal(serverErrors, []);
    equal(browserErrors, []);
    console.log(JSON.stringify({test:'acceptance-browser',artifactSha256:manifest.artifactSha256,browser:browserVersion.product,expectedLegacyFailure:reproduce,syntheticOnly:true}));
  } else fullBrowserScenario: {
  await until(() => textIncludes(a, '已同步'), 'device A initial synchronization');
  await until(() => textIncludes(b, '已同步'), 'device B initial synchronization');
  await press(a, '新建资料'); await press(a, '保存链接');
  await fill(a, 'url', 'https://resource.example.test/offline-fixture');
  await fill(a, 'title', title);
  const onlineStarted = performance.now();
  await press(a, '保存资料');
  await until(() => rowIncludes(a, title), 'saved link in device A UI');
  await cdp.send('Page.bringToFront', {}, b);
  await until(() => rowIncludes(b, title), 'same link arrives automatically on device B'); checks++;
  const onlinePropagationMs = Math.round(performance.now() - onlineStarted);
  check(await cdp.evaluate(b, 'innerWidth === 375 && document.documentElement.scrollWidth <= innerWidth + 1'), '375px viewport has no page overflow');
  equal(db.prepare('SELECT COUNT(*) n FROM content_items WHERE workspace_id=? AND title=?').get(setup.workspaceId, title).n, 1, 'browser save commits a single shared entity');

  await press(a, '关闭详情');
  const projectName = 'Synthetic browser project';
  const folderName = 'Synthetic browser folder';
  const actionName = 'Synthetic browser action';
  const tagName = 'Synthetic browser tag';
  const actionTagName = 'Created together with action';
  const linkedMaterialTitle = 'Material referenced by the shared action';
  await api('/api/core/inbox/create', { title: linkedMaterialTitle, url: 'https://example.test/action-reference' }, sessionA);
  await press(a, '专案与文件夹');
  await press(a, '新建专案'); await fill(a, 'name', projectName); await press(a, '新建专案');
  await until(() => textIncludes(a, projectName), 'React project creation reached the workspace');
  await until(() => cdp.evaluate(a, `(() => {
    const link = [...document.querySelectorAll('a.project-card-link')].find(node => node.querySelector('strong')?.textContent === ${JSON.stringify(projectName)});
    if (!link || link.closest('[inert]')) return false;
    link.click(); return true;
  })()`), 'original project card opens its workspace');
  const narrowTree = await cdp.evaluate(a, "innerWidth <= 839");
  if (narrowTree) await press(a, '打开文件夹');
  await cdp.evaluate(a, "document.querySelector('.folder-tree-panel button[aria-label=新建文件夹]').click()");
  await fill(a, 'name', folderName); await press(a, '新建文件夹');
  await until(() => textIncludes(a, folderName), 'React folder creation reached the workspace');
  if (narrowTree) await press(a, '关闭文件夹');
  await press(a, '行动台');
  await press(a, '新建行动'); await fill(a, 'title', actionName);
  await press(a, '更多');
  await press(a, '添加标签');
  await cdp.evaluate(a, `(() => {
    const input = document.querySelector('input[placeholder="搜索标签"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(actionTagName)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await press(a, '新建“' + actionTagName + '”');
  await press(a, '关联资料');
  const relationSelector = '.relation-options [role=option]';
  await until(() => cdp.evaluate(a, `[...document.querySelectorAll(${JSON.stringify(relationSelector)})].some(node => node.textContent.includes(${JSON.stringify(linkedMaterialTitle)}))`), 'scoped relation options are available');
  await cdp.evaluate(a, `[...document.querySelectorAll(${JSON.stringify(relationSelector)})].find(node => node.textContent.includes(${JSON.stringify(linkedMaterialTitle)})).focus()`);
  await cdp.evaluate(a, "document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))");
  await until(() => textIncludes(a, '已关联 1 条'), 'Local linked-material picker accepts keyboard selection');
  await press(a, '创建行动');
  await until(() => cdp.evaluate(a, `[...document.querySelectorAll('.action-row-main strong')].some(node => node.textContent === ${JSON.stringify(actionName)}) && !document.querySelector('.action-create-dialog form')`), 'action creation confirmed and the original dialog closed');
  await press(a, '关闭详情');
  await pressSecondary(a, '标签');
  await press(a, '新建标签'); await fill(a, 'name', tagName); await press(a, '创建标签');
  await until(() => textIncludes(a, tagName), 'React tag creation reached the workspace');
  await cdp.send('Page.bringToFront', {}, b);
  await press(b, '行动台');
  await until(() => textIncludes(b, actionName), 'peer receives action from the unified workspace');
  await until(() => cdp.evaluate(b, `(() => {
    const row = [...document.querySelectorAll('button.action-row-main')].find(button => button.querySelector('strong')?.textContent === ${JSON.stringify(actionName)});
    if (!row || row.closest('[inert]')) return false;
    row.click();
    return true;
  })()`), 'peer opens original action row');
  await until(() => cdp.evaluate(b, `Boolean([...document.querySelectorAll('.action-inspector .linked-materials a')].find(node => node.textContent.includes(${JSON.stringify(linkedMaterialTitle)})))`), 'peer sees original inspector with linked material');
  await until(() => cdp.evaluate(b, `[...document.querySelectorAll('.action-inspector .tag-chip')].some(node => node.textContent === ${JSON.stringify(actionTagName)})`), 'peer sees label submitted in the same creation form');
  await press(b, '标记为完成');
  await until(() => db.prepare("SELECT status FROM actions WHERE workspace_id=? AND title=?").get(setup.workspaceId, actionName)?.status === 'done', 'Local completion command applied from peer');
  await press(b, '关闭详情');
  checks += 3;
  await pressSecondary(b, '标签');
  await until(() => textIncludes(b, tagName), 'peer receives tag from the unified workspace');
  await press(b, '搜索');
  await fill(b, 'q', projectName); await cdp.evaluate(b, "document.querySelector('.search-page-form button[type=submit], .search-page-form button.primary-button').click()");
  await until(() => cdp.evaluate(b, `(() => {
    const status = document.querySelector('.unified-search-status')?.textContent;
    return status?.startsWith('在线搜索') && [...document.querySelectorAll('.unified-search-row')].some(row =>
      row.querySelector('strong')?.textContent === ${JSON.stringify(projectName)}
      && row.querySelector('span')?.textContent === '专案');
  })()`), 'metadata search hits the owner Query API');
  equal(db.prepare('SELECT count(*) n FROM folders WHERE workspace_id=? AND name=?').get(setup.workspaceId, folderName).n, 1);
  equal(db.prepare('SELECT count(*) n FROM actions WHERE workspace_id=? AND title=?').get(setup.workspaceId, actionName).n, 1);
  await press(b, '资料库');
  await press(a, '资料库');
  await cdp.send('Page.bringToFront', {}, a);
  checks += 3;
  await cdp.evaluate(a, `[...document.querySelectorAll('button.content-row')].find(row => row.querySelector('strong')?.textContent === ${JSON.stringify(title)}).click()`);
  await press(a, '生成行动草稿');
  equal(db.prepare('SELECT count(*) n FROM database_tool_runs WHERE workspace_id=?').get(setup.workspaceId).n, 0, 'opening confirmation performs no tool run');
  await press(a, '确认生成行动草稿');
  await until(() => textIncludes(a, '已生成 1 条待确认行动'), 'explicit intent creates a draft');
  const draftCount = () => db.prepare("SELECT count(*) n FROM actions WHERE workspace_id=? AND status='draft' AND title=?").get(setup.workspaceId, title).n;
  equal(draftCount(), 1);
  await press(a, '生成行动草稿'); await press(a, '确认生成行动草稿');
  await until(() => cdp.evaluate(a, 'Boolean(document.querySelector("button.quiet-button")) && [...document.querySelectorAll("button")].some(button => button.textContent === "生成行动草稿" && !button.disabled)'), 'tool replay settles');
  equal(draftCount(), 1);
  equal(db.prepare('SELECT count(*) n FROM database_tool_runs WHERE workspace_id=?').get(setup.workspaceId).n, 1, 'explicit retry returns original run');
  await cdp.send('Page.bringToFront', {}, b);
  await press(b, '行动台');
  const draftViewSelected = await cdp.evaluate(b, "Boolean(document.querySelector('.actions-view'))");
  assert.equal(draftViewSelected, true);
  await until(() => cdp.evaluate(b, `(() => {
    const tab = [...document.querySelectorAll('.actions-view .action-view-toolbar button')].find(node => node.textContent.trim().startsWith('待确认'));
    if (!tab) return false;
    tab.click();
    return true;
  })()`), 'original draft view is available');
  await until(() => cdp.evaluate(b, `[...document.querySelectorAll('.action-row.draft .action-row-main strong')].some(node => node.textContent === ${JSON.stringify(title)})`), 'other device renders the unconfirmed draft in the original action list');
  await until(() => cdp.evaluate(b, `(() => {
    const row = [...document.querySelectorAll('.action-row.draft button.action-row-main')].find(button => button.querySelector('strong')?.textContent === ${JSON.stringify(title)});
    if (!row || row.closest('[inert]')) return false;
    row.click();
    return true;
  })()`), 'peer opens original draft inspector');
  await press(b, '接受为行动');
  await until(() => db.prepare("SELECT count(*) n FROM actions WHERE workspace_id=? AND title=? AND status='active'").get(setup.workspaceId, title).n === 1, 'explicit confirmation publishes one active action');
  check(draftCount() === 0, 'same draft transitions without creating a duplicate');
  await press(b, '关闭详情');
  await press(b, '资料库');
  await cdp.send('Page.bringToFront', {}, a);
  await press(a, '关闭详情');
  await cdp.evaluate(a, `[...document.querySelectorAll('button.content-row')].find(row => row.querySelector('strong')?.textContent === ${JSON.stringify(linkedMaterialTitle)}).click()`);
  await press(a, '处理资料');
  await until(() => cdp.evaluate(a, `document.querySelector('.processing-source strong')?.textContent === ${JSON.stringify(linkedMaterialTitle)}`), 'processing opens the original dialog with its source pinned');
  const contextTitle = 'Contextual browser action';
  await fill(a, 'title', contextTitle); await press(a, '创建行动并处理');
  await until(() => db.prepare(`SELECT count(*) n FROM action_content_items rel
    JOIN actions a ON a.workspace_id=rel.workspace_id AND a.id=rel.action_id
    JOIN content_items i ON i.workspace_id=rel.workspace_id AND i.id=rel.content_item_id
    WHERE rel.workspace_id=? AND a.title=? AND i.title=?`).get(setup.workspaceId, contextTitle, linkedMaterialTitle).n === 1, 'contextual creation commits the pinned relation');
  await press(a, '关闭详情'); await press(a, '资料库');
  checks++;


  const batchTitles = ['Browser bulk one', 'Browser bulk two'];
  for (const name of batchTitles) {
    await api('/api/core/inbox/create', { title: name, url: 'https://example.test/batch' }, sessionA);
    await until(() => rowIncludes(a, name), 'new batch material arrived');
  }
  await press(a, '批量选择');
  for (const name of batchTitles) {
    const selector = 'input[aria-label=' + JSON.stringify('选择 ' + name) + ']';
    await cdp.evaluate(a, `document.querySelector(${JSON.stringify(selector)}).click()`);
  }
  await press(a, '批量处理');
  for (const name of batchTitles) equal(db.prepare('SELECT status FROM content_items WHERE title=?').get(name).status, 'inbox');
  await press(a, '确认批量标记已处理');
  await until(() => batchTitles.every(name => db.prepare('SELECT status FROM content_items WHERE title=?').get(name).status === 'processed'), 'confirmation atomically processes the entire browser batch');
  checks++;


  await until(()=>cdp.evaluate(a,"![...document.querySelectorAll('.ui-dialog h2')].some(node=>node.textContent.trim()==='批量标记已处理')"),'batch confirmation dialog closes');
  await press(a, '筛选');
  await until(()=>cdp.evaluate(a,"Boolean(document.querySelector('[role=dialog][aria-label=筛选资料]'))"),'original Inbox filter opens');
  await until(()=>cdp.evaluate(a,`(() => {
    const status=document.querySelector('[role=dialog][aria-label=筛选资料] .ui-select__trigger');
    if(!status||status.disabled||status.closest('[inert]')||status.textContent.trim()!=='所有状态')return false;
    status.click();return true;
  })()`),'the original all-status selector is ready');
  await until(()=>cdp.evaluate(a, `(() => {
    const target=[...document.querySelectorAll('[role=option]')].find(node=>node.textContent.trim()==='已处理');
    if(!target)return false;
    target.click();return true;
  })()`),'processed status is available in the filter');
  await until(async () => await rowIncludes(a, batchTitles[0]) && !await rowIncludes(a, title), 'original Inbox status filter leaves only processed material');
  check(await cdp.evaluate(a, "document.querySelector('.applied-filters .filter-chip')?.innerText.trim() === '已处理'"), 'active filters remain visible outside the popover');
  await press(a, '清除筛选');
  await until(() => rowIncludes(a, title), 'clearing filters restores the unprocessed row');
  check(await cdp.evaluate(a, "!document.querySelector('.applied-filters')"), 'clear removes the active filter description');
  await cdp.evaluate(a, "document.activeElement?.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))");
  await press(a, '批量选择');
  const trashSelector = 'input[aria-label=' + JSON.stringify('选择 ' + batchTitles[1]) + ']';
  await cdp.evaluate(a, `document.querySelector(${JSON.stringify(trashSelector)}).click()`);
  await press(a, '批量移到回收站'); await press(a, '确认批量移到回收站');
  await until(async () => !await rowIncludes(a, batchTitles[1]), 'explicit batch trash hides the row');
  await pressSecondary(a, '回收站'); await press(a, '恢复 ' + batchTitles[1]); await press(a, '资料库');
  await until(() => rowIncludes(a, batchTitles[1]), 'the original Trash surface restores the same row');
  checks += 2;

  // Wait for actual service-worker installation before testing navigation without network.
  const registration = await cdp.evaluate(a, "navigator.serviceWorker.register('/service-worker.js',{scope:'/'}).then(value=>({registered:true,installing:value.installing?.state,waiting:value.waiting?.state,active:value.active?.state})).catch(error=>({registered:false,name:error.name,message:error.message}))");
  check(registration.registered, 'service-worker registration: ' + JSON.stringify(registration));
  await until(() => cdp.evaluate(a, 'navigator.serviceWorker.getRegistration().then(value => Boolean(value?.active))'), 'service worker activated');
  await cdp.send('Page.reload', { ignoreCache: false }, a);
  await until(() => cdp.evaluate(a, 'Boolean(document.querySelector("input[name=phrase]")) && Boolean(navigator.serviceWorker.controller)'), 'worker controls the reloaded page');
  await unlock(a); await until(() => rowIncludes(a, title), 'encrypted replica reopens online');
  await until(() => cdp.evaluate(a, "location.pathname === '/workspace' && location.search === '?view=library'"), 'workspace saves the library view in its own URL');
  disconnected = true;
  await cdp.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 }, a);
  await cdp.send('Page.reload', { ignoreCache: false }, a);
  await until(() => cdp.evaluate(a, "location.search === '?view=library' && !navigator.onLine && Boolean(navigator.serviceWorker.controller) && Boolean(document.querySelector('input[name=phrase]'))"), 'offline reload of the saved library URL renders the locked workspace');
  equal(await rowIncludes(a, title), false, 'the offline shell exposes no private rows before unlock');
  await unlock(a, 'Definitely incorrect device phrase');
  await until(() => textIncludes(a, '无法解锁本机副本'), 'incorrect offline passphrase is rejected');
  equal(await rowIncludes(a, title), false, 'wrong passphrase exposes no private list');
  await unlock(a); await until(() => rowIncludes(a, title), 'offline unlock reads persisted encrypted data');
  check(await textIncludes(a, '离线'), 'offline state is visible');
  await cdp.evaluate(a, `(() => { const row = [...document.querySelectorAll('button.content-row')].find(row => row.querySelector('strong')?.textContent === ${JSON.stringify(title)}); if (!row) throw Error('source row absent'); row.click(); })()`);
  await press(a, '资料操作'); await press(a, '编辑资料');
  await fill(a, 'title', editedTitle); await press(a, '保存');
  await until(() => rowIncludes(a, editedTitle), 'offline edit is visible after durable enqueue');
  check(await hasPendingCount(a, 1), 'sync status identifies one pending mutation');
  equal(db.prepare('SELECT COUNT(*) n FROM content_items WHERE title=?').get(editedTitle).n, 0, 'offline edit has not reached the server');

  const offlineAction = 'Action first queued offline';
  await press(a, '关闭详情');
  await press(a, '行动台'); await press(a, '新建行动'); await fill(a, 'title', offlineAction);
  await press(a, '创建行动');
  await until(async () => await textIncludes(a, '请勿重复提交') && await hasPendingCount(a, 2), 'offline action is queued durably alongside the link edit');
  check(await cdp.evaluate(a, "[...document.querySelectorAll('.action-create-dialog button')].some(n=>n.textContent==='待同步'&&n.disabled)"), 'queued submit stays disabled');
  await cdp.evaluate(a, "document.querySelector('.action-create-dialog form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))");
  await until(() => textIncludes(a, '请勿重复提交'), 'repeated submission leaves the same queued action');
  check(await hasPendingCount(a, 2), 'exact repeat leaves one pending action');
  equal(db.prepare('SELECT count(*) n FROM actions WHERE workspace_id=? AND title=?').get(setup.workspaceId, offlineAction).n, 0);
  await press(a, '取消');
  await until(() => cdp.evaluate(a, "location.search === '?view=actions'"), 'workspace saves the actions view in its own URL');
  await cdp.send('Page.reload', { ignoreCache: false }, a);
  await until(() => cdp.evaluate(a, "location.search === '?view=actions' && !navigator.onLine && Boolean(document.querySelector('input[name=phrase]'))"), 'the saved actions URL reopens offline with the replica locked');
  await unlock(a);
  await until(async () => await cdp.evaluate(a, "Boolean(document.querySelector('.actions-view'))") && await hasPendingCount(a, 2), 'unlock restores the actions view and both queued operations');
  checks++;
  await press(a, '资料库');
  await pressSecondary(a, '本机原件');

  const pendingOriginal = () => cdp.evaluate(a, `(() => {
    const rows = [...document.querySelectorAll('.originals-list li')].filter(row =>
      row.getClientRects().length && row.querySelector('strong')?.innerText === 'offline-original.txt');
    return rows.length === 1 && rows[0].querySelector('small')?.innerText === '待上传';
  })()`);
  const originalPath = path.join(temporary, 'offline-original.txt');
  const originalText = 'Encrypted original saved during browser disconnect';
  writeFileSync(originalPath, originalText);
  await until(() => cdp.evaluate(a, "Boolean(document.querySelector('input[name=original]')?.getClientRects().length)"), 'local originals file picker is visible');
  const selectedOriginal = await cdp.send('DOM.getDocument', {}, a);
  const originalInput = await cdp.send('DOM.querySelector', { nodeId: selectedOriginal.root.nodeId, selector: 'input[name="original"]' }, a);
  await cdp.send('DOM.setFileInputFiles', { nodeId: originalInput.nodeId, files: [originalPath] }, a);
  await press(a, '保存原件到本机');
  await until(pendingOriginal, 'browser stages an encrypted original while offline');
  equal(db.prepare("SELECT count(*) n FROM content_items WHERE kind='file' AND title='offline-original.txt'").get().n, 0);
  await cdp.send('Page.reload', { ignoreCache: false }, a);
  await until(() => cdp.evaluate(a, "location.search === '?view=library' && !navigator.onLine && Boolean(document.querySelector('input[name=phrase]'))"), 'the saved library URL opens again offline with its replica locked');
  await unlock(a); await until(() => rowIncludes(a, editedTitle), 'pending edit survives an offline page restart'); checks++;
  check(await hasPendingCount(a, 2), 'offline restart preserves both queued operations');
  await pressSecondary(a, '本机原件');
  await until(pendingOriginal, 'encrypted original queue survives the browser reload'); checks++;
  const rawStorage = await cdp.evaluate(a, `(async () => { const database = await new Promise((resolve,reject) => { const request=indexedDB.open('eremite-encrypted-replicas-v1'); request.onsuccess=()=>resolve(request.result); request.onerror=()=>reject(request.error); }); try { const names=[...database.objectStoreNames]; const values=await Promise.all(names.map(name=>new Promise((resolve,reject)=>{const request=database.transaction(name,'readonly').objectStore(name).getAll();request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);}))); return JSON.stringify(values); } finally {database.close();} })()`);
  check(!rawStorage.includes(title) && !rawStorage.includes(editedTitle) && !rawStorage.includes(phrase), 'raw IndexedDB does not expose fixture text or the unlock phrase');

  const reconnectStarted = performance.now();
  disconnected = false;
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, a);
  await cdp.evaluate(a, 'window.dispatchEvent(new Event("online"))');
  await until(() => textIncludes(a, '已同步'), 'reconnected offline writer synchronizes');
  await cdp.send('Page.bringToFront', {}, b);
  await until(() => rowIncludes(b, editedTitle), 'other device receives the offline edit'); checks++;
  const reconnectPropagationMs = Math.round(performance.now() - reconnectStarted);
  equal(db.prepare('SELECT COUNT(*) n FROM content_items WHERE workspace_id=? AND title=?').get(setup.workspaceId, editedTitle).n, 1);
  await until(() => hasPendingCount(a, 0), 'acknowledged operations leave the visible outbox');
  await press(b, '行动台');
  await until(() => cdp.evaluate(b, `[...document.querySelectorAll('.action-row-main strong')].some(node => node.textContent === ${JSON.stringify(offlineAction)})`), 'browser peer receives the reconnected offline action');
  equal(db.prepare('SELECT count(*) n FROM actions WHERE workspace_id=? AND title=?').get(setup.workspaceId, offlineAction).n, 1, 'offline resubmission converges to one action');
  await press(b, '资料库');

  await until(() => rowIncludes(b, 'offline-original.txt'), 'another browser receives metadata for the reconnected original');
  const published = db.prepare("SELECT v.id,b.sha256 FROM file_versions v JOIN file_assets a ON a.workspace_id=v.workspace_id AND a.id=v.asset_id JOIN content_items i ON i.workspace_id=a.workspace_id AND i.id=a.content_item_id JOIN file_blobs b ON b.workspace_id=v.workspace_id AND b.id=v.blob_id WHERE i.title='offline-original.txt' AND i.workspace_id=?").all(setup.workspaceId);
  const originalSha = createHash('sha256').update(originalText).digest('hex');
  equal(published.length, 1, 'reconnection publishes one immutable version');
  equal(published[0].sha256, originalSha, 'browser upload retains the original SHA-256');
  equal(readFileSync(path.join(fileRoot, 'files', 'workspaces', setup.workspaceId, 'blobs', originalSha), 'utf8'), originalText);


  if (!offlineWorkspaceOnly) {
    await cdp.send('Page.bringToFront', {}, b);
    await until(() => cdp.evaluate(b, `(() => {
      const row = [...document.querySelectorAll('button.content-row')].find(node => node.querySelector('strong')?.textContent === 'offline-original.txt');
      if (!row || row.closest('[inert]')) return false;
      row.click(); return true;
    })()`), 'peer opens the synced TXT original');
    await press(b, '快速预览'); await press(b, '原件操作'); await press(b, '编辑文本');
    const editedText = 'A text version saved from the peer browser';
    await until(() => cdp.evaluate(b, `(() => {
      const field = document.querySelector('textarea[aria-label="文件内容"]');
      if (!field) return false;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, ${JSON.stringify(editedText)});
      field.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`), 'the original text editor loads the pinned version');
    await press(b, '保存新版本');
    await until(() => db.prepare("SELECT count(*) n FROM file_versions WHERE workspace_id=? AND asset_id=(SELECT asset_id FROM file_versions WHERE workspace_id=? AND id=?) AND change_source='text_edit'").get(setup.workspaceId, setup.workspaceId, published[0].id).n === 1,
      'TXT edit appends a separate version to the original file');
    await until(() => textIncludes(b, '已保存为新版本'), 'editor reports a confirmed commit');
    await press(b, '取消'); await press(b, '原件操作'); await press(b, '版本历史');
    await until(() => textIncludes(b, '2 个版本'), 'replica-backed version drawer shows both versions');
    await press(b, 'v1 版本操作'); await press(b, '恢复为当前版本'); await press(b, '恢复为新版本');
    await until(() => textIncludes(b, '3 个版本'), 'restore publishes a new current version');
    await press(b, '关闭版本历史'); await press(b, '关闭预览'); await press(b, '关闭详情');
    checks++;
  }

  await press(a, '资料库');
  // Keep one unsent edit while another account uses the same browser context.
  const originalDevice = await cdp.evaluate(a, "JSON.parse(localStorage.getItem('eremite:offline-device:v1')).deviceId");
  const accountSwitchTitle = editedTitle + ' retained across login';
  disconnected = true;
  await cdp.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 }, a);
  await cdp.evaluate(a, `(() => { const row = [...document.querySelectorAll('button.content-row')].find(row => row.querySelector('strong')?.textContent === ${JSON.stringify(editedTitle)}); if (!row) throw Error('source row absent'); row.click(); })()`);
  await press(a, '资料操作'); await press(a, '编辑资料');
  await fill(a, 'title', accountSwitchTitle); await press(a, '保存');
  await until(() => rowIncludes(a, accountSwitchTitle), 'second offline edit is stored');
  equal(db.prepare('SELECT COUNT(*) n FROM content_items WHERE title=?').get(accountSwitchTitle).n, 0);

  // Changing the online account must lock this device before another partition opens.
  await cookie(a, outsider);
  disconnected = false;
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, a);
  await cdp.evaluate(a, 'window.dispatchEvent(new Event("online"))');
  await until(() => textIncludes(a, '会话账号已变化'), 'account change locks the old private replica');
  equal(await rowIncludes(a, editedTitle), false, 'old account content disappears immediately on locking');
  await unlock(a, password);
  await until(() => textIncludes(a, '已同步'), 'second account opens its own partition');
  equal(await rowIncludes(a, editedTitle), false, 'different account cannot read the first private workspace');
  check(await rowIncludes(b, editedTitle), 'other device remains on the original account');
  await cookie(a, sessionA);
  await cdp.evaluate(a, 'window.dispatchEvent(new Event("online"))');
  await until(() => textIncludes(a, '会话账号已变化'), 'returning to account A locks B');
  await unlock(a);
  await until(() => rowIncludes(a, accountSwitchTitle), 'account A reopens its original vault');
  equal(await cdp.evaluate(a, "JSON.parse(localStorage.getItem('eremite:offline-device:v1')).deviceId"), originalDevice, 'returning login reuses the original device binding');
  await cdp.send('Page.bringToFront', {}, b);
  await until(() => rowIncludes(b, accountSwitchTitle), 'previously queued A edit arrives after returning login');
  equal(db.prepare('SELECT COUNT(*) n FROM content_items WHERE title=?').get(accountSwitchTitle).n, 1);
  if (offlineWorkspaceOnly) {
    equal(db.prepare('PRAGMA foreign_key_check').all(), []);
    equal(serverErrors, []);
    equal(browserErrors, [], 'no uncaught browser JavaScript exceptions');
    console.log(JSON.stringify({
      test: 'unified-offline-workspace-browser', passed: true, checks, browser: browserVersion.product,
      sourceSha256: manifest.sourceSha256, artifactSha256: manifest.artifactSha256, syntheticOnly: true,
      savedLibraryAndActionsReload: true, wrongPhraseDenied: true, lockedBeforeUnlock: true,
      offlineQueueSurvivedReload: true, reconnectPublishedExactlyOnce: true, crossAccountLock: true,
      pendingPreservedAcrossAccounts: true, immutableOriginalSynced: true, onlineOwnerQuery: true,
    }));
    break fullBrowserScenario;
  }
  const desktop = await nativeDeviceBrowser();
  await until(() => rowIncludes(desktop, accountSwitchTitle), 'same React workspace renders the real native SQLite replica');
  check(await cdp.evaluate(desktop, 'location.hash === ""'), 'native React clears the launch fragment');
  check(await cdp.evaluate(desktop, "innerWidth === 1366 && !document.querySelector('.unified-mobile-menu summary').getClientRects().length"), 'the native desktop scenario exposes the sidebar');
  await press(desktop, '本机原件');
  await until(() => cdp.evaluate(desktop, 'Boolean(document.querySelector("main[aria-label=本机原件] input[name=original]"))'), 'originals pane opens on request');
  const previewPath = path.join(temporary, 'native-preview.png');
  const sharp = (await import('sharp')).default;
  await sharp({ create: { width: 16, height: 12, channels: 3, background: '#1b765f' } }).png().toFile(previewPath);
  const desktopDoc = await cdp.send('DOM.getDocument', {}, desktop);
  const desktopFile = await cdp.send('DOM.querySelector', { nodeId: desktopDoc.root.nodeId, selector: 'input[name="original"]' }, desktop);
  await cdp.send('DOM.setFileInputFiles', { nodeId: desktopFile.nodeId, files: [previewPath] }, desktop);
  await press(desktop, '保存原件到本机');
  try {
    await until(() => textIncludes(desktop, '原件已同步。'), 'native original is confirmed by the server');
    await press(desktop, '资料库');
    await until(() => rowIncludes(desktop, 'native-preview.png'), 'native original upload completes');
  } catch (error) {
    const res = await fetch(nativeHost.origin + '/api/native/state', { headers: { Authorization: 'Bearer ' + nativeHost.capability } });
    const state = res.ok ? await res.json() : null;
    const related = state?.files?.filter(file => file.fileName === 'native-preview.png').map(file => ({ status: file.status, error: file.error, byteSize: file.byteSize }));
    const ui = await cdp.evaluate(desktop, "Array.from(document.querySelectorAll('[role=status]'), node => node.textContent).join(' | ')");
    throw Error(error.message + ' ' + JSON.stringify({ queue: related, replica: state?.replica?.lastError, ui, nativeResponses }));
  }
  await cdp.evaluate(desktop, "[...document.querySelectorAll('button.content-row')].find(row => row.querySelector('strong')?.textContent === 'native-preview.png').click()");
  await press(desktop, '快速预览');
  await until(() => cdp.evaluate(desktop, "(() => { const image = document.querySelector('.viewer-content img'); return image?.complete && image.naturalWidth === 16 && image.naturalHeight === 12; })()"), 'native viewer renders the authorized fixed image bytes');
  await press(desktop, '关闭预览'); await press(desktop, '关闭详情'); checks++;
  await cdp.send('Page.bringToFront', {}, b);
  await until(() => rowIncludes(b, 'native-preview.png'), 'web peer receives the native original');
  await cdp.evaluate(b, "[...document.querySelectorAll('button.content-row')].find(row => row.querySelector('strong')?.textContent === 'native-preview.png').click()");
  await press(b, '快速预览');
  await until(() => cdp.evaluate(b, "(() => { const image = document.querySelector('.viewer-content img'); return image?.complete && image.naturalWidth === 16 && image.naturalHeight === 12; })()"), 'web viewer renders the bound fixed image bytes');
  await press(b, '关闭预览'); await press(b, '关闭详情'); checks++;
  await cdp.send('Page.bringToFront', {}, desktop);
  nativeDisconnected = true;
  const nativeTitle = 'Native React offline link';
  await press(desktop, '新建资料'); await press(desktop, '保存链接');
  await fill(desktop, 'url', 'https://resource.example.test/native-offline'); await fill(desktop, 'title', nativeTitle); await press(desktop, '保存资料');
  await until(() => rowIncludes(desktop, nativeTitle), 'native React saves offline through SQLite');
  equal(db.prepare('SELECT count(*) n FROM content_items WHERE title=?').get(nativeTitle).n, 0, 'native edit stays local while offline');
  nativeDisconnected = false;
  await cdp.evaluate(desktop, 'window.dispatchEvent(new Event("online"))');
  await until(() => textIncludes(desktop, '已同步'), 'native React reconnects');
  await cdp.send('Page.bringToFront', {}, b);
  await until(() => rowIncludes(b, nativeTitle), 'native React edit reaches browser peer');
  checks += 2;
  // Exercise the original Ask panel through both transports. Text insertion
  // uses the normal React input path and a single explicit submit.
  async function askFrom(sessionId,prompt) {
    await cdp.send('Page.bringToFront',{},sessionId);
    if(await cdp.evaluate(sessionId,"Boolean(document.querySelector('.resource-inspector button[aria-label=关闭详情]'))"))
      await press(sessionId,'关闭详情');
    await press(sessionId,'AI 对话');
    try{await until(()=>textIncludes(sessionId,'workspace-browser-fixture'),'scoped Ask provider status');}
    catch(error){
      const view=await cdp.evaluate(sessionId,"document.querySelector('.ask-eremite-panel')?.innerText?.slice(0,450) || document.querySelector('main h1')?.textContent || ''");
      throw Error(error.message+' ['+prompt+'] '+view);
    }
    await cdp.evaluate(sessionId, "document.querySelector('details.ask-privacy:not([open]) summary')?.click()");
    check(await textIncludes(sessionId,'并在授权设备间同步。后续模型请求不会自动包含本轮问答。'),'expanded context discloses both Workspace sync and Provider replay privacy');
    await press(sessionId,'新对话');
    await until(()=>cdp.evaluate(sessionId,"Boolean(document.querySelector('.ask-empty')) && [...document.querySelectorAll('.ask-toolbar button')].some(node=>node.textContent.trim()==='新对话'&&!node.disabled)"),'new Ask thread is ready');
    await cdp.evaluate(sessionId,`(() => {
      const input=document.querySelector('.ask-compose textarea');
      if(!input)throw Error('Ask composer not rendered');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,${JSON.stringify(prompt)});
      input.dispatchEvent(new Event('input',{bubbles:true}));
    })()`);
    await press(sessionId,'发送');
    const reply='Workspace AI stream through the bound Host. '+prompt;
    await until(()=>cdp.evaluate(sessionId,`[...document.querySelectorAll('.ask-message--assistant .ask-message-text')].some(node=>node.textContent.includes(${JSON.stringify(reply)}))`),'Ask shows this request’s reply through the loopback Provider');
    await until(()=>cdp.evaluate(sessionId,"!document.querySelector('.ask-status--running')"),'Ask stream completion is committed before closing');
    await press(sessionId,'关闭');
  }
  await askFrom(b,'Browser Workspace AI witness');
  const nativeAsk=await fetch(nativeHost.origin+'/api/native/ai',{headers:{Authorization:'Bearer '+nativeHost.capability}});
  const nativeAiStatus=await nativeAsk.json();
  equal(nativeAsk.status,200,JSON.stringify(nativeAiStatus));
  equal(nativeAiStatus.provider?.model,'workspace-browser-fixture','Windows query is bound through the same Cloud account');
  await askFrom(desktop,'Windows Workspace AI witness');
  equal(aiProviderCalls,2,'each explicitly submitted Ask uses one Provider call');
  await cdp.send('Page.bringToFront',{},b);
  await press(b,'AI 对话');
  await until(()=>cdp.evaluate(b,`(() => {
    const history=document.querySelector('.ask-toolbar .ui-select__trigger');
    if(!history||history.disabled)return false;
    history.click();return true;
  })()`),'the original Ask history selector opens');
  await until(()=>cdp.evaluate(b,`(() => {
    const options=[...document.querySelectorAll('[role=listbox][aria-label=历史会话] [role=option]')];
    const thread=options.find(option=>option.textContent.trim()==='Windows Workspace AI witness');
    if(!thread)return false;
    thread.click();return true;
  })()`),'the Windows-created thread appears in the other device’s history');
  await until(()=>cdp.evaluate(b,"[...document.querySelectorAll('.ask-message--assistant .ask-message-text')].some(node=>node.textContent.includes('through the bound Host. Windows Workspace AI witness'))"),'the other device reads the Windows reply');
  checks+=3;
  await press(b,'关闭');
  // Use the original Automation Workbench through its confirmation dialog.
  await cdp.send('Page.bringToFront',{},a);
  const toolSourceTitle='Workspace Automation launch witness';
  await api('/api/core/inbox/create',{title:toolSourceTitle,url:'https://example.test'},sessionA);
  await until(()=>rowIncludes(a,toolSourceTitle),'automation source reaches the device replica');
  const runsBefore=db.prepare('SELECT count(*) n FROM database_tool_runs WHERE workspace_id=?').get(setup.workspaceId).n;
  await pressSecondary(a,'自动化中心');
  await cdp.evaluate(a,`(() => {
    const input=document.querySelector('input[aria-label=搜索可用资料]');
    if(!input)throw Error('original Tool Launcher missing');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(toolSourceTitle)});
    input.dispatchEvent(new Event('input',{bubbles:true}));
  })()`);
  await until(()=>cdp.evaluate(a,`[...document.querySelectorAll('.tool-input-list [role=option] strong')].some(node=>node.textContent===${JSON.stringify(toolSourceTitle)})`),'Tool input selected from the real Workspace');
  await cdp.evaluate(a,"document.querySelector('.tool-input-list [role=option]').click()");
  await press(a,'生成草稿');
  equal(db.prepare('SELECT count(*) n FROM database_tool_runs WHERE workspace_id=?').get(setup.workspaceId).n,runsBefore,'preview does not execute the Tool');
  await press(a,'确认生成草稿');
  await until(()=>db.prepare('SELECT count(*) n FROM database_tool_runs WHERE workspace_id=?').get(setup.workspaceId).n===runsBefore+1,'explicit confirmation records exactly one run');
  await until(()=>textIncludes(a,'已生成 1 条待确认行动'),'original Automation Workbench displays the result');
  checks+=3;
  await press(a,'资料库');
  // Save a text draft using the unlocked browser Vault, then load it after
  // a completely offline reload without publishing another file version.
  const draftDevice=b;
  await cdp.send('Page.bringToFront',{},draftDevice);
  await press(draftDevice,'资料库');
  const draftMarker='Encrypted offline text draft witness';
  const countVersions=()=>db.prepare('SELECT count(*) n FROM file_versions WHERE workspace_id=? AND asset_id=(SELECT asset_id FROM file_versions WHERE workspace_id=? AND id=?)')
    .get(setup.workspaceId,setup.workspaceId,published[0].id).n;
  async function openTextEditor(session){
    await until(()=>rowIncludes(session,'offline-original.txt'),'scoped TXT file is available');
    await cdp.evaluate(session,"[...document.querySelectorAll('button.content-row')].find(node=>node.querySelector('strong')?.textContent==='offline-original.txt').click()");
    await press(session,'快速预览');
    await press(session,'原件操作');
    await press(session,'编辑文本');
    await until(async () => {
      const editor = await cdp.evaluate(session,"({ready:Boolean(document.querySelector('textarea[aria-label=文件内容]')),error:document.querySelector('.viewer-failure[role=alert] p')?.textContent})");
      if (editor.error) throw new Error('TXT editor load: ' + editor.error);
      return editor.ready;
    },'TXT editor opens for the immutable version');
  }
  await openTextEditor(draftDevice);
  const versionsBeforeDraft=countVersions();
  disconnected=true;
  await cdp.send('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0},draftDevice);
  await cdp.evaluate(draftDevice,"window.dispatchEvent(new Event('offline'))");
  await until(()=>cdp.evaluate(draftDevice,"[...document.querySelectorAll('[role=status]')].some(node=>node.textContent.startsWith('离线'))"),'offline state started');
  await cdp.evaluate(draftDevice,`(() => {
    const input=document.querySelector('textarea[aria-label=文件内容]');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,${JSON.stringify(draftMarker)});
    input.dispatchEvent(new Event('input',{bubbles:true}));
  })()`);
  await press(draftDevice,'保存新版本');
  await until(()=>textIncludes(draftDevice,'已保存为本机草稿'),'draft is encrypted on this device');
  equal(countVersions(),versionsBeforeDraft,'offline draft creates no shared version');
  await until(()=>cdp.evaluate(draftDevice,"document.querySelector('.unified-sync')?.innerText.includes('1 份草稿')"),'local draft count is distinct from changes queued for sync');
  await cdp.send('Page.reload',{ignoreCache:false},draftDevice);
  await until(()=>cdp.evaluate(draftDevice,"Boolean(document.querySelector('input[name=phrase]'))"),'offline workspace reload');
  await unlock(draftDevice);
  const draftDownloads = path.join(temporary, 'exchange', 'browser-downloads');
  mkdirSync(draftDownloads, { recursive: true });
  const draftTarget = await cdp.send('Target.getTargetInfo', {}, draftDevice);
  await cdp.send('Browser.setDownloadBehavior', { behavior:'allow', downloadPath:draftDownloads, browserContextId:draftTarget.targetInfo.browserContextId });
  await press(draftDevice,'导出待同步修改');
  const recoveryFile = path.join(draftDownloads,'eremite-pending-operations.json');
  const exported = await recoveryDownload(recoveryFile).catch(async error=>{
    const result=await cdp.evaluate(draftDevice,"document.querySelector('.unified-notice')?.textContent");
    throw Error(error.message + ': ' + result + ', count ' + readdirSync(draftDownloads).length);
  });
  equal(exported.drafts.length, 1);
  equal(exported.drafts[0].text, draftMarker);
  equal(exported.drafts[0].sha256,createHash('sha256').update(draftMarker).digest('hex'));
  await openTextEditor(draftDevice);
  equal(await cdp.evaluate(draftDevice,"document.querySelector('textarea[aria-label=文件内容]').value"),draftMarker);
  disconnected=false;
  await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:0,uploadThroughput:0},draftDevice);
  await cdp.evaluate(draftDevice,"window.dispatchEvent(new Event('online'))");
  await until(()=>cdp.evaluate(draftDevice,"[...document.querySelectorAll('[role=status]')].some(node=>node.textContent.startsWith('已同步'))"),'draft device reconnected');
  equal(countVersions(),versionsBeforeDraft,'reconnect never publishes a text draft');
  checks++;
  equal(db.prepare('PRAGMA foreign_key_check').all(), []);
  equal(serverErrors, []);
  equal(browserErrors, [], 'no uncaught browser JavaScript exceptions');
  console.log(JSON.stringify({ test: 'unified-browser', checks, browser: browserVersion.product, sourceSha256: manifest.sourceSha256, artifactSha256: manifest.artifactSha256,
    realBrowser: true, isolatedBrowserContexts: 2, mobileViewportWidth: 375, offlineReload: true, offlineDurableEdit: true, disconnectedRequests, peerResets, onlinePropagationMs, reconnectPropagationMs, crossDeviceConvergence: true, wrongPhraseDenied: true, crossAccountLock: true, pendingPreservedAcrossAccounts: true, sameReactOnNativeHost: true, browserOriginalReconnect: true, explicitDraftTool: true, workspaceAsk:true, originalAutomationWorkbench:true, encryptedTextDraftRecovery:true, nativeFixedImagePreview: true, webFixedImagePreview: true,
    transport: 'disposable localhost HTTPS trusted-proxy bridge with single synthetic certificate pinned in isolated Chrome and trusted by the API client', productionTLS: 'NOT VERIFIED', realDevice: 'NOT VERIFIED', syntheticOnly: true }));
  }
  }
} catch (error) {
  console.error(JSON.stringify({ test: 'unified-browser', passed: false, checks, artifactSha256: manifest.artifactSha256, error: String(error?.message || error), browserErrors, serverErrors, fixture: temporary }));
  throw error;
} finally {
  if (cdp) { try { if (!browserClosed) await cdp.send('Browser.close'); } catch {} cdp.close(); }
  await chrome?.stop();
  await nativeHost?.close();
  await managedWorker?.close();
  if(aiProvider){aiProvider.closeAllConnections();if(aiProvider.listening)await new Promise(resolve=>aiProvider.close(resolve));}
  for (const [directory, parent] of [[nativeDirectory, syntheticReplicaRoot], [nativeFilesDirectory, syntheticOfflineRoot]]) {
    if (!directory || !existsSync(directory)) continue;
    assert.equal(path.dirname(realpathSync(directory)), realpathSync(parent));
    rmSync(directory, { recursive: true, force: true });
  }
  if (server) { server.closeAllConnections(); if (server.listening) await new Promise(resolve => server.close(resolve)); }
  if (previousHost === undefined) delete globalThis[hostKey]; else globalThis[hostKey] = previousHost;
  Date.now = realNow; db.close();
  assert.equal(path.dirname(realpathSync(temporary)), parent);
  assert.ok(path.basename(temporary).startsWith('eremite-unified-browser-'));
  try { rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  catch (error) { console.error(JSON.stringify({ syntheticCleanup: 'pending', path: temporary, code: error.code })); }
}
