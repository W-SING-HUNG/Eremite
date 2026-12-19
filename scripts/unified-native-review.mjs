import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync, renameSync, linkSync, mkdirSync, rmSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { realpath } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { connectLauncher, readAccountService, signInAccount } from './windows-account.mjs';
import { fetch as networkFetch } from 'undici';
import { TOTP, Secret } from '../cloud/node_modules/otpauth/dist/otpauth.node.mjs';
import { sealWindowsDeviceCredential,openWindowsDeviceCredential } from '../cloud/sync/windows-device-credential.mjs';
import { startNativeHost } from '../cloud/sync/native-host.mjs';
import { installedReplicaRoot, syntheticReplicaRoot } from '../cloud/sync/sqlite-replica.mjs';
import { installedOfflineRoot, syntheticOfflineRoot } from '../cloud/sync/offline-files.mjs';
import { loadReviewConfiguration } from './cloud-review.mjs';
import { verifyCloudArtifact } from './cloud-start.mjs';

const product=process.argv.includes('--product');
const probe=process.argv.includes('--startup-probe');
const account = readAccountService(process.env);
const launcher = product && process.env.EREMITE_NATIVE_DESKTOP_ARTIFACT ? await connectLauncher() : null;
if (account && !launcher) throw Error('native_installed_launch_required');
const fixture = process.env.EREMITE_NATIVE_REVIEW_ROOT??fileURLToPath(new URL(product?'../../synthetic/standalone-review-product/':'../../synthetic/standalone-review-ai/', import.meta.url));
if(probe&&(!product||!process.env.EREMITE_NATIVE_DESKTOP_ARTIFACT))throw Error('native_installed_probe_required');
const configuration = account ?? loadReviewConfiguration(path.resolve(fixture),{
  desktopArtifact:process.env.EREMITE_NATIVE_DESKTOP_ARTIFACT,
  desktopPredecessor:{artifact:process.env.EREMITE_NATIVE_UPGRADE_FROM_ARTIFACT,release:process.env.EREMITE_NATIVE_UPGRADE_FROM_RELEASE},
});
const manifest = verifyCloudArtifact(configuration.artifactRoot);
const owner = account ? null : JSON.parse(readFileSync(configuration.ownerCredentialsFile, 'utf8'));
if (!account && (owner.synthetic !== true || !product && configuration.publicOrigin !== 'https://localhost:39443')) throw Error('native_review_fixture_required');
const certificate = account ? account.ca : readFileSync(configuration.caCertificateFile);

function requestService(value, options = {}) {
  const url = new URL(value, configuration.publicOrigin);
  if (url.origin !== configuration.publicOrigin) throw Error('native_review_origin_forbidden');
  if (probe || configuration.desktopAwaitingHostUpgrade) return Promise.reject(Object.assign(Error('native_review_host_offline'),{code:'ECONNREFUSED'}));
  return new Promise((resolve, reject) => {
    const request = httpsRequest(url, { method: options.method ?? 'GET', headers: Object.fromEntries(new Headers(options.headers)),
      ca: certificate, family: certificate ? 4 : 0, signal: options.signal }, response => {
      resolve(new Response(Readable.toWeb(response), { status: response.statusCode, headers: response.headers }));
    });
    request.on('error', reject);
    request.setTimeout(30000, () => request.destroy(new Error('native_review_timeout')));
    if (!options.body || typeof options.body === 'string') request.end(options.body);
    else void pipeline(options.body, request).catch(reject);
  });
}

async function api(pathname, body, credentials) {
  const headers = { Origin: configuration.publicOrigin, 'Content-Type': 'application/json', 'X-Eremite-Client-Release': manifest.sourceSha256 };
  if (credentials) { headers.Cookie = credentials.cookie; headers['X-Eremite-CSRF'] = credentials.csrfToken; }
  const response = await requestService(pathname, { method: body === undefined ? 'GET' : 'POST', headers,
    body: body === undefined ? undefined : JSON.stringify(body) });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.code ?? 'native_review_authentication_failed'),{status:response.status});
  return { result, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}

const deviceDirectory=process.env.EREMITE_NATIVE_DESKTOP_ARTIFACT
  ? fileURLToPath(new URL('../../device-profile/',import.meta.url))
  : configuration.credentialsDirectory;
