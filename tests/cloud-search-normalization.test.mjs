import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fileFixture} from './cloud-files-fixture.mjs';
const f=await fileFixture();let passed=false,checks=0;
const eq=(actual,expected)=>{assert.deepEqual(actual,expected);checks++;};
try{
 const[a,b]=f.sessions;const stamp='2026-10-24T00:00:00.000Z';
 const cases=[['Ascii001 End','ascii001 end'],['Ascii002   End','ascii002 end'],['ＡＳＣＩＩ００３　ＥＮＤ','ascii003 end'],['Ascii004\u00a0End','ascii004 end'],['Ascii005\tEnd','ascii005 end'],['Ascii006\nEnd','ascii006 end'],['Ascii007\r\nEnd','ascii007 end'],['Ascii008\vEnd','ascii008 end'],['Ascii009\fEnd','ascii009 end'],['Ascii010\0ＥＮＤ','ascii010'],['  Ascii011 End  ','ascii011 end'],['aScIi012 eNd','ascii012 end'],['Ascii013 % _ \\ End','ascii013 % _ \\ end'],['ΣΙΓΜΑ ΟΣ','σιγμα ος'],['Kelvin ﬃ End','kelvin ffi end']];
 const insert=f.db.prepare("INSERT INTO content_items(workspace_id,id,kind,title,source_url,status,created_at,updated_at) VALUES(?,?,'link',?,'https://example.test/edge','inbox',?,?)");
 for(let i=0;i<cases.length;i++){const id=randomUUID();insert.run(a.context.workspaceId,id,cases[i][0],stamp,stamp);insert.run(b.context.workspaceId,id,cases[i][0],stamp,stamp);const result=a.core.search.search({query:cases[i][1],types:['content'],limit:1});eq(result.total,1);eq(result.items.map(row=>row.id),[id]);eq(b.core.search.search({query:cases[i][1],types:['content'],limit:1}).total,1);}
 // A NUL must never select a native branch based only on GLOB's prefix view.
 eq(a.core.search.search({query:'ascii010 end',types:['content']}).total,0);
 const item=a.core.transaction(unit=>a.core.inbox.create(unit,{title:'Only association marker',url:'https://example.test/association'}));
 const tag=a.core.transaction(unit=>a.core.tags.create(unit,{name:'Tag edge'}));a.core.transaction(unit=>a.core.tags.assign(unit,{type:'content',objectId:item.id,tagId:tag.id}));
 f.db.prepare('UPDATE tags SET name=? WHERE workspace_id=? AND id=?').run('ＴＡＧ\u00a0  ＥＤＧＥ',a.context.workspaceId,tag.id);
 eq(a.core.search.search({query:'tag edge',types:['content']}).items.map(row=>row.id),[item.id]);eq(a.core.search.search({query:'',tagId:tag.id,types:['content']}).items.map(row=>row.id),[item.id]);
 const file=await a.files.upload({idempotencyKey:randomUUID(),fileName:'kind-target.txt',byteSize:1},(async function*(){yield Buffer.from('f');})());
 eq(a.core.inbox.get({id:file.contentId}).source_url,null);eq(a.core.search.search({query:'file',types:['content']}).items.map(row=>row.id),[file.contentId]);eq(a.core.search.search({query:'inbox file',types:['content']}).items.map(row=>row.id),[file.contentId]);
 const fileRow=a.core.inbox.get({id:file.contentId});a.core.transaction(unit=>a.core.inbox.process(unit,{id:fileRow.id,expectedRevision:fileRow.revision}));eq(a.core.search.search({query:'inbox file',types:['content']}).total,0);eq(a.core.search.search({query:'processed file',types:['content']}).items.map(row=>row.id),[file.contentId]);
 const action=a.core.transaction(unit=>a.core.actions.create(unit,{title:'Action\u00a0 ＥＤＧＥ',priority:'normal'}));eq(a.core.search.search({query:'action edge',types:['action']}).items.map(row=>row.id),[action.id]);
 const page=a.core.search.search({query:'ascii',types:['content'],limit:2});eq(page.total,13);assert.ok(page.nextCursor);checks++;
 const seen=page.items.map(row=>row.id);let cursor=page.nextCursor;while(cursor){const next=a.core.search.search({query:'ascii',types:['content'],limit:2,cursor});eq(next.total,13);seen.push(...next.items.map(row=>row.id));cursor=next.nextCursor;}eq(new Set(seen).size,13);
 assert.throws(()=>b.core.search.search({query:'ascii',types:['content'],limit:2,cursor:page.nextCursor}),error=>error.code==='invalid_pagination');checks++;
 eq(f.db.prepare('PRAGMA foreign_key_check').all(),[]);eq(f.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');passed=true;console.log(JSON.stringify({event:'cloud_search_normalization_pass',checks,actualServices:true,realSQLite:true,asciiUnicodeNfkcWhitespaceTagsNullFilesStatusPagination:true}));
}finally{if(passed)f.cleanup();else{f.close();console.log(JSON.stringify({event:'cloud_search_normalization_failure_fixture_retained',directory:f.directory}));}}
