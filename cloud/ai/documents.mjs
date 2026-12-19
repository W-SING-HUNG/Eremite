import {createHash,randomUUID} from 'node:crypto';
import {createCloudFiles} from '../modules/files.mjs';
import {createCoreServices} from '../modules/core.mjs';
import {DomainError} from '../modules/common.mjs';
import {DocumentReadError,documentLimits} from './shared/document-contracts.mjs';
import {readDocumentWindowFromSource} from './shared/document-runtime.mjs';
import {createDocumentReadSession,getContentInputSchema} from './shared/document-session.mjs';

export function workspaceDocuments(host,context,chat,guard) {
  const files=createCloudFiles(host.state.runtime,context,{identity:host.identity});
  const core=createCoreServices(host.database,context);
  function describeDocumentForAI(contentId,versionId) {
    guard();
    try {
      const item=core.inbox.requireLive({id:contentId});
      if(item.status==='archived'||(item.project_id&&core.projects.get({id:item.project_id})?.trashed_at))throw new DocumentReadError('source_unavailable');
      if(item.kind!=='file')throw new DocumentReadError('unsupported_format');
      const file=files.descriptor({contentId,versionId});
      const current=versionId?files.descriptor({contentId}):file;
      const format=/\.pdf$/iu.test(file.fileName)?'pdf':/\.docx$/iu.test(file.fileName)?'docx':null;
      if(!format)throw new DocumentReadError('unsupported_format');
      return {contentId,fileVersionId:file.versionId,sha256:file.sha256,byteSize:file.byteSize,
        title:item.title.slice(0,240),originalName:file.fileName.slice(0,240),versionNumber:file.versionNumber,
        isCurrent:current.versionId===file.versionId,format,supported:file.byteSize>0&&file.byteSize<=(format==='pdf'?documentLimits.pdfBytes:documentLimits.docxBytes)};
    } catch(error) {
      if (error.status===404||error.status===410)throw new DocumentReadError('source_unavailable');
      throw error;
    }
  }
  async function readDocumentBytesForAI(expected,signal){
    signal.throwIfAborted();
    const source=describeDocumentForAI(expected.contentId,expected.fileVersionId);
    if(!source.supported)throw new DocumentReadError('resource_limit');
    if(source.byteSize!==expected.byteSize||source.sha256!==expected.sha256)throw new DocumentReadError('identity_mismatch');
    const opened=await files.openRead({contentId:source.contentId,versionId:source.fileVersionId});
    try {
      const bytes=Buffer.alloc(source.byteSize),hash=createHash('sha256');
      let offset=0;
      while(offset<bytes.length) {
        signal.throwIfAborted();
        guard();
        const {bytesRead}=await opened.handle.read(bytes,offset,Math.min(262144,bytes.length-offset),offset);
        if(!bytesRead)throw new DocumentReadError('integrity_error');
        hash.update(bytes.subarray(offset,offset+bytesRead));offset+=bytesRead;
      }
      if(hash.digest('hex')!==expected.sha256)throw new DocumentReadError('integrity_error');
      if(source.format==='pdf'?bytes.subarray(0,5).toString('ascii')!=='%PDF-':bytes.length<4||bytes.readUInt32LE(0)!==0x04034b50)
        throw new DocumentReadError('unsupported_format');
      signal.throwIfAborted();
      opened.assertAuthorized();
      describeDocumentForAI(source.contentId,source.fileVersionId);
      return {source,bytes};
    } finally {await opened.release();}
  }
  const describe=(...args)=>{
    try {return describeDocumentForAI(...args);}
    catch(error){if(error instanceof DocumentReadError)
      throw new DomainError(error.code,error.code==='unsupported_format'?415:error.code==='source_unavailable'?404:409);
      throw error;
    }
  };
  function session(grant,tools){
    let capability;
    try {
      capability=createDocumentReadSession(grant,{remaining:32000,executions:3},{
        describeDocumentForAI,readDocumentBytesForAI,readDocumentWindowFromSource,
        getAIDocumentCursor:chat.documentCursor,recordAIDocumentRead:chat.recordDocument,uuidv7:randomUUID,
      });
    } catch(error) {
      if(error instanceof DocumentReadError)throw new DomainError(error.code,error.code==='source_unavailable'?404:409);
      throw error;
    }
    return {
      resolveContext(target) {
        try{return capability.resolveContext(target);}
        catch(error){if(error instanceof DocumentReadError)throw new DomainError(error.code,403);throw error;}
      },
      onDocumentInput:capability.onDocumentInput,
      tools:tools.map(tool=>tool.definition.name==='get_content'
        ? {...tool,definition:{...tool.definition,description:'Read the authorized immutable PDF or DOCX window.',inputSchema:getContentInputSchema},execute:capability.execute}
        : {...tool,execute:capability.deny}),
    };
  }
  return Object.freeze({describe,session});
}
