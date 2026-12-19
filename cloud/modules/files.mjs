import {registerReadLease} from '../identity/read-leases.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {assertCloudContext} from '../identity/identity.mjs';
import {createCoreServices} from './core.mjs';
import {validateContentMetadata} from '../../src/modules/inbox/rules.mjs';
import {maximumEditableTextBytes,decodeEditableText,encodeEditedText} from '../../src/modules/inbox/text-editing-rules.mjs';
import {createCloudFileStorage,assertStorageUuid,assertStorageSha,storageFingerprintEquals} from '../runtime/file-storage.mjs';
import {keysetInput,keysetPage,validateId,validateRevision} from './common.mjs';

export const cloudFileLimits=Object.freeze({maximumBytes:536870912,defaultQuotaBytes:10737418240,receivingPerWorkspace:1,receivingPerInstance:2,progressTimeoutMs:60000,totalTimeoutMs:1800000,gcGraceMs:86400000});
const ACTIVE="('receiving','staged','publishing')";
const fail=(code,status=400)=>{throw Object.assign(new Error(code),{code,status});};
const ms=runtime=>runtime.fileClock?.()??Date.now();
const iso=runtime=>new Date(ms(runtime)).toISOString();
const digest=value=>createHash('sha256').update(value).digest('hex');
function checkedRuntime(runtime){if(!runtime?.database||typeof runtime.withWriterLease!=='function'||typeof runtime.ownerState!=='function'||typeof runtime.assertFinalDeletionAllowed!=='function'||typeof runtime.additionalReservedBytes!=='function'||typeof runtime.assertWritesAllowed!=='function')fail('file_runtime_unavailable',503);const owner=runtime.owner;if(!owner||owner.datasetId!==runtime.datasetId||!Number.isSafeInteger(owner.pid)||owner.pid<=0||typeof owner.processIdentity!=='string')fail('file_owner_invalid',503);assertStorageUuid(owner.token);return runtime.database;}
function shortTransaction(db,work){if(db.isTransaction)fail('file_nested_transaction',503);db.exec('BEGIN IMMEDIATE');try{const value=work();if(value&&typeof value.then==='function')fail('file_async_transaction',503);db.exec('COMMIT');return value;}catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}}
function name(value){if(typeof value!=='string')fail('file_name_invalid');const result=value.normalize('NFKC').trim();if(!result||result.length>255||/[\u0000-\u001f\u007f/\\]/u.test(result)||['.','..'].includes(result))fail('file_name_invalid');return result;}
function title(value){return validateContentMetadata({title:value,status:'inbox'},()=>fail('invalid_metadata'));}
function key(value){if(typeof value!=='string'||!/^[A-Za-z0-9._:-]{1,128}$/u.test(value))fail('file_idempotency_invalid');return value;}
function optionalSize(value){if(value===undefined||value===null)return null;if(!Number.isSafeInteger(value)||value<0||value>cloudFileLimits.maximumBytes)fail('file_too_large',413);return value;}
function assertInput(input,allowed){if(!input||Object.getPrototypeOf(input)!==Object.prototype||Object.keys(input).some(field=>!allowed.includes(field)))fail('file_input_invalid');}
function mime(header,fileName){
 const ascii=header.toString('latin1');
 if(header.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return'image/png';
 if(header[0]===255&&header[1]===216&&header[2]===255)return'image/jpeg';
 if(ascii.startsWith('GIF87a')||ascii.startsWith('GIF89a'))return'image/gif';
 if(ascii.startsWith('RIFF')&&ascii.slice(8,12)==='WEBP')return'image/webp';
 if(ascii.startsWith('%PDF-'))return'application/pdf';
 if(ascii.startsWith('PK\x03\x04')||ascii.startsWith('PK\x05\x06'))return /\.docx$/iu.test(fileName)?'application/vnd.openxmlformats-officedocument.wordprocessingml.document':'application/zip';
 if(ascii.slice(4,8)==='ftyp')return'video/mp4';
 if(header.subarray(0,4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3]))&&/\.webm$/iu.test(fileName))return'video/webm';
 if(ascii.startsWith('RIFF')&&ascii.slice(8,12)==='WAVE')return'audio/wav';
 if(ascii.startsWith('ID3')||(header[0]===255&&(header[1]&224)===224))return'audio/mpeg';
 if(ascii.startsWith('OggS'))return'audio/ogg';
 if(/\.(?:txt|md|markdown|csv|json|log)$/iu.test(fileName))return'text/plain';
 return'application/octet-stream';
}
function projection(row){return row?{contentId:row.content_id,assetId:row.asset_id,versionId:row.version_id,versionNumber:row.version_number,fileName:row.file_name,mimeType:row.mime_type,sha256:row.sha256,byteSize:row.byte_size,createdAt:row.created_at,sourceVersionId:row.source_version_id??null}:null;}
function operationOwner(row,runtime){return{formatVersion:1,datasetId:runtime.datasetId,token:row.owner_token,pid:row.owner_pid,processIdentity:row.owner_identity};}
function fileError(error){if(error?.code==='ENOENT')return Object.assign(new Error('file_missing'),{code:'file_missing',status:410});if(typeof error?.code==='string'&&(error.code.startsWith('file_')||['not_found','identity_required','identity_reauthentication_required','revision_conflict','project_unavailable','invalid_location'].includes(error.code)))return error;return Object.assign(new Error('file_unavailable'),{code:'file_unavailable',status:503});}
function policy(db,runtime,storage,workspace,reserve){
 const quota=db.prepare('SELECT byte_limit FROM file_workspace_quotas WHERE workspace_id=?').get(workspace)?.byte_limit??cloudFileLimits.defaultQuotaBytes;
 const blobs=db.prepare('SELECT COALESCE(SUM(byte_size),0) AS n FROM file_blobs WHERE workspace_id=?').get(workspace).n;
 const pending=db.prepare('SELECT COALESCE(SUM(reserved_bytes),0) AS n FROM file_operations WHERE workspace_id=?').get(workspace).n;
 const orphans=db.prepare('SELECT COALESCE(SUM(o.byte_size),0) AS n FROM file_gc_orphans o WHERE o.workspace_id=? AND NOT EXISTS(SELECT 1 FROM file_blobs b WHERE b.workspace_id=o.workspace_id AND b.storage_key=o.storage_key)').get(workspace).n;
 if(blobs+pending+orphans+reserve>quota)fail('file_quota_exceeded',413);
 const global=db.prepare('SELECT COALESCE(SUM(reserved_bytes),0) AS n FROM file_operations').get().n;
 const extra=runtime.additionalReservedBytes();if(!Number.isSafeInteger(extra)||extra<0)fail('file_reservation_state_invalid',503);
 const disk=storage.disk(),floor=BigInt(Math.max(1073741824,runtime.minimumFileHeadroomBytes??0));
 const headroom=disk.totalBytes/10n>floor?disk.totalBytes/10n:floor;
 if(disk.availableBytes-BigInt(global+extra+reserve)<headroom)fail('file_insufficient_space',507);
 const pendingGc=db.prepare('SELECT COALESCE(SUM(byte_size),0) AS n FROM file_blobs WHERE workspace_id=? AND unreferenced_since IS NOT NULL').get(workspace).n;
 return{limitBytes:quota,usedBytes:blobs+orphans,quotaBytes:quota,storedBytes:blobs,orphanBytes:orphans,pendingGcBytes:pendingGc+orphans,reservedBytes:pending,availableBytes:Math.max(0,quota-blobs-pending-orphans)};
}

