
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { TOTP, Secret } from '../cloud/node_modules/otpauth/dist/otpauth.node.mjs';
import { generateFiles } from './unified-acceptance-files.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
export function prepareAcceptanceOwner({artifact,env,root}){
  const url=name=>JSON.stringify(pathToFileURL(join(artifact,name)).href);
  const setup=[
    'const data=await import('+url('cloud/runtime/data.mjs')+');',
    'const {loadCloudKeyring}=await import('+url('cloud/runtime/secrets.mjs')+');',
    'const {createOwnerMaintenance}=await import('+url('cloud/identity/identity.mjs')+');',
    'const {TOTP,Secret}=await import('+JSON.stringify(import.meta.resolve('../cloud/node_modules/otpauth/dist/otpauth.node.mjs'))+');',
    "const password='Imaginary acceptance owner '+process.env.EREMITE_DATASET_ID;",
    'const runtime=data.openCloudRuntime();',
    'const owner=createOwnerMaintenance(runtime.database,loadCloudKeyring(process.env.EREMITE_CLOUD_KEYS_FILE,{dataRoot:process.env.EREMITE_DATA_DIR}));',
    "const login='acceptance-owner';const result=await owner.provisionOwner({login,password});",
    "const secret=result.secret;const authenticator=new TOTP({algorithm:'SHA1',digits:6,period:30,secret:Secret.fromBase32(secret)});",
    "owner.activateOwner({activationToken:result.activationToken,totp:authenticator.generate({timestamp:Date.now()-30_000}),recoveryAcknowledged:true});",
    "console.log(JSON.stringify({login,password,secret}));runtime.close();",
  ].join('\n');
  const child=spawnSync(process.execPath,['--input-type=module','-e',setup],{cwd:root,env,encoding:'utf8',timeout:45_000,windowsHide:true});
  assert.equal(child.status,0,child.stderr || child.error?.code);
  return JSON.parse(child.stdout.trim().split(/\r?\n/u).at(-1));
}
export async function verifyAcceptanceFiles({root, request, account, artifactSha256}){
  const post=(path,value)=>request(path,{method:'POST',body:JSON.stringify(value),headers:{'Content-Type':'application/json'}});
  const login=await post('/api/auth/login',{login:account.login,password:account.password});
  assert.equal(login.status,200);
  const totp=new TOTP({algorithm:'SHA1',digits:6,period:30,secret:Secret.fromBase32(account.secret)}).generate();
  const mfa=await post('/api/auth/challenge',{challengeToken:JSON.parse(login.body).challengeToken,totp});
  assert.equal(mfa.status,200);
  const headers={Cookie:mfa.headers['set-cookie'][0].split(';')[0],'X-Eremite-CSRF':JSON.parse(mfa.body).csrfToken};
  const files=await generateFiles(root),results=[];
  for(const filename of files.slice(0,2)){
    const bytes=readFileSync(filename), name=basename(filename), id=randomUUID(), sha256=hash(bytes);
    const uploaded=await request('/api/files/upload',{method:'POST',body:bytes,headers:{...headers,'Content-Type':'application/octet-stream',
      'Content-Length':String(bytes.length),'Idempotency-Key':id,'X-Eremite-File-Name':encodeURIComponent(name),'X-Eremite-File-Sha256':sha256}});
    assert.equal(uploaded.status,200,uploaded.body);
    const result=JSON.parse(uploaded.body);
    assert.equal(result.sha256,sha256);assert.equal(result.byteSize,bytes.length);
    const query=new URLSearchParams({contentId:result.contentId,versionId:result.versionId});
    const preview=await request('/api/files/preview?'+query,{headers});
    assert.equal(preview.status,200);
    assert.equal(JSON.parse(preview.body).availability,name.endsWith('.pdf')?'too_large':'ready');
    const downloaded=await request('/api/files/download?'+query,{headers});
    assert.equal(downloaded.status,200);
    assert.equal(downloaded.bytes.length,bytes.length);
    assert.equal(hash(downloaded.bytes),sha256);
    const rejected=await request('/api/files/upload',{method:'POST',body:bytes,headers:{...headers,'Content-Type':'application/octet-stream',
      'Content-Length':String(bytes.length),'Idempotency-Key':randomUUID(),'X-Eremite-File-Name':encodeURIComponent('invalid-'+name),'X-Eremite-File-Sha256':'0'.repeat(64)}});
    assert.equal(rejected.status,400,rejected.body);
    assert.equal(JSON.parse(rejected.body).code,'file_sha_mismatch');
    results.push({name,bytes:bytes.length,sha256,uploadHttp:uploaded.status,downloadHttp:downloaded.status,invalidDigestHttp:rejected.status});
  }
  console.log(JSON.stringify({test:'acceptance-files-standalone-http',artifactSha256,files:results,realNextStandalone:true,syntheticOnly:true}));
}

