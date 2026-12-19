import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getHeapStatistics } from 'node:v8';

// Leave native scrypt and request/framework allocations separate, bounded room.
// These are process-creation arguments; the runtime guard checks the actual V8 limit.
export const cloudNodeArguments = Object.freeze(['--max-old-space-size=128', '--max-semi-space-size=8']);
const cloudHeapLimit = 152 * 1024 * 1024;

const manifestName = 'build-info.json';
const lineage = 'eremite-cloud-v1';
export const cloudFrameworkVersion = '16.5.0';
export const cloudNodeVersion = '24.23.0';
export const networkClientVersion = '7.30.4';
const sha256 = value => createHash('sha256').update(value).digest('hex');
const failure = code => Object.assign(new Error(code), { code });

export function artifactFiles(root) {
  const result = Object.create(null);
  function visit(directory, prefix = '') {
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw failure('cloud_artifact_invalid');
    for (const name of readdirSync(directory).sort()) {
      const relative = prefix ? `${prefix}/${name}` : name;
      if (relative === manifestName) continue;
      const filename = path.join(directory, name);
      const entry = lstatSync(filename);
      if (entry.isSymbolicLink()) throw failure('cloud_artifact_invalid');
      if (entry.isDirectory()) visit(filename, relative);
      else if (entry.isFile() && entry.nlink === 1) result[relative] = sha256(readFileSync(filename));
      else throw failure('cloud_artifact_invalid');
    }
  }
  visit(root);
  return result;
}

export function verifyCloudArtifact(root, { trustedReviewPredecessor } = {}) {
  try {
    const canonical = realpathSync(root);
    if (canonical !== path.resolve(root) || lstatSync(path.join(root, manifestName)).isSymbolicLink()) throw failure('cloud_artifact_invalid');
    const manifest = JSON.parse(readFileSync(path.join(root, manifestName), 'utf8'));
    if (manifest.formatVersion !== 1 || manifest.target !== 'cloud' || !['P1-A','P1-B-P2-CORE','P3-FILES','P3-P4'].includes(manifest.phase)
      || manifest.schemaLineage !== lineage || manifest.platform !== process.platform || manifest.arch !== process.arch
      || !manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)
      || !/^[a-f0-9]{64}$/u.test(manifest.sourceSha256) || !/^[a-f0-9]{64}$/u.test(manifest.cloudLockSha256)) throw failure('cloud_artifact_invalid');
    // The Windows desktop can inspect this exact signed predecessor while
    // opening offline during a paired upgrade. Cloud startup supplies no pin.
    const pinnedReviewPredecessor = process.platform === 'win32' && manifest.phase === 'P3-P4'
      && manifest.node === '24.22.1' && manifest.openssl === '3.5.9' && manifest.sqlite === '3.53.4'
      && ['16.4.2', cloudFrameworkVersion].includes(manifest.next)
      && /^[a-f0-9]{64}$/u.test(trustedReviewPredecessor?.artifact ?? '')
      && trustedReviewPredecessor.artifact === manifest.artifactSha256
      && trustedReviewPredecessor.release === manifest.sourceSha256;
    if (!pinnedReviewPredecessor && (manifest.node !== cloudNodeVersion || manifest.node !== process.versions.node
      || (manifest.phase !== 'P1-A' && (manifest.openssl !== process.versions.openssl || manifest.sqlite !== process.versions.sqlite
        || manifest.next !== cloudFrameworkVersion)))) throw failure('cloud_artifact_invalid');
    const actual = artifactFiles(root);
    if(manifest.deploymentFormatVersion!==undefined&&manifest.deploymentFormatVersion!==1)throw failure('cloud_artifact_invalid');
    if(manifest.deploymentFormatVersion===1&&['Caddyfile','eremite-cloud.service','eremite-caddy.service','app.env.example','proxy.env.example','prepare-credentials.mjs'].some(name=>!Object.hasOwn(actual,'cloud/deploy/'+name)))throw failure('cloud_artifact_invalid');
    const coreResources=['cloud/identity/identity.mjs','cloud/http/security.mjs','cloud/migrations/0002_identity.sql','cloud/migrations/0003_workspace.sql'];
    const coreArtifact=coreResources.some(name=>Object.hasOwn(actual,name));
    const fileResources=['cloud/modules/files.mjs','cloud/runtime/file-storage.mjs','cloud/runtime/coordination.mjs','cloud/migrations/0004_files.sql','cloud/migrations/0005_coordination.sql'];
    const fileArtifact=fileResources.some(name=>Object.hasOwn(actual,name));
    const pwaArtifact=Object.hasOwn(actual,'cloud/web/service-worker.js');
    const expectedPhase=pwaArtifact?'P3-P4':fileArtifact?'P3-FILES':coreArtifact?'P1-B-P2-CORE':'P1-A';
    if(manifest.phase!==expectedPhase || coreArtifact&&coreResources.some(name=>!Object.hasOwn(actual,name)) || fileArtifact&&fileResources.some(name=>!Object.hasOwn(actual,name))) throw failure('cloud_artifact_invalid');
    if (JSON.stringify(Object.entries(actual).sort()) !== JSON.stringify(Object.entries(manifest.files).sort())
      || sha256(JSON.stringify(Object.entries(actual).sort())) !== manifest.artifactSha256) throw failure('cloud_artifact_invalid');
    if (manifest.phase !== 'P1-A') {
      const nextManifest = 'cloud/node_modules/next/package.json';
      if (!Object.hasOwn(actual, nextManifest) || JSON.parse(readFileSync(path.join(root, nextManifest), 'utf8')).version !== manifest.next) {
        throw failure('cloud_artifact_invalid');
      }
      if (!pinnedReviewPredecessor) {
        const networkManifest = 'cloud/node_modules/undici/package.json';
        if (!Object.hasOwn(actual, networkManifest) || JSON.parse(readFileSync(path.join(root, networkManifest), 'utf8')).version !== networkClientVersion) {
          throw failure('cloud_artifact_invalid');
        }
      }
    }
    for (const required of ['server.js', 'cloud/server.js', 'scripts/cloud-start.mjs', 'cloud/runtime/data.mjs', 'cloud/migrations/0001_foundation.sql', 'src/platform/runtime/target.mjs']) {
      if (!Object.hasOwn(actual, required)) throw failure('cloud_artifact_invalid');
    }
    return manifest;
  } catch { throw failure('cloud_artifact_invalid'); }
}