/** Pure database owner read. Tool/history composition gains no filesystem capability. */
export function createCloudFileMetadataReader(database,context){
 assertCloudContext(context,database);const core=createCoreServices(database,context);
 return Object.freeze({metadata(input){
  assertInput(input,['contentId','versionId']);assertCloudContext(context,database);
  const item=core.inbox.get({id:validateId(input.contentId)});if(!item||item.kind!=='file')fail('not_found',404);if(item.trashed_at)fail('file_trashed',410);core.inbox.requireLive({id:input.contentId});
  if(input.versionId!==undefined)validateId(input.versionId);
  const row=database.prepare('SELECT a.content_item_id AS content_id,a.id AS asset_id,v.id AS version_id,v.version_number,v.file_name,v.mime_type,v.created_at,v.source_version_id,b.sha256,b.byte_size FROM file_assets a JOIN file_versions v ON v.workspace_id=a.workspace_id AND v.asset_id=a.id JOIN file_blobs b ON b.workspace_id=v.workspace_id AND b.id=v.blob_id WHERE a.workspace_id=? AND a.content_item_id=? AND v.id=COALESCE(?,a.current_version_id)').get(context.workspaceId,input.contentId,input.versionId??null);
  if(!row)fail('not_found',404);return projection(row);
 }});
}

