import assert from 'node:assert/strict';
import { randomBytes,randomUUID,createHash } from 'node:crypto';
import { mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn,spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath,pathToFileURL } from 'node:url';
import { cloudEnvironment,verifyCloudArtifact,cloudNodeArguments } from '../scripts/cloud-start.mjs';
import { checkStandaloneNativeFiles } from './native-standalone-files.mjs';

const project=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const artifactArgument=process.argv.indexOf('--artifact');
if(artifactArgument>=0&&(!process.argv[artifactArgument+1]||process.argv[artifactArgument+1].startsWith('--')||process.argv.lastIndexOf('--artifact')!==artifactArgument))throw Error('cloud_http_artifact_argument_invalid');
const artifact=path.resolve(artifactArgument<0?path.join(project,'.next-cloud'):process.argv[artifactArgument+1]);
const fixtureProject=artifactArgument<0?project:artifact;
const artifactIdentity=verifyCloudArtifact(artifact);console.log(JSON.stringify({event:'cloud_http_artifact',artifactSha256:artifactIdentity.artifactSha256,sourceSha256:artifactIdentity.sourceSha256,phase:artifactIdentity.phase}));
const temporary=mkdtempSync(path.join(tmpdir(),'eremite-cloud-http-'));
const dataRoot=path.join(temporary,'synthetic-cloud'); mkdirSync(dataRoot);
const dataset=randomUUID(),proxyToken=randomBytes(32).toString('hex');
const keyFile=path.join(temporary,'keys.json'),proxyFile=path.join(temporary,'proxy-token');
writeFileSync(keyFile,JSON.stringify({activeKeyId:'v1',keys:{v1:randomBytes(32).toString('hex')}}),{mode:0o600});
writeFileSync(proxyFile,proxyToken,{mode:0o600});
const password='synthetic cloud owner password 2026';
const origin='https://cloud.example.test';
const serverSocket=net.createServer();await new Promise(resolve=>serverSocket.listen(0,'127.0.0.1',resolve));
const port=serverSocket.address().port;await new Promise(resolve=>serverSocket.close(resolve));
const environment=cloudEnvironment({SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,ComSpec:process.env.ComSpec,EREMITE_RUNTIME_TARGET:'cloud',EREMITE_DATA_DIR:dataRoot,EREMITE_DATASET_ID:dataset,PUBLIC_ORIGIN:origin,EREMITE_CLOUD_KEYS_FILE:keyFile,EREMITE_CLOUD_PROXY_TOKEN_FILE:proxyFile,PORT:String(port)});
const dataModule=pathToFileURL(path.join(fixtureProject,'cloud/runtime/data.mjs')).href;
const identityModule=pathToFileURL(path.join(fixtureProject,'cloud/identity/identity.mjs')).href;
const secretModule=pathToFileURL(path.join(fixtureProject,'cloud/runtime/secrets.mjs')).href;
const otpModule=pathToFileURL(path.join(fixtureProject,'cloud/node_modules/otpauth/dist/otpauth.node.cjs')).href;
const setup=path.join(temporary,'setup.mjs');
writeFileSync(setup,`import fs from 'node:fs';import {DatabaseSync} from 'node:sqlite';import {TOTP,Secret} from ${JSON.stringify(otpModule)};
import * as data from ${JSON.stringify(dataModule)};import {createIdentity,createOwnerMaintenance} from ${JSON.stringify(identityModule)};import {loadCloudKeyring} from ${JSON.stringify(secretModule)};
data.provisionCloudRoot();data.initializeCloudRoot();const runtime=data.openCloudRuntime();const db=runtime.database;const keyring=loadCloudKeyring(process.env.EREMITE_CLOUD_KEYS_FILE,{dataRoot:process.env.EREMITE_DATA_DIR});const id=createIdentity(db,keyring);const maintenance=createOwnerMaintenance(db,keyring);
const password=${JSON.stringify(password)};const first=await maintenance.provisionOwner({login:'owner',password});const otp=(secret)=>new TOTP({secret:Secret.fromBase32(secret),digits:6,period:30}).generate({timestamp:Date.now()-30000});maintenance.activateOwner({activationToken:first.activationToken,totp:otp(first.secret),recoveryAcknowledged:true});
// A second private owner is fixture-only. The product's offline owner initializer rejects it.
const fixture=new DatabaseSync(${JSON.stringify(path.join(temporary,'second-fixture.sqlite'))});fixture.exec('PRAGMA foreign_keys=ON');if(fixture.prepare('PRAGMA foreign_keys').get().foreign_keys!==1)throw Error('fixture_fk');fixture.exec(fs.readFileSync(${JSON.stringify(path.join(fixtureProject,'cloud/identity/schema.sql'))},'utf8'));const secondIdentity=createIdentity(fixture,keyring);const secondMaintenance=createOwnerMaintenance(fixture,keyring);const second=await secondMaintenance.provisionOwner({login:'other',password});secondMaintenance.activateOwner({activationToken:second.activationToken,totp:otp(second.secret),recoveryAcknowledged:true});const challenge=await secondIdentity.beginLogin({login:'other',password,ip:'127.0.0.2'});const session=secondIdentity.completeChallenge({challengeToken:challenge.challengeToken,totp:new TOTP({secret:Secret.fromBase32(second.secret),digits:6,period:30}).generate(),ip:'127.0.0.2'});
db.exec('BEGIN IMMEDIATE');try{for(const table of ['identity_private_spaces','accounts','workspaces','memberships','identity_account_access','identity_recovery_codes','identity_enrollments','identity_sessions']){for(const row of fixture.prepare('SELECT * FROM '+table).all()){const fields=Object.keys(row);db.prepare('INSERT INTO '+table+'('+fields.join(',')+') VALUES('+fields.map(()=>'?').join(',')+')').run(...Object.values(row));}}db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}
// Test-only fault injection is installed offline, before the real Host opens the synthetic root.
// There is no runtime fault endpoint or production implementation branch.
db.exec("CREATE TRIGGER fixture_relation_failure BEFORE INSERT ON action_content_items WHEN EXISTS (SELECT 1 FROM content_items WHERE workspace_id=NEW.workspace_id AND id=NEW.content_item_id AND title='__fixture_relation_failure__') BEGIN SELECT RAISE(ABORT,'fixture_relation_failure'); END");
fixture.close();runtime.close();process.stdout.write(JSON.stringify({first,second:{userId:second.userId,workspaceId:second.workspaceId,sessionToken:session.sessionToken,csrfToken:session.csrfToken}}));`);
const setupResult=spawnSync(process.execPath,[setup],{env:environment,encoding:'utf8',windowsHide:true,timeout:30000});
assert.equal(setupResult.status,0,'isolated owner fixture setup failed: '+setupResult.stderr);
const fixture=JSON.parse(setupResult.stdout);
const otp=await import(otpModule);
const metrics=[],bodyReaders=[],sqlFailures=[],observerCheckpoints=new Map();
const hook=path.join(temporary,'observe.mjs');
writeFileSync(hook,`import crypto from 'node:crypto';import {syncBuiltinESMExports} from 'node:module';import {getHeapStatistics} from 'node:v8';let running=0,peak=0,calls=0,unadmitted=0,sessionTouches=0,coreBodyReads=0,fileAdmissions=0;const native=crypto.scrypt;crypto.scrypt=function(...args){const gate=globalThis[Symbol.for('eremite.cloud.identity.scrypt.v1')];if(!gate||gate.running<1||gate.running>2)unadmitted++;running++;peak=Math.max(peak,running);calls++;const callback=args.pop();return native.call(this,...args,(...result)=>{running--;callback(...result);});};syncBuiltinESMExports();const sqlite=await import('node:sqlite');const nativePrepare=sqlite.DatabaseSync.prototype.prepare,nativeExec=sqlite.DatabaseSync.prototype.exec;const reportSql=(error,operation,sql)=>{if(process.send)process.send({kind:'sql-failure',operation,code:error.code??null,errcode:error.errcode??null,message:String(error.message).slice(0,500),sql:String(sql).slice(0,1500)});};sqlite.DatabaseSync.prototype.prepare=function(sql){const statement=nativePrepare.call(this,sql);for(const operation of ['run','get','all']){const native=statement[operation];statement[operation]=function(...args){try{const result=native.apply(this,args);if(operation==='run'&&sql==='UPDATE identity_sessions SET last_seen=? WHERE id=? AND revoked_at IS NULL')sessionTouches++;if(operation==='run'&&sql.startsWith('INSERT INTO file_operations'))fileAdmissions++;return result;}catch(error){reportSql(error,operation,sql);throw error;}};}return statement;};sqlite.DatabaseSync.prototype.exec=function(sql){try{return nativeExec.call(this,sql);}catch(error){reportSql(error,'exec',sql);throw error;}};const bodyStreams=new WeakMap();const nativeBody=Object.getOwnPropertyDescriptor(Request.prototype,'body');Object.defineProperty(Request.prototype,'body',{...nativeBody,get(){const stream=nativeBody.get.call(this);if(stream&&new URL(this.url).pathname==='/api/core/projects/create')bodyStreams.set(stream,'/api/core/projects/create');return stream;}});const nativeReader=ReadableStream.prototype.getReader;ReadableStream.prototype.getReader=function(...args){const reader=nativeReader.apply(this,args);if(bodyStreams.has(this))coreBodyReads++;if(bodyStreams.has(this)&&process.send)process.send({kind:'core-body-reader',path:bodyStreams.get(this)});return reader;};const timer=setInterval(()=>{const gate=globalThis[Symbol.for('eremite.cloud.identity.scrypt.v1')];const memory=process.memoryUsage();if(process.send)process.send({kind:'metrics',running,peak,calls,unadmitted,rss:memory.rss,heapUsed:memory.heapUsed,heapTotal:memory.heapTotal,external:memory.external,arrayBuffers:memory.arrayBuffers,heapLimitBytes:getHeapStatistics().heap_size_limit,maxRSS:process.resourceUsage().maxRSS*1024,gate:gate?{running:gate.running,queued:gate.queue.length,peakRunning:gate.peakRunning,peakQueued:gate.peakQueued,submitted:gate.submitted}:null});},100);timer.unref();process.on('message',value=>{if(value==='stop')process.exit(0);else if(value?.observerCheckpoint)process.send?.({kind:'observer-checkpoint',id:value.observerCheckpoint,sessionTouches,bodyReads:coreBodyReads,fileAdmissions});});`);
let server,checks=0;let output='';let databaseEvidence,maintenanceControl,testFailure;

