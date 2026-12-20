// Local synthetic review fixture. No system trust, security settings or deployment changes.
import {randomBytes,randomUUID,X509Certificate,createHash} from 'node:crypto';
import {existsSync,lstatSync,realpathSync,readdirSync,readFileSync,writeSync,openSync,fsyncSync,closeSync,chmodSync} from 'node:fs';
import {spawn,spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import {cloudEnvironment,verifyCloudArtifact,cloudNodeArguments,cloudNodeVersion} from './cloud-start.mjs';
import { directory, privateRoot, rootAclDigest, processDiagnostic, createPrivateDirectory as createPrivateReviewDirectory } from './private-directory.mjs';
export { createPrivateDirectory as createPrivateReviewDirectory, inspectReviewPrivateDirectory } from './private-directory.mjs';
const projectRoot=path.resolve(fileURLToPath(new URL('../',import.meta.url)));
const markerKind='eremite-cloud-synthetic-review';
const fail=code=>{throw Object.assign(new Error(code),{code});};
const uuid=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);
const inside=(root,target)=>{const relative=path.relative(root,target);return relative===''||(!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative));};
function nodeVersion(){if(process.versions.node!==cloudNodeVersion)fail('review_node_version_required');}
function plainFile(filename,maxBytes=65536){
 const root=path.resolve(filename);for(let current=root;;current=path.dirname(current)){const stat=lstatSync(current);if(stat.isSymbolicLink()||(current===root&&(!stat.isFile()||stat.nlink!==1||stat.size>maxBytes||(process.platform!=='win32'&&(stat.mode&0o077)!==0))))fail('review_file_invalid');if(path.dirname(current)===current)break;}
 if(realpathSync(root)!==root)fail('review_file_invalid');return root;
}
const readJson=filename=>JSON.parse(readFileSync(plainFile(filename),'utf8'));
const writeNew=(filename,value)=>{const handle=openSync(filename,'wx',0o600);try{const bytes=Buffer.isBuffer(value)?value:Buffer.from(value);let offset=0;while(offset<bytes.length){const written=writeSync(handle,bytes,offset,bytes.length-offset);if(written<1)fail('review_write_failed');offset+=written;}fsyncSync(handle);}finally{closeSync(handle);}};
const writeJson=(filename,value)=>writeNew(filename,JSON.stringify(value,null,2)+'\n');
function port(value){const number=Number(value);if(!/^[1-9][0-9]*$/u.test(String(value))||!Number.isSafeInteger(number)||number>65535)fail('review_port_invalid');return number;}
function layout(root){return{
 root,configurationFile:path.join(root,'review.json'),markerFile:path.join(root,'.eremite-synthetic-review.json'),dataDirectory:path.join(root,'data'),credentialsDirectory:path.join(root,'credentials'),tlsDirectory:path.join(root,'tls'),keyringFile:path.join(root,'credentials','keys.json'),proxyTokenFile:path.join(root,'credentials','proxy-token'),ownerCredentialsFile:path.join(root,'credentials','owner.json'),caCertificateFile:path.join(root,'tls','ca.crt'),caPrivateKeyFile:path.join(root,'tls','ca.key'),serverCertificateFile:path.join(root,'tls','server.crt'),serverKeyFile:path.join(root,'tls','server.key'),artifactRoot:path.join(projectRoot,'.next-cloud')
};}
function outsideSource(root){if(inside(projectRoot,root)||inside(root,projectRoot))fail('review_root_protected');}
function environment(config){const nativeFile=path.join(config.credentialsDirectory,'native-tools.json');return{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,ComSpec:process.env.ComSpec,EREMITE_RUNTIME_TARGET:'cloud',EREMITE_DATA_DIR:config.dataDirectory,EREMITE_DATASET_ID:config.datasetId,PUBLIC_ORIGIN:config.publicOrigin,EREMITE_CLOUD_KEYS_FILE:config.keyringFile,EREMITE_CLOUD_PROXY_TOKEN_FILE:config.proxyTokenFile,PORT:String(config.cloudPort),...(existsSync(nativeFile)?{EREMITE_NATIVE_REVIEW_EXECUTOR_FILE:plainFile(nativeFile)}:{})};}

