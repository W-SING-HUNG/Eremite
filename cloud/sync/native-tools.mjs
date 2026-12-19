import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { nativeToolOptions } from './native-tool-options.mjs';

const source=fileURLToPath(new URL('../../',import.meta.url));
const worker=fileURLToPath(new URL('../../scripts/native-tool-worker.mjs',import.meta.url));
const endpoint='/api/workspace/native-tools';
const fail=(code,status=409)=>{throw Object.assign(new Error(code),{code,status});};
const safeCode=error=>/^[A-Za-z][A-Za-z0-9_]{0,79}$/u.test(error?.code??'')?error.code:'native_engine_failed';
const allowedEnvironment=['SystemRoot','WINDIR','ComSpec','ProgramFiles','ProgramFiles(x86)','ProgramData','LOCALAPPDATA','PATH','PATHEXT'];
async function createScratch(nominated){
 if(!path.isAbsolute(nominated)||nominated.startsWith('\\\\'))fail('native_short_workspace_unavailable',503);
 const resolved=await realpath(nominated);
 const relative=path.relative(path.resolve(nominated),resolved);
 if(relative&&relative.toLowerCase()!=='.')fail('native_short_workspace_unavailable',503);
 for(let current=resolved;;current=path.dirname(current)){
  const info=await lstat(current);
  if(!info.isDirectory()||info.isSymbolicLink())fail('native_short_workspace_unavailable',503);
  if(path.dirname(current)===current)break;
 }
 if(process.platform==='win32'&&resolved.length+11>58)fail('native_short_workspace_unavailable',503);
 return mkdtemp(path.join(resolved,'ert-'));
}
async function deleteOwned(child,parent,prefix){
 const actual=await realpath(child).catch(()=>null);
 if(actual!==child||path.dirname(child)!==parent||!path.basename(child).startsWith(prefix))return;
 await rm(child,{recursive:true,force:true,maxRetries:3});
}
function runWorker(root,work,limit,signal){
 signal?.throwIfAborted();
 return new Promise((resolve,reject)=>{
  const env=Object.fromEntries(allowedEnvironment.filter(name=>process.env[name]).map(name=>[name,process.env[name]]));
  Object.assign(env,{EREMITE_TOOL_WORKSPACE_DIR:root,EREMITE_DATA_DIR:path.join(work,'isolated'),TEMP:root,TMP:root,NODE_ENV:'production'});
  const child=spawn(process.execPath,['--experimental-transform-types',worker,work],{cwd:source,env,stdio:'ignore',windowsHide:true,shell:false});
  let stopCode;
  const stop=code=>{
   if(stopCode)return;
   stopCode=code;
   if(process.platform==='win32'&&Number.isSafeInteger(child.pid)){
    const executable=path.join(env.SystemRoot??'C:\\Windows','System32','taskkill.exe');
    execFile(executable,['/PID',String(child.pid),'/T','/F'],{windowsHide:true},()=>{child.kill('SIGTERM');});
   }else child.kill('SIGTERM');
  };
  const abort=()=>stop('native_run_interrupted');
  const timer=setTimeout(()=>stop('native_engine_timeout'),limit);
  signal?.addEventListener('abort',abort,{once:true});
  if(signal?.aborted)abort();
  const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);};
  child.once('error',error=>{cleanup();reject(error);});
  child.once('exit',status=>{cleanup();if(stopCode||status!==0)reject(Object.assign(new Error('native_worker_failed'),{code:stopCode??'native_worker_failed'}));else resolve();});
 });
}
async function manifest(root,work,request,limit,signal){
 await writeFile(path.join(work,'request.json'),JSON.stringify(request),{flag:'wx',mode:0o600});
 await runWorker(root,work,limit,signal);
 const filename=path.join(work,'receipt.json'),entry=await lstat(filename);
 if(!entry.isFile()||entry.nlink!==1||entry.size>65536||await realpath(filename)!==filename)fail('native_worker_receipt_invalid');
 const result=JSON.parse(await readFile(filename,'utf8'));
 if(!result.receipt)fail(safeCode({code:result.code}));
 return result.receipt;
}

