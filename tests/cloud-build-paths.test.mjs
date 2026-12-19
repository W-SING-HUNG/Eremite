import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';

// Execute the actual private builder functions against native filesystem paths.
// A child watchdog reproduces the original infinite parent walk without letting
// a broken guard hang the formal verification process. No path API is mocked.
const require=createRequire(new URL('../cloud/package.json',import.meta.url));
const {parse}=require('next/dist/compiled/acorn');
const sourceArg=process.argv.indexOf('--source-file');
const sourceFile=sourceArg<0?fileURLToPath(new URL('../scripts/cloud-build.mjs',import.meta.url)):path.resolve(process.argv[sourceArg+1]);
const source=fs.readFileSync(sourceFile,'utf8');
const sourceSha256=createHash('sha256').update(source).digest('hex');
const cases=[
 'canonical cache root',
 ...(process.platform==='win32'?['forward slash cache root','different case cache root']:[]),
 'trailing separator cache root',
 'outside sibling path',
 'symlink boundary',
 'symlink ancestor',
 'hardlinked cache entry',
 'cache file instead of directory',
 'relative cache root',
 'dot component cache root',
 'parent component cache root',
 'NUL cache root',
 'missing required cache entry',
 'optional missing cache entry'
];
const caseArg=process.argv.indexOf('--case');
if(caseArg<0){
 for(const name of cases){
  const started=Date.now();
  const result=spawnSync(process.execPath,[fileURLToPath(import.meta.url),'--case',name,...(sourceArg<0?[]:['--source-file',sourceFile])],{encoding:'utf8',windowsHide:true,timeout:3000});
  console.log(JSON.stringify({case:name,platform:process.platform,status:result.status,signal:result.signal,error:result.error?.code??null,elapsedMs:Date.now()-started,output:result.stdout.trim(),stderr:result.stderr.trim()}));
  assert.equal(result.error,undefined,`${name}: the native path guard must finish within its child budget`);
  assert.equal(result.status,0,`${name}: ${result.stderr}`);
 }
 console.log(JSON.stringify({event:'cloud_build_native_paths_pass',cases:cases.length,platform:process.platform,sourceSha256,actualFilesystem:true,windowsSpellings:process.platform==='win32',boundaryChecksPreserved:true,network:false}));
}else{
 const name=process.argv[caseArg+1];assert.ok(cases.includes(name));
 const tree=parse(source,{ecmaVersion:'latest',sourceType:'module'});
 const functions=['assertPlainPath','seedOfflineCache'].map(name=>{
  const fn=tree.body.find(node=>node.type==='FunctionDeclaration'&&node.id?.name===name);
  assert.ok(fn,`actual builder function ${name}`);return source.slice(fn.start,fn.end);
 });
 const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'eremite-build-paths-'));
 const root=path.join(temporary,'cache'),destination=path.join(temporary,'destination');
 fs.mkdirSync(root);fs.mkdirSync(destination);
 const payload=Buffer.from('synthetic exact offline cache payload');
 const hex=createHash('sha512').update(payload).digest('hex');
 const relative=path.join('_cacache/content-v2/sha512',hex.slice(0,2),hex.slice(2,4),hex.slice(4));
 const entry=path.join(root,relative);fs.mkdirSync(path.dirname(entry),{recursive:true});fs.writeFileSync(entry,payload);
 const metadata={integrity:'sha512-'+Buffer.from(hex,'hex').toString('base64')};
 const lock={packages:{'node_modules/synthetic-fixture':metadata}};
 const context=vm.createContext({path,Buffer,process:{platform:process.platform,arch:process.arch,env:{EREMITE_CLOUD_NPM_CACHE:root}},homedir:os.homedir,
  lstatSync:fs.lstatSync,existsSync:fs.existsSync,mkdirSync:fs.mkdirSync,copyFileSync:fs.copyFileSync,
  failure:code=>Object.assign(new Error(code),{code})});
 vm.runInContext(functions.join('\n')+'\nglobalThis.guard=assertPlainPath;globalThis.seed=seedOfflineCache;',context);
 const invalid=work=>assert.throws(work,error=>error.code==='cloud_build_path_invalid');
 const invalidCache=work=>assert.throws(work,error=>error.code==='cloud_dependency_cache_invalid');
 let success=false;
 try{
  if(name==='forward slash cache root')context.process.env.EREMITE_CLOUD_NPM_CACHE=root.replaceAll('\\','/');
  if(name==='different case cache root')context.process.env.EREMITE_CLOUD_NPM_CACHE=root.toUpperCase();
  if(name==='trailing separator cache root')context.process.env.EREMITE_CLOUD_NPM_CACHE=root+path.sep;
  if(name.endsWith('cache root')&&['canonical cache root','forward slash cache root','different case cache root','trailing separator cache root'].includes(name)){
   context.seed(lock,destination);assert.deepEqual(fs.readFileSync(path.join(destination,relative)),payload);
  }else if(name==='outside sibling path'){
   const outside=path.join(temporary,'cache-sibling.txt');fs.writeFileSync(outside,'synthetic outside');invalid(()=>context.guard(outside,root));
  }else if(name==='symlink boundary'){
   const alias=path.join(temporary,'alias');fs.symlinkSync(root,alias,process.platform==='win32'?'junction':'dir');
   invalid(()=>context.guard(path.join(alias,relative),alias));context.process.env.EREMITE_CLOUD_NPM_CACHE=alias;invalid(()=>context.seed(lock,destination));
  }else if(name==='symlink ancestor'){
   const alias=path.join(root,'alias');fs.symlinkSync(path.dirname(entry),alias,process.platform==='win32'?'junction':'dir');invalid(()=>context.guard(path.join(alias,path.basename(entry)),root));
  }else if(name==='hardlinked cache entry'){
   fs.linkSync(entry,path.join(temporary,'linked-entry'));invalid(()=>context.seed(lock,destination));assert.equal(fs.existsSync(path.join(destination,relative)),false);
  }else if(name==='cache file instead of directory'){
   context.process.env.EREMITE_CLOUD_NPM_CACHE=entry;invalidCache(()=>context.seed(lock,destination));
  }else if(name==='relative cache root'){
   context.process.env.EREMITE_CLOUD_NPM_CACHE='relative-cache';invalidCache(()=>context.seed(lock,destination));
  }else if(name==='dot component cache root'){
   context.process.env.EREMITE_CLOUD_NPM_CACHE=root+path.sep+'.';invalidCache(()=>context.seed(lock,destination));
  }else if(name==='parent component cache root'){
   context.process.env.EREMITE_CLOUD_NPM_CACHE=root+path.sep+'..'+path.sep+'cache';invalidCache(()=>context.seed(lock,destination));
  }else if(name==='NUL cache root'){
   context.process.env.EREMITE_CLOUD_NPM_CACHE=root+'\0';invalidCache(()=>context.seed(lock,destination));
  }else if(name==='missing required cache entry'){
   fs.unlinkSync(entry);assert.throws(()=>context.seed(lock,destination),error=>error.code==='cloud_dependency_cache_missing');
  }else if(name==='optional missing cache entry'){
   fs.unlinkSync(entry);context.seed({packages:{synthetic:{...metadata,optional:true}}},destination);assert.deepEqual(fs.readdirSync(destination),[]);
  }else throw Error('Unhandled native fixture case');
  success=true;console.log(JSON.stringify({result:'PASS',case:name}));
 }finally{
  if(success)fs.rmSync(temporary,{recursive:true,force:true});
  else console.error(JSON.stringify({retainedSyntheticFixture:temporary}));
 }
}