function observeBoundary(){
 const id=randomUUID();return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{observerCheckpoints.delete(id);reject(Error('observer checkpoint timeout'));},5000);observerCheckpoints.set(id,value=>{clearTimeout(timer);resolve(value);});server.send({observerCheckpoint:id});});
}

function request(route,{method='GET',body,headers={},trusted=true,clientRelease=artifactIdentity.sourceSha256}={}){
 return new Promise((resolve,reject)=>{
  const content=body===undefined?undefined:JSON.stringify(body);
  const defaults=trusted?{Host:'cloud.example.test','X-Forwarded-Host':'cloud.example.test','X-Forwarded-Proto':'https','X-Forwarded-Port':'443','X-Forwarded-For':'127.0.0.1','X-Eremite-Proxy-Token':proxyToken}:{};
  const call=http.request({hostname:'127.0.0.1',port,path:route,method,headers:{...defaults,...(method==='POST'&&clientRelease!==null?{'X-Eremite-Client-Release':clientRelease}:{}),...(content===undefined?{}:{Origin:origin,'Content-Type':'application/json','Content-Length':Buffer.byteLength(content)}),...headers}},res=>{const chunks=[];res.on('data',v=>chunks.push(v));res.on('end',()=>{const raw=Buffer.concat(chunks).toString('utf8');let json;try{json=JSON.parse(raw);}catch{}resolve({status:res.statusCode,headers:res.headers,json,raw});});});call.on('error',reject);call.setTimeout(15000,()=>call.destroy(Error('request_timeout')));if(content!==undefined)call.write(content);call.end();
 });
}
function binaryRequest(route,{method='POST',bytes,headers={},clientRelease=artifactIdentity.sourceSha256}={}){return new Promise((resolve,reject)=>{const call=http.request({hostname:'127.0.0.1',port,path:route,method,headers:{Host:'cloud.example.test','X-Forwarded-Host':'cloud.example.test','X-Forwarded-Proto':'https','X-Forwarded-Port':'443','X-Forwarded-For':'127.0.0.1','X-Eremite-Proxy-Token':proxyToken,...(method==='POST'?{Origin:origin,...(clientRelease===null?{}:{'X-Eremite-Client-Release':clientRelease})}:{}),...(bytes===undefined?{}:{'Content-Length':bytes.length}),...headers}},res=>{const chunks=[];res.on('data',value=>chunks.push(value));res.on('end',()=>{const body=Buffer.concat(chunks),raw=body.toString('utf8');let json;try{json=JSON.parse(raw);}catch{}resolve({status:res.statusCode,headers:res.headers,bytes:body,raw,json});});});call.on('error',reject);call.setTimeout(30000,()=>call.destroy(Error('file_http_timeout')));if(bytes!==undefined)call.write(bytes);call.end();});}
const expect=(actual,expected,label)=>{checks++;assert.equal(actual,expected,label);};
async function openMaintenanceControl(){
 const filename=path.join(temporary,'maintenance-control.mjs');writeFileSync(filename,`import {openCloudOperationalConnection} from ${JSON.stringify(dataModule)};const runtime=openCloudOperationalConnection({purpose:'inspect'});process.on('message',message=>{try{if(message.close){runtime.close();process.send({id:message.id,ok:true},()=>process.exit(0));return;}runtime.withWriterLease(()=>{const db=runtime.database;db.exec('BEGIN IMMEDIATE');try{db.prepare('UPDATE cloud_runtime_control SET maintenance=?,reason=?,changed_at_ms=? WHERE singleton=1').run(message.value,'isolated HTTP maintenance test',Date.now());db.exec('COMMIT');}catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}});process.send({id:message.id,ok:true});}catch(error){process.send({id:message.id,ok:false,code:error.code??'maintenance_control_failed'});}});process.send({ready:true});`);
 const child=spawn(process.execPath,[filename],{env:environment,cwd:temporary,stdio:['ignore','ignore','pipe','ipc'],windowsHide:true});let stderr='',sequence=0;const waiting=new Map();let readyResolve,readyReject;const ready=new Promise((resolve,reject)=>{readyResolve=resolve;readyReject=reject;});child.stderr.on('data',chunk=>{stderr+=chunk;});child.on('message',message=>{if(message.ready)readyResolve();else{const pending=waiting.get(message.id);if(!pending)return;waiting.delete(message.id);clearTimeout(pending.timer);if(message.ok)pending.resolve();else pending.reject(Error(message.code));}});child.once('exit',code=>{readyReject(Error('maintenance control exited '+code+': '+stderr));for(const pending of waiting.values()){clearTimeout(pending.timer);pending.reject(Error('maintenance control exited'));}waiting.clear();});
 let readyTimer;try{await Promise.race([ready,new Promise((_,reject)=>{readyTimer=setTimeout(()=>reject(Error('maintenance control startup timeout: '+stderr)),15000);})]);}finally{clearTimeout(readyTimer);}
 const command=value=>new Promise((resolve,reject)=>{const id=++sequence,timer=setTimeout(()=>{waiting.delete(id);reject(Error('maintenance control command timeout'));},15000);waiting.set(id,{resolve,reject,timer});child.send({id,...value});});
 let closed=false;return{set:value=>command({value}),async close(){if(closed)return;closed=true;await command({close:true});}};
}