function windowsReviewOpenSsl(env, root) {
 const systemDrive=path.parse(process.env.SystemRoot ?? 'C:/Windows').root;
 const programDirs=[...new Set([path.join(systemDrive,'Program Files'),path.resolve('C:/Program Files'),path.resolve('D:/Program Files')])];
 const layouts=[
  ['git-ucrt64',['Git','ucrt64','bin','openssl.exe']],
  ['git-mingw64',['Git','mingw64','bin','openssl.exe']],
  ['standalone',['OpenSSL','bin','openssl.exe']],
 ];
 const candidates=layouts.flatMap(([layout,segments])=>programDirs.map(dir=>({layout,executable:path.join(dir,...segments)})));
 const legacyMingw64Present=candidates.some(candidate=>candidate.layout==='git-mingw64' && existsSync(candidate.executable));
 const failures=[];
 for(const {layout,executable} of candidates){
  if(!existsSync(executable))continue;
  directory(path.dirname(executable));
  const stat=lstatSync(executable);
  if(!stat.isFile() || stat.isSymbolicLink() || realpathSync(executable)!==executable)continue;
  const started=performance.now(),timeoutMs=10000;
  const result=spawnSync(executable,['version'],{cwd:root,env,encoding:'utf8',timeout:timeoutMs,maxBuffer:16384,windowsHide:true});
  const version=/^OpenSSL ([0-9]+\.[0-9]+\.[0-9]+[a-z]?)(?:\s|$)/u.exec(result.stdout ?? '')?.[1];
  if(!result.error && result.status===0 && version){
   if(process.env.CI==='true')console.error(JSON.stringify({event:'review_tls_openssl',layout,version,legacyMingw64Present}));
   return {layout,executable};
  }
  failures.push({layout,...processDiagnostic('openssl-version',result,timeoutMs,started)});
 }
 throw Object.assign(new Error('review_tls_generation_failed'),{code:'review_tls_generation_failed',
  tlsDiagnostic:{operation:'select-openssl',legacyMingw64Present,failures}});
}

/** Generate a two-day private test CA and localhost server certificate; install no trust. */
export function generateReviewTls(tlsDirectory){
 const root=directory(tlsDirectory);privateRoot(root);if(readdirSync(root).length)fail('review_tls_requires_empty_directory');
 const config=path.join(root,'openssl.cnf');writeNew(config,'[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=localhost\n');
 const extensions=path.join(root,'server.ext');writeNew(extensions,'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n');
 const env={SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,ComSpec:process.env.ComSpec,OPENSSL_CONF:config,HOME:root,USERPROFILE:root,TMP:root,TEMP:root};

 const {executable,layout}=process.platform==='win32'?windowsReviewOpenSsl(env,root):{executable:'openssl',layout:'system'};
 const run=(operation,args)=>{
  const started=performance.now(),timeoutMs=30000;
  const result=spawnSync(executable,args,{cwd:root,env,encoding:'utf8',timeout:timeoutMs,maxBuffer:65536,windowsHide:true});
  if(!result.error && result.status===0)return;
  const errorCodes=[...new Set([...(result.stderr ?? '').matchAll(/\berror:([0-9a-f]{8}):/giu)].map(match=>match[1]))].slice(0,8);
  throw Object.assign(new Error('review_tls_generation_failed'),{code:'review_tls_generation_failed',
   tlsDiagnostic:{...processDiagnostic(operation,result,timeoutMs,started),layout,errorCodes}});
 };
 run('create-ca',['req','-x509','-newkey','rsa:2048','-sha256','-days','2','-nodes','-keyout','ca.key','-out','ca.crt','-subj','/CN=Eremite Cloud Synthetic Review CA','-addext','basicConstraints=critical,CA:TRUE','-addext','keyUsage=critical,keyCertSign,cRLSign']);
 run('create-server-request',['req','-new','-newkey','rsa:2048','-nodes','-keyout','server.key','-out','server.csr','-subj','/CN=localhost']);
 run('sign-server-certificate',['x509','-req','-in','server.csr','-CA','ca.crt','-CAkey','ca.key','-CAcreateserial','-out','server.crt','-days','2','-sha256','-extfile','server.ext']);
 if(process.platform!=='win32')for(const name of readdirSync(root))chmodSync(path.join(root,name),0o600);
 return{caCertificateFile:path.join(root,'ca.crt'),serverCertificateFile:path.join(root,'server.crt'),serverKeyFile:path.join(root,'server.key')};
}

