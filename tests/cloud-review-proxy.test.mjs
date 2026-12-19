import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import {generateReviewTls,loadReviewConfiguration,inspectReviewPrivateDirectory,createPrivateReviewDirectory,stopReviewChild} from '../scripts/cloud-review.mjs';
import {createReviewProxy} from '../scripts/cloud-review-proxy.mjs';
import {loadReviewRegistration} from '../cloud/runtime/review-registration-config.mjs';
const project=path.resolve(fileURLToPath(new URL('../',import.meta.url)));
const temporary=mkdtempSync(path.join(tmpdir(),'eremite-cloud-review-test-'));
const tlsRoot=path.join(temporary,'tls');
let checks=0,proxy,probe;const received=[];const sockets=new Set();
const equal=(actual,expected)=>{assert.deepEqual(actual,expected);checks++;};const ok=value=>{assert.ok(value);checks++;};
const listen=server=>new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>resolve(server.address().port));});
const close=server=>new Promise(resolve=>{if(!server)return resolve();server.closeAllConnections?.();server.close(resolve);});
function request(port,{ca,servername='localhost',method='GET',url='/probe',headers={},body}={}){
 return new Promise((resolve,reject)=>{const chunks=[];const call=https.request({hostname:'127.0.0.1',port,servername,ca,rejectUnauthorized:true,path:url,method,headers,agent:false,timeout:5000},response=>{response.on('data',chunk=>chunks.push(chunk));response.on('end',()=>resolve({status:response.statusCode,headers:response.headers,body:Buffer.concat(chunks).toString('utf8')}));});call.once('error',reject);call.once('timeout',()=>call.destroy(Error('synthetic_client_timeout')));if(body)call.write(body);call.end();});
}
const cleanEnvironment={...process.env};for(const name of Object.keys(cleanEnvironment))if(name.startsWith('EREMITE_')||['PUBLIC_ORIGIN','NODE_OPTIONS','NODE_PATH','NODE_EXTRA_CA_CERTS'].includes(name))delete cleanEnvironment[name];
const prepare=(root,extra={})=>spawnSync(process.execPath,[path.join(project,'scripts/cloud-review.mjs'),'prepare','--root',root,'--https-port','3443','--cloud-port','3009'],{cwd:project,env:{...cleanEnvironment,...extra},encoding:'utf8',timeout:240000,windowsHide:true});
try{
 if(process.versions.node!=='24.23.0')throw Error('review test requires pinned Node24.23.0');
 createPrivateReviewDirectory(tlsRoot);
 if(process.platform==='win32'){
  const before=inspectReviewPrivateDirectory(tlsRoot);
  assert.throws(()=>createPrivateReviewDirectory(tlsRoot),failure=>{
   const detail=failure.aclDiagnostic;
   return failure.code==='review_private_directory_creation_failed' && detail?.operation==='create-directory' &&
    detail.stage==='create' && detail.status===2 && detail.win32Error===183 && detail.timedOut===false &&
    Number.isFinite(detail.elapsedMs) && !JSON.stringify(detail).includes(JSON.stringify(tlsRoot).slice(1,-1));
  });checks++;
  equal(inspectReviewPrivateDirectory(tlsRoot),before);
 }
 const failedChild=spawn(path.join(temporary,'missing-review-executable'),[],{stdio:'ignore',windowsHide:true});await new Promise(resolve=>failedChild.once('error',resolve));const failedStopStart=Date.now();await stopReviewChild(failedChild);ok(Date.now()-failedStopStart<1000);
 const liveChild=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});await stopReviewChild(liveChild);ok(liveChild.exitCode!==null||liveChild.signalCode!==null);
 const tls=generateReviewTls(tlsRoot);const ca=readFileSync(tls.caCertificateFile);const token=randomBytes(32).toString('hex');
 let signalFirstChunk;let firstChunk=new Promise(resolve=>{signalFirstChunk=resolve;});let endedResponse=false;
 probe=http.createServer((req,res)=>{received.push({headers:req.headers,url:req.url});let bytes=0;const hash=createHash('sha256');req.on('data',chunk=>{bytes+=chunk.length;hash.update(chunk);signalFirstChunk();});req.on('end',()=>{if(req.url==='/stream'){res.writeHead(200,{'Content-Type':'application/octet-stream'});res.write(Buffer.alloc(262144,3));setTimeout(()=>{endedResponse=true;res.end(Buffer.alloc(262144,4));},100);}else{res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'public,max-age=86400','Connection':'close','X-Probe':'synthetic'});res.end(JSON.stringify({ok:true,bytes,digest:hash.digest('hex')}));}});});
 probe.on('connection',socket=>{sockets.add(socket);socket.once('close',()=>sockets.delete(socket));});const cloudPort=await listen(probe);
 proxy=createReviewProxy({publicOrigin:'https://localhost:3443',cloudPort,proxyToken:token,key:readFileSync(tls.serverKeyFile),cert:readFileSync(tls.serverCertificateFile)});const proxyPort=await listen(proxy);
 equal(proxy.address().address,'127.0.0.1');equal(proxy.headersTimeout,10000);equal(proxy.requestTimeout,15000);equal(proxy.keepAliveTimeout,5000);equal(proxy.maxHeadersCount,60);
 await assert.rejects(request(proxyPort),failure=>/CERT|VERIFY|SELF_SIGNED/u.test(failure.code??''));checks++;
 await assert.rejects(request(proxyPort,{ca,servername:'foreign.example.test'}),failure=>failure.code==='ERR_TLS_CERT_ALTNAME_INVALID');checks++;
 const hostile={Host:'attacker.invalid',Origin:'https://attacker.invalid',Forwarded:'for=198.51.100.23;proto=http','X-Forwarded-For':'198.51.100.23,10.0.0.1','X-Forwarded-Host':'attacker.invalid','X-Forwarded-Proto':'http','X-Forwarded-Port':'80','X-Forwarded-Custom':'spoof','X-Real-IP':'198.51.100.23','True-Client-IP':'198.51.100.23','CF-Connecting-IP':'198.51.100.23','Client-IP':'198.51.100.23','Remote-Addr':'198.51.100.23','Fastly-Client-IP':'198.51.100.23','X-Eremite-Proxy-Token':'forged','X-Eremite-CSRF':'synthetic-csrf','X-Eremite-Client-Release':'a'.repeat(64),'X-Fake-Client-Release':'forged',Cookie:'synthetic-cookie=preserved',Connection:'keep-alive,x-remove-me','X-Remove-Me':'hop-data'};
 const response=await request(proxyPort,{ca,headers:hostile});equal(response.status,200);equal(response.headers['cache-control'],'no-store, private');equal(response.headers.pragma,'no-cache');equal(response.headers['x-probe'],'synthetic');
 const observed=received.at(-1).headers;
 equal(observed.host,'localhost:3443');equal(observed['x-forwarded-host'],'localhost:3443');equal(observed['x-forwarded-proto'],'https');equal(observed['x-forwarded-port'],'3443');equal(observed['x-forwarded-for'],'127.0.0.1');ok(observed['x-eremite-proxy-token']===token);
 for(const name of ['forwarded','x-forwarded-custom','x-real-ip','true-client-ip','cf-connecting-ip','client-ip','remote-addr','fastly-client-ip','x-remove-me','x-fake-client-release'])equal(observed[name],undefined);
 equal(observed.origin,hostile.Origin);equal(observed['x-eremite-client-release'],'a'.repeat(64));equal(observed['x-eremite-csrf'],'synthetic-csrf');equal(observed.cookie,'synthetic-cookie=preserved');ok(!response.body.includes(token));
 const requestCount=received.length;equal((await request(proxyPort,{ca,url:'//attacker.invalid/escape'})).status,400);equal(received.length,requestCount);
 // First upstream bytes arrive before the client ends: no request-body buffering.
 const streamPromise=new Promise((resolve,reject)=>{const outgoing=https.request({hostname:'127.0.0.1',port:proxyPort,servername:'localhost',ca,rejectUnauthorized:true,path:'/stream',method:'POST',headers:{'Content-Length':524288},agent:false},incoming=>{const hash=createHash('sha256');let bytes=0,firstBeforeEnd;incoming.on('data',chunk=>{if(firstBeforeEnd===undefined)firstBeforeEnd=!endedResponse;bytes+=chunk.length;hash.update(chunk);});incoming.on('end',()=>resolve({bytes,digest:hash.digest('hex'),firstBeforeEnd}));});outgoing.once('error',reject);outgoing.setTimeout(5000,()=>outgoing.destroy(Error('synthetic_stream_timeout')));outgoing.write(Buffer.alloc(262144,1));firstChunk.then(()=>{checks++;outgoing.end(Buffer.alloc(262144,2));});});
 const streamed=await streamPromise;equal(streamed.bytes,524288);equal(streamed.digest,createHash('sha256').update(Buffer.alloc(262144,3)).update(Buffer.alloc(262144,4)).digest('hex'));equal(streamed.firstBeforeEnd,true);
 await close(probe);probe=null;equal((await request(proxyPort,{ca})).status,502);
 assert.throws(()=>createReviewProxy({publicOrigin:'https://foreign.example.test',cloudPort,proxyToken:token,key:readFileSync(tls.serverKeyFile),cert:readFileSync(tls.serverCertificateFile)}));checks++;
 // Preparation exercises real SQLite owner provisioning/activation but starts no Host.
 const instance=path.join(temporary,'instance');mkdirSync(instance,{mode:0o700});let initialPermissionFailure=null;if(process.platform==='win32'){assert.throws(()=>inspectReviewPrivateDirectory(instance),failure=>failure.code==='review_root_permissions_required');checks++;initialPermissionFailure={code:'review_root_permissions_required',outcome:'rejected before credential creation'};}
 const prepared=prepare(instance);assert.equal(prepared.status,0,prepared.stderr);checks++;
 const result=JSON.parse(prepared.stdout);equal(result.event,'review_prepared');equal(result.trustInstallation,'NOT EXECUTED');equal(result.origin,'https://localhost:3443');
 const config=loadReviewConfiguration(instance);const verification=JSON.parse(readFileSync(path.join(instance,'verification.json'),'utf8'));equal(verification.trustInstallation,'NOT EXECUTED');equal(verification.existingAclChanges,'NOT EXECUTED');equal(verification.parentAcl.unchanged,true);ok(/^[0-9a-f]{64}$/u.test(verification.parentAcl.sha256));for(const name of ['data','credentials','tls']){const actual=inspectReviewPrivateDirectory(config[name==='data'?'dataDirectory':name==='credentials'?'credentialsDirectory':'tlsDirectory']);ok(actual.verified);if(process.platform==='win32'){equal(actual.ownerIsCurrentUser,true);equal(actual.inheritanceProtected,true);equal(actual.unexpectedAllowCount,0);equal([...actual.allowPrincipalKinds].sort(),['Administrators','SYSTEM','current-user']);}equal(verification.permissions[name],actual);}if(initialPermissionFailure)console.log(JSON.stringify({event:'review_permission_failure_then_private_creation',initialPermissionFailure,privateChildrenVerified:['data','credentials','tls'],existingAclChanges:'NOT EXECUTED'}));const owner=JSON.parse(readFileSync(config.ownerCredentialsFile,'utf8'));const privateToken=readFileSync(config.proxyTokenFile,'utf8');const privateKeys=JSON.parse(readFileSync(config.keyringFile,'utf8'));
 ok(owner.synthetic===true&&owner.login==='review-owner'&&owner.password.length>=15&&owner.recoveryCodes.length===10);ok(/^[0-9a-f]{64}$/u.test(privateToken));ok(/^[0-9a-f]{64}$/u.test(privateKeys.keys.v1));
 for(const secret of [owner.password,owner.authenticator.secret,owner.recoveryCodes[0],privateToken,privateKeys.keys.v1])ok(!prepared.stdout.includes(secret)&&!prepared.stderr.includes(secret)&&!JSON.stringify(config).includes(secret));
 const before=readFileSync(config.ownerCredentialsFile);const repeat=prepare(instance);equal(repeat.status,1);equal(JSON.parse(repeat.stderr).error,'review_requires_empty_root');equal(readFileSync(config.ownerCredentialsFile),before);
 const saved=readFileSync(config.configurationFile);writeFileSync(config.configurationFile,JSON.stringify({...config,ownerCredentialsFile:path.join(temporary,'foreign-owner.json')}));assert.throws(()=>loadReviewConfiguration(instance),failure=>failure.code==='review_configuration_invalid');checks++;writeFileSync(config.configurationFile,saved);
 const registration={dataRoot:config.dataDirectory,datasetId:config.datasetId,publicOrigin:config.publicOrigin,connected:true};
 equal(loadReviewRegistration(undefined,registration),undefined);
 equal(loadReviewRegistration(config.markerFile,registration),{mode:'synthetic',registrationEnabled:true,policyVersion:'synthetic-v1'});
 for(const invalid of [{connected:false},{publicOrigin:'https://public.example.test'},{datasetId:'0'},{dataRoot:config.root}]){
  assert.throws(()=>loadReviewRegistration(config.markerFile,{...registration,...invalid}),error=>error.code==='cloud_review_registration_invalid');checks++;
 }
 const occupied=path.join(temporary,'occupied');mkdirSync(occupied,{mode:0o700});writeFileSync(path.join(occupied,'sentinel'),'preserve',{mode:0o600});const refused=prepare(occupied);equal(refused.status,1);equal(readdirSync(occupied),['sentinel']);equal(readFileSync(path.join(occupied,'sentinel'),'utf8'),'preserve');
 const protectedRoot=path.join(temporary,'protected');mkdirSync(protectedRoot,{mode:0o700});const protectedResult=prepare(protectedRoot,{EREMITE_PROTECTED_LOCAL_ROOTS:JSON.stringify([temporary])});equal(protectedResult.status,1);equal(JSON.parse(protectedResult.stderr).error,'review_root_protected');equal(readdirSync(protectedRoot),[]);
 console.log(`Cloud review proxy PASS (${checks} assertions, real HTTPS/custom CA, unknown CA rejected, fixed loopback HTTP upstream, replaced forged headers, bidirectional streaming, real synthetic owner preparation; trust installation NOT EXECUTED).`);
}finally{
 await close(proxy);for(const socket of sockets)socket.destroy();await close(probe);
 const resolved=path.resolve(temporary);if(path.dirname(resolved)!==path.resolve(tmpdir())||!path.basename(resolved).startsWith('eremite-cloud-review-test-'))throw Error('unsafe_review_test_cleanup');rmSync(resolved,{recursive:true,force:true});
}