if(!existsSync(deviceDirectory))mkdirSync(deviceDirectory,{mode:0o700});
if(lstatSync(deviceDirectory).isSymbolicLink()||path.relative(realpathSync(deviceDirectory),path.resolve(deviceDirectory)))throw Error('native_review_profile_invalid');
const credentialCache = path.join(deviceDirectory,'workspace-device.dpapi.json');
const networkUnavailable=error=>['ECONNREFUSED','ENETUNREACH','EHOSTUNREACH','ETIMEDOUT','EAI_AGAIN','ENOTFOUND'].includes(error.code);
function saveCredential(record){
 const temporary=credentialCache+'.'+randomUUID();
 writeFileSync(temporary,JSON.stringify(record),{flag:'wx',mode:0o600,flush:true});
 try{renameSync(temporary,credentialCache);}
 finally{if(existsSync(temporary))rmSync(temporary,{force:true});}
}
async function readProtectedSession() {
  if (process.platform!=='win32' || !existsSync(credentialCache)) return null;
  const metadata=lstatSync(credentialCache);
  if(!metadata.isFile()||metadata.isSymbolicLink()||metadata.nlink!==1||metadata.size>20000||realpathSync(credentialCache)!==credentialCache)
    throw Error('native_review_credential_file_unsafe');
  const {profile,sealed,revoked}=JSON.parse(readFileSync(credentialCache,'utf8'));
  if(revoked === true) {
    if (account && !probe) return null;
    throw Error('native_device_revoked');
  }
  if (!profile || typeof sealed!=='string') throw Error('native_review_credential_file_unsafe');
  const value=openWindowsDeviceCredential(sealed,{...profile,serverOrigin:configuration.publicOrigin});
  const predecessor=process.env.EREMITE_NATIVE_UPGRADE_FROM_RELEASE;
  const upgrading=value.release!==manifest.sourceSha256 && /^[a-f0-9]{64}$/u.test(predecessor??'') && value.release===predecessor;
  if(!upgrading && value.release!==manifest.sourceSha256 || !Number.isSafeInteger(value.expiresAt) || value.expiresAt<=Date.now())return null;
  const credentials=upgrading?{...value,release:manifest.sourceSha256}:value;
  if(probe)return {credentials,profile,session:{principal:{userId:profile.accountId,workspaceId:profile.workspaceId}}};
  try{
    const {result:session}=await api('/api/session',undefined,credentials);
    if(session.principal?.userId!==profile.accountId||session.principal?.workspaceId!==profile.workspaceId)throw Error('native_account_mismatch');
    try{await api('/api/sync/snapshot?deviceId='+encodeURIComponent(profile.deviceId),undefined,credentials);}
    catch(error){if(error.status===404){saveCredential({profile,revoked:true});throw Error('native_device_revoked');}throw error;}
    if(upgrading)saveCredential({profile,sealed:sealWindowsDeviceCredential(credentials,{...profile,serverOrigin:configuration.publicOrigin})});
    return {credentials,session,profile};
  }catch(error){
    if(networkUnavailable(error))return {credentials,profile,session:{principal:{userId:profile.accountId,workspaceId:profile.workspaceId}}};
    if (error.status === 401) {
      if (account) saveCredential({ profile, revoked:true });
      return null;
    }
    throw error;
  }
}
async function authenticate() {
  if (account) return signInAccount(api, launcher, manifest.sourceSha256);
  const challenge = await api('/api/auth/login', { login: owner.login, password: owner.password });
  const authenticator = new TOTP({ algorithm: 'SHA1', digits: 6, period: 30, secret: Secret.fromBase32(owner.authenticator.secret) });
  const login = await api('/api/auth/challenge', { challengeToken: challenge.result.challengeToken, totp: authenticator.generate() });
  const credentials = Object.freeze({ cookie: login.cookie, csrfToken: login.result.csrfToken, release: manifest.sourceSha256,
    expiresAt:login.result.expiresAt });
  const { result: session } = await api('/api/session', undefined, credentials);
  return {credentials,session,profile:null};
}
const protectedSession = account && process.env.EREMITE_NATIVE_SIGN_IN === '1' && !probe ? null : await readProtectedSession();
if(probe&&!protectedSession&&existsSync(credentialCache))throw Error('native_review_probe_binding_required');
const freshProbe=probe&&!protectedSession;
const authenticated = protectedSession ?? (freshProbe
  ? {credentials:null,session:{principal:{userId:randomUUID(),workspaceId:randomUUID()}},profile:null}
  : await authenticate());
