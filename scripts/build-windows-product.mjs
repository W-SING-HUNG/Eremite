import { windowsInputs } from './windows-product-inputs.mjs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import JSZip from 'jszip';
import { cloudInputs } from './cloud-build.mjs';
import { cloudNodeVersion, verifyCloudArtifact } from './cloud-start.mjs';

if(process.platform!=='win32'||process.arch!=='x64'||process.versions.node!==cloudNodeVersion)throw Error('pinned Windows host required');
const source=realpathSync(process.cwd());
const { values } = parseArgs({ options: {
  output: { type: 'string' }, 'service-origin': { type: 'string' }, 'test-ca': { type: 'string' },
} });
// Only the operator building the package chooses the service. A private CA is
// allowed exclusively in the local acceptance package, never on a remote host.
function serviceBinding(origin, caPath) {
  if (origin === undefined && caPath === undefined) return null;
  const url = new URL(origin);
  if (origin !== url.origin || url.protocol !== 'https:' || url.username || url.password)
    throw Error('A canonical HTTPS origin without a path is required.');
  if (caPath !== undefined) {
    if (!/^https:\/\/localhost:[0-9]{4,5}$/u.test(origin)) throw Error('Local test CA requires a loopback origin.');
    const cert = readFileSync(caPath, 'utf8');
    if (!/^-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/u.test(cert) || cert.length > 8192)
      throw Error('Only a public test certificate is accepted.');
    return { origin, testCa: cert };
  }
  if (!url.hostname.includes('.') || /(?:^[0-9.]+$|\.(?:localhost|test|local|invalid|example)$)/iu.test(url.hostname))
    throw Error('Account service requires a public DNS hostname.');
  return { origin };
}
const service = serviceBinding(values['service-origin'], values['test-ca']);
const serviceBytes = service && Buffer.from(JSON.stringify(service));
const serviceId = service && createHash('sha256').update(serviceBytes).digest('hex');
const output = values.output ?? path.join(path.dirname(source), 'windows-product-package');
if (!path.isAbsolute(output) || output.startsWith('\\\\')) throw Error('Use an absolute local Windows package destination.');
const destination = path.resolve(output);
const destinationParent = path.dirname(destination);
const outputRelative = path.relative(source, destination);
if (outputRelative !== '..' && !outputRelative.startsWith('..' + path.sep) && !path.isAbsolute(outputRelative)) {
  throw Error('Keep the package destination outside the source checkout.');
}
if (destinationParent === destination || realpathSync(destinationParent) !== destinationParent || !lstatSync(destinationParent).isDirectory()) {
  throw Error('The package destination must have an existing physical parent directory.');
}
if (existsSync(destination)) throw Error('Existing installation artifacts must be preserved before building again.');
const artifactRoot=path.join(source,'.next-cloud'), artifact=verifyCloudArtifact(artifactRoot);
const checksum=bytes=>createHash('sha256').update(bytes).digest('hex');
const webInputHashes = Object.fromEntries(cloudInputs.map(relative => {
  const filename = path.join(source, relative);
  if (realpathSync(filename) !== filename || !lstatSync(filename).isFile()) throw Error('unverified Web source ' + relative);
  return [relative, checksum(readFileSync(filename))];
}));
if (checksum(JSON.stringify(webInputHashes)) !== artifact.sourceSha256) throw Error('Build the unified Web artifact from this source before packaging Windows.');

const content=new Map();
function queue(name,filename){
 if(content.has(name))throw Error('duplicate packaging entry '+name);
 const stat=lstatSync(filename);
 if(!stat.isFile()||stat.isSymbolicLink()||realpathSync(filename)!==filename)throw Error('unverified packaging entry '+name);
 content.set(name,filename);
}
for (const file of windowsInputs(source)) queue('app/' + file, path.join(source, file));
// The cross-device worker is invoked separately by an operator. Its interface
// and client-side framing are packaged explicitly, with no TLS or policy files.
const managedWorker = 'app/scripts/managed-native-tool-worker.mjs';
queue(managedWorker, path.join(source, 'scripts/managed-native-tool-worker.mjs'));
// The installed host imports these verified assets directly. The React browser
// continues to load the shared Viewer and PDF runtime from the Cloud artifact.
for(const file of ['cloud/web/page.mjs','cloud/web/product.mjs','cloud/web/brand.mjs','cloud/web/file-viewer.js','cloud/modules/native-tool-catalog.mjs',
 'cloud/http/native-tool-frame.mjs','cloud/runtime/managed-native-tools.mjs']){
 const packagedAsset=path.join(artifactRoot,file);
 if(!artifact.files[file])throw Error('missing desktop host asset '+file);
 queue('app/'+file,packagedAsset);
}
for(const relative of [...Object.keys(artifact.files),'build-info.json'])queue('app/.next-cloud/'+relative,path.join(artifactRoot,relative));
const localLock=JSON.parse(readFileSync('package-lock.json','utf8'));
const cloudLock=JSON.parse(readFileSync('cloud/package-lock.json','utf8'));
const consumed=new Set();
function collect(name,from,needed=true){
 let manifest;
 try { manifest=findPackageJSON(name,pathToFileURL(from)); }
 catch(error){if(needed||error.code!=='ERR_MODULE_NOT_FOUND')throw error;return;}
 if(!manifest){if(needed)throw Error('missing installed runtime dependency '+name);return;}
 const root=path.dirname(manifest);
 if(consumed.has(root))return;
 consumed.add(root);
 const relative=path.relative(source,root).split(path.sep).join('/');
 const inCloud=relative.startsWith('cloud/node_modules/');
 const record=(inCloud?cloudLock:localLock).packages[inCloud?relative.slice(6):relative];
 const metadata=JSON.parse(readFileSync(manifest,'utf8'));
 if(relative.startsWith('..')||metadata.name!==name||record?.version!==metadata.version)throw Error('dependency outside lock '+name);
 const stack=[[root,relative]];
 while(stack.length){
  const [directory,namespace]=stack.pop();
  for(const entry of readdirSync(directory,{withFileTypes:true})){
   const filename=path.join(directory,entry.name),target=namespace+'/'+entry.name;
   if(entry.isSymbolicLink())throw Error('linked dependency path '+target);
   if(entry.isDirectory()){if(entry.name!=='node_modules')stack.push([filename,target]);}
   else if(entry.isFile()){queue('app/'+target,filename);}
  }
 }
 for(const dependency of Object.keys(metadata.dependencies??{}))collect(dependency,manifest);
 for(const dependency of Object.keys(metadata.optionalDependencies??{}))collect(dependency,manifest,false);
}
// The native PDF output validator imports the same locked PDF.js as the Local Host.
for(const name of ['file-converter-core','pdf-tools-core','pdfjs-dist','sharp','jszip','iconv-lite','nanoid','undici'])collect(name,path.join(source,'package.json'));
collect('otpauth',path.join(source,'cloud','package.json'));
queue('app/runtime/node.exe',realpathSync(process.execPath));
const notice=path.join(path.dirname(realpathSync(process.execPath)),'LICENSE');
if(existsSync(notice))queue('app/runtime/LICENSE',notice);