export function cloudEnvironment(environment = process.env, temporaryHome) {
  if (environment.EREMITE_RUNTIME_TARGET !== undefined && environment.EREMITE_RUNTIME_TARGET !== 'cloud') throw failure('runtime_target_mismatch');
  if (process.versions.node !== cloudNodeVersion) throw failure('cloud_node_version_required');
  const result = {};
  for (const key of ['SystemRoot', 'WINDIR', 'ComSpec', 'EREMITE_DATA_DIR', 'EREMITE_DATASET_ID', 'EREMITE_PROTECTED_LOCAL_ROOTS', 'PUBLIC_ORIGIN', 'EREMITE_CLOUD_KEYS_FILE', 'EREMITE_CLOUD_PROXY_TOKEN_FILE', 'EREMITE_CLOUD_AI_CREDENTIALS_FILE', 'EREMITE_CLOUD_MAIL_CONFIGURATION_FILE', 'EREMITE_CLOUD_ACCOUNT_REGISTRATION', 'EREMITE_NATIVE_REVIEW_EXECUTOR_FILE', 'EREMITE_CLOUD_NATIVE_TOOLS_FILE', 'EREMITE_SYNTHETIC_REGISTRATION_REVIEW', 'EREMITE_PUBLIC_WINDOWS_RELEASE']) {
    if (environment[key] !== undefined) result[key] = environment[key];
  }
  const port = environment.PORT ?? '3000';
  if (!/^\d+$/u.test(port) || Number(port) < 1 || Number(port) > 65535) throw failure('cloud_port_invalid');
  Object.assign(result, { NODE_ENV: 'production', EREMITE_RUNTIME_TARGET: 'cloud', NEXT_TELEMETRY_DISABLED: '1', HOSTNAME: '127.0.0.1', PORT: port });
  if (temporaryHome) {
    Object.assign(result, { HOME: temporaryHome, USERPROFILE: temporaryHome, APPDATA: temporaryHome, LOCALAPPDATA: temporaryHome, TEMP: temporaryHome, TMP: temporaryHome, XDG_CACHE_HOME: temporaryHome });
  }
  return result;
}