/** Keep the existing native Supplier Core staging and execution common to both transports. */
export function createNativeEngine({scratch = process.env.EREMITE_TOOL_WORKSPACE_DIR ?? tmpdir()}={}) {
 let workspaceRoot, probe, expires=0;
 async function withFiles(job) {
  const root=await (workspaceRoot??=createScratch(scratch));
  const work=await mkdtemp(path.join(root,'job-'));
  try { return await job(root,work); }
  finally { await deleteOwned(work,root,'job-'); }
 }
 return Object.freeze({
  availability(){
   if(!probe||expires<=Date.now()){
    expires=Date.now()+60_000;
    probe=withFiles((root,work)=>manifest(root,work,{action:'availability'},30000));
    probe.catch(()=>{expires=0;});
   }
   return probe;
  },
  execute({id,plan,readSource,signal},publish){
   return withFiles(async(root,work)=>{
    for(const [index,source] of plan.sources.entries()){
     signal?.throwIfAborted();
     const digest=createHash('sha256');
     let size=0;
     const verify=new Transform({transform(chunk,_encoding,done){
      size+=chunk.length;
      if(size>source.byteSize)return done(Object.assign(new Error('native_source_changed'),{code:'native_source_changed'}));
      digest.update(chunk);done(null,chunk);
     }});
     await pipeline(await readSource(source,index),verify,
       createWriteStream(path.join(work,'source-'+index),{flags:'wx',mode:0o600}),{signal});
     if(size!==source.byteSize||digest.digest('hex')!==source.sha256)fail('native_source_changed');
    }
    const result=await manifest(root,work,{action:'run',plan,id},235000,signal);
    if(!Array.isArray(result.outputs)||!result.outputs.length)fail('native_worker_receipt_invalid');
    return publish(result,async function* readOutput(item,index){
     const filename=path.join(work,'result-'+index),meta=await lstat(filename);
     if(!meta.isFile()||meta.nlink!==1||meta.size!==item.byteSize||await realpath(filename)!==filename)fail('native_worker_receipt_invalid');
     yield* createReadStream(filename,{signal});
    });
   });
  },
  async close(){
   await Promise.allSettled([probe]);
   const root=await workspaceRoot?.catch(()=>null);
   if(root)await deleteOwned(root,path.dirname(root),'ert-');
  },
 });
}

export function createNativeTools({key,request,configuration,state,refresh}){
 if(typeof key!=='string'||!/^[A-Za-z0-9_-]{43}$/u.test(key))fail('native_executor_required',403);
 const engine=createNativeEngine();
 let executing,closed=false;
 async function send(route,epoch,options={}){
  if(closed)fail('native_tool_closed',503);
  const headers={'X-Eremite-Native-Executor':key,'X-Eremite-Sync-Epoch':epoch,'X-Eremite-Sync-Device':configuration.deviceId,
   ...options.headers};
  const response=await request(route,{...options,headers});
  if(!response.ok){
   const error=await response.json().catch(()=>null);
   fail(error?.code??'native_tool_unavailable',response.status);
  }
  return response;
 }
 const cmd=async (epoch,data)=>(await send(endpoint,epoch,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})).json();
 async function options(params){return nativeToolOptions(await state(),params);}
 async function dispatch(input) {
  const {epoch}=await state();
  if(!epoch)fail('replica_snapshot_required');
  const result=await cmd(epoch,{...input,action:'begin'});
  if(!result.dispatch)return result;
  await refresh().catch(()=>{});
  try{
   const readSource=async record=>(await send('/api/files/download?'+new URLSearchParams({contentId:record.contentId,versionId:record.versionId}),epoch)).body;
   return await engine.execute({id:result.id,plan:result.plan,readSource},async(resultFiles,readOutput)=>{
    const header=Buffer.from(JSON.stringify({runId:result.id,...resultFiles}));
    if(header.length>65536||!Array.isArray(resultFiles.outputs)||!resultFiles.outputs.length)fail('native_worker_receipt_invalid');
    const lead=Buffer.alloc(4);lead.writeUInt32BE(header.length);
    const total=resultFiles.outputs.reduce((sum,item)=>sum+item.byteSize,0);
    const body=Readable.from((async function*(){
     yield lead;yield header;
     for(const [index,item] of resultFiles.outputs.entries())yield* readOutput(item,index);
    })());
    try{
     const final=await send(endpoint+'/publish',epoch,{method:'POST',duplex:'half',headers:{
      'Content-Type':'application/octet-stream','Content-Length':String(4+header.length+total)},body});
     return await final.json();
    }finally{body.destroy();}
   });
  }catch(error){
   // Check the durable receipt before marking a failed publication. Loss of an
   // acknowledgement can never trigger another invocation or remove a success.
   const existing=await cmd(epoch,{action:'status',runId:result.id}).catch(()=>null);
   if(existing&&existing.status!=='running')return existing;
   if(existing)return cmd(epoch,{action:'fail',runId:result.id,code:safeCode(error)});
   return {id:result.id,status:'running',errorCode:null};
  }finally{await refresh().catch(()=>{});}
 }
 return Object.freeze({availability:engine.availability,options,execute(input){
  if(executing)fail('native_tool_busy',409);
  if(!input||input.confirmed!==true)fail('native_confirmation_required',403);
  executing=dispatch(input).finally(()=>{executing=null;});
  return executing;
 },async close(){
  closed=true;
  await Promise.allSettled([executing]);
  await engine.close();
 }});
}
