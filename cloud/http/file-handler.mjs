import {createCloudFiles} from '../modules/files.mjs';
import {inspectFilePreview,cloudPreviewLimits} from '../modules/file-preview.mjs';
import {parseByteRange,contentDisposition} from '../../src/modules/viewer/http-rules.mjs';
import {readBoundedJson,securityHeaders} from './security.mjs';
import {uploadHeaderNames} from './file-entries.mjs';
import {assertSyncDevice,checkEpoch} from '../sync/service.mjs';

const MAX_FILE_BYTES=512*1024*1024,MAX_TEXT_INPUT_BYTES=15*1024*1024;
const uuid=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);
const fail=(code='invalid_request',status=400)=>{throw Object.assign(new Error(code),{code,status});};
const json=(value,status=200)=>Response.json(value,{status,headers:securityHeaders()});
function decimal(value,maximum){if(typeof value!=='string'||!/^(?:0|[1-9][0-9]*)$/u.test(value))fail();const number=Number(value);if(!Number.isSafeInteger(number)||number>maximum)fail('file_too_large',413);return number;}
function headerId(request,name,{optional=false,nullable=false}={}){const value=request.headers.get(name);if(value===null&&optional)return undefined;if(value==='null'&&nullable)return null;if(!uuid(value))fail();return value;}
function headerText(request,name,{required=false,maximum=500}={}){const raw=request.headers.get(name);if(raw===null){if(required)fail();return undefined;}let value;try{value=decodeURIComponent(raw);}catch{fail();}if(!value||[...value].length>maximum||/[\u0000-\u001f\u007f]/u.test(value))fail();return value;}
export function parseFileQuery(entry,parameters){
  const result={};
  for(const[name,raw]of parameters){if(!Object.hasOwn(entry.fields,name)||Object.hasOwn(result,name))fail();const type=entry.fields[name].replace(/\?$/u,'');let value=raw;if(type==='id'&&!uuid(value))fail();if(type==='integer'){value=decimal(raw,100);if(value<1)fail();}if(type==='string'&&(typeof value!=='string'||value.length>6000))fail();result[name]=value;}
  for(const[name,type]of Object.entries(entry.fields))if(!type.endsWith('?')&&!Object.hasOwn(result,name))fail();return result;
}
export function parseFileHeaders(request,operation){
  for(const[name]of request.headers)if(name.startsWith('x-eremite-')&&!['x-eremite-csrf','x-eremite-proxy-token','x-eremite-client-release','x-eremite-sync-epoch','x-eremite-sync-device',...uploadHeaderNames].includes(name))fail();
  const input={idempotencyKey:headerId(request,'idempotency-key')};
  if(operation==='replace'||operation==='text'){input.contentId=headerId(request,'x-eremite-content-id');input.expectedVersionId=headerId(request,'x-eremite-expected-version-id');}
  if(operation==='text'){
    if(!/^text\/plain(?:\s*;\s*charset=utf-8)?$/iu.test(request.headers.get('content-type')??''))fail('cloud_text_content_type_required',415);
    const convert=request.headers.get('x-eremite-convert-to-utf8');if(convert!==null&&!['true','false'].includes(convert))fail();input.convertToUtf8=convert==='true';
    const length=request.headers.get('content-length');if(length!==null)decimal(length,MAX_TEXT_INPUT_BYTES);return input;
  }
  if((request.headers.get('content-type')??'').toLowerCase()!=='application/octet-stream')fail('cloud_binary_content_type_required',415);
  input.fileName=headerText(request,'x-eremite-file-name',{required:true,maximum:255});if(/[\\/]/u.test(input.fileName)||input.fileName==='.'||input.fileName==='..')fail('invalid_file_name');
  input.title=headerText(request,'x-eremite-file-title');input.projectId=headerId(request,'x-eremite-project-id',{optional:true,nullable:true});input.folderId=headerId(request,'x-eremite-folder-id',{optional:true,nullable:true});
  const digest=request.headers.get('x-eremite-file-sha256');if(digest!==null){if(!/^[a-f0-9]{64}$/u.test(digest))fail();input.expectedSha256=digest;}
  const length=request.headers.get('content-length');if(length!==null)input.byteSize=decimal(length,MAX_FILE_BYTES);
  return input;
}
function parseFileJson(entry,body){
  if(!body||typeof body!=='object'||Array.isArray(body))fail();const result={};for(const[name,value]of Object.entries(body)){if(!Object.hasOwn(entry.fields,name))fail();const type=entry.fields[name];if(type==='id'&&!uuid(value))fail();if(type==='integer'&&(!Number.isSafeInteger(value)||value<1))fail();result[name]=value;}for(const name of Object.keys(entry.fields))if(!Object.hasOwn(result,name))fail();return result;
}
export async function readTextBody(request){
  if(request.bodyUsed||request.signal.aborted)fail('file_upload_cancelled',408);
  if(!request.body){const declared=request.headers.get('content-length');if(declared!==null&&Number(declared)!==0)fail('cloud_content_length_mismatch');return '';}
  const reader=request.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});let bytes=0,text='',idle,total,abort,resetIdle,complete=false;
  const stopped=new Promise((_,reject)=>{const timeout=()=>reject(Object.assign(new Error('file_upload_timeout'),{code:'file_upload_timeout',status:408}));resetIdle=()=>{clearTimeout(idle);idle=setTimeout(timeout,60000);};resetIdle();total=setTimeout(timeout,30*60000);abort=()=>reject(Object.assign(new Error('file_upload_cancelled'),{code:'file_upload_cancelled',status:408}));request.signal.addEventListener('abort',abort,{once:true});});
  try{while(true){const part=await Promise.race([reader.read(),stopped]);if(part.done)break;if(!(part.value instanceof Uint8Array))fail();bytes+=part.value.byteLength;if(bytes>MAX_TEXT_INPUT_BYTES)fail('file_too_large',413);resetIdle();text+=decoder.decode(part.value,{stream:true});if(text.length>5*1024*1024)fail('file_too_large',413);}text+=decoder.decode();const declared=request.headers.get('content-length');if(declared!==null&&Number(declared)!==bytes)fail('cloud_content_length_mismatch');complete=true;return text;}
  catch(error){if(error.code==='ERR_ENCODING_INVALID_ENCODED_DATA')fail('unsupported_encoding',422);throw error;}
  finally{clearTimeout(idle);clearTimeout(total);request.signal.removeEventListener('abort',abort);if(!complete)await reader.cancel().catch(()=>{});try{reader.releaseLock();}catch{}}
}
function fileResponseHeaders(descriptor,disposition,type,length){const headers=securityHeaders({'Accept-Ranges':'bytes','Content-Disposition':contentDisposition(disposition,descriptor.fileName),'Content-Type':type,'Content-Length':String(length),'ETag':'"'+descriptor.sha256+'"'});headers.set('Cache-Control','private, no-store, no-transform');return headers;}
export async function respondFile(request,files,input,{download=false,assertBinding}={}){
  const opened=await files.openRead(input),{descriptor,handle}=opened;let closed=false,signalListener,removeRevocation;
  const close=async()=>{if(closed)return;closed=true;removeRevocation?.();if(signalListener)request.signal.removeEventListener('abort',signalListener);try{await handle.close();}finally{if(typeof opened.release==='function')await opened.release();}};
  try{
    opened.assertAuthorized?.();assertBinding?.();
    const safeInline=['image/png','image/jpeg','image/webp','video/mp4','video/webm'].includes(descriptor.mimeType);
    const type=!download&&safeInline?descriptor.mimeType:'application/octet-stream',disposition=!download&&safeInline?'inline':'attachment';
    const etag='"'+descriptor.sha256+'"';
    if(!request.headers.has('range')&&request.headers.get('if-none-match')?.split(',').map(value=>value.trim()).includes(etag)){const headers=fileResponseHeaders(descriptor,disposition,type,0);headers.delete('Content-Length');await close();return new Response(null,{status:304,headers});}
    const ifRange=request.headers.get('if-range'),rangeHeader=request.headers.get('range');const parsed=rangeHeader&&(!ifRange||ifRange===etag)?parseByteRange(rangeHeader,descriptor.byteSize):null;
    if(parsed==='invalid'){const headers=fileResponseHeaders(descriptor,disposition,type,0);headers.delete('Content-Length');headers.set('Content-Range','bytes */'+descriptor.byteSize);await close();return new Response(null,{status:416,headers});}
    const range=parsed==='multiple'?null:parsed,start=range?.start??0,end=range?.end??descriptor.byteSize-1,length=range?end-start+1:descriptor.byteSize;
    const headers=fileResponseHeaders(descriptor,disposition,type,length);if(range)headers.set('Content-Range','bytes '+start+'-'+end+'/'+descriptor.byteSize);
    if(request.method==='HEAD'||length===0){await close();return new Response(request.method==='HEAD'?null:new Uint8Array(),{status:range?206:200,headers});}
    let position=start;
    const body=new ReadableStream({start(controller){removeRevocation=opened.onRevoked?.(()=>{if(!closed){controller.error(Error('file_read_interrupted'));void close();}});},async pull(controller){if(closed)return;try{opened.assertAuthorized?.();assertBinding?.();const buffer=Buffer.alloc(Math.min(64*1024,end-position+1));const result=await handle.read(buffer,0,buffer.length,position);if(closed)return;opened.assertAuthorized?.();assertBinding?.();if(result.bytesRead===0)throw Error('file_read_interrupted');position+=result.bytesRead;controller.enqueue(new Uint8Array(buffer.buffer,buffer.byteOffset,result.bytesRead));if(position>end){controller.close();await close();}}catch{if(!closed)controller.error(Error('file_read_interrupted'));await close();}},async cancel(){await close();}},{highWaterMark:0});
    signalListener=()=>{void close();};request.signal.addEventListener('abort',signalListener,{once:true});if(request.signal.aborted)await close();return new Response(body,{status:range?206:200,headers});
  }catch(error){await close();throw error;}
}
export async function handleFileRequest(request,host,context,entry){
  const url=new URL(request.url);let input;
  if(entry.body==='binary'||entry.body==='text'){if(url.searchParams.size)fail();input=parseFileHeaders(request,entry.operation);}
  else if(entry.body==='none')input=parseFileQuery(entry,url.searchParams);
  else{if(url.searchParams.size)fail();input=null;}
  const syncEpoch=request.headers.get('x-eremite-sync-epoch');
  const syncDevice=request.headers.get('x-eremite-sync-device');
  const hasSyncBinding=syncEpoch!==null||syncDevice!==null;
  if(hasSyncBinding&&((request.method==='POST' && !['binary','text'].includes(entry.body) && entry.operation!=='restore')||!uuid(syncDevice)||!(/^[a-f0-9]{64}$/u).test(syncEpoch??'')))fail();
  const assertDeviceBinding=hasSyncBinding?()=>{
    assertSyncDevice(host.database,context,syncDevice);
    checkEpoch(host.database,syncEpoch);
  }:undefined;
  assertDeviceBinding?.();
  const files=createCloudFiles(host.state.runtime,context,{identity:host.identity,assertWriteBinding:request.method==='POST'?assertDeviceBinding:undefined});
  if(entry.body==='binary'){const result=await files[entry.operation](input,request.body??new ReadableStream({start(controller){controller.close();}}),{signal:request.signal});return json(result);}
  if(entry.body==='text'){
    const admitted=await files.beginTextSave(input,{signal:request.signal});if(admitted.replay)return json(admitted.replay);try{const text=await readTextBody(request);return json(await files.finishTextSave(admitted.ticket,text));}catch(error){await files.cancelTextSave(admitted.ticket,error);throw error;}
  }
  if(entry.body==='json'){input=parseFileJson(entry,await readBoundedJson(request,{maxBytes:8192,timeoutMs:10000}));if(entry.recent)host.identity.requireRecent(context);}
  switch(entry.operation){
    case'descriptor':return json(await files.descriptor(input));
    case'preview':{const result=await inspectFilePreview(files,input);assertDeviceBinding?.();const query=new URLSearchParams({contentId:result.contentId,versionId:result.versionId});return json({...result,contentUrl:'/api/files/content?'+query,downloadUrl:'/api/files/download?'+query,limits:cloudPreviewLimits});}
    case'versions':return json(await files.history(input));
    case'content':return respondFile(request,files,input,{assertBinding:assertDeviceBinding});
    case'download':return respondFile(request,files,input,{download:true,assertBinding:assertDeviceBinding});
    case'text':return json(await files.readText(input));
    case'text-profile':{
      const {text,encoding,versionId,byteSize}=await files.readText(input);
      assertDeviceBinding?.();
      let codePoints=0;
      for (const _ of text) codePoints++;
      const newlineCount=(text.match(/\r\n|[\r\n]/gu)??[]).length;
      return json({versionId,encoding,byteSize,codePoints,lines:text ? newlineCount+(/(?:\n|\r)$/u.test(text)?0:1) : 0});
    }
    case'quota':return json(await files.quota());
    case'operation':return json(await files.operationStatus(input));
    case'restore':return json(await files.restoreVersion(input));
    case'delete':return json(await files.permanentDelete(input));
    default:fail('capability_disabled',403);
  }
}
