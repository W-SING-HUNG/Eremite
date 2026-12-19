import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { createInterface } from 'node:readline';
import JSZip from 'jszip';

const [previousSource, source, previousPackage, packaged, scratch] = process.argv.slice(2);
const options = process.argv.slice(7);
const resumePrepared = options.includes('--resume-prepared');
const remote = options.includes('--remote');
const previousNode = options.find(value => value.startsWith('--previous-node='))?.slice('--previous-node='.length) ?? process.execPath;
assert.equal(process.platform, 'win32');
assert.ok([previousSource, source, previousPackage, packaged, scratch, previousNode].every(path.isAbsolute));
assert.ok(scratch.split(path.sep).includes('.qa') && !scratch.split(path.sep).includes('data'));
const ports = options.filter(value => !value.startsWith('--'));
assert.ok(ports.length <= 2 && options.filter(value => value.startsWith('--')).every(value =>
  ['--resume-prepared', '--remote', '--previous-node=' + previousNode].includes(value)));
const httpsPort=Number(ports[0]??41445), cloudPort=Number(ports[1]??41446);
assert.ok([httpsPort,cloudPort].every(port=>Number.isInteger(port)&&port>=1024&&port<=65535)&&httpsPort!==cloudPort);
const fixture = path.join(scratch, 'review');
const installParent = path.join(scratch, 'installed');
const releaseDirectory = path.join(scratch, 'release');
const toolRoot = path.join(scratch, 'tool');
if (!resumePrepared) for (const name of [fixture, installParent, releaseDirectory, toolRoot]) mkdirSync(name);
const readJson = filename => JSON.parse(readFileSync(filename, 'utf8').replace(/^\uFEFF/u, ''));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const powerShell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
const script = (name, args) => execFileSync(powerShell, ['-NoLogo', '-NoProfile', '-File', path.join(packaged, name), ...args], {
  encoding: 'utf8', timeout: 240_000, windowsHide: true,
});
const archive = 'Eremite-Windows-x64-Review.zip';
const previousReceipt = readJson(path.join(previousPackage, 'WINDOWS-PRODUCT.json'));
const receipt = readJson(path.join(packaged, 'WINDOWS-PRODUCT.json'));
const previousLauncherProtocol = previousReceipt.launcherProtocol ?? 1;
assert.ok([1, 2].includes(previousLauncherProtocol));
assert.notEqual(receipt.artifactSha256, previousReceipt.artifactSha256);
assert.equal(receipt.launcherProtocol,2);
const processes = new Set();
let host;
let feedServer;
const killed = child => {
  if (!child?.pid || child.exitCode !== null || child.signalCode) return;
  execFileSync(path.join(process.env.SystemRoot, 'System32/taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
};

function launch(executable, args, cwd) {
  const child = spawn(executable, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  processes.add(child);
  const lines = createInterface({ input: child.stdout });
  const events = [];
  let errors = '';
  child.stderr.on('data', bytes => { errors = (errors + String(bytes)).slice(-700); });
  lines.on('line', line => { try { events.push(JSON.parse(line)); } catch {} });
  return { child, async event(event) {
    for (let attempt=0;attempt<1440;attempt++) {
      const found = events.find(value => value.event === event);
      if (found) return found;
      if (child.exitCode !== null) throw new Error(`Synthetic process stopped before ${event}: ${errors}`);
      await new Promise(resolve => setTimeout(resolve, 125));
    }
    throw new Error(`Timed out waiting for ${event}: ${errors}`);
  } };
}

async function serve(checkout) {
  const node = checkout === previousSource ? previousNode : process.execPath;
  host = launch(node, [path.join(checkout, 'scripts/cloud-review.mjs'), 'start', '--root', fixture], checkout);
  assert.equal((await host.event('review_ready')).origin, `https://localhost:${httpsPort}`);
}

function stopped(child) {
  return new Promise(resolve => child.exitCode === null && child.signalCode === null
    ? child.once('exit', (code,signal) => resolve({code,signal})) : resolve({code:child.exitCode,signal:child.signalCode}));
}

async function desktop(slot) {
  const app = path.join(installParent, slot, 'app');
  const process = launch(path.join(app, 'Eremite.exe'), ['--headless'], app);
  const { launchUrl } = await process.event('unified_native_ready');
  const url = new URL(launchUrl);
  assert.equal(url.hostname, '127.0.0.1');
  const headers = { Authorization: 'Bearer ' + new URLSearchParams(url.hash.slice(1)).get('device'), Origin: url.origin };
  async function api(route, input, expected=200) {
    const response = await fetch(url.origin + '/api/native/' + route, { headers: { ...headers, ...(input === undefined ? {} : { 'Content-Type':'application/json' }) },
      ...(input === undefined ? {} : { method: 'POST', body: JSON.stringify(input) }), signal: AbortSignal.timeout(15000) });
    assert.equal(response.status, expected);
    return response.json();
  }
  async function shutdown() {
    await api('shutdown', {});
    assert.equal((await stopped(process.child)).code,0);
  }
  async function stage(bytes) {
    const response = await fetch(url.origin + '/api/native/files/stage', { method:'POST', body:bytes, signal:AbortSignal.timeout(15000),
      headers: { ...headers, 'Content-Type':'application/octet-stream', 'X-Eremite-File-Metadata':encodeURIComponent(JSON.stringify({fileName:'queue-witness.txt',byteSize:bytes.length})) } });
    assert.equal(response.status,201);
    return response.json();
  }
  async function original(localId) {
    const response = await fetch(url.origin + '/api/native/files/content?localId=' + encodeURIComponent(localId), {headers,signal:AbortSignal.timeout(15000)});
    assert.equal(response.status,200);
    return Buffer.from(await response.arrayBuffer());
  }
  async function remoteOriginal(contentId, versionId) {
    const response = await fetch(url.origin + '/api/native/files/remote?' + new URLSearchParams({ contentId, versionId }), {
      headers, signal: AbortSignal.timeout(15000),
    });
    assert.equal(response.status, 200);
    return Buffer.from(await response.arrayBuffer());
  }
  return { api, shutdown, stage, original, remoteOriginal, child:process.child, origin:url.origin };
}

function offlineStateHashes(slot) {
  const hashes = {};
  function walk(relative) {
    const filename = path.join(slot, relative);
    const entry = statSync(filename);
    if (entry.isDirectory()) {
      for (const child of readdirSync(filename).sort()) walk(path.join(relative, child));
    } else {
      assert.ok(entry.isFile(), 'only synthetic regular files are hashed');
      hashes[relative] = digest(readFileSync(filename));
    }
  }
  for (const directory of ['device-profile', 'replica-fixtures', 'offline-file-fixtures']) walk(directory);
  assert.ok(Object.keys(hashes).length >= 3);
  return hashes;
}

function bind(checkout) {
  const config = path.join(fixture, 'review.json');
  const integrity = path.join(fixture, 'credentials/integrity.json');
  const review = readJson(config);
  review.artifactRoot = path.join(checkout, '.next-cloud');
  const bytes = JSON.stringify(review, null, 2) + '\n';
  writeFileSync(config, bytes);
  writeFileSync(integrity, JSON.stringify({ ...readJson(integrity), configurationSha256: digest(bytes) }, null, 2) + '\n');
}

try {
  if (!resumePrepared) execFileSync(previousNode, [path.join(previousSource, 'scripts/cloud-review.mjs'), 'prepare', '--root', fixture,
    '--https-port', String(httpsPort), '--cloud-port', String(cloudPort), '--native-tools', 'synthetic'], { cwd: previousSource, timeout: 90_000, windowsHide: true });
  const fixtureId = readJson(path.join(fixture, '.eremite-synthetic-review.json')).reviewId;
  if (!resumePrepared) writeFileSync(path.join(installParent, '.eremite-install-scope.json'), JSON.stringify({ kind:'eremite-isolated-install-scope', root:installParent, reviewId:fixtureId }));
  const common = ['-InstallParent', installParent, '-ReviewRoot', fixture, '-ToolTempRoot', toolRoot];
  if (!resumePrepared) script('Install-Eremite.ps1', [...common, '-Name', 'eremite-prior', '-Package', path.join(previousPackage, archive), '-Sha256', previousReceipt.sha256]);
  else {
    assert.equal(readJson(path.join(fixture,'review.json')).artifactRoot,path.join(previousSource,'.next-cloud'));
    assert.equal(readJson(path.join(installParent,'eremite-prior/.eremite-installed.json')).artifactSha256,previousReceipt.artifactSha256);
    assert.ok(!existsSync(path.join(installParent,'active-release.json')) && !existsSync(path.join(installParent,'eremite-prior/device-profile')));
  }
  await serve(previousSource);
  const original = await desktop('eremite-prior');
  assert.equal((await original.api('sync',{})).replica.status, 'synced');
  const originalState = await original.api('state');
  await original.shutdown();
  killed(host.child);
  const offline = await desktop('eremite-prior');
  const operationId = randomUUID(), id = randomUUID(), title = 'Synthetic upgrade queue witness';
  await offline.api('command', { operationId, path:'/api/core/inbox/create', input:{clientId:id,title,url:'https://example.test/upgrade'},
    projection:[{table:'content_items',key:id,row:{id,title,kind:'link',source_url:'https://example.test/upgrade',status:'inbox',revision:1}}] }, 201);
  assert.equal((await offline.api('state')).replica.outbox[0].operationId, operationId);
  const bytes = Buffer.from('Synthetic original waiting for an upgrade.\n');
  const staged = await offline.stage(bytes);
  await offline.shutdown();
  const earlier = path.join(installParent, 'eremite-prior');
  assert.throws(() => script('Uninstall-Eremite.ps1', ['-InstallRoot', earlier]), /initial installation with offline authority cannot be uninstalled/u);
  assert.ok(existsSync(path.join(earlier, 'app/Eremite.exe')));
  console.log(JSON.stringify({phase:'predecessor-offline-state',encryptedQueue:true,originalRetained:true}));

  const archivePath = path.join(releaseDirectory, archive);
  copyFileSync(path.join(packaged, archive), archivePath);
  const description={ schema:1,channel:'windows-x64-review',sequence:2,version:'1.6.1',expiresAt:Date.now()+3_600_000,
    predecessorArtifact:previousReceipt.artifactSha256,artifactSha256:receipt.artifactSha256,archiveSha256:receipt.sha256,archiveBytes:statSync(archivePath).size };
  const manifest = Buffer.from(JSON.stringify(description));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const keyFile = path.join(scratch, 'fixture-release-key.pem');
  const pub = publicKey.export({ type:'spki',format:'pem' });
  writeFileSync(keyFile, pub); writeFileSync(path.join(releaseDirectory,'release.json'), manifest);
  const signaturePath = path.join(releaseDirectory,'release.sig');
  let delivery = { releaseDirectory };
  let deliveryArgs = ['-ReleaseDirectory', releaseDirectory];
  let behavior = 'normal', downloads = 0;
  if (remote) {
    const config = readJson(path.join(fixture,'review.json'));
    feedServer = createServer({key: readFileSync(config.serverKeyFile), cert: readFileSync(config.serverCertificateFile)}, (request,response) => {
      if (behavior === 'unavailable') { response.writeHead(503).end(); return; }
      const part = { '/updates/release.json':'release.json','/updates/release.sig':'release.sig',['/updates/' + archive]:archive }[request.url];
      if (!part) { response.writeHead(404).end(); return; }
      if (part === archive) {
        downloads++;
        if (behavior === 'redirect') { response.writeHead(302,{Location:'/other.zip'}).end(); return; }
        if (behavior === 'truncated') { response.writeHead(200); response.end('test interruption'); return; }
      }
      const filename = path.join(releaseDirectory,part);
      response.writeHead(200,{'Content-Length':statSync(filename).size});
      createReadStream(filename).pipe(response);
    });
    await new Promise(resolve=>feedServer.listen(0,'127.0.0.1',resolve));
    delivery = { feedUri:`https://127.0.0.1:${feedServer.address().port}/updates/`,loopbackTestCa:config.caCertificateFile };
    deliveryArgs = ['-FeedUri',delivery.feedUri,'-LoopbackTestCa',delivery.loopbackTestCa];
  }
  const scriptAsync = async (name,args) => (await promisify(execFile)(powerShell, ['-NoLogo','-NoProfile','-File',path.join(packaged,name),...args],{
    encoding:'utf8',timeout:240_000,windowsHide:true,
  })).stdout;
  const args = [...common, ...deliveryArgs, '-TrustedKeyFile', keyFile, '-TrustedKeySha256', digest(pub), '-InitialSlot', 'eremite-prior', '-InitialSequence', '1'];
  writeFileSync(signaturePath, Buffer.alloc(64));
  await assert.rejects(() => scriptAsync('Update-Eremite.ps1', args), /signed update failed verification|release signature could not be verified|HTTPS update could not be prepared/iu);
  assert.equal(existsSync(path.join(installParent,'active-release.json')), false);
  assert.equal(downloads,0,'a bad manifest signature is rejected before fetching an archive');
  writeFileSync(signaturePath, sign(null, manifest, privateKey));
  if (remote) {
    for(const failure of ['redirect','truncated']) {
      behavior=failure;
      await assert.rejects(()=>scriptAsync('Update-Eremite.ps1',args),/HTTPS update could not be prepared/iu);
      assert.equal(existsSync(path.join(installParent,'active-release.json')),false);
      assert.equal(readdirSync(installParent).some(name=>name.startsWith('.update-')),false);
    }
    behavior='normal';
  }
  writeFileSync(path.join(installParent,'.eremite-update-policy.json'),JSON.stringify({kind:'eremite-update-policy',reviewId:fixtureId,
    reviewRoot:fixture,toolTempRoot:toolRoot,...delivery,trustedKeyFile:keyFile,trustedKeySha256:digest(pub),initialSlot:'eremite-prior',initialSequence:1}));
  const onLaunch=['-InstallParent',installParent,'-ApplyAvailableUpdate','-VerifyOnly'];
  if (remote) {
    behavior = 'unavailable';
    const initial = JSON.parse(await scriptAsync('Open-EremiteSlot.ps1', onLaunch));
    assert.equal(initial.updateDeferred, true);
    assert.equal(initial.slot, 'eremite-prior');
    assert.equal(initial.artifactSha256, previousReceipt.artifactSha256);
    assert.equal(existsSync(path.join(installParent,'active-release.json')), false);
    behavior = 'normal';
  }
  // A correctly signed package can still contain an executable that fails to
  // start. Use an inert exit-only executable instead of a product fault hook.
  const failureSource=path.join(scratch,'fixture-boot-failure.cs'), failureExe=path.join(scratch,'fixture-boot-failure.exe');
  writeFileSync(failureSource,'class SyntheticBootFailure { static int Main(){ return 73; } }', {flag:'wx'});
  const compiler=path.join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe');
  execFileSync(compiler,['/nologo','/target:winexe','/out:'+failureExe,failureSource],{windowsHide:true});
  const failedBin=readFileSync(failureExe);
  const failureZip=new JSZip();
  failureZip.file('app/Eremite.exe',failedBin,{createFolders:false});
  failureZip.file('manifest.json',JSON.stringify({kind:'eremite-windows-review-package',formatVersion:1,launcherProtocol:2,
    artifactSha256:receipt.artifactSha256,files:[{path:'app/Eremite.exe',size:failedBin.length,sha256:digest(failedBin)}]}));
  const faulty=await failureZip.generateAsync({type:'nodebuffer'});
  const faultyManifest=Buffer.from(JSON.stringify({...description,archiveSha256:digest(faulty),archiveBytes:faulty.length}));
  writeFileSync(archivePath,faulty);
  writeFileSync(path.join(releaseDirectory,'release.json'),faultyManifest);
  writeFileSync(signaturePath,sign(null,faultyManifest,privateKey));
  const fallbackResult=JSON.parse(await scriptAsync('Open-EremiteSlot.ps1',onLaunch));
  assert.equal(fallbackResult.slot,'eremite-prior');
  assert.equal(fallbackResult.updateDeferred,true);
  assert.equal(existsSync(path.join(installParent,'active-release.json')),false);
  assert.equal(readJson(path.join(installParent,'startup-rejected-release.json')).artifactSha256,receipt.artifactSha256);
  const beforeRepeat=downloads;
  assert.equal(JSON.parse(await scriptAsync('Open-EremiteSlot.ps1',onLaunch)).slot,'eremite-prior');
  assert.equal(downloads,beforeRepeat,'cooldown precedes downloading the same faulty artifact');
  console.log(JSON.stringify({phase:'candidate-probe-rejected',rollback:true,cooldown:true}));
  const oldExe=path.join(earlier,'app/Eremite.exe');
  const retainedExe=path.join(earlier,'.eremite-retired-launcher');
  const oldExeHash=digest(readFileSync(oldExe));
  if (previousLauncherProtocol === 1) {
    renameSync(oldExe,retainedExe); // State of a legacy interruption before pointer publication.
    assert.equal(JSON.parse(await scriptAsync('Open-EremiteSlot.ps1',onLaunch)).slot,'eremite-prior');
    assert.equal(digest(readFileSync(oldExe)),oldExeHash);
    assert.equal(existsSync(retainedExe),false);
    console.log(JSON.stringify({phase:'interrupted-legacy-switch-recovered',previousLauncherVerified:true}));
  }
  const fallback=await desktop('eremite-prior');
  assert.equal((await fallback.api('state')).replica.outbox[0].operationId,operationId);
  assert.deepEqual(await fallback.original(staged.localId),bytes);
  await fallback.shutdown();

  copyFileSync(path.join(packaged,archive),archivePath);
  writeFileSync(path.join(releaseDirectory,'release.json'),manifest);
  writeFileSync(signaturePath,sign(null,manifest,privateKey));
  const opened=JSON.parse(await scriptAsync('Update-Eremite.ps1',[...args,'-RetryFailedBoot']));
  assert.equal(opened.sequence,2);
  if (previousLauncherProtocol === 1) {
    assert.equal(existsSync(oldExe),false,'migration retires the legacy program before writable startup');
    assert.equal(digest(readFileSync(retainedExe)),oldExeHash,'legacy launcher bytes are retained');
  } else {
    assert.equal(digest(readFileSync(oldExe)),oldExeHash,'the predecessor program itself is retained');
    const stale = launch(oldExe, ['--headless'], path.dirname(oldExe));
    assert.notEqual((await stopped(stale.child)).code,0,'a protocol-2 predecessor cannot reopen a stale replica');
  }
  console.log(JSON.stringify({phase:'candidate-activated',bootProbe:true,previousLauncherProtocol,predecessorProgramRetained:true}));
  const fullTransfers=downloads;
  assert.deepEqual(JSON.parse(await scriptAsync('Open-EremiteSlot.ps1',onLaunch)),opened);
  assert.equal(downloads,fullTransfers,'an already installed release needs no archive download');
  await assert.rejects(() => scriptAsync('Update-Eremite.ps1', args), /outdated or belongs to a different predecessor/iu);
  if (remote) {
    behavior='unavailable';
    const deferred = JSON.parse(await scriptAsync('Open-EremiteSlot.ps1',onLaunch));
    assert.equal(deferred.updateDeferred,true);
    assert.equal(deferred.slot,opened.slot);
  }
  const active = JSON.parse(script('Open-EremiteSlot.ps1', ['-InstallParent',installParent,'-VerifyOnly']));
  assert.equal(active.artifactSha256, receipt.artifactSha256);
  const currentApp=path.join(installParent,active.slot,'app');
  if (receipt.managedWorker) {
    assert.equal(receipt.managedWorker,'app/scripts/managed-native-tool-worker.mjs');
    const worker=path.join(installParent,active.slot,receipt.managedWorker);
    const output=execFileSync(path.join(currentApp,'runtime/node.exe'), ['--input-type=module','-e',
      "import{pathToFileURL}from'node:url';const module=await import(pathToFileURL(process.argv[1]));if(typeof module.startManagedNativeWorker!=='function')process.exit(2);console.log('worker-load-ready');",worker],
    {cwd:currentApp,encoding:'utf8',timeout:20000,windowsHide:true});
    assert.equal(output.trim(),'worker-load-ready');
  }
  let latest = await desktop(active.slot);
  const upgraded = await latest.api('state');
  assert.deepEqual(upgraded.profile, originalState.profile);
  assert.equal(upgraded.replica.outbox[0].operationId, operationId);
  assert.deepEqual(await latest.original(staged.localId),bytes);
  const duplicate=launch(path.join(currentApp,'Eremite.exe'),['--headless'],currentApp);
  assert.notEqual((await stopped(duplicate.child)).code,0,'a second launcher cannot obtain the same writable replica');
  const laterOperation=randomUUID(), laterId=randomUUID(), laterTitle='Synthetic new writes on active release';
  await latest.api('command',{operationId:laterOperation,path:'/api/core/inbox/create',input:{clientId:laterId,title:laterTitle,url:'https://example.test/after-cutover'},
    projection:[{table:'content_items',key:laterId,row:{id:laterId,title:laterTitle,kind:'link',source_url:'https://example.test/after-cutover',status:'inbox',revision:1}}]},201);
  const port=latest.origin;
  assert.equal(latest.child.kill('SIGKILL'),true); // Kill only the launcher. Its Job handles the Node child.
  await stopped(latest.child);
  let listenerGone=false;
  for(let attempt=0;attempt<60;attempt++){
    try{await fetch(port+'/workspace',{signal:AbortSignal.timeout(500)});}
    catch{listenerGone=true;break;}
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  assert.equal(listenerGone,true,'forced launcher exit terminates the writable Host');
  latest=await desktop(active.slot);
  const recovered=await latest.api('state');
  assert.deepEqual(recovered.replica.outbox.map(item=>item.operationId),[operationId,laterOperation]);
  assert.deepEqual(await latest.original(staged.localId),bytes);
  const slot = path.dirname(currentApp);
  const repair = [...common, '-Name', active.slot, '-Package', archivePath, '-Sha256', receipt.sha256];
  await assert.rejects(() => scriptAsync('Install-Eremite.ps1', [...repair, '-Repair']));
  await latest.shutdown();
  console.log(JSON.stringify({phase:'active-replica-restored',concurrentLaunchRejected:true,forcedExitHostStopped:true,postActivationWritesRecovered:true}));

  const activePointer = path.join(installParent, 'active-release.json');
  const retainedPaths = [activePointer, path.join(slot, '.eremite-installed.json'), path.join(slot, '.eremite-package.json')];
  const retainedHashes = retainedPaths.map(filename => digest(readFileSync(filename)));
  const storedHashes = offlineStateHashes(slot);
  const installedLauncherHash = digest(readFileSync(path.join(currentApp, 'Eremite.exe')));
  await assert.rejects(() => scriptAsync('Uninstall-Eremite.ps1', ['-InstallRoot', slot]), /active installation cannot be uninstalled/u);
  await assert.rejects(() => scriptAsync('Install-Eremite.ps1', repair), /installation destination already exists/u);
  await assert.rejects(() => scriptAsync('Install-Eremite.ps1', [...common, '-Name', 'eremite-prior', '-Package',
    path.join(previousPackage, archive), '-Sha256', previousReceipt.sha256, '-Repair']), /only the selected installation can be repaired/iu);
  const alternateArchive = path.join(scratch, 'different-package.zip');
  writeFileSync(alternateArchive, faulty, { flag: 'wx' });
  await assert.rejects(() => scriptAsync('Install-Eremite.ps1', [...common, '-Name', active.slot, '-Package', alternateArchive,
    '-Sha256', digest(faulty), '-Repair']), /repair archive does not match the installed package digest/u);
  assert.equal(digest(readFileSync(path.join(currentApp, 'Eremite.exe'))), installedLauncherHash);

  // Reproduce a stranded program directory left by the previous uninstaller,
  // retaining all fixture bytes and the active pointer while the slot is stopped.
  renameSync(currentApp, path.join(scratch, 'displaced-active-program'));
  assert.ok(!existsSync(currentApp));
  await assert.rejects(() => scriptAsync('Open-EremiteSlot.ps1', ['-InstallParent', installParent, '-VerifyOnly']));
  const reinstalled = JSON.parse(await scriptAsync('Install-Eremite.ps1', [...repair, '-Repair']));
  assert.equal(reinstalled.repaired, true);
  assert.equal(reinstalled.artifactSha256, receipt.artifactSha256);
  assert.equal(reinstalled.root, slot);
  assert.equal(digest(readFileSync(path.join(currentApp, 'Eremite.exe'))), installedLauncherHash);
  assert.deepEqual(retainedPaths.map(filename => digest(readFileSync(filename))), retainedHashes);
  assert.deepEqual(offlineStateHashes(slot), storedHashes);

  latest = await desktop(active.slot);
  const reinstalledState = await latest.api('state');
  assert.deepEqual(reinstalledState.profile, originalState.profile);
  assert.deepEqual(reinstalledState.replica.outbox.map(item => item.operationId), [operationId, laterOperation]);
  assert.deepEqual(await latest.original(staged.localId), bytes);
  await latest.shutdown();
  const uninstalled = JSON.parse(await scriptAsync('Uninstall-Eremite.ps1', ['-InstallRoot', earlier]));
  assert.equal(uninstalled.uninstalled, true);
  assert.equal(uninstalled.profileRetained, true);
  assert.ok(!existsSync(path.join(earlier, 'app')) && existsSync(path.join(earlier, 'device-profile')));
  assert.deepEqual(readJson(activePointer), active);
  console.log(JSON.stringify({ phase:'active-slot-reinstalled', activeUninstallRejected:true, retiredSlotUninstalled:true,
    runningRepairRejected:true, staleRepairRejected:true, differentArchiveRejected:true, installedLauncherHash,
    archiveSha256:receipt.sha256, activePointerAndReceiptsUnchanged:true, encryptedStateUnchanged:true, originalHashPreserved:true }));
  bind(source);
  const review = readJson(path.join(fixture, 'review.json'));
  {
    const output = execFileSync(process.execPath, [path.join(source, 'scripts/cloud-data.mjs'), 'migrate'], {
      cwd: source, encoding: 'utf8', windowsHide: true, timeout: 30_000,
      env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec,
        EREMITE_RUNTIME_TARGET: 'cloud', EREMITE_DATA_DIR: review.dataDirectory, EREMITE_DATASET_ID: review.datasetId, PUBLIC_ORIGIN: review.publicOrigin },
    });
    assert.equal(JSON.parse(output).datasetId, review.datasetId);
  }
  latest = await desktop(active.slot);
  await serve(source);
  for(let attempt=0;attempt<30;attempt++) {
    await latest.api('sync',{});
    const snapshot = await latest.api('state');
    if (!snapshot.replica.outbox.length && snapshot.files.find(file=>file.localId===staged.localId)?.status==='uploaded') break;
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  const final = await latest.api('state');
  assert.equal(final.replica.outbox.length,0);
  assert.equal(final.replica.receipts[operationId].result.id,id);
  assert.equal(final.replica.receipts[laterOperation].result.id,laterId);
  assert.equal(Object.values(final.replica.rows).filter(entry=>entry.row.title===title).length,1);
  const transferred = final.files.find(file=>file.localId===staged.localId);
  assert.equal(transferred?.status,'uploaded');
  assert.equal(transferred?.sha256,digest(bytes));
  const remoteBytes = await latest.remoteOriginal(transferred.result.contentId, transferred.result.versionId);
  assert.deepEqual(remoteBytes, bytes);
  assert.equal(digest(remoteBytes), transferred.sha256);
  await latest.shutdown();
  console.log(JSON.stringify({ test:'windows-signed-upgrade', predecessor:previousReceipt.artifactSha256, candidate:receipt.artifactSha256,
    signatureRejected:true, staleReleaseRejected:true, launchUpdate:true, repeatedLaunchIsCurrent:true, remoteHttps:remote, redirectAndTruncationRejected:remote,
    unavailableFeedPreservesActiveSlot:remote, previousSlotRetained:true, rollbackBeforeWrites:true, failedBootFallback:true,
    failedBootTransferDeferred:true, previousLauncherProtocol, interruptedLegacySwitchRecovered:previousLauncherProtocol === 1,
    concurrentLaunchRejected:true, forcedExitHostStopped:true,
    postActivationWritesRecovered:true, managedWorkerModuleLoaded:Boolean(receipt.managedWorker), activeSlot:active.slot,
    activeUninstallRejected:true, retiredSlotUninstalled:true, runningRepairRejected:true, differentArchiveRejected:true,
    exactSlotReinstalled:true, encryptedOutboxRetained:true, originalHashPreserved:true, nativeOnlineOriginalVerified:true,
    reconnectedExactlyOnce:true, syntheticOnly:true }));
} finally {
  feedServer?.closeAllConnections();feedServer?.close();
  for (const child of processes) { try { killed(child); } catch {} }
}
