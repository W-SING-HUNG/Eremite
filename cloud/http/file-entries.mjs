const read=(operation,fields,method='GET')=>({method,path:'/api/files/'+operation,identity:true,csrf:false,kind:'file',operation,body:'none',fields});
const write=(operation,fields,body='json',recent=false)=>({method:'POST',path:'/api/files/'+operation,identity:true,csrf:true,kind:'file',operation,body,fields,recent});
const target={contentId:'id',versionId:'id?'};
export const fileEntries=Object.freeze([
  read('descriptor',target),read('preview',target),read('versions',{contentId:'id',limit:'integer?',cursor:'string?'}),
  read('content',target),read('content',target,'HEAD'),read('download',target),read('download',target,'HEAD'),
  read('text',target),read('text-profile',{contentId:'id',versionId:'id'}),read('quota',{}),read('operation',{idempotencyKey:'id'}),
  write('upload',{},'binary'),write('replace',{},'binary'),write('text',{},'text'),
  write('restore',{contentId:'id',versionId:'id',expectedVersionId:'id',idempotencyKey:'id'}),
  write('delete',{contentId:'id',expectedRevision:'integer'},'json',true),
].map(entry=>Object.freeze({...entry,fields:Object.freeze(entry.fields)})));
export const uploadHeaderNames=Object.freeze(['x-eremite-file-name','x-eremite-file-title','x-eremite-project-id','x-eremite-folder-id','x-eremite-file-sha256','x-eremite-content-id','x-eremite-expected-version-id','x-eremite-convert-to-utf8']);
