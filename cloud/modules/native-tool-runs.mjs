import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { assertCloudContext } from '../identity/identity.mjs';
import { assertSyncDevice, checkEpoch } from '../sync/service.mjs';
import { assertUnitOfWork } from '../runtime/workspace.mjs';
import { createCoreServices } from './core.mjs';
import { createCloudFiles } from './files.mjs';
import { inferNativeConversionSource, isNativePdf, parseNativePdfParameters } from '../../src/modules/automations/tools/native-format-policy.mjs';
import { conversions, pdf } from './native-tool-catalog.mjs';

const prefix = 'workspace.native.';
const hash = value => createHash('sha256').update(value).digest('hex');
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);
const sha = value => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const fail = (code,status=400)=>{throw Object.assign(new Error(code),{code,status});};
const maximumBytes=512*1024*1024;
const labels={[conversions.toolId]:'文件格式转换器',[pdf.toolId]:'PDF 工具'};
const own=(value,properties)=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(name=>properties.includes(name));
const versions={[conversions.toolId]:conversions.toolVersion,[pdf.toolId]:pdf.toolVersion};
const inputFields=['operation','conversionId','profile','splitEvery','pageSelector','pageOrder','rotateAngle','rotateMode'];
const executorMessage='本机工具未完成。可以检查运行记录后重试。';

