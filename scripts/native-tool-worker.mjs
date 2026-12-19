import fs from 'node:fs';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { nativeConvertedName } from '../src/modules/automations/tools/native-format-policy.mjs';

const sourceRoot=fs.realpathSync(fileURLToPath(new URL('../',import.meta.url)));
const src=path.join(sourceRoot,'src');
registerHooks({
 resolve(name,context,next){
  if(name==='server-only') return {url:'data:text/javascript,export%20%7B%7D',shortCircuit:true};
  if(!name.startsWith('@/'))return next(name,context);
  const location=path.resolve(src,name.slice(2));
  const candidate=[location,location+'.ts',location+'.mjs'].find(file=>fs.existsSync(file)&&fs.lstatSync(file).isFile());
  if(!candidate||!candidate.startsWith(src+path.sep)||fs.realpathSync(candidate)!==candidate)throw Error('native_worker_import_invalid');
  return next(pathToFileURL(candidate).href,context);
 }
});

const work=fs.realpathSync(process.argv[2]);
const scratch=fs.realpathSync(process.env.EREMITE_TOOL_WORKSPACE_DIR);
if(path.dirname(work)!==scratch||!/^job-[A-Za-z0-9]+$/u.test(path.basename(work))||
 process.env.EREMITE_DATA_DIR!==path.join(work,'isolated'))throw Error('native_worker_root_invalid');
const request=JSON.parse(fs.readFileSync(path.join(work,'request.json'),'utf8'));
try{
 let receipt;
 if(request.action==='availability'){
  const {getPdfToolsAvailability}=await import('@/modules/automations/tools/pdf-tools/availability');
  const {getFileConverterAvailability}=await import('@/modules/automations/tools/file-converter/availability');
  receipt={pdf:await getPdfToolsAvailability(),converter:await getFileConverterAvailability()};
 }else if(request.action==='run'&&Array.isArray(request.plan.sources)&&request.plan.sources.length>=1&&request.plan.sources.length<=32){
  const {plan,id}=request;
  const inputs=plan.sources.map((source,index)=>({sourcePath:path.join(work,'source-'+index),displayName:source.originalName,
   expectedSize:source.byteSize,expectedSha256:source.sha256}));
  const output=(value,index)=>{
   const destination=path.join(work,'result-'+index);
   fs.copyFileSync(value.path,destination,fs.constants.COPYFILE_EXCL);
   return {name:value.displayName,byteSize:value.byteSize,sha256:value.sha256,...(value.pageCount?{pages:value.pageCount}:{})};
  };
  if(plan.toolId==='core.pdf-tools'){
   const {withPdfToolsOutputs}=await import('@/modules/automations/tools/pdf-tools/host-adapter');
   const {resolveInstalledPdfTools}=await import('@/modules/automations/tools/pdf-tools/runtime');
   const installed=await resolveInstalledPdfTools();
   const result=await withPdfToolsOutputs({invocationId:id,operation:plan.operation,inputs,parameters:plan.parameters},
    async (outputs,response)=>({outputs:outputs.map(output),supplier:{coreVersion:installed.packageVersion,engine:{id:'qpdf',version:installed.qpdfVersion},
     warnings:response.warnings.map(item=>item.code),durationMs:0}}));
   if(!('value' in result))throw Object.assign(new Error('tool_failed'),{code:result.response.error.code});
   receipt=result.value;
  }else if(plan.toolId==='core.file-converter'&&inputs.length===1){
   const {withFileConverterOutput}=await import('@/modules/automations/tools/file-converter/host-adapter');
   const result=await withFileConverterOutput({invocationId:id,...inputs[0],declaredMediaType:plan.sources[0].mimeType,
     sourceFormat:plan.sourceFormat,conversionId:plan.conversionId,profile:plan.profile}, async (item,response)=>({
      outputs:[output({...item,displayName:nativeConvertedName(plan.sources[0].originalName,item.format.extension)},0)],supplier:{coreVersion:response.coreVersion,engine:response.engine,
       warnings:response.warnings.map(value=>value.code),durationMs:response.durationMs},
     }));
   if(!('value' in result))throw Object.assign(new Error('tool_failed'),{code:result.response.errors[0]?.code??'native_engine_failed'});
   receipt=result.value;
  }else throw Error('native_worker_command_invalid');
 }else throw Error('native_worker_command_invalid');
 fs.writeFileSync(path.join(work,'receipt.json'),JSON.stringify({receipt}),{flag:'wx'});
}catch(error){
 const code=/^[A-Za-z][A-Za-z0-9_]{0,79}$/u.test(error.code??'')?error.code:'native_engine_failed';
 fs.writeFileSync(path.join(work,'receipt.json'),JSON.stringify({code}),{flag:'wx'});
}