launcher?.close();
const {credentials,session}=authenticated;
const { userId: accountId, workspaceId } = session.principal;
const accountSlot = createHash('sha256').update(JSON.stringify([configuration.reviewId, accountId, workspaceId])).digest('hex').slice(0, 24);
const bindingFile = path.join(deviceDirectory, 'native-' + accountSlot + '.json');
let profile;
if (existsSync(bindingFile)) {
  const info = lstatSync(bindingFile);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || realpathSync(bindingFile) !== bindingFile) throw Error('native_review_binding_invalid');
  profile = JSON.parse(readFileSync(bindingFile, 'utf8'));
  if (profile.accountId !== accountId || profile.workspaceId !== workspaceId) throw Error('native_review_binding_invalid');
  if(!authenticated.profile){
    try{await api('/api/sync/snapshot?deviceId='+encodeURIComponent(profile.deviceId),undefined,credentials);}
    catch (error) {
      if (error.status !== 404 || !account) {
        if (error.status === 404) saveCredential({ profile, revoked: true });
        throw error;
      }
      // Fresh interactive proof, never cached authority. A revoked device ID
      // stays revoked. Retain its binding, encrypted originals and outbox.
      const old = bindingFile + '.' + profile.deviceId + '.retained';
      if (!existsSync(old)) writeFileSync(old, JSON.stringify(profile), { flag:'wx', mode:0o600, flush:true });
      profile = { accountId, workspaceId, deviceId:randomUUID() };
      await api('/api/sync/device', { deviceId: profile.deviceId, label: 'Eremite Windows' }, credentials);
      const file = bindingFile + '.' + randomUUID();
      writeFileSync(file, JSON.stringify(profile), { flag:'wx', mode:0o600, flush:true });
      renameSync(file, bindingFile);
    }
  }
} else if(freshProbe) {
  profile = { accountId, workspaceId, deviceId: randomUUID() };
} else {
  if(probe)throw Error('native_review_probe_binding_required');
  profile = { accountId, workspaceId, deviceId: randomUUID() };
  await api('/api/sync/device', { deviceId: profile.deviceId, label: account ? 'Eremite Windows' : 'Synthetic Windows review' }, credentials);
  writeFileSync(bindingFile, JSON.stringify(profile), { flag: 'wx', mode: 0o600 });
}
if (authenticated.profile && authenticated.profile.deviceId !== profile.deviceId) throw Error('native_device_mismatch');
const partition = account ? createHash('sha256').update(JSON.stringify([configuration.publicOrigin, accountSlot, profile.deviceId])).digest('hex').slice(0,24) : accountSlot;
if(process.platform==='win32' && !authenticated.profile && !probe) {
  if(!Number.isSafeInteger(credentials.expiresAt)||credentials.expiresAt<=Date.now())throw Error('native_review_credential_expiry_invalid');
  const sealed=sealWindowsDeviceCredential(credentials,{...profile,serverOrigin:configuration.publicOrigin});
  saveCredential({profile,sealed});
}
if(process.argv.includes('--check-binding')){
  console.log(JSON.stringify({event:'synthetic_native_binding_ready',dpapi:process.platform==='win32',reusedSession:Boolean(authenticated.profile)}));
  process.exit(0);
}
function deviceProtectionKey() {
  if (process.platform !== 'win32') return undefined;
  const filename = path.join(path.dirname(bindingFile), 'replica-' + partition + '.dpapi');
  const scope = { ...profile, serverOrigin: configuration.publicOrigin };
  if (!existsSync(filename)) {
    if (probe) throw Error('native_review_probe_replica_key_required');
    const key = randomBytes(32);
    const temporary = filename + '.' + randomUUID();
    try {
      const sealed = sealWindowsDeviceCredential({ replicaKey: key.toString('base64') }, scope);
      writeFileSync(temporary, sealed, { flag:'wx', mode:0o600, flush:true });
      try { linkSync(temporary, filename); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    } finally {
      key.fill(0);
      if (existsSync(temporary)) rmSync(temporary, { force:true });
    }
  }
  const file = lstatSync(filename);
  if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1 || file.size > 16384 || realpathSync(filename) !== filename)
    throw Error('native_review_replica_key_invalid');
  const { replicaKey } = openWindowsDeviceCredential(readFileSync(filename, 'utf8'), scope);
  if (typeof replicaKey !== 'string' || !/^[A-Za-z0-9+/]{43}=$/u.test(replicaKey)) throw Error('native_review_replica_key_invalid');
  return Buffer.from(replicaKey,'base64');
}
// Windows may expose the OS temp directory through its 8.3 user-name alias.
// Use the known long spelling only when both system locations identify the
// same directory. createScratch still validates every component and length.
if (product && process.platform === 'win32' && !process.env.EREMITE_TOOL_WORKSPACE_DIR &&
    /~[0-9]+(?:[\\/]|$)/u.test(tmpdir()) && path.isAbsolute(process.env.LOCALAPPDATA ?? '')) {
  const systemTemp = path.join(process.env.LOCALAPPDATA, 'Temp');
  const known = await realpath(systemTemp).catch(() => null);
  const original = await realpath(tmpdir()).catch(() => null);
  if (known && original && path.relative(systemTemp, known) === '' && path.relative(original, known) === '') {
    process.env.EREMITE_TOOL_WORKSPACE_DIR = systemTemp;
  }
}
let nativeToolKey;
if(product&&!freshProbe&&!account){
  const credential=path.join(configuration.credentialsDirectory,'native-tools.json');
  const stat=lstatSync(credential);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>4096||realpathSync(credential)!==credential)throw Error('native_review_executor_invalid');
  const config=JSON.parse(readFileSync(credential,'utf8'));
  if(config.reviewId!==configuration.reviewId||config.userId!==accountId||config.workspaceId!==workspaceId||
    (config.publicOrigin??'https://localhost:39445')!==configuration.publicOrigin)throw Error('native_review_executor_invalid');
  nativeToolKey=config.key;
}
async function accountPreferences() {
  if (!account || probe) return undefined;
  try {
    const [{result:p}, {result:s}] = await Promise.all([
      api('/api/account/preferences',undefined,credentials), api('/api/account/onboarding',undefined,credentials),
    ]);
    return { title:s.workspaceName, display:p.displayName, preferred: s.completed || p.revision ? p.organizingPreference : 'later' };
  } catch (error) {
    if (!networkUnavailable(error)) throw error;
    return undefined;
  }
}
const preferences = await accountPreferences();
const protectionKey = freshProbe ? randomBytes(32) : deviceProtectionKey();
const suffix = protectionKey ? 'review-protected-' : 'review-';
const replicaDirectory=path.join(account ? installedReplicaRoot : syntheticReplicaRoot,'replica-'+suffix+partition);
const filesDirectory=path.join(account ? installedOfflineRoot : syntheticOfflineRoot,'files-'+suffix+partition);
let host, finish;
const finishRequested=new Promise(resolve=>{finish=resolve;});
try {
  host = await startNativeHost({
    directory:replicaDirectory, filesDirectory, profile, installedAccount:Boolean(account), startupProbe:probe, preferences, protectionKey, nativeToolKey, syncIntervalMs:probe?0:15000,
    serverOrigin: configuration.publicOrigin, credentials: () => credentials, fetchImpl: requestService,
    reviewArtifact: configuration.artifactRoot, onShutdown:product?finish:undefined,
  });
} finally { protectionKey?.fill(0); }
if(probe){
  try{
    const workspace=new URL(host.launchUrl);
    const deadline=AbortSignal.timeout(10000);
    const page=await networkFetch(workspace,{redirect:'error',signal:deadline});
    const state=await networkFetch(new URL('/api/native/state',workspace),{
      redirect:'error',signal:deadline,headers:{Authorization:'Bearer '+new URLSearchParams(workspace.hash.slice(1)).get('device')},
    });
    if(!page.ok||!(await page.text()).includes('data-eremite-host="native"')||!state.ok||
      (await state.json()).profile?.deviceId!==profile.deviceId)throw Error('native_review_probe_failed');
    console.log(JSON.stringify({event:'unified_native_probe_ready'}));
  }finally{
    await host.close();
  }
}else{
  console.log(JSON.stringify({ event: 'unified_native_ready', launchUrl: host.launchUrl, synthetic: !account || Boolean(account.ca) }));
  process.once('SIGINT',finish); process.once('SIGTERM',finish);
  await finishRequested;
  await host.close();
}