export function createNativeToolRuns(host,context,request,{executor='device'}={}) {
 const database=host.database,runtime=host.state.runtime,workspace=context.workspaceId;
 const device=request.headers.get('x-eremite-sync-device'),epoch=request.headers.get('x-eremite-sync-epoch');
 const supplied=request.headers.get('x-eremite-native-executor');
 const authority=host.state.nativeToolExecutor;
 const hosted=executor==='host';
 function authorize() {
  assertCloudContext(context,database);
  if(hosted){
   if(!host.state.managedNativeTools||supplied!==null)fail('native_executor_required',403);
  }else if(!authority||authority.userId!==context.userId||authority.workspaceId!==workspace||
    typeof supplied!=='string'||!/^[A-Za-z0-9_-]{43}$/u.test(supplied)||
    typeof authority.key!=='string'||!equalToken(supplied,authority.key))fail('native_executor_required',403);
  assertSyncDevice(database,context,device);
  checkEpoch(database,epoch);
 }
 authorize();
 const core=createCoreServices(database,context);
 const files=createCloudFiles(runtime,context,{identity:host.identity,assertWriteBinding:authorize});
 const asJob=row=>{
  if(!row||row.import_receipt_id!==null||row.automation_key!==prefix+row.target_id||!Object.hasOwn(versions,row.target_id))fail('not_found',404);
  const plan=JSON.parse(row.input_payload_json);
  if((plan.executor?.mode??'device')!==executor||plan.executor?.device!==device||plan.executor.epoch!==epoch)fail('not_found',404);
  return plan;
 };
 const read=(id)=>{
  if(!uuid(id))fail('native_run_invalid');
  return database.prepare('SELECT * FROM automation_runs WHERE workspace_id=? AND id=? AND trashed_at IS NULL').get(workspace,id);
 };
 const present=(row,dispatch=false)=>({id:row.id,status:row.status,errorCode:row.error_code,dispatch,plan:dispatch?asJob(row).command:undefined});
 const updateFailed=(row,errorCode)=>{
  const result=database.prepare("UPDATE automation_runs SET status='failed', error_code=?,error_message=?,completed_at=?,revision=revision+1 WHERE workspace_id=? AND id=? AND status='running'")
   .run(errorCode,executorMessage,new Date().toISOString(),workspace,row.id);
  if(result.changes!==1)fail('native_run_changed',409);
  return read(row.id);
 };
 const commit=work=>runtime.withWriterLease(()=>core.transaction(()=>{
  authorize();runtime.assertWritesAllowed();return work();
 }));
 function inspectSources(refs,projectId,{current}) {
  return refs.map(ref=>{
   if(!own(ref,['id','versionId'])||!uuid(ref.id)||!uuid(ref.versionId))fail('native_source_invalid');
   const material=core.inbox.requireLive({id:ref.id});
   if(material.kind!=='file'||material.status==='archived'||material.project_id!==projectId)fail('native_source_changed',409);
   const descriptor=files.descriptor({contentId:ref.id,...(current?{}:{versionId:ref.versionId})});
   if(descriptor.versionId!==ref.versionId)fail('native_source_changed',409);
   return {contentId:ref.id,versionId:ref.versionId,title:material.title,originalName:descriptor.fileName,
    sha256:descriptor.sha256,byteSize:descriptor.byteSize,mimeType:descriptor.mimeType};
  });
 }
 function pathSnapshot(projectId,folderId) {
  core.inbox.validateFileLocation({projectId,folderId});
  const project=projectId?core.projects.requireLive({id:projectId}):null;
  const folders=[];
  let next=folderId;
  while(next){
   if(folders.length>=64||folders.some(folder=>folder.id===next))fail('native_destination_invalid',409);
   const current=core.folders.requireLive({id:next});
   if(current.project_id!==projectId)fail('native_destination_invalid',409);
   folders.unshift({id:current.id,name:current.name});
   next=current.parent_id;
  }
  return {projectId,folderId,projectName:project?.name??null,folders};
 }
 function prepare(toolId,values,refs,projectId,folderId,previous) {
  const sources=inspectSources(refs,projectId,{current:!previous});
  const destination=pathSnapshot(projectId,folderId);
  if(previous&&(JSON.stringify(sources)!==JSON.stringify(previous.retryEvidence.sources)||
    JSON.stringify(destination)!==JSON.stringify(previous.retryEvidence.destination)))fail('native_retry_snapshot_changed',409);
  if(sources.some(source=>source.byteSize<1)||sources.reduce((sum,source)=>sum+source.byteSize,0)>maximumBytes)fail('native_source_size',413);
  const command={toolId,toolVersion:versions[toolId],sources};
  let summary, parameters;
  if(toolId===conversions.toolId){
   const format=inferNativeConversionSource(sources[0].originalName,sources[0].mimeType);
   const capability=conversions.conversions.find(value=>value.id===values.conversionId&&value.source===format);
   if(!capability||sources.length!==1||values.profile!==capability.defaultProfile)fail('native_tool_selection_invalid');
   Object.assign(command,{conversionId:capability.id,sourceFormat:format,profile:capability.defaultProfile,
    target:capability.target,previewable:capability.previewable,engine:capability.engine});
   summary=capability.id+' · '+sources[0].originalName;
  }else{
   const capability=pdf.operations.find(value=>value.id===values.operation);
   if(!capability||sources.length<capability.minimumInputs||sources.length>capability.maximumInputs||
    sources.some(source=>!isNativePdf(source.originalName,source.mimeType)))fail('native_tool_selection_invalid');
   try{parameters=parseNativePdfParameters(values.operation,values);}catch{fail('native_tool_parameters_invalid');}
   Object.assign(command,{operation:capability.id,parameters,outputMode:capability.outputMode});
   summary=capability.id+' · '+sources.length+' 个 PDF';
  }
  if(previous&&JSON.stringify(command)!==JSON.stringify(previous.command))fail('native_retry_policy_changed',409);
  return { command, summary, payload:{schemaVersion:1,operation:command.operation,conversionId:command.conversionId,profile:command.profile,
   parameters,destination,values,retryEvidence:{sources,destination},command,
   executor:{device,epoch,...(hosted?{mode:'host'}:{}),expiresAt:Date.now()+(hosted?8:25)*60*1000}}};
 }
 function begin(input) {
  if(!own(input,['action','confirmed','operationId','toolId','values','references','projectId','folderId','retryOf'])||
    !uuid(input.operationId)||input.confirmed!==true)fail('native_confirmation_required',403);
  const key=prefix+input.operationId;
  const binding=hash(JSON.stringify(input));
  return commit(()=>{
   const existing=database.prepare('SELECT * FROM automation_runs WHERE workspace_id=? AND operation_id=?').get(workspace,key);
   if(existing){
    const prior=asJob(existing);
    if(prior.binding!==binding)fail('native_operation_conflict',409);
    if(existing.status==='running'&&prior.executor.expiresAt<=Date.now())return present(updateFailed(existing,'native_run_interrupted'));
    return present(existing);
   }
   let previous, parent, toolId=input.toolId,values=input.values,refs=input.references, projectId=input.projectId,folderId=input.folderId;
   if(input.retryOf){
    if(input.toolId!==undefined||input.values!==undefined||input.references!==undefined||input.projectId!==undefined||input.folderId!==undefined)
     fail('native_retry_fields_invalid');
    const row=read(input.retryOf);previous=asJob(row);parent=row.id;
    if(row.status!=='failed'||row.output_payload_json!==null||row.target_version!==versions[row.target_id])fail('native_retry_unavailable',409);
    const child=database.prepare('SELECT * FROM automation_runs WHERE workspace_id=? AND retry_of_run_id=?').get(workspace,row.id);
    if(child){asJob(child);return present(child);}
    toolId=row.target_id;values=previous.values;
    refs=previous.retryEvidence.sources.map(source=>({id:source.contentId,versionId:source.versionId}));
    ({projectId,folderId}=previous.destination);
   }
   if(!Object.hasOwn(versions,toolId)||!own(values,inputFields)||Object.values(values).some(value=>typeof value!=='string'||value.length>24000)||
    !Array.isArray(refs)||!refs.length||refs.length>32||new Set(refs.map(ref=>ref?.id)).size!==refs.length||
    !(projectId===null||uuid(projectId))||!(folderId===null||uuid(folderId)))fail('native_tool_selection_invalid');
   const prepared=prepare(toolId,values,refs,projectId,folderId,previous);
   const id=randomUUID(), payload=JSON.stringify({...prepared.payload,binding});
   if(Buffer.byteLength(payload)>65536)fail('native_tool_parameters_invalid',413);
   database.prepare("INSERT INTO automation_runs(workspace_id,id,automation_key,target_id,target_version,target_name_snapshot,operation_id,status,input_summary,input_payload_json,project_id,project_name_snapshot,created_at,retry_of_run_id) VALUES(?,?,?,?,?,?,?,'running',?,?,?,?,?,?)")
    .run(workspace,id,prefix+toolId,toolId,versions[toolId],labels[toolId],key,prepared.summary,payload,projectId,
     prepared.payload.destination.projectName,new Date().toISOString(),parent??null);
   const insert=database.prepare('INSERT INTO automation_run_inputs(workspace_id,run_id,ordinal,content_id,content_title_snapshot,file_version_id,file_name_snapshot,file_sha256_snapshot,file_byte_size_snapshot) VALUES(?,?,?,?,?,?,?,?,?)');
   prepared.command.sources.forEach((source,index)=>insert.run(workspace,id,index,source.contentId,source.title,source.versionId,source.originalName,source.sha256,source.byteSize));
   return present(read(id),true);
  });
 }
 function status(input) {
  if(!own(input,['action','runId','operationId'])||(input.runId===undefined)===(input.operationId===undefined))fail('native_run_invalid');
  if(input.operationId!==undefined&&!uuid(input.operationId))fail('native_run_invalid');
  return commit(()=>{
   const row=input.runId?read(input.runId):database.prepare('SELECT * FROM automation_runs WHERE workspace_id=? AND operation_id=? AND trashed_at IS NULL').get(workspace,prefix+input.operationId);
   const plan=asJob(row);
   return present(row.status==='running'&&plan.executor.expiresAt<=Date.now()?updateFailed(row,'native_run_interrupted'):row);
  });
 }
 function refuse(input) {
  if(!own(input,['action','runId','code'])||typeof input.code!=='string'||!/^([a-zA-Z][a-zA-Z0-9_]{0,79})$/u.test(input.code))fail('native_run_invalid');
  return commit(()=>{
   const row=read(input.runId);asJob(row);
   return present(row.status==='running'?updateFailed(row,input.code):row);
  });
 }
 async function* readSource({contentId,versionId,byteSize,sha256},signal) {
  authorize();signal.throwIfAborted();
  const opened=await files.openRead({contentId,versionId});
  try{
   if(opened.descriptor.sha256!==sha256||opened.descriptor.byteSize!==byteSize)fail('native_source_changed',409);
   for(let offset=0;offset<byteSize;){
    authorize();signal.throwIfAborted();
    const bytes=Buffer.alloc(Math.min(65536,byteSize-offset));
    const {bytesRead}=await opened.handle.read(bytes,0,bytes.length,offset);
    if(!bytesRead)fail('native_source_changed',409);
    authorize();signal.throwIfAborted();
    offset+=bytesRead;
    yield bytes.subarray(0,bytesRead);
   }
  }finally{await opened.release();}
 }
 async function publish(input,body) {
  if(!own(input,['runId','outputs','supplier'])||!Array.isArray(input.outputs)||input.outputs.length===0||input.outputs.length>100)fail('native_outputs_invalid');
  const row=read(input.runId),plan=asJob(row),command=plan.command;
  if(row.status==='completed')return present(row);
  const assertRunning=()=>{
   authorize();
   const current=read(row.id),verified=asJob(current);
   if(current.status!=='running'||verified.executor.expiresAt<=Date.now())fail('native_run_changed',409);
   pathSnapshot(plan.destination.projectId,plan.destination.folderId);
   inspectSources(command.sources.map(source=>({id:source.contentId,versionId:source.versionId})),plan.destination.projectId,{current:false});
  };
  assertRunning();
  if((command.toolId===conversions.toolId||command.outputMode==='single')&&input.outputs.length!==1)fail('native_output_count_invalid');
  const supplier=input.supplier;
  const catalog=command.toolId===conversions.toolId?conversions:pdf;
  if(!own(supplier,['coreVersion','engine','warnings','durationMs'])||typeof supplier.coreVersion!=='string'||
    supplier.coreVersion!==catalog.packageVersion||
    !own(supplier.engine,['id','version'])||supplier.engine.id!==(command.engine??'qpdf')||
    typeof supplier.engine.version!=='string'||supplier.engine.version.length>80||!Number.isSafeInteger(supplier.durationMs)||supplier.durationMs<0||
    !Array.isArray(supplier.warnings)||supplier.warnings.length>100||supplier.warnings.some(value=>!catalog.warningCodes.includes(value)))fail('native_supplier_identity_invalid');
  const selected=command.toolId===conversions.toolId?command.target:'pdf';
  const suffix=selected==='jpeg'?/\.(jpe?g)$/iu:selected==='markdown'?/\.(markdown|md)$/iu:new RegExp('[.]'+selected+'$','iu');
  const total=input.outputs.reduce((sum,item)=>{
   if(!own(item,['name','byteSize','sha256','pages'])||typeof item.name!=='string'||item.name.length>255||!suffix.test(item.name)||
    !sha(item.sha256)||!Number.isSafeInteger(item.byteSize)||item.byteSize<1||
    (command.toolId===pdf.toolId&&(!Number.isSafeInteger(item.pages)||item.pages<1||item.pages>10000)))fail('native_outputs_invalid');
   return sum+item.byteSize;
  },0);
  if(total>maximumBytes)fail('native_output_size',413);
  body.assertLength(total);
  const sink=createCloudFiles(runtime,context,{identity:host.identity,assertWriteBinding:assertRunning});
  const outputs=input.outputs.map((item,index)=>({fileName:item.name,byteSize:item.byteSize,expectedSha256:item.sha256,
   projectId:plan.destination.projectId,folderId:plan.destination.folderId,body:body.member(item.byteSize,index===input.outputs.length-1)}));
  await sink.publishToolOutputBatch({runId:row.id,outputs},{signal:request.signal,completeRun(unit,physical){
   assertUnitOfWork(unit,database,context);
   const records=physical.map(({fileName,...result},index)=>{
    if (selected==='pdf'&&result.mimeType!=='application/pdf')fail('native_output_type',422);
    return {...result,originalName:fileName,pageCount:input.outputs[index].pages};
   });
   const result=command.toolId===pdf.toolId?{schemaVersion:1,operation:command.operation,outputs:records,supplier:{...supplier,packageVersion:supplier.coreVersion,qpdfVersion:supplier.engine.version}}:
    {schemaVersion:1,...records[0],previewable:command.previewable,supplier:{...supplier,fallback:{used:false}}};
   const written=database.prepare("UPDATE automation_runs SET status='completed',output_summary=?,output_payload_json=?,completed_at=?,revision=revision+1 WHERE workspace_id=? AND id=? AND status='running'")
    .run('已保存 '+records.length+' 个产物',JSON.stringify(result),new Date().toISOString(),workspace,row.id);
   if(written.changes!==1)fail('native_run_changed',409);
  }});
  return present(read(row.id));
 }
 return Object.freeze({begin,status,refuse,publish,readSource});
}
function equalToken(a,b){
 if(!/^[A-Za-z0-9_-]{43}$/u.test(b))return false;
 const left=Buffer.from(a),right=Buffer.from(b);
 return timingSafeEqual(left,right);
}