export async function guardCloudArtifact(rootUrl) {
  if (getHeapStatistics().heap_size_limit !== cloudHeapLimit) throw failure('cloud_heap_budget_required');
  const root = fileURLToPath(rootUrl);
  const environment = cloudEnvironment();
  const artifactIdentity=verifyCloudArtifact(root);
  // No caller-injected Node/Next hooks or Provider environment survives into Next.
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, environment);
  process.chdir(root);
  const { openCloudRuntime } = await import('../cloud/runtime/data.mjs');
  const applicationIdentity=Object.fromEntries(['artifactSha256','sourceSha256','cloudLockSha256','node','openssl','sqlite'].map(key=>[key,artifactIdentity[key]]));
  const runtime = openCloudRuntime({applicationIdentity});
  try {
    const {validateHttpConfiguration}=await import('../cloud/http/security.mjs');
    const {loadCloudKeyring}=await import('../cloud/runtime/secrets.mjs');
    const keyring=loadCloudKeyring(process.env.EREMITE_CLOUD_KEYS_FILE,{dataRoot:process.env.EREMITE_DATA_DIR,artifactRoot:root});
    const http=validateHttpConfiguration(process.env);
    const tokenRelative=path.relative(path.resolve(process.env.EREMITE_DATA_DIR),path.resolve(process.env.EREMITE_CLOUD_PROXY_TOKEN_FILE));
    const artifactRelative=path.relative(root,path.resolve(process.env.EREMITE_CLOUD_PROXY_TOKEN_FILE));
    if([tokenRelative,artifactRelative].some(relative=>relative===''||(!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative)))) throw failure('cloud_proxy_token_path_invalid');
    // Environment isolation removes inherited Windows TEMP/TMP. SQLite may
    // spill statement journals during legitimate cascading deletion. Give the
    // validated Host a private, derived directory before business SQL runs.
    const privateTemporary=runtime.prepareTemporaryDirectory();
    Object.assign(process.env,{TEMP:privateTemporary,TMP:privateTemporary,TMPDIR:privateTemporary,SQLITE_TMPDIR:privateTemporary});
    let filesRecovery;
    if (verifyCloudArtifact(root).phase.startsWith('P3')) {
      const {createCloudFileMaintenance}=await import('../cloud/modules/files.mjs');
      filesRecovery=createCloudFileMaintenance(runtime).reconcile();
      if ([filesRecovery.blocked,filesRecovery.integrityErrors,filesRecovery.unknownEntries].some(count=>!Number.isSafeInteger(count)||count!==0)) throw failure('cloud_file_recovery_blocked');
    }
    const {loadWorkspaceAiProviders}=await import('../cloud/ai/credentials.mjs');
    const aiProviderFor=loadWorkspaceAiProviders(process.env.EREMITE_CLOUD_AI_CREDENTIALS_FILE,{dataRoot:process.env.EREMITE_DATA_DIR,artifactRoot:root});
    const {loadNativeReviewExecutor}=await import('../cloud/runtime/native-executor-config.mjs');
    const nativeToolExecutor=loadNativeReviewExecutor(process.env.EREMITE_NATIVE_REVIEW_EXECUTOR_FILE,{dataRoot:process.env.EREMITE_DATA_DIR,publicOrigin:process.env.PUBLIC_ORIGIN});
    const {loadManagedNativeTools}=await import('../cloud/runtime/managed-native-tools.mjs');
    const managedNativeTools=loadManagedNativeTools(process.env.EREMITE_CLOUD_NATIVE_TOOLS_FILE,{dataRoot:process.env.EREMITE_DATA_DIR,artifactRoot:root});
    const { loadReviewRegistration } = await import('../cloud/runtime/review-registration-config.mjs');
    const admissionPolicy = loadReviewRegistration(process.env.EREMITE_SYNTHETIC_REGISTRATION_REVIEW, {
      dataRoot: process.env.EREMITE_DATA_DIR, datasetId: process.env.EREMITE_DATASET_ID,
      publicOrigin: http.publicOrigin, connected: process.connected,
    });
    const { createProductionRegistrationPolicy, loadMailProviderConfiguration } = await import('../cloud/runtime/mail-provider-config.mjs');
    const syntheticReview = Boolean(admissionPolicy || nativeToolExecutor);
    const mailPolicy = loadMailProviderConfiguration(process.env.EREMITE_CLOUD_MAIL_CONFIGURATION_FILE, {
      dataRoot: process.env.EREMITE_DATA_DIR, artifactRoot: root, publicOrigin: http.publicOrigin,
      syntheticReview,
    });
    const registrationPolicy = createProductionRegistrationPolicy(process.env.EREMITE_CLOUD_ACCOUNT_REGISTRATION, mailPolicy, { syntheticReview });
    const { readPublicRelease } = await import('../cloud/web/product.mjs');
    const publicRelease = readPublicRelease(process.env.EREMITE_PUBLIC_WINDOWS_RELEASE);
    globalThis[Symbol.for('eremite.cloud.host.v1')]=Object.freeze({target:'cloud',runtime,keyring,http,artifactRoot:root,aiProviderFor,nativeToolExecutor,managedNativeTools,admissionPolicy,registrationPolicy,mailPolicy,publicRelease});
    if (admissionPolicy) {
      const { createSyntheticMailTransport, drainMail } = await import('../cloud/admission/mail.mjs');
      process.on('message', async message => {
        if (message?.kind !== 'drain-synthetic-review-mailbox' || !process.connected) return;
        try {
          runtime.assertWritesAllowed();
          const transport = createSyntheticMailTransport();
          await drainMail(runtime.database, keyring, transport, { origin: http.publicOrigin });
          const items = transport.messages.map(({ to, subject, template, payload }) => ({ to, subject, template, ...payload }));
          if (process.connected) process.send({ event: 'synthetic_review_mailbox', items }, () => {});
        } catch {
          if (process.connected) process.send({ event: 'synthetic_review_mailbox', error: 'mailbox_unavailable' }, () => {});
        }
      });
    }
  } catch(error) { runtime.close(); throw error; }
  console.log(JSON.stringify({ event: "cloud_runtime_ready", sqliteVersion: runtime.sqliteVersion }));
  let closed = false;
  const close = () => { if (!closed) { closed = true; runtime.close(); } };
  process.once('exit', close);
}

export async function startCloudArtifact(root) {
  const environment = cloudEnvironment();
  verifyCloudArtifact(root);
  const child = spawn(process.execPath, [...cloudNodeArguments, path.join(root, 'server.js')], { cwd: root, env: environment, stdio: 'inherit', windowsHide: true });
  const forward = signal => child.kill(signal);
  const onInterrupt = () => forward('SIGINT');
  const onTerminate = () => forward('SIGTERM');
  process.once('SIGINT', onInterrupt);
  process.once('SIGTERM', onTerminate);
  try {
    return await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', code => resolve(code ?? 1));
    });
  } finally {
    process.removeListener('SIGINT', onInterrupt);
    process.removeListener('SIGTERM', onTerminate);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.next-cloud');
  if (!existsSync(root)) { console.error('cloud_artifact_missing'); process.exitCode = 1; }
  else {
    try { process.exitCode = await startCloudArtifact(root); }
    catch (error) { console.error(error.code ?? 'cloud_start_rejected'); process.exitCode = 1; }
  }
}