async function startHost(){
 output='';
 server=spawn(process.execPath,[...cloudNodeArguments,'--import',pathToFileURL(hook).href,path.join(artifact,'server.js')],{env:environment,cwd:temporary,stdio:['ignore','pipe','pipe','ipc'],windowsHide:true});
 server.stdout.on('data',c=>{output+=c;});server.stderr.on('data',c=>{output+=c;});server.on('message',value=>{if(value.kind==='observer-checkpoint'){const callback=observerCheckpoints.get(value.id);if(callback){observerCheckpoints.delete(value.id);callback(value);}return;}if(value.kind==='metrics')metrics.push(value);if(value.kind==='core-body-reader')bodyReaders.push(value);if(value.kind==='sql-failure')sqlFailures.push(value);});
 let ready=false;for(let n=0;n<150;n++){if(server.exitCode!==null)break;try{ready=(await request('/healthz',{trusted:false})).status===200;if(ready)break;}catch{}await new Promise(resolve=>setTimeout(resolve,100));}
 assert.ok(ready,'real Cloud standalone did not become ready: '+output);
}
async function stopHost(){
 if(server&&server.exitCode===null){const exited=new Promise(resolve=>server.once('exit',resolve));server.send('stop');await Promise.race([exited,new Promise(resolve=>setTimeout(resolve,10000))]);if(server.exitCode===null){server.kill();await exited;}}
}
try{
 await startHost();
 await new Promise(resolve=>setTimeout(resolve,150));
 expect(metrics.at(-1)?.heapLimitBytes,159383552,'actual initial Host V8 heap limit');

 const publicPage=await request('/');expect(publicPage.status,200,'public website is the root entry');expect(publicPage.raw.includes('href="/login"'),true,'the public site links to actual sign-in');expect(publicPage.raw.includes('id="login-form"'),false,'homepage does not render credential inputs');expect(publicPage.headers['cache-control'],'no-store, private','HTML is never an offline cached document');
 const signupPage=await request('/register');expect(signupPage.status,200,'registration route is publicly discoverable');
 const loginPage=await request('/login');expect(loginPage.status,200,'dedicated sign-in route');expect(loginPage.raw.includes('data-eremite-release="'+artifactIdentity.sourceSha256+'"'),true,'sign-in binds actual source release');expect(loginPage.raw.includes('id="login-form"'),true,'sign-in uses the real login form');expect(loginPage.headers['cache-control'],'no-store, private','sign-in HTML stays out of the cache');
 const hero=await request('/assets/eremite-product-hero.webp',{method:'HEAD'});expect(hero.status,200,'website product image is part of the artifact');expect(hero.headers['content-type'],'image/webp','product image media type');expect(hero.raw,'','product image HEAD has no body');
 for(const font of ['eremite-display.woff2','eremite-text.woff2']){
  const resource=await request('/assets/'+font,{method:'HEAD'});expect(resource.status,200,'approved same-origin website font');expect(resource.headers['content-type'],'font/woff2','website font media type');expect(resource.raw,'','font HEAD has no body');
 }
 const manifest=await request('/manifest.webmanifest?v='+artifactIdentity.sourceSha256);expect(manifest.status,200,'online PWA manifest');expect(manifest.json.id,'/','stable PWA identity');expect(manifest.json.scope,'/','same-origin PWA scope');expect(manifest.json.display,'standalone','standalone presentation');expect(manifest.headers['content-type'].startsWith('application/manifest+json'),true,'manifest MIME');
 const worker=await request('/service-worker.js');expect(worker.status,200,'service worker online entry');expect(worker.headers['service-worker-allowed'],'/','worker scope');expect(worker.headers['cache-control'],'no-store, private','worker script update is network checked');expect(worker.raw.includes('__EREMITE_'),false,'worker placeholders replaced from actual artifact');expect(worker.raw.includes(artifactIdentity.sourceSha256),true,'worker bound to actual release');
 for(const asset of ['/assets/cloud.js','/assets/cloud.css','/assets/pwa.js','/assets/icon.svg']){const value=await request(asset+'?v='+artifactIdentity.sourceSha256);expect(value.status,200,'versioned public resource '+asset);expect(value.headers['x-eremite-public-asset'],artifactIdentity.sourceSha256,'explicit public asset marker');expect(value.headers['x-eremite-asset-sha256'],createHash('sha256').update(value.raw).digest('hex'),'actual delivered static digest');expect(value.headers['cache-control'],'no-store, private','ordinary HTTP cache remains disabled');}
 const wrongAsset=await request('/assets/cloud.js?v='+'0'.repeat(64));expect(wrongAsset.status,409,'old-version static URL never serves different bytes');expect(wrongAsset.json.code,'cloud_client_stale','old asset error');expect((await request('/assets/cloud.js?v='+artifactIdentity.sourceSha256+'&account=private')).status,400,'extra static cache-key fields rejected');expect((await request('/assets/cloud.css?v='+artifactIdentity.sourceSha256,{method:'HEAD'})).raw,'','public HEAD does not send a body');
 const assetBase='/assets/release/'+artifactIdentity.sourceSha256+'/';
 const workspace=await request('/workspace');
 expect(workspace.raw.includes(assetBase+'unified-app.mjs'),true,'Workspace entry is release scoped');
 for(const filename of ['unified-app.mjs','unified-core.mjs','replica.mjs','file-viewer.js','pdf.mjs','pdf.worker.mjs']){
  const scoped=await request(assetBase+filename);
  expect(scoped.status,200,'scoped asset '+filename);
  expect(scoped.headers['x-eremite-public-asset'],artifactIdentity.sourceSha256,'scoped asset release');
  expect(scoped.headers['x-eremite-asset-sha256'],createHash('sha256').update(scoped.raw).digest('hex'),'scoped asset bytes');
 }
 expect((await request('/assets/release/'+'0'.repeat(64)+'/unified-core.mjs')).status,409,'foreign release graph never maps to current bytes');
 expect((await request(assetBase+'unified-core.mjs?extra=' )).status,400,'scoped assets forbid query variants');
 expect((await request(assetBase+'build-info.json')).status,403,'scoped prefix does not serve arbitrary files');
 expect((await request('/assets/unified-core.mjs')).status,409,'unversioned graph cannot mix with a scoped entry');

 expect((await request('/api/session',{trusted:false})).status,401,'untrusted direct request rejected');
 expect((await request('/api/session')).status,401,'missing session rejected');
 expect((await request('/api/auth/login',{method:'POST',body:{login:'owner',password},headers:{Origin:'null'}})).status,403,'null Origin rejected');
 expect((await request('/api/auth/login',{method:'POST',body:{login:'owner',password},headers:{Origin:'https://evil.test'}})).status,403,'foreign Origin rejected');
 expect((await request('/api/auth/login',{method:'POST',body:{login:'owner',password},headers:{'X-Forwarded-For':'127.0.0.1, 10.0.0.1'}})).status,400,'forged multi-hop source rejected');
 expect((await request('/api/auth/login',{method:'POST',body:{login:'owner',password,workspaceId:fixture.second.workspaceId}})).status,400,'client Workspace rejected');
 expect((await request('/api/auth/register',{method:'POST',body:{login:'takeover',password}})).status,403,'public registration unavailable');
 expect((await request('/api/auth/activate',{method:'POST',body:{}})).status,403,'offline activation unavailable online');
 const login=await request('/api/auth/login',{method:'POST',body:{login:'owner',password}});expect(login.status,200,'password challenge');
 const totp=new otp.TOTP({secret:otp.Secret.fromBase32(fixture.first.secret),digits:6,period:30}).generate();
 const authenticated=await request('/api/auth/challenge',{method:'POST',body:{challengeToken:login.json.challengeToken,totp}});expect(authenticated.status,200,'real password plus MFA login');
 const cookie=authenticated.headers['set-cookie']?.[0];assert.match(cookie,/^__Host-eremite_session=[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=604800$/u);checks++;
 const authHeaders={Cookie:cookie.split(';')[0],'X-Eremite-CSRF':authenticated.json.csrfToken};
 const secondHeaders={Cookie:'__Host-eremite_session='+fixture.second.sessionToken,'X-Eremite-CSRF':fixture.second.csrfToken};
 expect(authenticated.json.sessionToken,undefined,'session token excluded from JSON');
 expect((await request('/api/auth/challenge',{method:'POST',body:{challengeToken:login.json.challengeToken,totp}})).status,401,'MFA challenge replay');
 const replayLogin=await request('/api/auth/login',{method:'POST',body:{login:'owner',password}});expect(replayLogin.status,200,'fresh password challenge');
 expect((await request('/api/auth/challenge',{method:'POST',body:{challengeToken:replayLogin.json.challengeToken,totp}})).status,401,'successful MFA step replay');
 const session=await request('/api/session',{headers:authHeaders});expect(session.status,200,'authenticated session resolution');expect(session.json.csrfToken,authenticated.json.csrfToken,'session-bound CSRF');

 const initialBoundary=await observeBoundary();expect(initialBoundary.sessionTouches>0,true,'real SQL observer sees normal authenticated last_seen writes');
 for(const clientRelease of [null,'old-client-release']){const before=await observeBoundary();const rejected=await request('/api/core/projects/create',{method:'POST',body:{name:'stale-client-must-not-write'},headers:authHeaders,clientRelease});const after=await observeBoundary();expect(rejected.status,409,'stale/missing build POST rejected');expect(rejected.json.code,'cloud_client_stale','explicit stale build code');expect(after.bodyReads,before.bodyReads,'stale build rejected before body reader');expect(after.sessionTouches,before.sessionTouches,'stale build rejected before identity touch');}
 expect((await request('/api/session',{headers:{Cookie:authHeaders.Cookie,'X-Eremite-Client-Release':'old'}})).status,200,'GET authorization does not depend on client release');
 expect((await request('/api/core/search/search?query=stale-client-must-not-write&types=project',{headers:authHeaders})).json.total,0,'stale write creates no business entity');
 const beforeFile=await observeBoundary(),staleFile=await binaryRequest('/api/files/upload',{bytes:Buffer.from('synthetic stale input'),clientRelease:null,headers:{Cookie:authHeaders.Cookie,'X-Eremite-CSRF':authHeaders['X-Eremite-CSRF'],'Content-Type':'application/octet-stream','Idempotency-Key':randomUUID(),'X-Eremite-File-Name':'stale.txt'}}),afterFile=await observeBoundary();expect(staleFile.status,409,'missing-build upload rejected');expect(staleFile.json.code,'cloud_client_stale','upload build error');expect(afterFile.sessionTouches,beforeFile.sessionTouches,'stale upload never touches identity');expect(afterFile.fileAdmissions,beforeFile.fileAdmissions,'stale upload never journals admission');

 expect(session.headers['cache-control'],'no-store, private','private responses no cache');assert.ok(session.headers['content-security-policy']);checks++;
 // P2 Core: all requests below use this built standalone Host and its real SQLite root.
 // The second private identity exists only in the offline fixture above.
 const coreChecksStart=checks;
 const coreRead=(owner,operation,input={},headers=authHeaders)=>{
  const query=new URLSearchParams();
  for(const [key,value] of Object.entries(input))query.set(key,Array.isArray(value)?value.join(','):String(value));
  return request('/api/core/'+owner+'/'+operation+(query.size?'?'+query:''),{headers});
 };
 const coreWrite=(owner,operation,body,headers=authHeaders)=>request('/api/core/'+owner+'/'+operation,{method:'POST',body,headers});
 function safeProjection(result,label){
  const forbidden=new Set(['workspace_id','password','password_record','token_digest','mfa_cipher','csrf_salt','key_version','storage_key','file_body','body','data_root','keyring','sessionToken']);
  const visit=value=>{
   if(Array.isArray(value)){value.forEach(visit);return;}
   if(value&&typeof value==='object')for(const [key,item]of Object.entries(value)){assert.ok(!forbidden.has(key),label+' exposed '+key);visit(item);}
  };
  visit(result.json);assert.ok(!result.raw.includes(password)&&!result.raw.includes(fixture.first.secret)&&!result.raw.includes(proxyToken),label+' exposed fixture secret');
  assert.ok(!/[A-Za-z]:\\|\/Users\/|\/tmp\//u.test(result.raw),label+' exposed physical path');checks+=3;
 }
 async function readCore(owner,operation,input={},headers=authHeaders){
  const result=await coreRead(owner,operation,input,headers);expect(result.status,200,owner+'/'+operation);safeProjection(result,owner+'/'+operation);return result.json;
 }
 async function writeCore(owner,operation,input,headers=authHeaders){
  const result=await coreWrite(owner,operation,input,headers);expect(result.status,200,owner+'/'+operation);safeProjection(result,owner+'/'+operation);return result.json;
 }
 let projectA=await writeCore('projects','create',{name:'HTTP A Project',description:'HTTP organization'});
 let targetProject=await writeCore('projects','create',{name:'HTTP Target'});
 const projectB=await writeCore('projects','create',{name:'HTTP B secret project'},secondHeaders);
 expect((await coreRead('projects','list',{},{})).status,401,'core read requires identity');
 expect((await coreWrite('projects','create',{name:'no csrf'},{Cookie:authHeaders.Cookie})).status,403,'core write requires CSRF');
 expect((await coreWrite('projects','create',{name:'bad csrf'},{...authHeaders,'X-Eremite-CSRF':'wrong'})).status,403,'core invalid CSRF');
 expect((await coreWrite('projects','create',{name:'bad origin'},{...authHeaders,Origin:'https://evil.test'})).status,403,'core exact Origin');
 expect((await coreWrite('projects','create',{name:'forged owner',workspaceId:fixture.second.workspaceId})).status,400,'client Workspace write rejected');
 expect((await coreRead('projects','list',{workspaceId:fixture.second.workspaceId})).status,400,'client Workspace query rejected');
 expect((await coreRead('projects','get',{id:projectB.id})).status,404,'foreign Project detail returns 404');
 expect((await coreWrite('projects','update',{id:projectB.id,expectedRevision:1,name:'stolen'})).status,404,'foreign Project mutation returns 404');
 expect((await coreWrite('projects','create',{name:'http a project'})).status,409,'same Workspace normalized Project name conflict');
 let page=await readCore('projects','list',{limit:1});expect(page.total,2,'Project count scopes before pagination');assert.ok(page.nextCursor);checks++;
 expect((await coreRead('projects','list',{limit:1,cursor:page.nextCursor},secondHeaders)).status,400,'foreign Workspace Project cursor rejected');
 expect((await coreRead('projects','list',{limit:1,cursor:page.nextCursor,includeArchived:true})).status,400,'Project cursor bound to filters');
 const nextProjects=await readCore('projects','list',{limit:1,cursor:page.nextCursor});expect(nextProjects.items.length,1,'Project keyset next page');expect(nextProjects.items[0].id===page.items[0].id,false,'Project keyset has no duplicate');
 projectA=await writeCore('projects','pin',{id:projectA.id,expectedRevision:projectA.revision,pinned:true});
 projectA=await writeCore('projects','update',{id:projectA.id,expectedRevision:projectA.revision,name:'HTTP A Project edited',description:'Updated by real HTTP'});
 let rootFolder=await writeCore('folders','create',{projectId:projectA.id,name:'HTTP Root'});
 let childFolder=await writeCore('folders','create',{projectId:projectA.id,parentId:rootFolder.id,name:'HTTP Child'});
 const foreignFolder=await writeCore('folders','create',{projectId:projectB.id,name:'HTTP B secret folder'},secondHeaders);
 expect((await coreRead('folders','get',{id:foreignFolder.id})).status,404,'foreign Folder detail returns 404');
 expect((await coreRead('folders','list',{projectId:projectB.id})).status,404,'foreign Project Folder selector returns 404');
 expect((await coreWrite('folders','create',{projectId:projectB.id,name:'foreign target'})).status,404,'foreign Folder Project rejected');
 expect((await coreWrite('folders','create',{projectId:targetProject.id,parentId:rootFolder.id,name:'wrong pair'})).status,400,'wrong same-Workspace Folder Project pairing rejected');
 expect((await readCore('folders','list',{projectId:projectA.id})).total,2,'Folder list count');
 expect((await readCore('folders','get',{id:childFolder.id})).name,'HTTP Child','Folder detail');
 expect((await readCore('folders','breadcrumbs',{id:childFolder.id})).map(row=>row.id).join(','),[rootFolder.id,childFolder.id].join(','),'Folder breadcrumbs');
 childFolder=await writeCore('folders','rename',{id:childFolder.id,expectedRevision:childFolder.revision,name:'HTTP Child edited'});
 expect((await coreWrite('folders','move',{id:rootFolder.id,expectedRevision:rootFolder.revision,targetProjectId:projectA.id,targetParentId:childFolder.id})).status,409,'Folder cycle rejected');
 let alpha=await writeCore('inbox','create',{title:'HTTP alpha unique_2026',url:'https://example.test/alpha',projectId:projectA.id,folderId:childFolder.id});
 let spare=await writeCore('inbox','create',{title:'HTTP spare',url:'https://example.test/spare'});
 const faultSource=await writeCore('inbox','create',{title:'__fixture_relation_failure__',url:'https://example.test/relation-failure'});
 const secretContent=await writeCore('inbox','create',{title:'HTTP B private content',url:'https://example.test/B',projectId:projectB.id,folderId:foreignFolder.id},secondHeaders);
 expect((await coreRead('inbox','get',{id:secretContent.id})).status,404,'foreign Content detail returns 404');
 expect((await coreRead('inbox','list',{projectId:projectB.id})).status,404,'foreign Project Content selector returns 404');
 expect((await coreWrite('inbox','create',{title:'foreign Folder',url:'https://example.test/',projectId:projectA.id,folderId:foreignFolder.id})).status,404,'foreign Content Folder target rejected');
 expect((await coreWrite('inbox','create',{title:'wrong pair',url:'https://example.test/',projectId:targetProject.id,folderId:childFolder.id})).status,400,'wrong same-Workspace Content Project/Folder pairing rejected');
 expect((await coreWrite('inbox','create',{title:'unsafe URL',url:'javascript:alert(1)'})).status,400,'link protocols restricted');
 alpha=await writeCore('inbox','update',{id:alpha.id,expectedRevision:alpha.revision,title:'HTTP alpha unique_2026 edited',status:'inbox'});
 expect((await coreWrite('inbox','update',{id:alpha.id,expectedRevision:alpha.revision,title:'premature processed',status:'processed'})).status,400,'metadata cannot bypass Inbox process');
 alpha=await writeCore('inbox','process',{id:alpha.id,expectedRevision:alpha.revision});expect(alpha.status,'processed','explicit Inbox processing');
 expect((await coreWrite('inbox','update',{id:alpha.id,expectedRevision:1,title:'stale',status:'processed'})).status,409,'Content CAS conflict');
 expect((await readCore('inbox','get',{id:alpha.id})).title,alpha.title,'Content detail');
 page=await readCore('inbox','list',{limit:1});expect(page.total,3,'Content count scopes before pagination');assert.ok(page.nextCursor);checks++;
 expect((await coreRead('inbox','list',{limit:1,cursor:page.nextCursor},secondHeaders)).status,400,'foreign Workspace Content cursor rejected');
 expect((await coreRead('inbox','list',{limit:1,cursor:page.nextCursor,status:'processed'})).status,400,'Content cursor bound to filters');
 const secondContentPage=await readCore('inbox','list',{limit:1,cursor:page.nextCursor});expect(secondContentPage.items[0].id===page.items[0].id,false,'Content keyset has no duplicate');
 expect((await coreWrite('inbox','move',{ids:[{id:spare.id,expectedRevision:spare.revision},{id:alpha.id,expectedRevision:999}],projectId:targetProject.id,folderId:null})).status,409,'batch stale member rejects complete move');
 expect((await readCore('inbox','get',{id:spare.id})).project_id,null,'batch CAS failure rolls first member back');
 expect((await coreWrite('inbox','move',{ids:[{id:spare.id,expectedRevision:spare.revision},{id:secretContent.id,expectedRevision:1}],projectId:targetProject.id,folderId:null})).status,404,'batch foreign member rejected');
 let action=await writeCore('actions','create',{title:'HTTP review draft',priority:'high',dueDate:'2026-12-01',contentItemIds:[alpha.id],draft:true});
 expect(action.status,'draft','Action output remains draft');expect(action.project_id,projectA.id,'Action inferred same-Workspace Project');
 expect((await coreWrite('actions','status',{id:action.id,expectedRevision:action.revision,status:'active'})).status,409,'draft requires separate confirmation');
 action=await writeCore('actions','confirm',{id:action.id,expectedRevision:action.revision});expect(action.status,'active','explicit draft confirmation');
 action=await writeCore('actions','status',{id:action.id,expectedRevision:action.revision,status:'done'});expect(action.status,'done','Action completion');
 action=await writeCore('actions','update',{id:action.id,expectedRevision:action.revision,title:'HTTP action edited',priority:'normal',dueDate:'2026-12-02',projectId:projectA.id});
 action=await writeCore('actions','replaceLinks',{id:action.id,expectedRevision:action.revision,contentItemIds:[alpha.id,spare.id]});expect(action.source_count,2,'Action relation replacement');
 const foreignAction=await writeCore('actions','create',{title:'HTTP B private action',priority:'normal',contentItemIds:[secretContent.id]},secondHeaders);
 expect((await coreRead('actions','get',{id:foreignAction.id})).status,404,'foreign Action detail returns 404');
 expect((await coreRead('actions','list',{projectId:projectB.id})).status,404,'foreign Project Action selector returns 404');
 expect((await coreWrite('actions','replaceLinks',{id:action.id,expectedRevision:action.revision,contentItemIds:[secretContent.id]})).status,404,'foreign Action relation target rejected');
 expect((await readCore('actions','list')).total,1,'Action count scoped');
 let tag=await writeCore('tags','create',{name:'HTTP tag',color:'#abcdef'});
 const foreignTag=await writeCore('tags','create',{name:'HTTP tag'},secondHeaders);
 expect((await coreRead('tags','get',{id:foreignTag.id})).status,404,'foreign Tag detail returns 404');
 expect((await coreWrite('tags','assign',{type:'content',objectId:alpha.id,tagId:foreignTag.id})).status,404,'foreign Tag association rejected');
 await writeCore('tags','assign',{type:'content',objectId:alpha.id,tagId:tag.id});
 await writeCore('tags','assign',{type:'action',objectId:action.id,tagId:tag.id});
 expect((await readCore('tags','forObject',{type:'content',objectId:alpha.id}))[0].id,tag.id,'Content Tag read contract');
 expect((await readCore('tags','list')).items[0].content_count,1,'Tag usage count scoped');
 tag=await writeCore('tags','rename',{id:tag.id,expectedRevision:tag.revision,name:'HTTP tag edited'});
 expect((await readCore('tags','get',{id:tag.id})).name,'HTTP tag edited','Tag detail and edit');
 const search=await readCore('search','search',{query:'alpha unique_2026',types:['content']});expect(search.total,1,'search exact own metadata count');expect(search.items[0].id,alpha.id,'search own result');
 const taggedSearch=await readCore('search','search',{query:'HTTP',tagId:tag.id});expect(taggedSearch.total,2,'tag-filtered search scopes both association endpoints');
 expect((await coreRead('search','search',{query:'HTTP',tagId:foreignTag.id})).status,404,'foreign search Tag returns 404');
 expect((await coreRead('search','search',{query:'HTTP',projectId:projectB.id})).status,404,'foreign search Project returns 404');
 page=await readCore('search','search',{query:'HTTP',types:['content'],limit:1});expect(page.total,3,'search count before keyset');assert.ok(page.nextCursor);checks++;
 expect((await coreRead('search','search',{query:'HTTP',types:['content'],limit:1,cursor:page.nextCursor},secondHeaders)).status,400,'foreign search cursor rejected');
 expect((await coreRead('search','search',{query:'different',types:['content'],limit:1,cursor:page.nextCursor})).status,400,'search cursor bound to query');
 expect(JSON.stringify(page).includes('B private'),false,'search excludes other Workspace metadata');
 rootFolder=await writeCore('folders','move',{id:rootFolder.id,expectedRevision:rootFolder.revision,targetProjectId:targetProject.id,targetParentId:null});
 expect((await readCore('folders','get',{id:childFolder.id})).project_id,targetProject.id,'cross-Project move updates descendant Folder');
 alpha=await readCore('inbox','get',{id:alpha.id});expect(alpha.project_id,targetProject.id,'cross-Project move updates Content in same transaction');
 action=await readCore('actions','get',{id:action.id});expect(action.project_id,projectA.id,'cross-Project move preserves existing Action Project');expect(action.contentItemIds.includes(alpha.id),true,'cross-Project move preserves Action relation');
 rootFolder=await writeCore('folders','trash',{id:rootFolder.id,expectedRevision:rootFolder.revision});
 expect((await readCore('inbox','list')).items.some(item=>item.id===alpha.id),false,'trashed ancestor hides Content');
 expect((await readCore('search','search',{query:'alpha unique_2026',types:['content']})).total,0,'search suppresses inherited Folder trash');
 rootFolder=await writeCore('folders','restore',{id:rootFolder.id,expectedRevision:rootFolder.revision});
 expect((await readCore('inbox','list')).items.some(item=>item.id===alpha.id),true,'Folder restore recovers inherited Content visibility');
 spare=(await writeCore('inbox','move',{ids:[{id:spare.id,expectedRevision:spare.revision}],projectId:targetProject.id,folderId:null}))[0];
 spare=await writeCore('inbox','trash',{id:spare.id,expectedRevision:spare.revision});
 expect((await readCore('inbox','list',{trashOnly:true})).items[0].id,spare.id,'Content Trash list');
 spare=await writeCore('inbox','restore',{id:spare.id,expectedRevision:spare.revision});
 action=await writeCore('actions','trash',{id:action.id,expectedRevision:action.revision});
 expect((await readCore('actions','list',{trashOnly:true})).items[0].id,action.id,'Action Trash list');
 action=await writeCore('actions','restore',{id:action.id,expectedRevision:action.revision});
 let rejected=await writeCore('actions','create',{title:'HTTP rejected draft',priority:'low',draft:true});
 rejected=await writeCore('actions','reject',{id:rejected.id,expectedRevision:rejected.revision});expect(Boolean(rejected.trashed_at),true,'draft reject moves to Trash');
 targetProject=await readCore('projects','get',{id:targetProject.id});
 targetProject=await writeCore('projects','archive',{id:targetProject.id,expectedRevision:targetProject.revision});
 expect((await coreWrite('inbox','create',{title:'archived destination',url:'https://example.test/',projectId:targetProject.id})).status,409,'archived Project rejects new membership');
 expect((await readCore('inbox','list')).items.some(item=>item.id===alpha.id),true,'Project archive preserves existing child read semantics');
 targetProject=await writeCore('projects','unarchive',{id:targetProject.id,expectedRevision:targetProject.revision});
 targetProject=await writeCore('projects','trash',{id:targetProject.id,expectedRevision:targetProject.revision});
 expect((await readCore('projects','list',{trashOnly:true})).items[0].id,targetProject.id,'Project Trash list');
 targetProject=await writeCore('projects','restore',{id:targetProject.id,expectedRevision:targetProject.revision});
 await writeCore('tags','remove',{type:'content',objectId:alpha.id,tagId:tag.id});
 expect((await readCore('tags','forObject',{type:'content',objectId:alpha.id})).length,0,'explicit Tag removal');
 await writeCore('tags','delete',{id:tag.id});
 expect((await readCore('tags','forObject',{type:'action',objectId:action.id})).length,0,'Tag delete cascades only own associations');
 // A real SQLite trigger aborts the second relation INSERT. The Action INSERT and first
 // relation must both disappear, rather than returning partial or apparent success.
 const beforeFault=await readCore('actions','list',{limit:100});
 const failedTitle='HTTP failed action must rollback';
 const failed=await coreWrite('actions','create',{title:failedTitle,priority:'normal',contentItemIds:[spare.id,faultSource.id],projectId:null});
 expect(failed.status,500,'real SQLite relation failure is not success');expect(failed.json.code,'cloud_request_failed','SQLite internals excluded from failure');safeProjection(failed,'relation failure');
 const afterFault=await readCore('actions','list',{limit:100});expect(afterFault.total,beforeFault.total,'relation failure rolls back Action');expect(afterFault.items.some(row=>row.title===failedTitle),false,'failed Action not visible');
 action=await readCore('actions','get',{id:action.id});expect(action.source_count,2,'existing Action relations survive failed transaction');
 databaseEvidence={workspaceId:fixture.first.workspaceId,failedTitle,firstSourceId:spare.id,firstSourceRelations:1};
 console.log(JSON.stringify({event:'cloud_core_http_pass',checks:checks-coreChecksStart,realHost:'Next standalone',realDatabase:'SQLite',accounts:2,workspaces:2,rollback:'real SQLite second-relation INSERT failure',platform:process.platform}));
 // P3: actual binary/text streams through the built Host, never a route mock.
 const filesChecksStart=checks;
 const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
 const fileQuery=(operation,input)=>'/api/files/'+operation+'?'+new URLSearchParams(input);
 const fileHeaders=(fileName,key=randomUUID(),extra={})=>({...authHeaders,'X-Eremite-Client-Release':artifactIdentity.sourceSha256,'Content-Type':'application/octet-stream','Idempotency-Key':key,'X-Eremite-File-Name':encodeURIComponent(fileName),...extra});
 const interruptedKey=randomUUID();const interruptedCall=http.request({hostname:'127.0.0.1',port,path:'/api/files/upload',method:'POST',headers:{Host:'cloud.example.test','X-Forwarded-Host':'cloud.example.test','X-Forwarded-Proto':'https','X-Forwarded-Port':'443','X-Forwarded-For':'127.0.0.1','X-Eremite-Proxy-Token':proxyToken,Origin:origin,...fileHeaders('HTTP-interrupted.txt',interruptedKey),'Content-Length':'1024'}},res=>res.resume());interruptedCall.on('error',()=>{});interruptedCall.write(Buffer.alloc(32,65));
 let interruptedState;try{for(let attempt=0;attempt<60;attempt++){const operation=await request(fileQuery('operation',{idempotencyKey:interruptedKey}),{headers:authHeaders});if(operation.json?.state==='receiving'){interruptedState=operation.json.state;break;}await new Promise(resolve=>setTimeout(resolve,25));}expect(interruptedState,'receiving','Host actually admitted partial HTTP upload before disconnection');}finally{interruptedCall.destroy();}
 for(let attempt=0;attempt<100;attempt++){const operation=await request(fileQuery('operation',{idempotencyKey:interruptedKey}),{headers:authHeaders});interruptedState=operation.json?.state;if(['failed','cancelled','reconciled'].includes(interruptedState))break;await new Promise(resolve=>setTimeout(resolve,25));}
 expect(['failed','cancelled','reconciled'].includes(interruptedState),true,'disconnected HTTP upload settles');expect((await request('/api/files/quota',{headers:authHeaders})).json.reservedBytes,0,'interruption releases durable byte reservation');expect((await readCore('search','search',{query:'HTTP-interrupted',types:['content']})).total,0,'interrupted upload creates no Content');
 const originalBytes=Buffer.from('HTTP cloud file 私人 synthetic\r\nsecond line\r\n');
 const uploadKey=randomUUID(),uploadHeaders=fileHeaders('HTTP-private.txt',uploadKey,{'X-Eremite-Project-Id':projectA.id,'X-Eremite-File-SHA256':digest(originalBytes)});
 expect((await binaryRequest('/api/files/upload',{bytes:originalBytes,headers:{...uploadHeaders,Origin:'https://evil.test'}})).status,403,'file foreign Origin rejected');
 expect((await binaryRequest('/api/files/upload',{bytes:originalBytes,headers:{...uploadHeaders,'X-Eremite-CSRF':'wrong'}})).status,403,'file CSRF rejected');
 expect((await binaryRequest('/api/files/upload',{bytes:originalBytes,headers:{...uploadHeaders,'X-Eremite-Workspace-Id':fixture.second.workspaceId}})).status,400,'forged file Workspace header rejected');
 expect((await binaryRequest('/api/files/upload',{bytes:originalBytes,headers:fileHeaders('bad-sha.txt',randomUUID(),{'X-Eremite-File-SHA256':'a'.repeat(64)})})).status,400,'stream SHA mismatch rejected');
 const uploaded=await binaryRequest('/api/files/upload',{bytes:originalBytes,headers:uploadHeaders});expect(uploaded.status,200,'stream file upload');expect((await observeBoundary()).fileAdmissions>0,true,'native file admission observer active');const file=uploaded.json;expect(file.sha256,digest(originalBytes),'Host computed actual SHA');expect(file.byteSize,originalBytes.length,'Host computed actual size');
 expect(JSON.stringify(file).includes('storage_key'),false,'storage authority absent from file response');
 const replayed=await binaryRequest('/api/files/upload',{bytes:originalBytes,headers:uploadHeaders});expect(replayed.status,200,'identical request replay');expect(replayed.json.versionId,file.versionId,'replay returns immutable same version');
 const secondFile=await binaryRequest('/api/files/upload',{bytes:originalBytes,headers:{...fileHeaders('other-private.txt'),...secondHeaders}});expect(secondFile.status,200,'second Workspace same SHA upload');expect(secondFile.json.sha256,file.sha256,'same bytes same digest');expect(secondFile.json.contentId===file.contentId,false,'Workspace owns independent content');
 for(const operation of ['descriptor','preview','versions','content','download','text']){const denied=await binaryRequest(fileQuery(operation,{contentId:file.contentId}),{method:'GET',headers:secondHeaders});expect(denied.status,404,'cross Workspace '+operation);expect(denied.raw.includes('HTTP-private'),false,'foreign filename absent '+operation);}
 const downloaded=await binaryRequest(fileQuery('download',{contentId:file.contentId}),{method:'GET',headers:authHeaders});expect(downloaded.status,200,'authenticated download');assert.deepEqual(downloaded.bytes,originalBytes);checks++;expect(downloaded.headers['cache-control'],'private, no-store, no-transform','binary response never cache or transform');
 const range=await binaryRequest(fileQuery('content',{contentId:file.contentId}),{method:'GET',headers:{...authHeaders,Range:'bytes=2-8'}});expect(range.status,206,'actual HTTP range');assert.deepEqual(range.bytes,originalBytes.subarray(2,9));checks++;expect(range.headers['content-range'],'bytes 2-8/'+originalBytes.length,'range length');
 const deviceId=randomUUID();
 expect((await request('/api/sync/device',{method:'POST',headers:authHeaders,body:{deviceId}})).status,200,'standalone desktop fixture binds the authenticated device');
 const movie=Buffer.alloc(96,17);movie.writeUInt32BE(24);movie.write('ftypisom',4);
 const media=await binaryRequest('/api/files/upload',{bytes:movie,headers:fileHeaders('synthetic-bridge.mp4')});
 expect(media.status,200,'standalone media witness upload');
 const ref=({contentId,versionId})=>({contentId,versionId});
 const nativeEvidence=await checkStandaloneNativeFiles({port,origin,proxyToken,
   profile:{accountId:session.json.principal.userId,workspaceId:session.json.principal.workspaceId,deviceId},
   credentials:{cookie:authHeaders.Cookie,csrfToken:authHeaders['X-Eremite-CSRF'],release:artifactIdentity.sourceSha256},
   file:ref(file),original:originalBytes,media:ref(media.json),video:movie});
 console.log(JSON.stringify({...nativeEvidence,artifactSha256:artifactIdentity.artifactSha256}));
 expect((await binaryRequest(fileQuery('download',{contentId:file.contentId}),{method:'HEAD',headers:authHeaders})).bytes.length,0,'HEAD has no private body');
 expect((await binaryRequest(fileQuery('content',{contentId:file.contentId}),{method:'GET',headers:{...authHeaders,Range:'bytes=999999-'}})).status,416,'unsatisfiable range');
 const preview=await request(fileQuery('preview',{contentId:file.contentId}),{headers:authHeaders});expect(preview.status,200,'text preview');expect(preview.json.previewText.includes('私人 synthetic'),true,'preview actual decoded bytes');
 const text=await request(fileQuery('text',{contentId:file.contentId}),{headers:authHeaders});expect(text.status,200,'editable text read');
 const editedBytes=Buffer.from('HTTP edited 文件\n');const textHeaders={...authHeaders,'Content-Type':'text/plain; charset=utf-8','Idempotency-Key':randomUUID(),'X-Eremite-Content-Id':file.contentId,'X-Eremite-Expected-Version-Id':file.versionId};
 const edited=await binaryRequest('/api/files/text',{bytes:editedBytes,headers:textHeaders});expect(edited.status,200,'text stream save');expect(edited.json.versionNumber,2,'immutable higher version');
 const conflict=await binaryRequest('/api/files/text',{bytes:Buffer.from('unsaved conflict'),headers:{...textHeaders,'Idempotency-Key':randomUUID()}});expect(conflict.status,409,'stale text version conflict');
 const oldDownload=await binaryRequest(fileQuery('download',{contentId:file.contentId,versionId:file.versionId}),{method:'GET',headers:authHeaders});assert.deepEqual(oldDownload.bytes,originalBytes);checks++;
 const restored=await request('/api/files/restore',{method:'POST',headers:authHeaders,body:{contentId:file.contentId,versionId:file.versionId,expectedVersionId:edited.json.versionId,idempotencyKey:randomUUID()}});expect(restored.status,200,'restore selected history');expect(restored.json.versionNumber,3,'restore new higher version');expect(restored.json.sourceVersionId,file.versionId,'restore provenance');
 const replacedBytes=Buffer.from('HTTP replacement');const replaced=await binaryRequest('/api/files/replace',{bytes:replacedBytes,headers:fileHeaders('replacement.txt',randomUUID(),{'X-Eremite-Content-Id':file.contentId,'X-Eremite-Expected-Version-Id':restored.json.versionId})});expect(replaced.status,200,'replace file');expect(replaced.json.versionNumber,4,'replacement increments version');
 const history=await request(fileQuery('versions',{contentId:file.contentId,limit:'1'}),{headers:authHeaders});expect(history.json.total,4,'history count only own asset');assert.ok(history.json.nextCursor);checks++;
 expect((await request(fileQuery('versions',{contentId:secondFile.json.contentId,limit:'1',cursor:history.json.nextCursor}),{headers:secondHeaders})).status,400,'history cursor bound to Workspace and asset');
 const largeText=Buffer.from('中'.repeat(400000));const largeSaved=await binaryRequest('/api/files/text',{bytes:largeText,headers:{...textHeaders,'Idempotency-Key':randomUUID(),'X-Eremite-Expected-Version-Id':replaced.json.versionId}});expect(largeSaved.status,200,'multibyte text beyond JSON cap has its own bounded stream');
 const malformed=await binaryRequest('/api/files/text',{bytes:Buffer.from([0xc3,0x28]),headers:{...textHeaders,'Idempotency-Key':randomUUID(),'X-Eremite-Expected-Version-Id':largeSaved.json.versionId}});expect(malformed.status,422,'malformed UTF8 text rejected');
 const draftKey=randomUUID(),draftBody={idempotencyKey:draftKey,contentItemIds:[file.contentId],projectId:projectA.id};
 const actionsBeforeRule=(await readCore('actions','list')).total;const runsBeforeRule=await request('/api/tools/content-to-action-drafts/runs?limit=1',{headers:authHeaders});
 for(const query of ['workspaceId='+fixture.second.workspaceId,'toolId=core.file-converter'])expect((await request('/api/tools/content-to-action-drafts/execute?'+query,{method:'POST',headers:authHeaders,body:draftBody})).status,400,'Tool query authority rejected before body '+query.split('=')[0]);
 expect((await readCore('actions','list')).total,actionsBeforeRule,'rejected Tool query creates no Actions');expect((await request('/api/tools/content-to-action-drafts/runs?limit=1',{headers:authHeaders})).json.total,runsBeforeRule.json.total,'rejected Tool query creates no Run');
 const rule=await request('/api/tools/content-to-action-drafts/execute',{method:'POST',headers:authHeaders,body:draftBody});expect(rule.status,200,'sole metadata Tool real HTTP');expect(rule.json.created.length,1,'metadata Tool creates one draft');const draftRecord=await readCore('actions','get',{id:rule.json.created[0].actionId});expect(draftRecord.status,'draft','Tool output remains draft');
 const ruleReplay=await request('/api/tools/content-to-action-drafts/execute',{method:'POST',headers:authHeaders,body:draftBody});expect(ruleReplay.json.run.id,rule.json.run.id,'Tool replay same Run');expect(ruleReplay.json.replayed,true,'Tool replay explicit');
 expect((await request('/api/tools/content-to-action-drafts/run?id='+rule.json.run.id,{headers:secondHeaders})).status,404,'foreign Run denied');
 const fileTag=await writeCore('tags','create',{name:'HTTP files tag'});await writeCore('tags','assign',{type:'content',objectId:file.contentId,tagId:fileTag.id});expect((await readCore('search','search',{query:'HTTP-private',types:['content'],tagId:fileTag.id})).items[0].id,file.contentId,'files participate in scoped search and Tags');
 let fileItem=await readCore('inbox','get',{id:file.contentId});fileItem=await writeCore('inbox','trash',{id:fileItem.id,expectedRevision:fileItem.revision});
 expect((await request(fileQuery('descriptor',{contentId:file.contentId}),{headers:authHeaders})).status,410,'Trash file read rejected');
 fileItem=await writeCore('inbox','restore',{id:fileItem.id,expectedRevision:fileItem.revision});expect((await request(fileQuery('descriptor',{contentId:file.contentId}),{headers:authHeaders})).status,200,'Trash restore restores file availability');
 fileItem=await writeCore('inbox','trash',{id:fileItem.id,expectedRevision:fileItem.revision});expect((await request('/api/files/delete',{method:'POST',headers:authHeaders,body:{contentId:file.contentId,expectedRevision:fileItem.revision}})).status,200,'permanent logical file deletion');
 expect((await request(fileQuery('versions',{contentId:file.contentId}),{headers:authHeaders})).status,404,'deleted history not disclosed');expect((await readCore('actions','get',{id:draftRecord.id})).contentItemIds.length,0,'file deletion detaches Action relation');
 expect((await request('/api/tools/content-to-action-drafts/run?id='+rule.json.run.id,{headers:authHeaders})).status,200,'completed Run remains historical after source deletion');
 for(const asset of ['file-viewer.js','pdf.mjs','pdf.worker.mjs'])expect((await binaryRequest(assetBase+asset,{method:'GET'})).status,200,'registered fixed browser asset '+asset);
 console.log(JSON.stringify({event:'cloud_files_http_pass',checks:checks-filesChecksStart,realHost:'Next standalone',realDatabase:'SQLite',binaryTransport:'actual HTTP streams',accounts:2,workspaces:2,platform:process.platform}));

 // Pause a real request body after admission, then enter maintenance from a
 // controlled separate process. The second guard must run inside the UoW.
 const maintenanceChecksStart=checks;maintenanceControl=await openMaintenanceControl();
 const projectsBeforeMaintenance=(await readCore('projects','list',{limit:100})).total;
 try{
  await maintenanceControl.set(1);const priorReaders=bodyReaders.length;
  const deniedBeforeBody=await binaryRequest('/api/core/projects/create',{bytes:Buffer.from('{"name":"maintenance before-body must not exist"}'),headers:{...authHeaders,'Content-Type':'application/json'}});expect(deniedBeforeBody.status,503,'maintenance rejects Core mutation');expect(deniedBeforeBody.json.code,'cloud_maintenance_active','maintenance reason is explicit');expect(bodyReaders.length,priorReaders,'maintenance rejects before native body reader allocation');
  expect((await request('/api/session',{headers:authHeaders})).status,200,'maintenance keeps session read available');
  await maintenanceControl.set(0);
  const bytes=Buffer.from('{"name":"maintenance body-race must not exist"}'),readersBeforeRace=bodyReaders.length;let streamed;
  const pending=new Promise((resolve,reject)=>{streamed=http.request({hostname:'127.0.0.1',port,path:'/api/core/projects/create',method:'POST',headers:{Host:'cloud.example.test','X-Forwarded-Host':'cloud.example.test','X-Forwarded-Proto':'https','X-Forwarded-Port':'443','X-Forwarded-For':'127.0.0.1','X-Eremite-Proxy-Token':proxyToken,Origin:origin,...authHeaders,'X-Eremite-Client-Release':artifactIdentity.sourceSha256,'Content-Type':'application/json','Content-Length':bytes.length}},response=>{const parts=[];response.on('data',chunk=>parts.push(chunk));response.on('end',()=>resolve({status:response.statusCode,json:JSON.parse(Buffer.concat(parts).toString('utf8'))}));});streamed.on('error',reject);streamed.setTimeout(15000,()=>streamed.destroy(Error('maintenance body timeout')));streamed.write(bytes.subarray(0,8));});pending.catch(()=>{});
  try{for(let attempt=0;attempt<100&&bodyReaders.length===readersBeforeRace;attempt++)await new Promise(resolve=>setTimeout(resolve,25));expect(bodyReaders.length>readersBeforeRace,true,'real Host has entered bounded body reader before maintenance');await maintenanceControl.set(1);streamed.end(bytes.subarray(8));const deniedAfterBody=await pending;expect(deniedAfterBody.status,503,'maintenance set during body IO rejects inside transaction');expect(deniedAfterBody.json.code,'cloud_maintenance_active','transaction guard returns maintenance code');}finally{streamed.destroy();}
 }finally{await maintenanceControl.set(0);}
 expect((await readCore('projects','list',{limit:100})).total,projectsBeforeMaintenance,'maintenance failures publish no Project');expect((await readCore('search','search',{query:'maintenance body-race',types:['project']})).total,0,'rejected body-race has no search record');
 console.log(JSON.stringify({event:'cloud_core_maintenance_http_pass',checks:checks-maintenanceChecksStart,realHost:'Next standalone',realDatabase:'SQLite',control:'separate controlled operational connection',race:'native WebStream reader observed before maintenance switch',platform:process.platform}));

 expect((await request('/api/auth/logout',{method:'POST',body:{},headers:{Cookie:authHeaders.Cookie}})).status,403,'missing CSRF rejected');
 expect((await request('/api/auth/logout',{method:'POST',body:{},headers:{...authHeaders,'X-Eremite-CSRF':'wrong'}})).status,403,'invalid CSRF rejected');
 await maintenanceControl.set(1);
 expect((await request('/api/auth/logout',{method:'POST',body:{},headers:authHeaders})).status,200,'logout remains available during maintenance');
 await maintenanceControl.set(0);await maintenanceControl.close();maintenanceControl=null;
 expect((await request('/api/session',{headers:authHeaders})).status,401,'revoked session rejected');
 expect((await request('/api/session',{headers:secondHeaders})).status,200,'second account fixture session');
 for(const route of ['/uploads/files','/api/ai','/api/settings/ai','/api/automations/tools/core.pdf-tools/availability','/api/automations/tools/core.file-converter/run'])expect((await request(route,{method:'POST',body:{},headers:secondHeaders})).status,403,'disabled '+route);
 // Recovery, persistent account/source limits and restart are exercised through
 // the actual Host. Only the separate offline setup above creates fixture data.
 const recoveryChecksStart=checks;
 const otpAt=(secret,timestamp)=>new otp.TOTP({secret:otp.Secret.fromBase32(secret),digits:6,period:30}).generate({timestamp});
 const loginRequest=(loginName,passwordValue=password,ip='127.0.0.1')=>request('/api/auth/login',{method:'POST',body:{login:loginName,password:passwordValue},headers:{'X-Forwarded-For':ip}});
 const challengeRequest=body=>request('/api/auth/challenge',{method:'POST',body});
 const headersFor=response=>({Cookie:response.headers['set-cookie'][0].split(';')[0],'X-Eremite-CSRF':response.json.csrfToken});
 // Keep one valid pre-recovery session alive so recovery revocation is proved,
 // rather than merely checking the session already logged out above.
 const beforeRecoveryLogin=await loginRequest('owner');expect(beforeRecoveryLogin.status,200,'password before live recovery-session fixture');
 const beforeRecoverySession=await challengeRequest({challengeToken:beforeRecoveryLogin.json.challengeToken,totp:otpAt(fixture.first.secret,Date.now()+30000)});
 expect(beforeRecoverySession.status,200,'fresh live session before recovery');
 const beforeRecoveryHeaders=headersFor(beforeRecoverySession);
 expect((await request('/api/session',{headers:beforeRecoveryHeaders})).status,200,'pre-recovery session actually live');
 const recoveryLogin=await loginRequest('owner');expect(recoveryLogin.status,200,'recovery requires real password challenge');
 const recovering=await challengeRequest({challengeToken:recoveryLogin.json.challengeToken,recoveryCode:fixture.first.recoveryCodes[0]});
 expect(recovering.status,200,'password plus unused recovery code');expect(recovering.json.requiresMfaEnrollment,true,'recovery mandates MFA enrollment');
 expect(recovering.headers['set-cookie'],undefined,'recovery does not mint usable session');
 expect((await request('/api/session',{headers:beforeRecoveryHeaders})).status,401,'recovery revokes previously live session');
 expect((await request('/api/session',{headers:secondHeaders})).status,200,'recovery does not revoke second account');
 const enrollment=await request('/api/auth/enrollment',{method:'POST',body:{enrollmentToken:recovering.json.enrollmentToken}});
 expect(enrollment.status,200,'recovery enrollment material available once');
 expect(typeof enrollment.json.secret==='string'&&enrollment.json.secret.length>=16,true,'new MFA secret supplied without logging value');
 expect(Array.isArray(enrollment.json.recoveryCodes)&&enrollment.json.recoveryCodes.length===10,true,'ten new recovery codes supplied without logging values');
 expect((await request('/api/auth/enrollment',{method:'POST',body:{enrollmentToken:recovering.json.enrollmentToken}})).status,401,'enrollment material cannot be displayed twice');
 const enrollmentProof=otpAt(enrollment.json.secret,Date.now());
 expect((await request('/api/auth/enrollment/complete',{method:'POST',body:{enrollmentToken:recovering.json.enrollmentToken,totp:enrollmentProof,recoveryAcknowledged:false}})).status,400,'recovery material acknowledgement required');
 const reenrolled=await request('/api/auth/enrollment/complete',{method:'POST',body:{enrollmentToken:recovering.json.enrollmentToken,totp:enrollmentProof,recoveryAcknowledged:true}});
 expect(reenrolled.status,200,'new actual TOTP proof completes re-enrollment');expect(reenrolled.json.reenrolled,true,'re-enrollment result');
 expect(reenrolled.headers['set-cookie'],undefined,'re-enrollment requires fresh password login');
 const freshLogin=await loginRequest('owner');expect(freshLogin.status,200,'password login after re-enrollment');
 const freshSession=await challengeRequest({challengeToken:freshLogin.json.challengeToken,totp:otpAt(enrollment.json.secret,Date.now()+30000)});
 expect(freshSession.status,200,'unused adjacent valid TOTP step after enrollment');
 const freshHeaders=headersFor(freshSession);
 expect((await request('/api/session',{headers:freshHeaders})).status,200,'re-enrolled fresh session usable');
 const oldCodeLogin=await loginRequest('owner');expect(oldCodeLogin.status,200,'old recovery-code attempt still requires password');
 expect((await challengeRequest({challengeToken:oldCodeLogin.json.challengeToken,recoveryCode:fixture.first.recoveryCodes[0]})).status,401,'old single-use recovery code cannot recover again');
 expect((await request('/api/session',{headers:freshHeaders})).status,200,'failed old recovery code grants no replacement session');
 expect((await request('/api/auth/logout-all',{method:'POST',body:{},headers:freshHeaders})).status,200,'logout-all after real fresh password and MFA');
 expect((await request('/api/session',{headers:freshHeaders})).status,401,'logout-all revokes current account session');
 expect((await request('/api/session',{headers:secondHeaders})).status,200,'logout-all retains unrelated account session');

 const accountLimitLogin='missing-persistent-account';
 const accountLimitIp='198.51.100.11';
 const sourceLimitIp='198.51.100.22';
 const wrongPassword='synthetic wrong password of valid length';
 for(let attempt=0;attempt<5;attempt++)expect((await loginRequest(accountLimitLogin,wrongPassword,accountLimitIp)).status,401,'account failure '+(attempt+1)+' uses actual dummy KDF');
 const accountLimited=await loginRequest(accountLimitLogin,wrongPassword,accountLimitIp);
 expect(accountLimited.status,429,'sixth account failure is throttled');
 expect(Number(accountLimited.headers['retry-after'])>0,true,'account throttle returns retry guidance');
 for(let attempt=0;attempt<30;attempt++)expect((await loginRequest('missing-persistent-source-'+attempt,wrongPassword,sourceLimitIp)).status,401,'source failure '+(attempt+1)+' uses separate account and actual dummy KDF');
 const sourceLimited=await loginRequest('missing-persistent-source-extra',wrongPassword,sourceLimitIp);
 expect(sourceLimited.status,429,'thirty-first source failure is throttled');
 expect(Number(sourceLimited.headers['retry-after'])>0,true,'source throttle returns retry guidance');

 // Stop the process before opening the same real Host/root again. There is no
 // live external SQLite connection and no reset of the persisted limit tables.
 await stopHost();
 metrics.length=0;
 await startHost();
 await new Promise(resolve=>setTimeout(resolve,150));
 expect(metrics.length>0,true,'new process emits native KDF observations');
 expect(metrics.at(-1).heapLimitBytes,159383552,'actual restarted Host V8 heap limit');
 expect(metrics.at(-1).calls,0,'restarted Host has submitted no native KDF');
 const persistedAccount=await loginRequest(accountLimitLogin,wrongPassword,accountLimitIp);
 expect(persistedAccount.status,429,'account throttle survives actual Host restart');
 const persistedSource=await loginRequest('missing-persistent-source-after-restart',wrongPassword,sourceLimitIp);
 expect(persistedSource.status,429,'source throttle survives actual Host restart');
 expect(Number(persistedAccount.headers['retry-after'])>0&&Number(persistedSource.headers['retry-after'])>0,true,'persisted limits retain retry guidance');
 await new Promise(resolve=>setTimeout(resolve,150));
 expect(metrics.at(-1).calls,0,'persisted limit rejection precedes native KDF admission');
 expect((await request('/api/session',{headers:secondHeaders})).status,200,'unrelated account session persists through Host restart');
 console.log(JSON.stringify({event:'cloud_identity_http_recovery_rate_restart_pass',checks:checks-recoveryChecksStart,realHost:'Next standalone stopped/restarted',realDatabase:'same disk SQLite root',accountFailureLimit:5,sourceFailureLimit:30,nativeCallsAfterRestartBeforeStress:metrics.at(-1).calls,platform:process.platform}));
 if(process.argv.includes('--stress')){
  let count=0,failures=0;const statuses={};const started=Date.now();const duration=600000;const initialMemory=metrics.at(-1);const initialRss=initialMemory?.rss??0;let nextProgress=started+60000;
  const memoryObservation=latest=>Object.fromEntries(['heapUsed','heapTotal','external','arrayBuffers'].flatMap(field=>[[`initial_${field}`,initialMemory?.[field]??null],[`latest_${field}`,latest?.[field]??null],[`peak_${field}`,metrics.length?Math.max(...metrics.map(row=>row[field])):null]]));
  await Promise.all(Array.from({length:100},async()=>{while(Date.now()-started<duration){const id=++count;const sourceIp='10.'+((id>>16)%250+1)+'.'+((id>>8)%250+1)+'.'+(id%250+1);const response=await request('/api/auth/login',{method:'POST',body:{login:'unknown-load-'+id,password},headers:{'X-Forwarded-For':sourceIp}});statuses[response.status]=(statuses[response.status]??0)+1;if(![401,429].includes(response.status))failures++;if(Date.now()>nextProgress){nextProgress+=60000;const latest=metrics.at(-1);console.log(JSON.stringify({event:'cloud_auth_load_progress',elapsedMs:Date.now()-started,requests:count,initialRss,latestRss:latest?.rss??null,peakRss:metrics.length?Math.max(...metrics.map(row=>row.rss)):null,rssIncrement:latest?latest.rss-initialRss:null,...memoryObservation(latest),nativeCalls:latest?.calls??null,actualRunning:latest?.running??null,actualPeak:latest?.peak??null,queue:latest?.gate?.queued??null,queuePeak:latest?.gate?.peakQueued??null,unadmitted:latest?.unadmitted??null,gate:latest?.gate??null}));}}}));
  await new Promise(resolve=>setTimeout(resolve,250));const final=metrics.at(-1);const peakRss=Math.max(...metrics.map(row=>row.rss));const actualPeak=Math.max(...metrics.map(row=>row.peak));
  const loadObservation={elapsedMs:Date.now()-started,concurrency:100,durationMs:duration,requests:count,statuses,nativeCalls:final.calls,actualPeak,queuePeak:final.gate?.peakQueued??null,unadmitted:final.unadmitted,initialRss,peakRss,rssIncrement:peakRss-initialRss,rssBudgetBytes:512*1024*1024,heapLimitBytes:final.heapLimitBytes,finalRss:final.rss,...memoryObservation(final),processMaxRss:Math.max(...metrics.map(row=>row.maxRSS)),actualRunningAtEnd:final.running,gateRunningAtEnd:final.gate?.running??null,queuedAtEnd:final.gate?.queued??null,gatePeakRunning:final.gate?.peakRunning??null,finalNative:{running:final.running,peak:final.peak,calls:final.calls,unadmitted:final.unadmitted},finalGate:final.gate??null,node:process.versions.node,openssl:process.versions.openssl,sqlite:process.versions.sqlite,platform:process.platform,linuxCgroup:'NOT VERIFIED'};
  // Record resource usage before the assertions so measurements
  // remain available when a limit is exceeded.
  console.log(JSON.stringify({event:'cloud_auth_load_observation',...loadObservation}));
  expect(failures,0,'load has only safe rejection statuses');expect(final.unadmitted,0,'no unadmitted native scrypt');assert.ok(actualPeak<=2&&actualPeak>0);checks++;assert.ok(final.gate.peakRunning<=2&&final.gate.peakQueued<=4);checks++;expect(final.running,0,'all actual native callbacks settled');expect(final.gate.running,0,'no running slot leak');expect(final.gate.queued,0,'no queued leak');assert.ok(peakRss-initialRss<=512*1024*1024,`native/server RSS increment exceeds auth budget: actual=${peakRss-initialRss}, budget=${512*1024*1024}, initial=${initialRss}, peak=${peakRss}`);checks++;
  console.log(JSON.stringify({event:'cloud_auth_load_result',...loadObservation}));
 }
 console.log(JSON.stringify({event:'cloud_http_pass',checks,realHost:'Next standalone',realDatabase:'SQLite',platform:process.platform}));
}catch(failure){testFailure=failure;throw failure;}finally{
  try{if(maintenanceControl){try{await maintenanceControl.set(0);}finally{await maintenanceControl.close();}}}finally{await stopHost();}
 if(databaseEvidence){
  // Independent persisted-row verification runs only after the actual Host has stopped.
  const database=new DatabaseSync(path.join(dataRoot,'cloud.sqlite'),{readOnly:true});
  try{
   database.exec('PRAGMA foreign_keys=ON;PRAGMA trusted_schema=OFF');expect(database.prepare('PRAGMA foreign_keys').get().foreign_keys,1,'post-Host inspection enables FKs');
   expect(database.prepare('SELECT COUNT(*) AS n FROM actions WHERE workspace_id=? AND title=?').get(databaseEvidence.workspaceId,databaseEvidence.failedTitle).n,0,'persisted failed Action absent');
   expect(database.prepare('SELECT COUNT(*) AS n FROM action_content_items WHERE workspace_id=? AND content_item_id=?').get(databaseEvidence.workspaceId,databaseEvidence.firstSourceId).n,databaseEvidence.firstSourceRelations,'persisted first relation INSERT rolled back');
   assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(),[]);checks++;expect(database.prepare('PRAGMA integrity_check').get().integrity_check,'ok','post-Host SQLite integrity');
   console.log(JSON.stringify({event:'cloud_core_http_persisted_rollback_pass',checks:5,hostStopped:true,realDatabase:'SQLite',platform:process.platform}));
  }finally{database.close();}
 }
 // Only this test-created synthetic directory is removed; no product root is a cleanup input.
 const resolved=path.resolve(temporary);if(path.dirname(resolved)!==path.resolve(tmpdir())||!path.basename(resolved).startsWith('eremite-cloud-http-'))throw Error('unsafe_test_cleanup');
   if(testFailure){writeFileSync(path.join(resolved,'host-failure.log'),output);writeFileSync(path.join(resolved,'failure-evidence.json'),JSON.stringify({artifactSha256:artifactIdentity.artifactSha256,sourceSha256:artifactIdentity.sourceSha256,failure:{name:testFailure.name,message:testFailure.message,code:testFailure.code??null},sqlFailures,checks},null,2)+'\n',{mode:0o600});console.error(JSON.stringify({event:'cloud_http_failure_evidence_preserved',directory:resolved,files:['host-failure.log','failure-evidence.json'],credentials:'synthetic and private; exclude fixture credentials/DB from review ZIP'}));}else rmSync(resolved,{recursive:true,force:true});
}

