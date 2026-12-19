import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import { request as httpRequest, createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { buildCloud, checkCloudImports, cloudInputs, validateCloudDependencyLock } from '../scripts/cloud-build.mjs';
import { artifactFiles, cloudEnvironment, cloudNodeArguments, networkClientVersion, verifyCloudArtifact } from '../scripts/cloud-start.mjs';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temporary = mkdtempSync(path.join(tmpdir(), 'eremite-cloud-build-test-'));
const fixture = path.join(temporary, 'source');
const logs = path.join(temporary, 'logs');
mkdirSync(fixture); mkdirSync(logs);
let server;
let optimizerProbe;
let evidenceCount = 0;
const digest = filename => createHash('sha256').update(readFileSync(filename)).digest('hex');
const preserved = {};
const saveEnvironment = { ...process.env };
const restoreEnvironment = () => { for (const key of Object.keys(process.env)) delete process.env[key]; Object.assign(process.env, saveEnvironment); };
const proxyFile=path.join(temporary,'proxy-token'); const keyFile=path.join(temporary,'keys.json');
writeFileSync(proxyFile,'b'.repeat(64),{mode:0o600});writeFileSync(keyFile,JSON.stringify({activeKeyId:'v1',keys:{v1:'a'.repeat(64)}}),{mode:0o600});
const environment = (root, dataset, port) => cloudEnvironment({ ...saveEnvironment, PUBLIC_ORIGIN:'https://cloud.example.test', EREMITE_CLOUD_PROXY_TOKEN_FILE:proxyFile, EREMITE_CLOUD_KEYS_FILE:keyFile, EREMITE_RUNTIME_TARGET: 'cloud', EREMITE_DATA_DIR: root, EREMITE_DATASET_ID: dataset, EREMITE_PROTECTED_LOCAL_ROOTS: JSON.stringify([path.join(fixture, 'data')]), PORT: String(port) });
const trustedHeaders = Object.freeze({ Host:'cloud.example.test', 'X-Forwarded-Host':'cloud.example.test', 'X-Forwarded-Proto':'https', 'X-Forwarded-Port':'443', 'X-Forwarded-For':'192.0.2.1', 'X-Eremite-Proxy-Token':'b'.repeat(64) });
async function freePort() {
  const socket = net.createServer();
  await new Promise((resolve, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', resolve); });
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return port;
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function command(args, env, name, cwd = temporary, { fixedHeap = true } = {}) {
  const result = spawnSync(process.execPath, fixedHeap ? [...cloudNodeArguments, ...args] : args, { cwd, env, encoding: 'utf8', timeout: 30_000, windowsHide: true });
  writeFileSync(path.join(logs, `${name}.log`), JSON.stringify({ status: result.status, error: result.error?.code }) + '\n' + result.stdout + result.stderr);
  return result;
}
function trustedRequest(port, pathname, { method = 'GET' } = {}) {
  // Node fetch ignores a caller-supplied Host header. The real reverse-proxy
  // boundary requires its actual wire Host to match the fixed public origin.
  return new Promise((resolve, reject) => {
    const call = httpRequest({ hostname: '127.0.0.1', port, path: pathname, method, headers: trustedHeaders }, response => {
      const chunks = []; let bytes = 0;
      response.on('data', chunk => { bytes += chunk.length; if (bytes > 2 * 1024 * 1024) call.destroy(new Error('static response exceeded test bound')); else chunks.push(chunk); });
      response.once('error', reject);
      response.once('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        resolve({ status: response.statusCode, headers: new Headers(response.headers), text: async () => body });
      });
    });
    call.once('error', reject);
    call.setTimeout(5000, () => call.destroy(new Error('trusted request timed out')));
    call.end();
  });
}
try {
  assert.deepEqual(cloudNodeArguments, ['--max-old-space-size=128', '--max-semi-space-size=8']);
  assert.equal(Object.isFrozen(cloudNodeArguments), true, 'Cloud launch heap arguments are immutable');
  assert.throws(() => cloudNodeArguments.push('--max-old-space-size=4096'), TypeError);
  evidenceCount++;
  for (const relative of [...cloudInputs, 'package-lock.json']) {
    mkdirSync(path.dirname(path.join(fixture, relative)), { recursive: true });
    copyFileSync(path.join(source, relative), path.join(fixture, relative));
  }
  mkdirSync(path.join(fixture, 'data')); mkdirSync(path.join(fixture, '.git')); mkdirSync(path.join(fixture, '.qa'));
  const localDb = new DatabaseSync(path.join(fixture, 'data/app.sqlite'));
  localDb.exec("CREATE TABLE local_sentinel(value TEXT NOT NULL); INSERT INTO local_sentinel VALUES ('synthetic-local-body-c45732');"); localDb.close();
  for (const [relative, value] of [['data/original.bin', 'synthetic-original-c45732'], ['.env.production', 'EREMITE_AI_API_KEY=synthetic-env-c45732'], ['.git/history', 'synthetic-history-c45732'], ['.qa/private.log', 'synthetic-qa-c45732']]) writeFileSync(path.join(fixture, relative), value);
  for (const relative of ['data/app.sqlite', 'data/original.bin', '.env.production', '.git/history', '.qa/private.log']) preserved[relative] = digest(path.join(fixture, relative));
  const hook = path.join(temporary, 'observe.mjs');
  writeFileSync(hook, `import Module from 'node:module'; import net from 'node:net'; import { appendFileSync } from 'node:fs'; import { getHeapStatistics } from 'node:v8';\nconst heapAudit=process.env.CLOUD_TEST_HEAP_AUDIT;if(heapAudit)appendFileSync(heapAudit,String(getHeapStatistics().heap_size_limit)+'\\n');\nconst audit=process.env.CLOUD_TEST_AUDIT; const record=value=>{if(audit)appendFileSync(audit,value+'\\n');};\nconst load=Module._load;Module._load=function(id,...args){if(id==='next'||id.startsWith('next/'))record('next');return load.call(this,id,...args);};\nconst listen=net.Server.prototype.listen;net.Server.prototype.listen=function(...args){record('listen');return listen.apply(this,args);};\nconst connect=net.Socket.prototype.connect;net.Socket.prototype.connect=function(...args){record('outbound-connect');return connect.apply(this,args);};\nconst originalFetch=globalThis.fetch;globalThis.fetch=(...args)=>{record('outbound-fetch');return originalFetch(...args);};\nprocess.on('message',value=>{if(value==='test-stop')process.exit(0);});\n`);
  process.env.EREMITE_RUNTIME_TARGET = 'cloud';
  process.env.EREMITE_DATA_DIR = path.join(fixture, 'data');
  process.env.EREMITE_AI_API_KEY = 'synthetic-inherited-secret-c45732';
  process.env.EREMITE_NEXT_DIST_DIR = path.join(fixture, 'data', 'should-not-exist');
  process.env.NODE_OPTIONS = '--require=missing-injected-preload-c45732';
  await buildCloud(fixture);
  restoreEnvironment();
  const output = path.join(fixture, '.next-cloud');
  const manifest = verifyCloudArtifact(output);
  assert.equal(manifest.target, 'cloud');
  assert.equal(manifest.phase, 'P3-P4');
  assert.equal(manifest.deploymentFormatVersion,1);for(const name of ['Caddyfile','eremite-cloud.service','eremite-caddy.service','app.env.example','proxy.env.example','prepare-credentials.mjs'])assert.ok(manifest.files['cloud/deploy/'+name],'fixed deployment input present in actual standalone '+name);
  for(const input of cloudInputs.filter(name=>name.startsWith('cloud/deploy/')))assert.ok(manifest.files[input],'every fixed deployment template included '+input);
  assert.equal(manifest.node, process.versions.node);
  assert.equal(manifest.openssl, process.versions.openssl);
  assert.equal(manifest.sqlite, process.versions.sqlite);
  assert.equal(manifest.next, '16.5.0');
  const networkClient = 'cloud/node_modules/undici/package.json';
  assert.equal(JSON.parse(readFileSync(path.join(output, networkClient), 'utf8')).version, networkClientVersion);
  assert.equal(manifest.files[networkClient], digest(path.join(output, networkClient)));
  const serverReferences = JSON.parse(readFileSync(path.join(output, 'cloud/.next/server/server-reference-manifest.json'), 'utf8'));
  assert.deepEqual(Object.keys(serverReferences.node), []);
  assert.deepEqual(Object.keys(serverReferences.edge), []);
  const runtimeConfiguration = JSON.parse(readFileSync(path.join(output, 'cloud/.next/required-server-files.json'), 'utf8')).config;
  assert.equal(runtimeConfiguration.cacheComponents, false);
  assert.equal(runtimeConfiguration.images.unoptimized, true);
  assert.equal(runtimeConfiguration.compress, false, 'file Range responses retain exact byte identity');
  assert.equal(runtimeConfiguration.experimental.isrFlushToDisk, false);
  evidenceCount += 4;
  for (const [relative, expected] of Object.entries(preserved)) assert.equal(digest(path.join(fixture, relative)), expected, `Local/forbidden input changed: ${relative}`);
  assert.equal(existsSync(path.join(fixture, 'data/should-not-exist')), false);
  for (const relative of Object.keys(artifactFiles(output))) {
    assert.doesNotMatch(relative, /(?:file-converter|pdf-tools|windows-credential|(?:^|\/)\.git|(?:^|\/)\.qa)(?:\/|\.|$)/u);
    if (!['cloud/deploy/app.env.example','cloud/deploy/proxy.env.example'].includes(relative)) assert.doesNotMatch(relative,/\.env(?:\/|\.|$)/u);
    assert.doesNotMatch(readFileSync(path.join(output, relative)).toString('utf8'), /synthetic-(?:local-body|original|env|history|qa|inherited-secret)-c45732/u);
  }
  evidenceCount += 2;
  const requireForTest = createRequire(path.join(source, 'package.json'));
  const { parse } = requireForTest('next/dist/compiled/acorn');
  const healthSource = path.join(fixture, 'cloud/app/healthz/route.js');
  const originalHealth = readFileSync(healthSource, 'utf8');
  const configured = (await import(pathToFileURL(path.join(fixture, 'cloud/next.config.mjs')).href)).default;
  assert.equal(configured.cacheComponents, false);
  assert.equal(configured.images.unoptimized, true);
  assert.equal(configured.experimental.isrFlushToDisk, false);
  for (const relative of cloudInputs.filter(name => /\.(?:mjs|js)$/u.test(name))) {
    const syntax = parse(readFileSync(path.join(fixture, relative), 'utf8'), { ecmaVersion: 'latest', sourceType: 'module' });
    const visit = node => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'ExpressionStatement' && typeof node.directive === 'string') assert.doesNotMatch(node.directive, /^use (?:server|cache)(?:$|\s)/u, 'forbidden executable/cache directive: '+relative);
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach(visit);
        else if (value && typeof value === 'object') visit(value);
      }
    };
    visit(syntax);
  }
  evidenceCount += 3;

  for (const forbidden of ["import '../../../src/platform/db/database.ts';", "import 'node:child_process';", "import 'node:sqlite';", "const moduleName='node:fs'; await import(moduleName);", "import '../../../../src/modules/ai/service.server.ts';", "const execute = require; execute('node:child_process');"]) {
    writeFileSync(healthSource, forbidden + '\n' + originalHealth);
    if (forbidden.startsWith('const execute')) {
      // Aliased require is forbidden even before a call is made.
      assert.throws(() => checkCloudImports(fixture, parse), error => error.code === 'cloud_import_boundary');
    } else assert.throws(() => checkCloudImports(fixture, parse), error => error.code === 'cloud_import_boundary');
    evidenceCount++;
  }
  writeFileSync(healthSource, originalHealth);
  for (const forbidden of [
    "import { createOwnerMaintenance } from '../../identity/identity.mjs';",
    "import { createOwnerMaintenance as ownerReset } from '../../identity/identity.mjs';",
    "import * as identityAuthority from '../../identity/identity.mjs';",
    "export { createOwnerMaintenance } from '../../identity/identity.mjs';",
    "const identityAuthority = await import('../../identity/identity.mjs');",
  ]) {
    writeFileSync(healthSource, forbidden + '\n' + originalHealth);
    assert.throws(() => checkCloudImports(fixture, parse), error => error.code === 'cloud_operational_authority_boundary');
    evidenceCount++;
  }
  writeFileSync(healthSource, originalHealth);
  // File maintenance and SQLite factories are operational authority, never
  // callable through the ordinary HTTP/metadata import graph.
  for (const forbidden of [
    "import { openCloudOperationalConnection } from '../../runtime/data.mjs';",
    "import { createCloudFileMaintenance } from '../../modules/files.mjs';",
    "import { createCloudFileSnapshotReader as snapshotReader } from '../../modules/files.mjs';",
    "import * as fileAuthority from '../../modules/files.mjs';",
    "const fileAuthority = await import('../../modules/files.mjs');",
    "export { createCloudFileMaintenance } from '../../modules/files.mjs';",
    "import '../../ops/backup.mjs';",
    "import '../../ops/maintenance.mjs';",
    "const independentMaintenance = await import('../../ops/maintenance.mjs');",
    "import '../../../scripts/cloud-maintenance.mjs';",
    "import '../../../scripts/cloud-backup.mjs';",
  ]) {
    writeFileSync(healthSource, forbidden + '\n' + originalHealth);
    assert.throws(() => checkCloudImports(fixture, parse), error => error.code === 'cloud_operational_authority_boundary');
    evidenceCount++;
  }
  writeFileSync(healthSource, originalHealth);
  const clientSource=path.join(fixture,'cloud/web/client.js'),clientBytes=readFileSync(clientSource);
  writeFileSync(clientSource,"import 'node:fs';\n"+clientBytes.toString('utf8'));
  assert.throws(()=>checkCloudImports(fixture,parse),error=>error.code==='cloud_browser_import_boundary');
  writeFileSync(clientSource,clientBytes);evidenceCount++;
  const vendorSource=path.join(fixture,'cloud/web/vendor/pdf.mjs'),vendorBytes=readFileSync(vendorSource);
  writeFileSync(vendorSource,Buffer.concat([vendorBytes,Buffer.from('\n// synthetic asset modification\n')]));
  assert.throws(()=>checkCloudImports(fixture,parse),error=>error.code==='cloud_vendor_asset_changed');
  writeFileSync(vendorSource,vendorBytes);evidenceCount++;
  const cloudLockPath = path.join(fixture, 'cloud/package-lock.json');
  const originalLock = readFileSync(cloudLockPath, 'utf8');
  const changedLock = JSON.parse(originalLock);
  changedLock.packages['node_modules/file-converter-core'] = JSON.parse(readFileSync(path.join(fixture, 'package-lock.json'), 'utf8')).packages['node_modules/file-converter-core'];
  writeFileSync(cloudLockPath, JSON.stringify(changedLock));
  assert.throws(() => validateCloudDependencyLock(fixture), error => error.code === 'cloud_dependency_boundary');
  writeFileSync(cloudLockPath, originalLock); evidenceCount++;
  const prototypeName = path.join(output, '__proto__');
  writeFileSync(prototypeName, 'synthetic unexpected artifact file');
  assert.throws(() => verifyCloudArtifact(output), error => error.code === 'cloud_artifact_invalid');
  rmSync(prototypeName); evidenceCount++;
  const wrapper = path.join(output, 'server.js');
  const wrapperBytes = readFileSync(wrapper);
  writeFileSync(wrapper, Buffer.concat([wrapperBytes, Buffer.from('\n// tampered\n')]));
  assert.throws(() => verifyCloudArtifact(output), error => error.code === 'cloud_artifact_invalid');
  writeFileSync(wrapper, wrapperBytes);
  const info = path.join(output, 'build-info.json');
  const infoBytes = readFileSync(info);
  writeFileSync(info, JSON.stringify({ ...manifest, target: 'local' }));
  assert.throws(() => verifyCloudArtifact(output), error => error.code === 'cloud_artifact_invalid');
  writeFileSync(info, infoBytes); evidenceCount += 2;
  for (const changes of [
    { phase: 'P1-A' }, { phase: 'unknown' }, { node: '24.15.0' },
    { openssl: '0.0.0' }, { sqlite: '0.0.0' }, { next: '16.4.2' }, { next: '16.3.8' },
  ]) {
    writeFileSync(info, JSON.stringify({ ...manifest, ...changes }));
    assert.throws(() => verifyCloudArtifact(output), error => error.code === 'cloud_artifact_invalid', 'artifact metadata tamper: '+Object.keys(changes)[0]);
    evidenceCount++;
  }
  writeFileSync(info, JSON.stringify({ ...manifest, next: '16.4.2' }));
  assert.throws(
    () => verifyCloudArtifact(output, { trustedReviewPredecessor: { artifact: manifest.artifactSha256, release: manifest.sourceSha256 } }),
    error => error.code === 'cloud_artifact_invalid',
    'an exact review pin still requires the installed Next version to match the release manifest',
  );
  evidenceCount++;
  writeFileSync(info, infoBytes);

  process.env.EREMITE_RUNTIME_TARGET = 'local';
  await assert.rejects(buildCloud(fixture), error => error.code === 'runtime_target_mismatch');
  process.env.EREMITE_RUNTIME_TARGET = 'unknown';
  await assert.rejects(buildCloud(fixture), error => error.code === 'runtime_target_mismatch');
  restoreEnvironment(); evidenceCount += 2;
  const relocated = path.join(temporary, 'relocated');
  renameSync(output, relocated);
  // The build snapshot is already removed. Remove the source entrypoints as well.
  for (const relative of ['cloud', 'src', 'scripts']) rmSync(path.join(fixture, relative), { recursive: true });
  const dataset = randomUUID();
  const dataRoot = path.join(temporary, 'cloud-data'); mkdirSync(dataRoot);
  const initialize = command(['--input-type=module', '-e', `const data=await import(${JSON.stringify(pathToFileURL(path.join(relocated, 'cloud/runtime/data.mjs')).href)});data.provisionCloudRoot();data.initializeCloudRoot();`], environment(dataRoot, dataset, await freePort()), 'initialize');
  assert.equal(initialize.status, 0, initialize.stderr);
  // These actual direct launches intentionally bypass the fixed launcher arguments.
  // Reject effective V8 budgets before Next/listen or any change to the data root.
  const expectedHeapSizeLimit = 152 * 1024 * 1024;
  const beforeHeapRejections = artifactFiles(dataRoot);
  const rejectedHeapLimits = [];
  for (const entrypoint of ['server.js', 'cloud/server.js']) {
    for (const [label, argumentsForCase] of [
      ['missing', []],
      ['larger', ['--max-old-space-size=256', '--max-semi-space-size=8']],
      ['old-only', ['--max-old-space-size=128']],
    ]) {
      const name = 'heap-'+entrypoint.replace(/\W/gu, '-')+'-'+label;
      const audit = path.join(logs, name+'.audit');
      const heapAudit = path.join(logs, name+'.heap-audit');
      const env = { ...environment(dataRoot, dataset, await freePort()), CLOUD_TEST_AUDIT:audit, CLOUD_TEST_HEAP_AUDIT:heapAudit };
      const rejected = command([...argumentsForCase, '--import', pathToFileURL(hook).href, path.join(relocated, entrypoint)], env, name, temporary, { fixedHeap:false });
      assert.notEqual(rejected.status, 0, name+' unexpectedly started');
      assert.match(rejected.stderr, /cloud_heap_budget_required/u, name+' must fail for its actual V8 budget before data validation');
      assert.equal(rejected.error, undefined, name+' must reject without timing out');
      const actualHeapSizeLimit = Number(readFileSync(heapAudit, 'utf8').trim());
      assert.ok(Number.isSafeInteger(actualHeapSizeLimit) && actualHeapSizeLimit > 0);
      assert.notEqual(actualHeapSizeLimit, expectedHeapSizeLimit, name+' really inherited a different effective V8 limit');
      assert.equal(existsSync(audit), false, name+' must not load Next, listen or connect');
      assert.equal(existsSync(path.join(dataRoot, '.eremite-cloud-lease.json')), false, name+' must not publish a lease');
      assert.equal(existsSync(path.join(dataRoot, '.eremite-cloud-gate.json')), false, name+' must not publish a gate');
      assert.deepEqual(artifactFiles(dataRoot), beforeHeapRejections, name+' must preserve every initialized data-root byte');
      rejectedHeapLimits.push({ entrypoint, arguments:argumentsForCase, actualHeapSizeLimit });
      evidenceCount++;
    }
  }
  const markerless = path.join(temporary, 'markerless'); mkdirSync(markerless); writeFileSync(path.join(markerless, 'sentinel'), 'preserve');
  const beforeInvalid = artifactFiles(dataRoot);
  for (const [name, root, id, target] of [['markerless', markerless, dataset, 'cloud'], ['dataset-mismatch', dataRoot, randomUUID(), 'cloud'], ['local-data', path.join(fixture, 'data'), dataset, 'cloud'], ['wrong-target', dataRoot, dataset, 'local']]) {
    const audit = path.join(logs, `${name}.audit`);
    const env = { ...environment(root, id, await freePort()), EREMITE_RUNTIME_TARGET: target, CLOUD_TEST_AUDIT: audit };
    const rejected = command(['--import', pathToFileURL(hook).href, path.join(relocated, 'cloud/server.js')], env, name);
    assert.notEqual(rejected.status, 0, `${name} unexpectedly started`);
    const expectedCode = {markerless:'cloud_marker_missing','dataset-mismatch':'cloud_marker_mismatch','local-data':'cloud_local_path_overlap','wrong-target':'runtime_target_mismatch'}[name];
    assert.ok(rejected.stderr.includes(expectedCode), name + ': ' + rejected.stderr);
    assert.equal(rejected.error, undefined, `${name} timed out`);
    assert.equal(existsSync(audit), false, `${name} loaded Next or listened before rejection`);
    evidenceCount++;
  }
  assert.deepEqual(artifactFiles(dataRoot), beforeInvalid);
  assert.deepEqual(Object.keys(artifactFiles(markerless)), ['sentinel']);
  const port = await freePort();
  const audit = path.join(logs, 'valid.audit');
  const validHeapAudit = path.join(logs, 'valid.heap-audit');
  const validEnvironment = { ...environment(dataRoot, dataset, port), CLOUD_TEST_AUDIT:audit, CLOUD_TEST_HEAP_AUDIT:validHeapAudit };
  let outputText = '';
  server = spawn(process.execPath, [...cloudNodeArguments, '--import', pathToFileURL(hook).href, path.join(relocated, 'server.js')], { cwd: temporary, env: validEnvironment, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
  server.stdout.on('data', chunk => { outputText += chunk; }); server.stderr.on('data', chunk => { outputText += chunk; });
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (server.exitCode !== null) break;
    try { const response = await fetch(`http://127.0.0.1:${port}/healthz`); ready = response.status === 200; if (ready) break; } catch {}
    await delay(100);
  }
  writeFileSync(path.join(logs, 'valid-start.log'), outputText);
  assert.equal(ready, true, outputText);
  const actualReadyHeapSizeLimit = Number(readFileSync(validHeapAudit, 'utf8').trim());
  assert.equal(actualReadyHeapSizeLimit, expectedHeapSizeLimit, 'real ready Host has the fixed 152 MiB effective V8 limit at process startup');
  evidenceCount++;
  assert.match(readFileSync(audit, 'utf8'), /next/u); assert.match(readFileSync(audit, 'utf8'), /listen/u);
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/healthz`)).json(), { status: 'ok' });
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`, { method: 'HEAD' })).status, 200);

  const outboundCount = () => readFileSync(audit, 'utf8').split('\n').filter(event => event === 'outbound-fetch' || event === 'outbound-connect').length;
  const outboundBeforeWeb = outboundCount();
  const databaseBeforeWeb = artifactFiles(dataRoot);
  const releaseAssets = '/assets/release/' + manifest.sourceSha256 + '/';
  for (const [route, contentType] of [['/', 'text/html'], ['/login', 'text/html'], ['/compatibility', 'text/html'], ['/workspace', 'text/html'],
    [releaseAssets+'cloud.js', 'text/javascript'], [releaseAssets+'cloud.css', 'text/css'], [releaseAssets+'pwa.js', 'text/javascript'],
    [releaseAssets+'icon.svg', 'image/svg+xml'], [releaseAssets+'file-viewer.js', 'text/javascript'], [releaseAssets+'pdf.mjs', 'text/javascript'],
    [releaseAssets+'pdf.worker.mjs', 'text/javascript'], ['/manifest.webmanifest?v='+manifest.sourceSha256,'application/manifest+json'],
    ['/service-worker.js?v='+manifest.sourceSha256,'text/javascript']]) {
    const result = await trustedRequest(port, route);
    assert.equal(result.status, 200, 'enabled static Cloud Web '+route);
    assert.equal(result.headers.get('content-type').split(';')[0], contentType);
    assert.equal(result.headers.get('cache-control'), 'no-store, private');
    const vary = result.headers.get('vary').split(',').map(value => value.trim().toLowerCase());
    assert.ok(vary.includes('cookie') && vary.includes('origin'), 'private Web varies on Cookie and Origin');
    assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(result.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(result.headers.get('set-cookie'), null, 'static Web does not mint a session');
    assert.match(result.headers.get('content-security-policy'), /default-src 'none'/u);
    assert.match(result.headers.get('content-security-policy'), /connect-src 'self'/u);
    assert.match(result.headers.get('content-security-policy'), /form-action 'self'/u);
    assert.match(result.headers.get('content-security-policy'), /manifest-src 'self'/u);
    const body = await result.text();
    assert.ok(body.length > 100);
    assert.doesNotMatch(body, /synthetic-(?:local-body|original|env|history|qa|inherited-secret)-c45732/u);
    assert.equal(body.includes('b'.repeat(64)), false, 'proxy credential never appears in the public Web source');
    assert.equal(body.includes('a'.repeat(64)), false, 'identity key never appears in the public Web source');
    if (route.startsWith('/assets/') && !route.includes('file-viewer') && !route.includes('pdf')) {
      assert.equal(result.headers.get('x-eremite-public-asset'),manifest.sourceSha256);
      assert.equal(result.headers.get('x-eremite-asset-sha256'),createHash('sha256').update(body).digest('hex'));
    }
    if (route === '/') {
      assert.match(body, /href="\/login"/u, 'the public introduction links to sign-in');
      assert.doesNotMatch(body, /id="login-form"/u, 'the public introduction has no credential submission form');
    }
    if (route === '/login') {
      assert.match(body, /data-eremite-entry="product"/u);
      assert.match(body, /<form\b[^>]*id="login-form"[^>]*method="post"/u);
      assert.match(body, /id="login-title"><span data-auth-language="zh">账号登录<\/span>/u);
    }
    if (route === '/compatibility') {
      assert.match(body, /data-eremite-entry="compatibility"/u);
      const capabilityNotice = body.match(/<p\b[^>]*class="capabilities"[^>]*>([^<]+)<\/p>/u)?.[1];
      assert.ok(capabilityNotice, 'compatibility shell exposes explicit capability exclusions');
      for (const disabled of ['AI', '外部工具', '离线写入', '暂不可用']) assert.ok(capabilityNotice.includes(disabled));
      assert.match(capabilityNotice,/文件.*在线可用/u,'the delivered file capability is enabled explicitly');
    }
    assert.equal(outboundCount(), outboundBeforeWeb, 'static Web creates no server outbound request');
    assert.deepEqual(artifactFiles(dataRoot), databaseBeforeWeb, 'static Web makes no identity/product data change');
    evidenceCount++;
  }
  const rootHead = await trustedRequest(port, '/', { method: 'HEAD' });
  assert.equal(rootHead.status, 200);
  assert.equal(rootHead.headers.get('content-type').split(';')[0], 'text/html');
  assert.equal(rootHead.headers.get('cache-control'), 'no-store, private');
  assert.equal(await rootHead.text(), '');
  assert.equal(outboundCount(), outboundBeforeWeb);
  assert.deepEqual(artifactFiles(dataRoot), databaseBeforeWeb);
  evidenceCount++;

  // The real framework optimizer must reject before fetching remote SVG bytes or
  // resolving an internal private route. The observer delegates every actual
  // socket/fetch operation and records only its occurrence, never body/secrets.
  let svgBodyRequests = 0;
  optimizerProbe = createHttpServer((request, response) => {
    svgBodyRequests++;
    response.writeHead(200, { 'Content-Type': 'image/svg+xml' });
    response.end('<svg xmlns="http://www.w3.org/2000/svg"><text>synthetic-private-svg-body</text></svg>');
  });
  await new Promise(resolve => optimizerProbe.listen(0, '127.0.0.1', resolve));
  const probePort = optimizerProbe.address().port;
  const outboundBefore = outboundCount();
  const databaseBeforeOptimizer = artifactFiles(dataRoot);
  for (const url of [
    'http://127.0.0.1:'+probePort+'/remote.svg',
    '/api/session?fixture=private.svg',
    '/healthz?fixture=private.svg',
  ]) {
    const result = await trustedRequest(port, '/_next/image?url='+encodeURIComponent(url)+'&w=64&q=75');
    assert.equal(result.status, 404, 'disabled framework image optimizer: '+url);
    const responseBody = await result.text();
    assert.doesNotMatch(responseBody, /synthetic-private-svg-body|csrfToken|authenticated/u);
    assert.equal(svgBodyRequests, 0, 'optimizer never requests or reads remote SVG bytes');
    assert.equal(outboundCount(), outboundBefore, 'optimizer rejection creates no outbound request');
    assert.deepEqual(artifactFiles(dataRoot), databaseBeforeOptimizer, 'optimizer rejection makes no identity/product data change');
    evidenceCount++;
  }
  await new Promise(resolve => optimizerProbe.close(resolve)); optimizerProbe = undefined;
  for (const [route, method] of [['/assets/private.bin', 'GET'], ['/api/ai', 'POST'], ['/api/settings/ai', 'POST'], ['/uploads/files', 'POST'], ['/api/automations/tools/core.pdf-tools/availability', 'GET'], ['/healthz', 'POST']]) {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, { method, ...(method === 'POST' ? { body: 'synthetic request body', headers: { 'content-type': 'application/octet-stream' } } : {}) });
    assert.equal(response.status, 403, `${method} ${route}`); assert.deepEqual(await response.json(), { code: 'capability_disabled' });
    evidenceCount++;
  }

  for (const route of ['/api/ai','/uploads/files','/inbox','/assets/private.bin']) {
    await new Promise((resolve,reject)=>{
      const request=httpRequest({hostname:'127.0.0.1',port,path:route,method:'POST',headers:{'content-type':'application/octet-stream','content-length':String(512*1024*1024)}});
      request.once('error',reject);
      request.setTimeout(10000,()=>request.destroy(new Error('disabled route waited for body')));
      request.once('response',response=>{
        if(response.statusCode!==403){request.destroy();reject(new Error('disabled route status '+response.statusCode));return;}
        response.resume();response.once('end',()=>{request.destroy();resolve();});
      });
      request.flushHeaders(); // Deliberately send no body bytes.
    });
    evidenceCount++;
  }

  const exited = new Promise(resolve => server.once('exit', resolve)); server.send('test-stop'); assert.equal(await exited, 0); server = undefined;
  verifyCloudArtifact(relocated);
  for (const [relative, expected] of Object.entries(preserved)) assert.equal(digest(path.join(fixture, relative)), expected, `Local/forbidden input changed after runtime: ${relative}`);
  evidenceCount += 3;
  writeFileSync(path.join(logs, 'result.json'), JSON.stringify({ status: 'PASS', scenarios: evidenceCount, artifactSha256: manifest.artifactSha256, platform: process.platform, node: process.versions.node, openssl: process.versions.openssl, sqlite: process.versions.sqlite, next: manifest.next, heapBudget: { nodeArguments: cloudNodeArguments, actualReadyHeapSizeLimit, rejectedHeapLimits, rejectedBeforeNext: true, rejectedWithByteIdenticalData: true }, framework: { emptyServerActions: true, cacheComponents: false, imageOptimizerDisabled: true, artifactDiskCacheDisabled: true, svgBodyRequests: 0, staticWebRoot: true, staticWebAssets: 5, unknownAssetRejectedBeforeBody: true } }, null, 2));
  rmSync(relocated, { recursive: true }); rmSync(fixture, { recursive: true }); rmSync(dataRoot, { recursive: true }); rmSync(markerless, { recursive: true });
  console.log(`Cloud build/runtime isolation passed (${evidenceCount} scenarios). Logs: ${logs}`);
} finally {
  restoreEnvironment();
  if (server && server.exitCode === null) server.kill();
  if (optimizerProbe) await new Promise(resolve => optimizerProbe.close(resolve));
}
