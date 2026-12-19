const root='/api/tools/content-to-action-drafts';
export const databaseToolEntries=Object.freeze([
  {method:'POST',path:root+'/execute',identity:true,csrf:true,kind:'database-tool',body:'json',operation:'execute',fields:['idempotencyKey','contentItemIds','projectId','expectedRevision','expectedRevisions']},
  {method:'GET',path:root+'/runs',identity:true,csrf:false,kind:'database-tool',operation:'list',fields:['limit','cursor']},
  {method:'GET',path:root+'/run',identity:true,csrf:false,kind:'database-tool',operation:'get',fields:['id']},
].map(entry=>Object.freeze({...entry,fields:Object.freeze(entry.fields)})));