export async function prepareReview({root:filename,httpsPort=3443,cloudPort=3009,nativeTools=false}){
 nodeVersion();const root=directory(filename);outsideSource(root);if(readdirSync(root).length)fail('review_requires_empty_root');
 const ports={httpsPort:port(httpsPort),cloudPort:port(cloudPort)};if(ports.httpsPort===ports.cloudPort)fail('review_ports_must_differ');
 const parentAclBefore=rootAclDigest(root);
 const config={formatVersion:1,kind:markerKind,reviewId:randomUUID(),datasetId:randomUUID(),createdAt:new Date().toISOString(),...layout(root),...ports,publicOrigin:'https://localhost:'+ports.httpsPort};
 Object.assign(process.env,environment(config));
 // Consult the existing protected-root registry before creating any instance files.
 const {validateCloudConfiguration}=await import('../src/platform/runtime/target.mjs');
 for(const protectedRoot of validateCloudConfiguration().protectedLocalRoots)if(inside(protectedRoot,root)||inside(root,protectedRoot))fail('review_root_protected');
 const marker={formatVersion:1,kind:markerKind,reviewId:config.reviewId,createdAt:config.createdAt};writeJson(config.markerFile,marker);
 try{
  const permissions={data:createPrivateReviewDirectory(config.dataDirectory),credentials:createPrivateReviewDirectory(config.credentialsDirectory),tls:createPrivateReviewDirectory(config.tlsDirectory)};
  writeJson(config.keyringFile,{activeKeyId:'v1',keys:{v1:randomBytes(32).toString('hex')}});writeNew(config.proxyTokenFile,randomBytes(32).toString('hex'));
  const data=await import('../cloud/runtime/data.mjs');data.provisionCloudRoot();data.initializeCloudRoot();const runtime=data.openCloudRuntime();
  try{
   const {createOwnerMaintenance}=await import('../cloud/identity/identity.mjs');const {loadCloudKeyring}=await import('../cloud/runtime/secrets.mjs');
   const require=createRequire(new URL('../cloud/package.json',import.meta.url));const {TOTP,Secret}=require('otpauth');
   const owner=createOwnerMaintenance(runtime.database,loadCloudKeyring(config.keyringFile,{dataRoot:config.dataDirectory,artifactRoot:projectRoot}));
   const login='review-owner',password=randomBytes(32).toString('base64url');const setup=await owner.provisionOwner({login,password,workspaceName:'Synthetic Review'});
   const totp=new TOTP({algorithm:'SHA1',digits:6,period:30,secret:Secret.fromBase32(setup.secret)}).generate({timestamp:Date.now()-30000});
   writeJson(config.ownerCredentialsFile,{synthetic:true,login,password,authenticator:{secret:setup.secret,uri:setup.uri},recoveryCodes:setup.recoveryCodes,createdAt:config.createdAt});
   if(nativeTools===true||config.httpsPort===39445)writeJson(path.join(config.credentialsDirectory,'native-tools.json'),{reviewId:config.reviewId,userId:setup.userId,workspaceId:setup.workspaceId,publicOrigin:config.publicOrigin,key:randomBytes(32).toString('base64url')});
   // The protected recovery material is synced before acknowledging its retention.
   owner.activateOwner({activationToken:setup.activationToken,totp,recoveryAcknowledged:true});
  }finally{runtime.close();}
  generateReviewTls(config.tlsDirectory);config.permissions=permissions;writeJson(config.configurationFile,config);writeJson(path.join(config.credentialsDirectory,'integrity.json'),{formatVersion:1,reviewId:config.reviewId,configurationSha256:createHash('sha256').update(JSON.stringify(config,null,2)+'\n').digest('hex'),markerSha256:createHash('sha256').update(JSON.stringify(marker,null,2)+'\n').digest('hex')});const parentAclAfter=rootAclDigest(root);if(parentAclBefore!==parentAclAfter)fail('review_parent_acl_changed');writeJson(path.join(root,'verification.json'),{event:'review_preparation_verified',node:process.versions.node,permissions,parentAcl:{unchanged:true,sha256:parentAclAfter},trustInstallation:'NOT EXECUTED',existingAclChanges:'NOT EXECUTED'});loadReviewConfiguration(root);
  return{event:'review_prepared',root:config.root,origin:config.publicOrigin,configurationFile:config.configurationFile,ownerCredentialsFile:config.ownerCredentialsFile,caCertificateFile:config.caCertificateFile,trustInstallation:'NOT EXECUTED'};
 }catch(failure){try{writeJson(path.join(root,'prepare-failure.json'),{event:'review_prepare_failed',code:/^(?:review|cloud|identity)_[a-z0-9_]+$/u.test(failure.code??'')?failure.code:'review_prepare_failed',...(failure.aclDiagnostic ? {aclDiagnostic:failure.aclDiagnostic} : {}),...(failure.tlsDiagnostic ? {tlsDiagnostic:failure.tlsDiagnostic} : {}),occurredAt:new Date().toISOString()});}catch{}throw failure;}
}

