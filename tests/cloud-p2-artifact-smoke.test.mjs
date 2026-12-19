import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID,randomBytes,createHash} from 'node:crypto';
import {spawn,spawnSync} from 'node:child_process';
import {pathToFileURL,fileURLToPath} from 'node:url';
import http from 'node:http';
import net from 'node:net';
import {cloudEnvironment,verifyCloudArtifact,cloudNodeArguments} from '../scripts/cloud-start.mjs';
const project=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),artifact=process.env.EREMITE_ACCEPTANCE_ARTIFACT??path.join(project,'.next-cloud');
const largeFiles=process.argv.includes('--acceptance-files');
const identity=verifyCloudArtifact(artifact),root=mkdtempSync(path.join(tmpdir(),'eremite-p2-artifact-smoke-'));
const dataRoot=path.join(root,'synthetic-cloud');mkdirSync(dataRoot);
const keys=path.join(root,'keys.json'),proxy=path.join(root,'proxy-token'),proxyToken=randomBytes(32).toString('hex');
writeFileSync(keys,JSON.stringify({activeKeyId:'synthetic',keys:{synthetic:randomBytes(32).toString('hex')}}),{mode:0o600});writeFileSync(proxy,proxyToken,{mode:0o600});
const probe=net.createServer();await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));const port=probe.address().port;await new Promise(resolve=>probe.close(resolve));
const origin='https://cloud.example.test';
const env=cloudEnvironment({SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,ComSpec:process.env.ComSpec,EREMITE_RUNTIME_TARGET:'cloud',EREMITE_DATA_DIR:dataRoot,EREMITE_DATASET_ID:randomUUID(),PUBLIC_ORIGIN:origin,EREMITE_CLOUD_KEYS_FILE:keys,EREMITE_CLOUD_PROXY_TOKEN_FILE:proxy,PORT:String(port)});
let child,output='',checks=0;
const eq=(a,b)=>{assert.deepEqual(a,b);checks++;};
const request=(route,{method='GET',body,headers={}}={})=>new Promise((resolve,reject)=>{
 const call=http.request({hostname:'127.0.0.1',port,path:route,method,headers:{Host:'cloud.example.test','X-Forwarded-Host':'cloud.example.test','X-Forwarded-Proto':'https','X-Forwarded-Port':'443','X-Forwarded-For':'192.0.2.200','X-Eremite-Proxy-Token':proxyToken,Origin:origin,'X-Eremite-Client-Release':identity.sourceSha256,...headers}},res=>{const chunks=[];res.on('data',x=>chunks.push(x));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString(),...(largeFiles?{bytes:Buffer.concat(chunks)}:{})}));});call.on('error',reject);call.setTimeout(largeFiles?45000:10000,()=>call.destroy(Error('smoke timeout')));if(body)call.write(body);call.end();
});
try{
 const dataModule=pathToFileURL(path.join(artifact,'cloud/runtime/data.mjs')).href;
 const init=spawnSync(process.execPath,['--input-type=module','-e',`const d=await import(${JSON.stringify(dataModule)});d.provisionCloudRoot();d.initializeCloudRoot();`],{env,cwd:root,encoding:'utf8',windowsHide:true});assert.equal(init.status,0,init.stderr);checks++;
 let account;
 if(largeFiles){
  const {prepareAcceptanceOwner}=await import('./unified-acceptance-standalone.mjs');
  account=prepareAcceptanceOwner({artifact, env, root});
 }
 const hook=path.join(root,'stop.mjs');writeFileSync(hook,"process.on('message',message=>{if(message==='stop')process.exit(0)});");
 child=spawn(process.execPath,[...cloudNodeArguments,'--import',pathToFileURL(hook).href,path.join(artifact,'server.js')],{env,cwd:root,stdio:['ignore','pipe','pipe','ipc'],windowsHide:true});child.stdout.on('data',x=>output+=x);child.stderr.on('data',x=>output+=x);
 let ready=false;for(let n=0;n<150;n++){if(child.exitCode!==null)break;try{ready=(await request('/healthz')).status===200;if(ready)break;}catch{}await new Promise(resolve=>setTimeout(resolve,100));}assert.ok(ready,output);checks++;
 const home=await request('/');eq(home.status,200);assert.ok(home.body.includes('href="/login"'));checks++;
 const loginPage=await request('/login');eq(loginPage.status,200);assert.ok(loginPage.body.includes('data-eremite-release="'+identity.sourceSha256+'"'));checks++;
 const manifest=JSON.parse((await request('/manifest.webmanifest')).body);eq(manifest.id,'/');eq(manifest.scope,'/');
 for(const route of ['/apply','/register','/admin']){const value=await request(route);eq(value.status,200);eq(value.headers['cache-control'],'no-store, private');assert.ok(value.body.includes('/assets/access.js'));checks++;if(route==='/apply'){assert.ok(!value.body.includes('id="apply-form"'));checks++;}}
 const script=await request('/assets/access.js?v='+identity.sourceSha256);eq(script.status,200);eq(createHash('sha256').update(script.body).digest('hex'),createHash('sha256').update(readFileSync(path.join(project,'cloud/web/access-client.js'))).digest('hex'));
 eq((await request('/assets/access.js?v='+'0'.repeat(64))).status,409);
 const register=await request('/api/auth/register',{method:'POST',body:'{}',headers:{'Content-Type':'application/json'}});eq(register.status,403);eq(JSON.parse(register.body).code,'access_intake_closed');
 eq((await request('/api/admin/accounts')).status,401);
 if(largeFiles){
  const {verifyAcceptanceFiles}=await import('./unified-acceptance-standalone.mjs');
  await verifyAcceptanceFiles({root,request,account,artifactSha256:identity.artifactSha256});
 }
 console.log(JSON.stringify({test:'cloud-p2-artifact-smoke',checks,sourceSha256:identity.sourceSha256,artifactSha256:identity.artifactSha256,transport:'real standalone loopback HTTP with prescribed synthetic proxy headers',tls:'NOT VERIFIED',browser:'NOT VERIFIED'}));
}finally{
 if(child&&child.exitCode===null){const exited=new Promise(resolve=>child.once('exit',resolve));child.send('stop');const timeout=setTimeout(()=>child.kill(),5000);await exited;clearTimeout(timeout);}
 if(path.dirname(path.resolve(root))!==path.resolve(tmpdir()))throw Error('unsafe cleanup');rmSync(root,{recursive:true,force:true});
}