const stagePrefix = '.eremite-windows-package-';
const stage = mkdtempSync(path.join(destinationParent, stagePrefix));
let published = false;
try {
  const executable = path.join(stage, 'Eremite.exe');
  const appIcon = path.join(source, 'cloud/web/eremite.ico');
  if (realpathSync(appIcon) !== appIcon || !lstatSync(appIcon).isFile()) throw Error('Unverified launcher icon');
  const compiler = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const resource = path.join(stage, 'service.json');
  if (service) writeFileSync(resource, serviceBytes, { flag: 'wx' });
  execFileSync(compiler, ['/r:System.Drawing.dll', ...(service ? ['/resource:' + resource + ',Eremite.Service'] : []), '/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/codepage:65001', '/r:System.Web.Extensions.dll', '/r:System.Windows.Forms.dll',
    '/win32icon:' + appIcon, '/out:' + executable, path.join(source, 'scripts', 'windows-product-launcher.cs')], { windowsHide: true, stdio: 'inherit' });
  if (service) rmSync(resource);
  queue('app/Eremite.exe', executable);
  const zip = new JSZip();
  const inventory = [];
  for (const [name, filename] of [...content].sort((left, right) => left[0].localeCompare(right[0]))) {
    const bytes = readFileSync(filename);
    inventory.push({ path: name, size: bytes.length, sha256: checksum(bytes) });
    zip.file(name, createReadStream(filename), { createFolders: false });
  }
  zip.file('manifest.json', JSON.stringify({ kind: service ? 'eremite-windows-account-package' : 'eremite-windows-review-package',
    ...(service && { serviceId, origin: service.origin }), formatVersion: 1, launcherProtocol: 2, artifactSha256: artifact.artifactSha256,
    sourceSha256: artifact.sourceSha256, files: inventory }), { createFolders: false });
  const archiveName = service ? 'Eremite-Windows-x64.zip' : 'Eremite-Windows-x64-Review.zip';
  const archive = path.join(stage, archiveName);
  await pipeline(zip.generateNodeStream({ compression: 'DEFLATE', streamFiles: true }), createWriteStream(archive, { flags: 'wx' }));
  const digest = createHash('sha256');
  for await (const part of createReadStream(archive)) digest.update(part);
  const result = { archive: path.join(destination, archiveName), sha256: digest.digest('hex'), files: inventory.length, launcherProtocol: 2,
    artifactSha256: artifact.artifactSha256, sourceSha256: artifact.sourceSha256, managedWorker, ...(service && { serviceId, origin: service.origin }), isolationOnly: !service || Boolean(service.testCa) };
  writeFileSync(path.join(stage, 'WINDOWS-PRODUCT.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  for (const file of ['Install-Eremite.ps1', 'Uninstall-Eremite.ps1', 'windows-install-common.ps1', 'Update-Eremite.ps1', 'verify-windows-release.mjs', 'fetch-windows-release.mjs', 'Open-EremiteSlot.ps1']) {
    copyFileSync(path.join(source, 'scripts', file), path.join(stage, file));
  }
  if (existsSync(destination)) throw Error('Another build published to this destination.');
  renameSync(stage, destination);
  published = true;
  console.log(JSON.stringify(result));
} finally {
  if (!published && existsSync(stage) && realpathSync(stage) === stage && path.dirname(stage) === destinationParent && path.basename(stage).startsWith(stagePrefix)) {
    rmSync(stage, { recursive: true });
  }
}