/** Validate a prepared, private layout without reading or displaying owner credentials. */
export function loadReviewConfiguration(filename,{desktopArtifact,desktopPredecessor}={}){
 const root=directory(filename);outsideSource(root);const expected=layout(root);privateRoot(directory(expected.dataDirectory));privateRoot(directory(expected.credentialsDirectory));privateRoot(directory(expected.tlsDirectory));const integrity=readJson(path.join(expected.credentialsDirectory,'integrity.json'));if(integrity.formatVersion!==1||integrity.configurationSha256!==createHash('sha256').update(readFileSync(plainFile(expected.configurationFile))).digest('hex')||integrity.markerSha256!==createHash('sha256').update(readFileSync(plainFile(expected.markerFile))).digest('hex'))fail('review_configuration_invalid');const marker=readJson(expected.markerFile);const config=readJson(expected.configurationFile);if(integrity.reviewId!==config.reviewId)fail('review_configuration_invalid');
 if(marker.formatVersion!==1||marker.kind!==markerKind||!uuid(marker.reviewId)||config.formatVersion!==1||config.kind!==markerKind||config.reviewId!==marker.reviewId||!uuid(config.datasetId)||config.createdAt!==marker.createdAt)fail('review_configuration_invalid');
 for(const [name,value]of Object.entries(expected))if(config[name]!==value&&!(desktopArtifact&&name==='artifactRoot'))fail('review_configuration_invalid');
 if(desktopArtifact){
  if(!path.isAbsolute(desktopArtifact)||!path.isAbsolute(config.artifactRoot))fail('review_desktop_artifact_mismatch');
  const desktop=verifyCloudArtifact(desktopArtifact);
  const server=verifyCloudArtifact(config.artifactRoot,{trustedReviewPredecessor:desktopPredecessor});
  if(desktop.artifactSha256!==server.artifactSha256){
   if(server.artifactSha256!==desktopPredecessor?.artifact||server.sourceSha256!==desktopPredecessor?.release)fail('review_desktop_artifact_mismatch');
   config.desktopAwaitingHostUpgrade=true;
  }
  config.artifactRoot=path.resolve(desktopArtifact);
 }
 if(config.httpsPort!==port(config.httpsPort)||config.cloudPort!==port(config.cloudPort)||config.httpsPort===config.cloudPort||config.publicOrigin!=='https://localhost:'+config.httpsPort)fail('review_configuration_invalid');
 for(const destination of [config.dataDirectory,config.credentialsDirectory,config.tlsDirectory])directory(destination);
 for(const file of [config.keyringFile,config.proxyTokenFile,config.ownerCredentialsFile,config.caCertificateFile,config.caPrivateKeyFile,config.serverCertificateFile,config.serverKeyFile])plainFile(file);
 const dataMarker=readJson(path.join(config.dataDirectory,'.eremite-root.json'));
 if(dataMarker.target!=='cloud'||dataMarker.datasetId!==config.datasetId||dataMarker.schemaLineage!=='eremite-cloud-v1')fail('review_configuration_invalid');
 if(!/^[0-9a-f]{64}$/u.test(readFileSync(config.proxyTokenFile,'utf8')))fail('review_configuration_invalid');
 const ca=new X509Certificate(readFileSync(config.caCertificateFile));const server=new X509Certificate(readFileSync(config.serverCertificateFile));
 if(!ca.ca||!server.checkHost('localhost')||!server.checkIP('127.0.0.1')||!server.checkIssued(ca)||!server.verify(ca.publicKey)||Date.parse(server.validFrom)>Date.now()||Date.parse(server.validTo)<=Date.now()||Date.parse(ca.validTo)<=Date.now())fail('review_tls_invalid');
 return Object.freeze(config);
}
function availablePort(portNumber){return new Promise((resolve,reject)=>{const socket=net.createServer();socket.once('error',()=>reject(Object.assign(new Error('review_port_unavailable'),{code:'review_port_unavailable'})));socket.listen({host:'127.0.0.1',port:portNumber,exclusive:true},()=>socket.close(resolve));});}
function health(portNumber){return new Promise(resolve=>{const request=http.get({hostname:'127.0.0.1',port:portNumber,path:'/healthz',agent:false,timeout:1000},response=>{response.resume();resolve(response.statusCode===200);});request.once('error',()=>resolve(false));request.once('timeout',()=>{request.destroy();resolve(false);});});}
export async function stopReviewChild(child){if(!child||!child.pid||child.exitCode!==null||child.signalCode!==null)return;const done=new Promise(resolve=>child.once('exit',resolve));child.kill('SIGTERM');await Promise.race([done,new Promise(resolve=>setTimeout(resolve,5000))]);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await Promise.race([done,new Promise(resolve=>setTimeout(resolve,5000))]);}if(child.exitCode===null&&child.signalCode===null)fail('review_child_stop_failed');}
export async function startReview({root,registration=false}){
 nodeVersion();const config=loadReviewConfiguration(root);verifyCloudArtifact(config.artifactRoot);await Promise.all([availablePort(config.cloudPort),availablePort(config.httpsPort)]);const children=[];
 let hostReady=false,proxyReady=false,hostFailure=false,proxyFailure=false,stopRequested=false,operator;
 let releaseStop;const stopSignal=new Promise(resolve=>{releaseStop=resolve;});const onStop=()=>{stopRequested=true;releaseStop();};
 process.once('SIGINT',onStop);process.once('SIGTERM',onStop);
 try{
  const childEnvironment = environment(config);
  if (registration) childEnvironment.EREMITE_SYNTHETIC_REGISTRATION_REVIEW = config.markerFile;
  const stdio = registration ? ['ignore','pipe','pipe','ipc'] : ['ignore','pipe','pipe'];
  const host=spawn(process.execPath,[...cloudNodeArguments,path.join(config.artifactRoot,'server.js')],{cwd:config.artifactRoot,env:cloudEnvironment(childEnvironment),stdio,windowsHide:true});children.push(host);
  let hostStatus='';host.once('error',()=>{hostFailure=true;});host.stdout.on('data',chunk=>{hostStatus=(hostStatus+String(chunk)).slice(-8192);if(hostStatus.includes('cloud_runtime_ready'))hostReady=true;});host.stderr.resume();
  for(let attempt=0;attempt<150;attempt++){if(stopRequested)return;if(hostFailure||host.exitCode!==null||host.signalCode!==null)fail('review_host_start_failed');if(hostReady&&await health(config.cloudPort))break;if(attempt===149)fail('review_host_start_timeout');await new Promise(resolve=>setTimeout(resolve,200));}
  const proxy=spawn(process.execPath,[fileURLToPath(new URL('./cloud-review-proxy.mjs',import.meta.url)),'--config',config.configurationFile],{cwd:projectRoot,env:{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,ComSpec:process.env.ComSpec},stdio:['ignore','pipe','pipe'],windowsHide:true});children.push(proxy);
  let proxyStatus='';proxy.once('error',()=>{proxyFailure=true;});proxy.stdout.on('data',chunk=>{proxyStatus=(proxyStatus+String(chunk)).slice(-8192);if(proxyStatus.includes('review_https_ready'))proxyReady=true;});proxy.stderr.resume();
  for(let attempt=0;attempt<100;attempt++){if(stopRequested)return;if(proxyFailure||proxy.exitCode!==null||proxy.signalCode!==null)fail('review_proxy_start_failed');if(proxyReady)break;if(attempt===99)fail('review_proxy_start_timeout');await new Promise(resolve=>setTimeout(resolve,100));}
  if (registration) {
   operator = createInterface({ input: process.stdin, terminal: false });
   let pending = false;
   operator.on('line', line => {
    if (line.trim() === 'stop') { onStop(); return; }
    if (line.trim() !== 'mailbox' || pending || !host.connected) return;
    pending = true;
    host.send({ kind: 'drain-synthetic-review-mailbox' }, error => { if (error) pending = false; });
   });
   host.on('message', message => {
    if (!pending || message?.event !== 'synthetic_review_mailbox') return;
    pending = false;
    console.log(JSON.stringify(message));
   });
  }
  console.log(JSON.stringify({event:'review_ready',origin:config.publicOrigin,ownerCredentialsFile:config.ownerCredentialsFile,caCertificateFile:config.caCertificateFile,trustInstallation:'NOT EXECUTED',...(registration?{registration:'synthetic',mailboxCommand:'mailbox'}:{})}));
  await Promise.race([stopSignal,new Promise((_resolve,reject)=>{for(const child of children){if(child.exitCode!==null||child.signalCode!==null){reject(Object.assign(new Error('review_child_exited'),{code:'review_child_exited'}));return;}child.once('error',()=>reject(Object.assign(new Error('review_child_spawn_failed'),{code:'review_child_spawn_failed'})));child.once('exit',()=>reject(Object.assign(new Error('review_child_exited'),{code:'review_child_exited'})));}})]);
 }finally{operator?.close();process.removeListener('SIGINT',onStop);process.removeListener('SIGTERM',onStop);for(const child of children.reverse())await stopReviewChild(child);}
}
async function main(){
 nodeVersion();const command=process.argv[2];if(!['prepare','start'].includes(command))fail('review_command_invalid');const options={};
 if(command==='start' && !process.argv.slice(3).includes('--root')) {
  const { startDevelopment } = await import('./development.mjs');
  return startDevelopment({ projectRoot, prepareReview, startReview, args:process.argv.slice(3) });
 }
 const allowed = command === 'prepare' ? ['--root','--https-port','--cloud-port','--native-tools'] : ['--root','--registration'];
 for(let index=3;index<process.argv.length;index+=2){const name=process.argv[index],value=process.argv[index+1];if(!allowed.includes(name)||!value||Object.hasOwn(options,name))fail('review_command_invalid');options[name]=value;}
 if(!options['--root']||(options['--registration']!==undefined&&options['--registration']!=='synthetic')||(options['--native-tools']!==undefined&&options['--native-tools']!=='synthetic'))fail('review_command_invalid');
 if(command==='prepare')console.log(JSON.stringify(await prepareReview({root:options['--root'],httpsPort:options['--https-port']??3443,cloudPort:options['--cloud-port']??3009,nativeTools:options['--native-tools']==='synthetic'})));else await startReview({root:options['--root'],registration:options['--registration']==='synthetic'});
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(failure=>{console.error(JSON.stringify({error:/^(?:review|cloud|identity)_[a-z0-9_]+$/u.test(failure.code??'')?failure.code:'review_operation_failed',...(failure.aclDiagnostic ? {aclDiagnostic:failure.aclDiagnostic} : {}),...(failure.tlsDiagnostic ? {tlsDiagnostic:failure.tlsDiagnostic} : {})}));process.exitCode=1;});
