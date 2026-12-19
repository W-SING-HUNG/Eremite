import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { request } from 'node:https';
import path from 'node:path';

// The test build must be tied to the certificate of a disposable localhost
// service. The installed application never opens a desktop browser here.
const [root, packageDir, scratch] = process.argv.slice(2);
assert.equal(process.platform, 'win32');
for (const folder of [root,packageDir,scratch]) {
  assert(path.isAbsolute(folder) && folder.split(path.sep).includes('.qa') && !folder.split(path.sep).includes('data'));
  assert.equal(realpathSync(folder),folder);
}
const json = file => JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const receipt = json(path.join(packageDir,'WINDOWS-PRODUCT.json'));
assert.equal(receipt.isolationOnly,true);
assert.match(receipt.origin,/^https:\/\/localhost:\d{4,5}$/u);
assert.equal(json('.next-cloud/build-info.json').artifactSha256,receipt.artifactSha256);
const ca = readFileSync(path.join(root,'tls/ca.crt'));
assert.equal(createHash('sha256').update(JSON.stringify({origin:receipt.origin,testCa:ca.toString()})).digest('hex'),receipt.serviceId);
assert.equal(json(path.join(root,'.eremite-synthetic-review.json')).kind,'eremite-cloud-synthetic-review');
const parent = path.join(scratch,'app');
const tools = path.join(scratch,'temp');
mkdirSync(parent); mkdirSync(tools);
const powershell = path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
const slot='eremite-account';
function install(...extra) {
  const output=execFileSync(powershell,['-NoLogo','-NoProfile','-File',path.join(packageDir,'Install-Eremite.ps1'),
    '-Package',path.join(packageDir,'Eremite-Windows-x64.zip'),'-Sha256',receipt.sha256,'-InstallParent',parent,
    '-Name',slot,'-ToolTempRoot',tools,'-Account',...extra], {windowsHide:true,timeout:240000,encoding:'utf8'});
  assert(JSON.parse(output).installed);
}
const children = new Set();
function launch(file,args,cwd) {
  const child=spawn(file,args,{cwd,windowsHide:true,stdio:['pipe','pipe','pipe']});
  children.add(child);
  const stopped=new Promise(resolve=>child.once('exit',code=>{children.delete(child);resolve(code)}));
  let fault = '';
  child.stderr.on('data', chunk=>{fault+=chunk.toString().replace(/[^\w .\n:-]/gu,'').slice(0,256)});
  const reader=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  async function next() {
    const line=await reader.next();
    if(line.done)throw Error('fixture process ended: '+fault.slice(-170));
    return JSON.parse(line.value);
  }
  return {child,stopped,next,write:value=>child.stdin.write(value+'\n')};
}
let server;
async function start() {
  server=launch(process.execPath,['scripts/cloud-review.mjs','start','--root',root,'--registration','synthetic'],process.cwd());
  const report=await server.next();
  assert.equal(report.event,'review_ready');
  assert.equal(report.origin,receipt.origin);
}
function stop(child) {
  if (children.has(child))execFileSync(path.join(process.env.SystemRoot,'System32/taskkill.exe'),['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
}
const email='windows-'+randomUUID()+'@work.test', password='Synthetic private test '+randomUUID();
const api = (route,input) => new Promise((resolve,reject)=>{
  const req=request(receipt.origin+route,{method:'POST',ca,family:4,signal:AbortSignal.timeout(20000),headers:{
    Origin:receipt.origin,'X-Eremite-Client-Release':receipt.sourceSha256,'Content-Type':'application/json',
  }},response=>{
    let data='';response.on('data',x=>{data+=x});
    response.on('end',()=>{ if (response.statusCode!==200)reject(Error('HTTP '+response.statusCode+' at '+route)); else resolve(JSON.parse(data)) });
  });
  req.on('error',reject);req.end(JSON.stringify(input));
});
async function code(template) {
  for(let i=0;i<12;i++) {
    server.write('mailbox');
    const message=await server.next();
    const found=message.items?.find(item=>item.template===template && item.to===email);
    if (found?.code) return found.code;
    await new Promise(r=>setTimeout(r,300));
  }
  throw Error('synthetic code not delivered');
}
async function open(receiveProof) {
  const app=path.join(parent,slot,'app');
  const exe=launch(path.join(app,'Eremite.exe'),['--headless'],app);
  const proof=record=>exe.write(Buffer.from(JSON.stringify(record)).toString('base64'));
  if(receiveProof){
    assert.equal((await exe.next()).prompt,'password');
    proof({login:email,password});
    assert.equal((await exe.next()).prompt,'email');
    proof({code:await code('login_code')});
  }
  const ready=await exe.next();
  assert.equal(ready.event,'unified_native_ready');
  const url=new URL(ready.launchUrl);
  assert.equal(url.hostname,'127.0.0.1');
  const headers={Authorization:'Bearer '+new URLSearchParams(url.hash.slice(1)).get('device'),Origin:url.origin};
  async function query(route,body) {
    const response=await fetch(url.origin+'/api/native/'+route,{headers:body?{...headers,'Content-Type':'application/json'}:headers,method:body?'POST':'GET',body:body&&JSON.stringify(body),signal:AbortSignal.timeout(25000)});
    assert.equal(response.status,200);
    return response.json();
  }
  return {
    state:()=>query('state'),
    close:async()=>{await query('shutdown',{});assert.equal(await exe.stopped,0)},
  };
}
const timer=setTimeout(()=>{for(const child of children)stop(child);throw Error('Windows account gate timed out')},420000);
try {
  install();
  const selected = JSON.parse(execFileSync(powershell,['-NoLogo','-NoProfile','-File',path.join(packageDir,'Open-EremiteSlot.ps1'),
    '-InstallParent',parent,'-VerifyOnly'],{windowsHide:true,encoding:'utf8'}));
  assert.equal(selected.slot,slot);
  assert.equal(selected.artifactSha256,receipt.artifactSha256);
  console.log('isolated account package installed');
  await start();
  await api('/api/auth/registration/request',{email,locale:'zh'});
  const created=await api('/api/auth/registration/complete',{email,locale:'zh',code:await code('registration_code'),password,startSession:true});
  assert.equal(created.authenticated,true);
  console.log('synthetic public registration completed');
  const first=await open(true);
  const before=await first.state();
  assert(before.profile.accountId && before.replica.epoch);
  assert.equal(before.accountOrigin,receipt.origin);
  assert(!before.nativeTools, 'account devices never inherit synthetic executor keys');
  await first.close();
  const sealed=readFileSync(path.join(parent,slot,'device-profile/workspace-device.dpapi.json'),'utf8');
  assert(!sealed.includes(password)&&!sealed.includes(email)&&!sealed.includes('__Host-eremite_session'));
  assert(!existsSync(path.join(parent,'.eremite-synthetic-review.json')));
  const warm=await open(false);
  assert.deepEqual((await warm.state()).profile,before.profile);
  await warm.close();
  stop(server.child);await server.stopped;
  install('-Repair');
  const offline=await open(false);
  const after=await offline.state();
  assert.deepEqual(after.profile,before.profile);
  assert.equal(after.replica.epoch,before.replica.epoch);
  await offline.close();
  console.log(JSON.stringify({test:'installed-account',syntheticOnly:true,artifact:receipt.artifactSha256,packageSha256:receipt.sha256,
    emailLogin:true,dpapi:true,deviceReused:true,repairOffline:true,visibleForms:false}));
} finally {clearTimeout(timer);for(const child of children)stop(child)}