/** Inbox owns file rows/bytes. Other entity rules are called through public services. */
export function createCloudFiles(runtime,context,{identity,assertWriteBinding}={}){
 const db=checkedRuntime(runtime);assertCloudContext(context,db);const storage=createCloudFileStorage(runtime);const core=createCoreServices(db,context),tickets=new WeakMap();
 const unifiedVersionMetadata=db.prepare("SELECT 1 FROM pragma_table_info('file_versions') WHERE name='change_source'").get();
 const check=()=>assertCloudContext(context,db);
 const fault=(phase,op)=>runtime.fileFault?.(phase,{operationId:op.id,workspaceId:op.workspace_id});
 function content(id,{trash=false}={}){check();const row=core.inbox.get({id:validateId(id)});if(!row||row.kind!=='file')fail('not_found',404);if(!trash){if(row.trashed_at)fail('file_trashed',410);core.inbox.requireLive({id});}return row;}
 function asset(id,{trash=false}={}){const item=content(id,{trash});const row=db.prepare('SELECT * FROM file_assets WHERE workspace_id=? AND content_item_id=?').get(context.workspaceId,id);if(!row)fail('file_integrity_error',503);return{item,row};}
 function rawDescriptor(contentId,versionId,{trash=false}={}){const value=asset(contentId,{trash});const selected=versionId??value.row.current_version_id;if(versionId!==undefined)validateId(versionId);const row=db.prepare('SELECT a.content_item_id AS content_id,a.id AS asset_id,v.id AS version_id,v.version_number,v.file_name,v.mime_type,v.created_at,v.source_version_id,v.text_metadata,b.id AS blob_id,b.storage_key,b.sha256,b.byte_size FROM file_assets a JOIN file_versions v ON v.workspace_id=a.workspace_id AND v.asset_id=a.id JOIN file_blobs b ON b.workspace_id=v.workspace_id AND b.id=v.blob_id WHERE a.workspace_id=? AND a.content_item_id=? AND v.id=?').get(context.workspaceId,contentId,selected);if(!row)fail('not_found',404);return row;}
 function current(id,expected){const value=asset(id);if(typeof expected!=='string'||!expected)fail('file_expected_version_required');if(value.row.current_version_id!==expected)fail('revision_conflict',409);return value;}
 function location(projectId,folderId){return core.inbox.validateFileLocation({projectId,folderId});}
 function binding(input,kind){const fileName=name(input.fileName),declared=optionalSize(input.byteSize);const expectedSha=input.expectedSha256==null?null:assertStorageSha(input.expectedSha256);let canonical={kind,fileName,byteSize:declared,expectedSha256:expectedSha};
  if(kind==='upload')canonical={...canonical,title:title(input.title??fileName),projectId:input.projectId??null,folderId:input.folderId??null};
  else canonical={...canonical,contentId:validateId(input.contentId),expectedVersionId:validateId(input.expectedVersionId)};
  if(kind==='text')canonical={...canonical,convertToUtf8:input.convertToUtf8===true};
  if(kind==='restore')canonical={...canonical,sourceVersionId:validateId(input.sourceVersionId)};
  return{canonical,binding:digest(JSON.stringify(canonical)),fileName,declared,expectedSha};
 }
 function checkUploadCapacity(kind){
  const active=db.prepare(`SELECT workspace_id FROM file_operations WHERE state IN ${ACTIVE} AND kind IN('upload','replace','text')`).all();
  if(kind!=='restore'&&(active.length>=2||active.some(row=>row.workspace_id===context.workspaceId)))fail('file_upload_busy',429);
 }
 function admitPrepared(input,kind,prepared,{checkCapacity=false}={}){
   const prior=db.prepare('SELECT * FROM file_operations WHERE workspace_id=? AND idempotency_key=?').get(context.workspaceId,input.idempotencyKey);
   if(prior){if(prior.binding_sha256!==prepared.binding||prior.kind!==kind)fail('file_idempotency_conflict',409);if(prior.state==='committed'&&prior.result_json)return{replay:{...JSON.parse(prior.result_json),replayed:true,bodyIgnored:true}};fail('file_operation_conflict',409);}
   let item,logicalAsset;if(kind==='upload')location(prepared.canonical.projectId,prepared.canonical.folderId);else{const found=current(input.contentId,input.expectedVersionId);item=found.item;logicalAsset=found.row;}
   if(checkCapacity)checkUploadCapacity(kind);
   const reservation=kind==='restore'?0:kind==='text'?maximumEditableTextBytes:prepared.declared??cloudFileLimits.maximumBytes;policy(db,runtime,storage,context.workspaceId,reservation);
   const op={id:randomUUID(),workspace_id:context.workspaceId,kind,content_id:item?.id??randomUUID(),asset_id:logicalAsset?.id??randomUUID(),expected_version_id:input.expectedVersionId??null,file_name:prepared.fileName,title:item?.title??prepared.canonical.title,project_id:item?.project_id??prepared.canonical.projectId??null,folder_id:item?.folder_id??prepared.canonical.folderId??null,declared_size:kind==='text'?null:prepared.declared,expected_sha256:prepared.expectedSha,reserved_bytes:reservation,state:'receiving',created_at:ms(runtime),convertToUtf8:input.convertToUtf8===true};
   db.prepare("INSERT INTO file_operations(workspace_id,id,idempotency_key,binding_sha256,kind,state,content_id,asset_id,expected_version_id,file_name,title,project_id,folder_id,declared_size,expected_sha256,reserved_bytes,owner_token,owner_pid,owner_identity,created_at,updated_at) VALUES(?,?,?,?,?,'receiving',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(op.workspace_id,op.id,input.idempotencyKey,prepared.binding,kind,op.content_id,op.asset_id,op.expected_version_id,op.file_name,op.title,op.project_id,op.folder_id,op.declared_size,op.expected_sha256,reservation,runtime.owner.token,runtime.owner.pid,runtime.owner.processIdentity,op.created_at,op.created_at);
   return{op};
 }
 function admit(input,kind){
  check();runtime.assertWritesAllowed();assertStorageUuid(context.workspaceId);key(input.idempotencyKey);
  if(input.idempotencyKey.startsWith('tool-output:'))fail('file_idempotency_invalid');
  const prepared=binding(input,kind);
  return runtime.withWriterLease(()=>shortTransaction(db,()=>{
   check();runtime.assertWritesAllowed();assertWriteBinding?.();
   return admitPrepared(input,kind,prepared,{checkCapacity:true});
  }));
 }
 async function settle(op,error){for(let attempt=0;attempt<100;attempt++){try{return runtime.withWriterLease(()=>shortTransaction(db,()=>{const live=db.prepare('SELECT * FROM file_operations WHERE workspace_id=? AND id=?').get(op.workspace_id,op.id);if(!live||live.state==='committed'||['failed','cancelled','reconciled'].includes(live.state))return;storage.removeStaging(op.workspace_id,op.id,live.published_sha256??live.staged_sha256);
  // Published, unregistered bytes are retained and charged until safe GC.
  const published=live.published_sha256??live.staged_sha256;
  if(published&&!db.prepare('SELECT 1 FROM file_blobs WHERE workspace_id=? AND storage_key=?').get(op.workspace_id,published)&&storage.blobState(op.workspace_id,published)){
   const info=storage.inspectBlob(op.workspace_id,published);db.prepare('INSERT INTO file_gc_orphans(workspace_id,storage_key,byte_size,first_observed_at) VALUES(?,?,?,?) ON CONFLICT(workspace_id,storage_key) DO NOTHING').run(op.workspace_id,published,info.byteSize,ms(runtime));
  }
  db.prepare("UPDATE file_operations SET state=?,reserved_bytes=0,error_code=?,updated_at=? WHERE workspace_id=? AND id=? AND state<>'committed'").run(error?.code==='file_cancelled'?'cancelled':'failed',String(error?.code??'file_unavailable').slice(0,80),ms(runtime),op.workspace_id,op.id);
 }));}catch(cause){if(cause.code!=='cloud_writer_busy'||attempt===99)throw cause;await new Promise(resolve=>setTimeout(resolve,10));}}}
 async function receive(op,body,{signal}={}){
  storage.ensureWorkspace(op.workspace_id);fault('before_receive',op);let handle,reader,iterator,total=0,header=Buffer.alloc(0),closed=false,emptyChunks=0,eof=false;const hash=createHash('sha256');const deadline=performance.now()+cloudFileLimits.totalTimeoutMs;let progressAt=performance.now();
  try{
   ({handle}=await storage.createStaging(op.workspace_id,op.id));reader=body?.getReader?.();iterator=!reader?body?.[Symbol.asyncIterator]?.():null;if(!reader&&!iterator&&op.declared_size!==0)fail('file_body_required');
   while(reader||iterator){if(signal?.aborted)fail('file_cancelled',400);const remaining=Math.min(deadline-performance.now(),cloudFileLimits.progressTimeoutMs-(performance.now()-progressAt));if(remaining<=0)fail('file_upload_timeout',408);let timer,abort;
    const stopped=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Object.assign(new Error('file_upload_timeout'),{code:'file_upload_timeout',status:408})),remaining);abort=()=>reject(Object.assign(new Error('file_cancelled'),{code:'file_cancelled',status:400}));signal?.addEventListener('abort',abort,{once:true});});
    let part;try{part=await Promise.race([reader?reader.read():iterator.next(),stopped]);}finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);}
    if(part.done){eof=true;break;}if(!(part.value instanceof Uint8Array))fail('file_body_invalid');const bytes=Buffer.from(part.value.buffer,part.value.byteOffset,part.value.byteLength);if(bytes.length===0){if(++emptyChunks>1024)fail('file_body_invalid');continue;}emptyChunks=0;progressAt=performance.now();total+=bytes.length;if(total>cloudFileLimits.maximumBytes||total>op.reserved_bytes)fail('file_too_large',413);if(op.declared_size!==null&&total>op.declared_size)fail('file_length_mismatch');
    if(header.length<4096)header=Buffer.concat([header,bytes.subarray(0,4096-header.length)]);hash.update(bytes);let offset=0;while(offset<bytes.length){const result=await handle.write(bytes,offset,bytes.length-offset,null);if(result.bytesWritten<=0)fail('file_write_failed',507);offset+=result.bytesWritten;}
    fault('after_chunk',op);
   }
   if(signal?.aborted)fail('file_cancelled',400);if(op.declared_size!==null&&total!==op.declared_size)fail('file_length_mismatch');const sha=hash.digest('hex');if(op.expected_sha256&&op.expected_sha256!==sha)fail('file_sha_mismatch');await handle.sync();fault('after_staging_sync',op);await handle.close();closed=true;
   if(signal?.aborted)fail('file_cancelled',400);check();const staged=await storage.inspectStaging(op.workspace_id,op.id);if(staged.sha256!==sha||staged.byteSize!==total)fail('file_integrity_error',503);
   runtime.withWriterLease(()=>shortTransaction(db,()=>{check();db.prepare("UPDATE file_operations SET state='staged',received_bytes=?,staged_sha256=?,updated_at=? WHERE workspace_id=? AND id=? AND state='receiving'").run(total,sha,ms(runtime),op.workspace_id,op.id);db.prepare('DELETE FROM file_gc_orphans WHERE workspace_id=? AND storage_key=?').run(op.workspace_id,sha);db.prepare('UPDATE file_blobs SET unreferenced_since=NULL WHERE workspace_id=? AND storage_key=?').run(op.workspace_id,sha);}));fault('after_staged',op);return{sha256:sha,byteSize:total,mimeType:mime(header,op.file_name),stagingFingerprint:staged.fingerprint};
  }finally{if(handle&&!closed)await handle.close();if(reader){if(!eof)void reader.cancel().catch(()=>{});try{reader.releaseLock();}catch{}}else if(!eof&&iterator?.return){void Promise.resolve(iterator.return()).catch(()=>{});}}
 }
 function recordPublished(op,bytes,{textMetadata=null,sourceVersionId=null,signal}={}){
  if(op.kind==='upload'){
   location(op.project_id,op.folder_id);const timestamp=iso(runtime);
   db.prepare("INSERT INTO content_items(workspace_id,id,kind,title,source_url,file_asset_id,status,project_id,folder_id,created_at,updated_at) VALUES(?,?,'file',?,NULL,?,'inbox',?,?,?,?)").run(op.workspace_id,op.content_id,op.title,op.asset_id,op.project_id,op.folder_id,timestamp,timestamp);
  }else current(op.content_id,op.expected_version_id);
  let blob=db.prepare('SELECT * FROM file_blobs WHERE workspace_id=? AND storage_key=?').get(op.workspace_id,bytes.sha256);if(blob&&blob.byte_size!==bytes.byteSize)fail('file_integrity_error',503);if(!blob){blob={id:randomUUID()};db.prepare('INSERT INTO file_blobs(workspace_id,id,storage_key,sha256,byte_size,created_at) VALUES(?,?,?,?,?,?)').run(op.workspace_id,blob.id,bytes.sha256,bytes.sha256,bytes.byteSize,ms(runtime));}
  const versionId=randomUUID(),createdAt=iso(runtime);const number=(db.prepare('SELECT MAX(version_number) AS n FROM file_versions WHERE workspace_id=? AND asset_id=?').get(op.workspace_id,op.asset_id).n??0)+1;
  if(op.kind==='upload')db.prepare('INSERT INTO file_assets(workspace_id,id,content_item_id,current_version_id,created_at) VALUES(?,?,?,?,?)').run(op.workspace_id,op.asset_id,op.content_id,versionId,createdAt);
  const metadata=JSON.stringify(textMetadata);
  const fields=[op.workspace_id,versionId,op.asset_id,blob.id,number,sourceVersionId,op.file_name,bytes.mimeType,textMetadata?metadata:null,createdAt];
  if(unifiedVersionMetadata){
   const changeSource=op.kind==='text'?'text_edit':op.kind;
   db.prepare(`INSERT INTO file_versions(workspace_id,id,asset_id,blob_id,version_number,source_version_id,file_name,mime_type,text_metadata,created_at,
     change_source,text_encoding,text_bom,text_newline,text_trailing_newline) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
     .run(...fields,changeSource,textMetadata?.encoding??null,textMetadata?.bom??null,textMetadata?.newline??null,
       typeof textMetadata?.trailingNewline==='boolean'?Number(textMetadata.trailingNewline):null);
  }else{
   db.prepare('INSERT INTO file_versions(workspace_id,id,asset_id,blob_id,version_number,source_version_id,file_name,mime_type,text_metadata,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(...fields);
  }
  if(op.kind!=='upload'){const changed=db.prepare('UPDATE file_assets SET current_version_id=?,revision=revision+1 WHERE workspace_id=? AND id=? AND current_version_id=?').run(versionId,op.workspace_id,op.asset_id,op.expected_version_id);if(changed.changes!==1)fail('revision_conflict',409);db.prepare('UPDATE content_items SET revision=revision+1,updated_at=? WHERE workspace_id=? AND id=?').run(createdAt,op.workspace_id,op.content_id);}
  db.prepare('UPDATE file_blobs SET unreferenced_since=NULL WHERE workspace_id=? AND id=?').run(op.workspace_id,blob.id);db.prepare('DELETE FROM file_gc_orphans WHERE workspace_id=? AND storage_key=?').run(op.workspace_id,bytes.sha256);
  const answer={contentId:op.content_id,assetId:op.asset_id,versionId,versionNumber:number,fileName:op.file_name,mimeType:bytes.mimeType,sha256:bytes.sha256,byteSize:bytes.byteSize,createdAt,sourceVersionId,operationId:op.id};
  db.prepare("UPDATE file_operations SET state='committed',reserved_bytes=0,result_json=?,updated_at=? WHERE workspace_id=? AND id=? AND state='publishing'").run(JSON.stringify(answer),ms(runtime),op.workspace_id,op.id);fault('before_database_commit',op);if(signal?.aborted)fail('file_cancelled',400);return answer;
 }
 async function commit(op,bytes,{textMetadata=null,sourceVersionId=null,signal,verifiedBlob=null}={}){
  if(signal?.aborted)fail('file_cancelled',400);let verified=verifiedBlob;const exists=storage.blobState(op.workspace_id,bytes.sha256);if(exists&&!verified)verified=await storage.verifyBlob(op.workspace_id,bytes.sha256,bytes.byteSize);
  for(let attempt=0;attempt<3;attempt++){
   let verifyAgain=false;
   const result=runtime.withWriterLease(()=>{
    check();runtime.assertWritesAllowed();assertWriteBinding?.();if(signal?.aborted)fail('file_cancelled',400);const live=db.prepare('SELECT * FROM file_operations WHERE workspace_id=? AND id=?').get(op.workspace_id,op.id);if(live?.state==='committed')return{...JSON.parse(live.result_json),replayed:true};if(!live||live.state!=='staged')fail('file_operation_conflict',409);
    if(op.kind==='upload')location(op.project_id,op.folder_id);else current(op.content_id,op.expected_version_id);
    const final=storage.blobState(op.workspace_id,bytes.sha256);if(final&&(!verified||!storageFingerprintEquals(final,verified.fingerprint))){verifyAgain=true;return null;}
    shortTransaction(db,()=>{db.prepare("UPDATE file_operations SET state='publishing',published_sha256=?,updated_at=? WHERE workspace_id=? AND id=? AND state='staged'").run(bytes.sha256,ms(runtime),op.workspace_id,op.id);db.prepare('DELETE FROM file_gc_orphans WHERE workspace_id=? AND storage_key=?').run(op.workspace_id,bytes.sha256);db.prepare('UPDATE file_blobs SET unreferenced_since=NULL WHERE workspace_id=? AND storage_key=?').run(op.workspace_id,bytes.sha256);});fault('before_publish',op);
    if(signal?.aborted)fail('file_cancelled',400);if(!final){if(!storage.publish(op.workspace_id,op.id,bytes.sha256,bytes.stagingFingerprint))fail('file_publication_conflict',409);}else storage.removeStaging(op.workspace_id,op.id);fault('after_publish',op);
    const committed=core.transaction(()=>{
     check();runtime.assertWritesAllowed();assertWriteBinding?.();
     if(signal?.aborted)fail('file_cancelled',400);
     return recordPublished(op,bytes,{textMetadata,sourceVersionId,signal});
    });fault('after_database_commit',op);return committed;
   });
   if(verifyAgain){verified=await storage.verifyBlob(op.workspace_id,bytes.sha256,bytes.byteSize);continue;}return result;
  }
  fail('file_publication_conflict',409);
 }
 async function write(input,kind,body,options={}){assertInput(input,['contentId','expectedVersionId','idempotencyKey','fileName','mimeType','title','projectId','folderId','byteSize','expectedSha256']);if(kind!=='upload'&&['title','projectId','folderId'].some(field=>input[field]!==undefined))fail('file_metadata_owned_elsewhere');if(options.signal?.aborted)fail('file_cancelled',400);const admitted=admit(input,kind);if(admitted.replay)return admitted.replay;const {op}=admitted;try{const bytes=await receive(op,body,options);const result=await commit(op,bytes,{signal:options.signal});fault('before_response',op);return result;}catch(error){try{await settle(op,error);}catch(settleError){throw fileError(settleError);}throw fileError(error);}}
 /**
  * Internal Automation publication. Operations reserve quota and stage independently.
  * Files, their sync changes and the owner service's completion share one commit.
  */
 async function publishToolOutputBatch({runId, outputs}, {signal, completeRun}={}){
  check();runtime.assertWritesAllowed();
  if(typeof assertWriteBinding!=='function'||typeof completeRun!=='function')fail('file_tool_binding_required',403);
  validateId(runId);
  if(!Array.isArray(outputs)||outputs.length<1||outputs.length>100)fail('file_tool_batch_invalid');
  const members=outputs.map(({body,...input})=>{
   assertInput(input,['fileName','title','projectId','folderId','byteSize','expectedSha256']);
   const prepared=binding(input,'upload');
   if(prepared.declared===null||!prepared.expectedSha)fail('file_tool_batch_invalid');
   return {body,prepared};
  });
  if(members.reduce((sum,item)=>sum+item.prepared.declared,0)>cloudFileLimits.maximumBytes)fail('file_too_large',413);
  const batchDigest=digest(JSON.stringify(members.map(item=>item.prepared.binding)));
  const keys=members.map((_,index)=>'tool-output:'+runId+':'+index);
  const admitted=runtime.withWriterLease(()=>shortTransaction(db,()=>{
   check();runtime.assertWritesAllowed();assertWriteBinding();
   if(signal?.aborted)fail('file_cancelled',400);
   const read=db.prepare('SELECT state,result_json,binding_sha256 FROM file_operations WHERE workspace_id=? AND idempotency_key=?');
   const prior=keys.map(id=>read.get(context.workspaceId,id));
   if(prior.some(Boolean)){
    if(!prior.every(row=>row?.binding_sha256===batchDigest))fail('file_idempotency_conflict',409);
    if(!prior.every(row=>row.state==='committed'&&row.result_json))fail('file_operation_conflict',409);
    return {replay:prior.map(row=>JSON.parse(row.result_json))};
   }
   checkUploadCapacity('upload');
   return {ops:members.map(({prepared},index)=>admitPrepared({idempotencyKey:keys[index]},'upload',{...prepared,binding:batchDigest}).op)};
  }));
  if(admitted.replay)return {outputs:admitted.replay,replayed:true};
  const {ops}=admitted;
  try{
   const staged=[];
   for(let index=0;index<ops.length;index++)staged.push(await receive(ops[index],members[index].body,{signal}));
   for(let attempt=0;attempt<3;attempt++){
    const verified=new Map();
    for(const bytes of staged){
     if(!verified.has(bytes.sha256)&&storage.blobState(context.workspaceId,bytes.sha256))
      verified.set(bytes.sha256,await storage.verifyBlob(context.workspaceId,bytes.sha256,bytes.byteSize));
    }
    const results=runtime.withWriterLease(()=>{
     check();runtime.assertWritesAllowed();assertWriteBinding();
     if(signal?.aborted)fail('file_cancelled',400);
     for(const [index,bytes] of staged.entries()){
      const op=ops[index];location(op.project_id,op.folder_id);
      const live=db.prepare('SELECT state,staged_sha256,received_bytes FROM file_operations WHERE workspace_id=? AND id=?').get(context.workspaceId,op.id);
      if(!live||live.state!=='staged'||live.staged_sha256!==bytes.sha256||live.received_bytes!==bytes.byteSize)fail('file_operation_conflict',409);
      const onDisk=storage.blobState(context.workspaceId,bytes.sha256);
      if(onDisk&&(!verified.has(bytes.sha256)||!storageFingerprintEquals(onDisk,verified.get(bytes.sha256).fingerprint)))return null;
     }
     shortTransaction(db,()=>{
      const mark=db.prepare("UPDATE file_operations SET state='publishing',published_sha256=?,updated_at=? WHERE workspace_id=? AND id=? AND state='staged'");
      for(const [index,bytes] of staged.entries())mark.run(bytes.sha256,ms(runtime),context.workspaceId,ops[index].id);
     });
     const linked=new Set(verified.keys());
     for(const [index,bytes] of staged.entries()){
      const op=ops[index];fault('before_publish',op);
      if(signal?.aborted)fail('file_cancelled',400);
      if(linked.has(bytes.sha256))storage.removeStaging(context.workspaceId,op.id);
      else{
       if(!storage.publish(context.workspaceId,op.id,bytes.sha256,bytes.stagingFingerprint))fail('file_publication_conflict',409);
       linked.add(bytes.sha256);
      }
      fault('after_publish',op);
     }
     return core.transaction(unit=>{
      check();runtime.assertWritesAllowed();assertWriteBinding();
      if(signal?.aborted)fail('file_cancelled',400);
      const complete=ops.map((op,index)=>recordPublished(op,staged[index],{signal}));
      const completion=completeRun(unit,complete);
      if(completion&&typeof completion.then==='function'){
       void Promise.resolve(completion).catch(()=>{});
       fail('file_tool_completion_must_be_synchronous',503);
      }
      if(signal?.aborted)fail('file_cancelled',400);
      return complete;
     });
    });
    if(results){
     fault('before_response',ops[0]);
     return {outputs:results,replayed:false};
    }
   }
   fail('file_publication_conflict',409);
  }catch(error){
   const cleanups=await Promise.allSettled(ops.map(op=>settle(op,error)));
   const failure=cleanups.find(result=>result.status==='rejected');
   throw fileError(failure?.reason??error);
  }
 }
 async function openRead(input){
  assertInput(input,['contentId','versionId']);
  return openDescriptor(rawDescriptor(input.contentId,input.versionId));
 }
 async function openDescriptor(row){
  let opened;
  try{
   opened=await storage.openBlob(context.workspaceId,row.storage_key,row.byte_size);check();
   let revoked=false,releasePromise;const listeners=new Set();let unregister=()=>{};
   const release=()=>{if(!releasePromise){unregister();releasePromise=opened.release();}return releasePromise;};
   const allowed=()=>{if(revoked)fail('identity_required',401);check();};
   const invalidate=()=>{if(revoked)return;revoked=true;for(const listener of [...listeners]){try{listener();}catch{}}void release().catch(()=>{});};
   unregister=registerReadLease(db,context,invalidate);
   const handle=Object.freeze({
    async read(buffer,offset=0,length=buffer.byteLength-offset,position=null){
     try{
      allowed();if(!Buffer.isBuffer(buffer)&&!(buffer instanceof Uint8Array))throw new TypeError('read buffer required');
      if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(length)||length<0||offset+length>buffer.byteLength)throw new RangeError('invalid read bounds');
      const privateBytes=Buffer.alloc(Math.min(length,65536));
      try{const result=await opened.handle.read(privateBytes,0,privateBytes.length,position);allowed();privateBytes.copy(buffer,offset,0,result.bytesRead);return{bytesRead:result.bytesRead,buffer};}finally{privateBytes.fill(0);}
     }catch(error){invalidate();await release();throw error;}
    },
    async stat(){try{allowed();const result=await opened.handle.stat();allowed();return result;}catch(error){invalidate();await release();throw error;}},
    close:release,
   });
   return{descriptor:projection(row),handle,release,assertAuthorized:allowed,onRevoked(listener){listeners.add(listener);if(revoked)listener();return()=>listeners.delete(listener);}};
  }catch(error){if(opened)await opened.release();throw fileError(error);}
 }
 function listExportOriginals(after = '') {
  check();
  if (after !== '') assertStorageSha(after);
  return db.prepare(`SELECT b.id,b.sha256,b.byte_size AS byteSize FROM file_blobs b
   WHERE b.workspace_id=? AND b.sha256>? AND EXISTS (
    SELECT 1 FROM file_versions v WHERE v.workspace_id=b.workspace_id AND v.blob_id=b.id
   ) ORDER BY b.sha256 LIMIT 64`).all(context.workspaceId,after);
 }
 function openExportOriginal(sha256) {
  check();
  assertStorageSha(sha256);
  // Export includes retained historical and recoverably trashed versions. It
  // never grants a raw storage key that has no version in the owner's archive.
  const row = db.prepare(`SELECT b.storage_key,b.sha256,b.byte_size
   FROM file_blobs b WHERE b.workspace_id=? AND b.sha256=? AND EXISTS (
    SELECT 1 FROM file_versions v WHERE v.workspace_id=b.workspace_id AND v.blob_id=b.id
   )`).get(context.workspaceId,sha256);
  if (!row) fail('not_found',404);
  return openDescriptor(row);
 }
 async function readText(input){const row=rawDescriptor(input.contentId,input.versionId);if(!/\.(?:txt|md|markdown)$/iu.test(row.file_name))fail('file_not_editable',415);if(row.byte_size>maximumEditableTextBytes)fail('file_text_too_large',413);const opened=await openRead(input);try{const bytes=Buffer.alloc(row.byte_size);let offset=0;while(offset<bytes.length){const result=await opened.handle.read(bytes,offset,bytes.length-offset,offset);if(!result.bytesRead)fail('file_integrity_error',503);offset+=result.bytesRead;}opened.assertAuthorized();const decoded=decodeEditableText(bytes);opened.assertAuthorized();return{...decoded,...projection(row)};}catch(error){if(['too_large','unsupported_encoding','not_editable'].includes(error.code))fail('file_'+error.code,415);throw fileError(error);}finally{await opened.release();}}
 function beginTextSave(input,{signal}={}){
  assertInput(input,['contentId','expectedVersionId','idempotencyKey','convertToUtf8']);check();key(input.idempotencyKey);if(signal?.aborted)fail('file_cancelled',400);
  if(input.convertToUtf8!==undefined&&typeof input.convertToUtf8!=='boolean')fail('file_input_invalid');
  const prior=db.prepare('SELECT file_name FROM file_operations WHERE workspace_id=? AND idempotency_key=?').get(context.workspaceId,input.idempotencyKey);
  const descriptor=prior??rawDescriptor(input.contentId);if(!/\.(?:txt|md|markdown)$/iu.test(descriptor.file_name))fail('file_not_editable',415);if(descriptor.byte_size>maximumEditableTextBytes)fail('file_text_too_large',413);
  const admitted=admit({...input,fileName:descriptor.file_name,byteSize:null},'text');if(admitted.replay)return admitted;
  const ticket=Object.freeze({operationId:admitted.op.id}),controller=new AbortController();const abort=()=>controller.abort(signal?.reason);
  signal?.addEventListener('abort',abort,{once:true});tickets.set(ticket,{op:admitted.op,convertToUtf8:input.convertToUtf8===true,state:'prepared',controller,signal,abort,processing:null});return{ticket};
 }
 async function cancelTextSave(ticket,error={code:'file_cancelled'}){
  const found=tickets.get(ticket);if(!found||found.state==='settled')return;found.controller.abort(error);
  if(found.processing){try{await found.processing;}catch{}return;}
  found.state='settling';found.processing=settle(found.op,error);try{await found.processing;}finally{found.state='settled';found.signal?.removeEventListener('abort',found.abort);}
 }
 async function finishTextSave(ticket,text){
  const found=tickets.get(ticket);if(found?.state!=='prepared')fail('file_text_ticket_invalid');found.state='finishing';const{op}=found;
  found.processing=(async()=>{try{
   if(found.controller.signal.aborted)fail('file_cancelled',400);if(typeof text!=='string'||text.length>maximumEditableTextBytes)fail('file_text_too_large',413);
   const base=await readText({contentId:op.content_id,versionId:op.expected_version_id});if(found.controller.signal.aborted)fail('file_cancelled',400);
   const encoded=encodeEditedText(text,base,found.convertToUtf8);if(encoded.bytes.length>maximumEditableTextBytes)fail('file_text_too_large',413);op.declared_size=encoded.bytes.length;
   const bytes=await receive(op,(async function*(){yield encoded.bytes;})(),{signal:found.controller.signal});return await commit(op,bytes,{textMetadata:encoded.metadata,signal:found.controller.signal});
  }catch(error){await settle(op,error);if(['too_large','unrepresentable_text','unsupported_encoding'].includes(error.code))fail('file_'+error.code,415);throw fileError(error);}
  finally{found.state='settled';found.signal?.removeEventListener('abort',found.abort);}})();return found.processing;
 }
 return Object.freeze({
  upload:(input,body,options)=>write(input,'upload',body,options),replace:(input,body,options)=>write(input,'replace',body,options),
  publishToolOutputBatch,listExportOriginals,openExportOriginal,
  descriptor(input){assertInput(input,['contentId','versionId']);return projection(rawDescriptor(input.contentId,input.versionId));},openRead,
  history(input){assertInput(input,['contentId','limit','cursor']);const found=asset(input.contentId,{trash:true});const page=keysetInput(input,['file-history',context.workspaceId,found.row.id],2);if(page.cursor&&(!Number.isSafeInteger(page.cursor[0])||typeof page.cursor[1]!=='string'))fail('invalid_pagination');const total=db.prepare('SELECT COUNT(*) AS n FROM file_versions WHERE workspace_id=? AND asset_id=?').get(context.workspaceId,found.row.id).n;const rows=db.prepare('SELECT a.content_item_id AS content_id,a.id AS asset_id,v.id AS version_id,v.version_number,v.file_name,v.mime_type,v.created_at,v.source_version_id,b.sha256,b.byte_size FROM file_versions v JOIN file_assets a ON a.workspace_id=v.workspace_id AND a.id=v.asset_id JOIN file_blobs b ON b.workspace_id=v.workspace_id AND b.id=v.blob_id WHERE v.workspace_id=? AND v.asset_id=? '+(page.cursor?'AND (v.version_number<? OR (v.version_number=? AND v.id<?)) ':'')+'ORDER BY v.version_number DESC,v.id DESC LIMIT ?').all(context.workspaceId,found.row.id,...(page.cursor?[page.cursor[0],page.cursor[0],page.cursor[1]]:[]),page.limit+1);return keysetPage(rows,total,page,row=>[row.version_number,row.version_id],projection);},
  quota(){check();return runtime.withWriterLease(()=>policy(db,runtime,storage,context.workspaceId,0));},
  operationStatus(input){assertInput(input,['idempotencyKey']);check();key(input.idempotencyKey);const op=db.prepare('SELECT id,state,result_json,error_code,created_at,updated_at FROM file_operations WHERE workspace_id=? AND idempotency_key=?').get(context.workspaceId,input.idempotencyKey);if(!op)fail('not_found',404);return{operationId:op.id,state:op.state,createdAt:op.created_at,updatedAt:op.updated_at,errorCode:op.error_code??null,...(op.state==='committed'?{result:JSON.parse(op.result_json)}:{})};},
  readText,beginTextSave,finishTextSave,cancelTextSave,
  async saveText(input){assertInput(input,['contentId','expectedVersionId','idempotencyKey','convertToUtf8','text']);const {text,...metadata}=input;const begun=beginTextSave(metadata);return begun.replay??finishTextSave(begun.ticket,text);},
  async restoreVersion(input){assertInput(input,['contentId','versionId','expectedVersionId','idempotencyKey']);check();const selected=rawDescriptor(input.contentId,input.versionId);const intent={contentId:input.contentId,expectedVersionId:input.expectedVersionId,idempotencyKey:input.idempotencyKey,fileName:selected.file_name,byteSize:selected.byte_size,expectedSha256:selected.sha256,sourceVersionId:selected.version_id};const verifiedBlob=await storage.verifyBlob(context.workspaceId,selected.storage_key,selected.byte_size);const admitted=admit(intent,'restore');if(admitted.replay)return admitted.replay;const {op}=admitted;try{storage.ensureWorkspace(context.workspaceId);runtime.withWriterLease(()=>shortTransaction(db,()=>db.prepare("UPDATE file_operations SET state='staged',received_bytes=?,staged_sha256=?,updated_at=? WHERE workspace_id=? AND id=?").run(selected.byte_size,selected.sha256,ms(runtime),context.workspaceId,op.id)));return await commit(op,{sha256:selected.sha256,byteSize:selected.byte_size,mimeType:selected.mime_type},{sourceVersionId:selected.version_id,textMetadata:selected.text_metadata?JSON.parse(selected.text_metadata):null,verifiedBlob});}catch(error){await settle(op,error);throw fileError(error);}},
  permanentDelete(input){assertInput(input,['contentId','expectedRevision']);check();runtime.assertWritesAllowed();if(!identity||typeof identity.requireRecent!=='function')fail('file_recent_auth_unavailable',503);identity.requireRecent(context);const found=asset(input.contentId,{trash:true});if(!found.item.trashed_at)fail('file_must_be_trashed',409);validateRevision(input.expectedRevision);if(found.item.revision!==input.expectedRevision)fail('revision_conflict',409);return runtime.withWriterLease(()=>core.transaction(()=>{check();runtime.assertWritesAllowed();identity.requireRecent(context);const again=asset(input.contentId,{trash:true});if(!again.item.trashed_at||again.item.revision!==input.expectedRevision)fail('revision_conflict',409);const blobs=db.prepare('SELECT DISTINCT blob_id FROM file_versions WHERE workspace_id=? AND asset_id=?').all(context.workspaceId,again.row.id);db.prepare('DELETE FROM content_items WHERE workspace_id=? AND id=? AND revision=? AND trashed_at IS NOT NULL').run(context.workspaceId,input.contentId,input.expectedRevision);for(const blob of blobs)db.prepare('UPDATE file_blobs SET unreferenced_since=COALESCE(unreferenced_since,?) WHERE workspace_id=? AND id=? AND NOT EXISTS(SELECT 1 FROM file_versions v WHERE v.workspace_id=file_blobs.workspace_id AND v.blob_id=file_blobs.id)').run(ms(runtime),context.workspaceId,blob.blob_id);return{contentId:input.contentId,deleted:true,physicalDeletion:'deferred'};}));},
 });
}

/** Controlled startup/maintenance authority. Never import this factory in HTTP. */
export function createCloudFileMaintenance(runtime){
 const db=checkedRuntime(runtime),storage=createCloudFileStorage(runtime);const checkedWorkspace=workspace=>{assertStorageUuid(workspace);if(!db.prepare('SELECT 1 FROM workspaces WHERE id=?').get(workspace))fail('file_workspace_missing');return workspace;};
 function activePublication(workspace,sha){return Boolean(db.prepare(`SELECT 1 FROM file_operations WHERE workspace_id=? AND (published_sha256=? OR staged_sha256=?) AND state IN ${ACTIVE}`).get(workspace,sha,sha));}
 function refs(workspace,blobId){return db.prepare('SELECT COUNT(*) AS n FROM file_versions WHERE workspace_id=? AND blob_id=?').get(workspace,blobId).n;}
 return Object.freeze({
  configureQuota({workspaceId,quotaBytes}){checkedWorkspace(workspaceId);if(!Number.isSafeInteger(quotaBytes)||quotaBytes<0)fail('file_quota_invalid');return runtime.withWriterLease(()=>shortTransaction(db,()=>db.prepare('INSERT INTO file_workspace_quotas(workspace_id,byte_limit,updated_at) VALUES(?,?,?) ON CONFLICT(workspace_id) DO UPDATE SET byte_limit=excluded.byte_limit,updated_at=excluded.updated_at').run(workspaceId,quotaBytes,ms(runtime))));},
  retainedBlobs(){return db.prepare('SELECT DISTINCT b.workspace_id,b.id AS blob_id,b.storage_key,b.sha256,b.byte_size FROM file_versions v JOIN file_blobs b ON b.workspace_id=v.workspace_id AND b.id=v.blob_id ORDER BY b.workspace_id,b.storage_key').all().map(row=>({...row,relative_path:'files/workspaces/'+row.workspace_id+'/blobs/'+row.storage_key}));},
  reconcile(){const report={abandoned:0,blocked:0,integrityErrors:0,unknownEntries:0};return runtime.withWriterLease(()=>{
   report.unknownEntries+=storage.auditLayout(db.prepare('SELECT id FROM workspaces').all().map(row=>row.id));
   for(const workspace of db.prepare('SELECT id FROM workspaces').all()){checkedWorkspace(workspace.id);storage.ensureWorkspace(workspace.id);const files=storage.enumerate(workspace.id);report.unknownEntries+=files.blobs.filter(file=>!file.safe).length+files.staging.filter(file=>!file.safe||!db.prepare('SELECT 1 FROM file_operations WHERE workspace_id=? AND id=?').get(workspace.id,file.name.slice(0,-5))).length;}
   for(const op of db.prepare(`SELECT * FROM file_operations WHERE state IN ${ACTIVE}`).all()){
    const state=runtime.ownerState(operationOwner(op,runtime));if(state!=='dead'){report.blocked++;continue;}
    shortTransaction(db,()=>{storage.removeStaging(op.workspace_id,op.id,op.published_sha256??op.staged_sha256);const published=op.published_sha256??op.staged_sha256;if(published&&storage.blobState(op.workspace_id,published)&&!db.prepare('SELECT 1 FROM file_blobs WHERE workspace_id=? AND storage_key=?').get(op.workspace_id,published)){const info=storage.inspectBlob(op.workspace_id,published);db.prepare('INSERT INTO file_gc_orphans VALUES(?,?,?,?) ON CONFLICT(workspace_id,storage_key) DO NOTHING').run(op.workspace_id,published,info.byteSize,ms(runtime));}db.prepare("UPDATE file_operations SET state='reconciled',reserved_bytes=0,error_code='file_owner_abandoned',updated_at=? WHERE workspace_id=? AND id=?").run(ms(runtime),op.workspace_id,op.id);report.abandoned++;});
   }
   for(const blob of db.prepare('SELECT * FROM file_blobs').all()){if(refs(blob.workspace_id,blob.id)){try{const info=storage.inspectBlob(blob.workspace_id,blob.storage_key);if(info.byteSize!==blob.byte_size)report.integrityErrors++;}catch{report.integrityErrors++;}}else db.prepare('UPDATE file_blobs SET unreferenced_since=COALESCE(unreferenced_since,?) WHERE workspace_id=? AND id=?').run(ms(runtime),blob.workspace_id,blob.id);}
   return report;
  });},
  async gc(){const report={deletedRegistered:0,deletedOrphans:0,observedOrphans:0,held:0,integrityErrors:0,unknownEntries:0};report.unknownEntries+=storage.auditLayout(db.prepare('SELECT id FROM workspaces').all().map(row=>row.id));
   for(const workspace of db.prepare('SELECT id FROM workspaces').all()){
    checkedWorkspace(workspace.id);storage.ensureWorkspace(workspace.id);const entries=storage.enumerate(workspace.id);report.unknownEntries+=entries.blobs.filter(file=>!file.safe).length;
    for(const blob of db.prepare('SELECT * FROM file_blobs WHERE workspace_id=?').all(workspace.id)){
     if(refs(workspace.id,blob.id)){runtime.withWriterLease(()=>{if(refs(workspace.id,blob.id))db.prepare('UPDATE file_blobs SET unreferenced_since=NULL WHERE workspace_id=? AND id=?').run(workspace.id,blob.id);});continue;}
     if(blob.unreferenced_since===null){runtime.withWriterLease(()=>db.prepare('UPDATE file_blobs SET unreferenced_since=? WHERE workspace_id=? AND id=? AND unreferenced_since IS NULL').run(ms(runtime),workspace.id,blob.id));continue;}
     if(ms(runtime)-blob.unreferenced_since<cloudFileLimits.gcGraceMs||activePublication(workspace.id,blob.storage_key))continue;
     let checked;try{checked=await storage.verifyBlob(workspace.id,blob.storage_key,blob.byte_size);}catch(error){if(error.code==='ENOENT')checked=null;else{report.integrityErrors++;continue;}}
     runtime.withWriterLease(()=>shortTransaction(db,()=>{if(refs(workspace.id,blob.id)||activePublication(workspace.id,blob.storage_key))return;try{runtime.assertFinalDeletionAllowed(db);}catch{report.held++;return;}const row=db.prepare('SELECT unreferenced_since FROM file_blobs WHERE workspace_id=? AND id=?').get(workspace.id,blob.id);if(!row||row.unreferenced_since===null||ms(runtime)-row.unreferenced_since<cloudFileLimits.gcGraceMs)return;storage.removeBlob(workspace.id,blob.storage_key,checked?.fingerprint);db.prepare('DELETE FROM file_blobs WHERE workspace_id=? AND id=?').run(workspace.id,blob.id);report.deletedRegistered++;}));
    }
    for(const entry of storage.enumerate(workspace.id).blobs.filter(item=>item.safe)){
     if(db.prepare('SELECT 1 FROM file_blobs WHERE workspace_id=? AND storage_key=?').get(workspace.id,entry.name)||activePublication(workspace.id,entry.name)){
      runtime.withWriterLease(()=>db.prepare('DELETE FROM file_gc_orphans WHERE workspace_id=? AND storage_key=?').run(workspace.id,entry.name));continue;
     }
     let info,checked;try{info=storage.inspectBlob(workspace.id,entry.name);checked=await storage.verifyBlob(workspace.id,entry.name,info.byteSize);}catch(error){if(error.code!=='ENOENT')report.integrityErrors++;continue;}
     runtime.withWriterLease(()=>shortTransaction(db,()=>{if(db.prepare('SELECT 1 FROM file_blobs WHERE workspace_id=? AND storage_key=?').get(workspace.id,entry.name)||activePublication(workspace.id,entry.name)){db.prepare('DELETE FROM file_gc_orphans WHERE workspace_id=? AND storage_key=?').run(workspace.id,entry.name);return;}const observation=db.prepare('SELECT * FROM file_gc_orphans WHERE workspace_id=? AND storage_key=?').get(workspace.id,entry.name);if(!observation){db.prepare('INSERT INTO file_gc_orphans VALUES(?,?,?,?)').run(workspace.id,entry.name,info.byteSize,ms(runtime));report.observedOrphans++;return;}if(ms(runtime)-observation.first_observed_at<cloudFileLimits.gcGraceMs)return;try{runtime.assertFinalDeletionAllowed(db);}catch{report.held++;return;}storage.removeBlob(workspace.id,entry.name,checked.fingerprint);db.prepare('DELETE FROM file_gc_orphans WHERE workspace_id=? AND storage_key=?').run(workspace.id,entry.name);report.deletedOrphans++;}));
    }
   }
   return report;
  },
 });
}

/** Snapshot-only Inbox read contract; never derive backup retained sets live. */
export function createCloudFileSnapshotReader(database,{datasetId}){
 assertStorageUuid(datasetId);
 if(database.prepare('PRAGMA foreign_keys').get().foreign_keys!==1)fail('file_snapshot_foreign_keys_required',503);
 const identity=database.prepare('SELECT target,dataset_id,schema_lineage FROM cloud_dataset_identity WHERE singleton=1').get();
 if(!identity||identity.target!=='cloud'||identity.dataset_id!==datasetId||identity.schema_lineage!=='eremite-cloud-v1')fail('file_snapshot_identity_invalid',503);
 if(database.prepare('PRAGMA foreign_key_check').all().length!==0||database.prepare('PRAGMA integrity_check').get().integrity_check!=='ok')fail('file_snapshot_integrity_error',503);
 return Object.freeze({assertRestoredOperationsSettled(){if(database.prepare("SELECT 1 FROM file_operations WHERE state IN ('receiving','staged','publishing') OR reserved_bytes<>0").get())fail('file_restored_operations_unsettled',503);return true;},retainedBlobs(){
  if(database.prepare('PRAGMA foreign_keys').get().foreign_keys!==1)fail('file_snapshot_foreign_keys_required',503);
  return database.prepare('SELECT DISTINCT b.workspace_id,b.id AS blob_id,b.storage_key,b.sha256,b.byte_size FROM file_versions v JOIN file_blobs b ON b.workspace_id=v.workspace_id AND b.id=v.blob_id ORDER BY b.workspace_id,b.storage_key').all().map(row=>{
   assertStorageUuid(row.workspace_id);assertStorageUuid(row.blob_id);assertStorageSha(row.sha256);if(row.storage_key!==row.sha256||!Number.isSafeInteger(row.byte_size)||row.byte_size<0||row.byte_size>cloudFileLimits.maximumBytes)fail('file_snapshot_blob_invalid',503);
   return{...row,relative_path:'files/workspaces/'+row.workspace_id+'/blobs/'+row.storage_key};
  });
 }});
}

/** Only the unpublished restored replica may settle copied live operations. */
export function settleRestoredCloudFiles(database,{now=Date.now()}={}){
 if(!database.isTransaction||database.prepare('PRAGMA foreign_keys').get().foreign_keys!==1)fail('file_restore_transaction_required',503);
 const operations=database.prepare("UPDATE file_operations SET state='reconciled',reserved_bytes=0,error_code='file_restored_abandoned',updated_at=? WHERE state IN ('receiving','staged','publishing')").run(now).changes;
 const unretainedBlobs=database.prepare('DELETE FROM file_blobs WHERE NOT EXISTS(SELECT 1 FROM file_versions v WHERE v.workspace_id=file_blobs.workspace_id AND v.blob_id=file_blobs.id)').run().changes;
 database.prepare('DELETE FROM file_gc_orphans').run();return{operations,unretainedBlobs};
}
export const fileRestorationTables=Object.freeze(['file_operations','file_blobs','file_gc_orphans']);

export function cloudFileReservedBytes(database){if(database.prepare('PRAGMA foreign_keys').get().foreign_keys!==1)fail('file_snapshot_foreign_keys_required',503);const value=database.prepare("SELECT COALESCE(SUM(reserved_bytes),0) AS n FROM file_operations WHERE state IN ('receiving','staged','publishing')").get().n;if(!Number.isSafeInteger(value)||value<0)fail('file_reservation_invalid',503);return value;}
