import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {deflateRawSync} from 'node:zlib';
import {fileFixture} from './cloud-files-fixture.mjs';
import {inspectFilePreview,docxPlainText} from '../cloud/modules/file-preview.mjs';
import {parseFileHeaders,parseFileQuery,readTextBody} from '../cloud/http/file-handler.mjs';
import {fileEntries} from '../cloud/http/file-entries.mjs';
import {embeddedDocx,layoutDocx,officeLayoutDocx} from './docx-layout-fixture.mjs';
import {offlinePreviewSnapshot} from '../cloud/web/file-viewer.js';
import {readDocxLayout} from '../src/platform/files/document-docx.mjs';
let checks=0;const equal=(a,b,label)=>{assert.deepEqual(a,b,label);checks++;};
const throws=(work,code)=>{assert.throws(work,error=>error.code===code);checks++;};
const fixture=await fileFixture();const a=fixture.sessions[0],b=fixture.sessions[1];
function crc(bytes){let value=0xffffffff;for(const byte of bytes){value^=byte;for(let bit=0;bit<8;bit++)value=value&1?0xedb88320^(value>>>1):value>>>1;}return(value^0xffffffff)>>>0;}
function zip(parts){const locals=[],records=[];let offset=0;for(const [name,value]of parts){const bytes=Buffer.from(value),label=Buffer.from(name),compressed=deflateRawSync(bytes),header=Buffer.alloc(30);header.writeUInt32LE(0x04034b50);header.writeUInt16LE(20,4);header.writeUInt16LE(0x800,6);header.writeUInt16LE(8,8);header.writeUInt32LE(crc(bytes),14);header.writeUInt32LE(compressed.length,18);header.writeUInt32LE(bytes.length,22);header.writeUInt16LE(label.length,26);const record=Buffer.alloc(46);record.writeUInt32LE(0x02014b50);record.writeUInt16LE(20,4);record.writeUInt16LE(20,6);record.writeUInt16LE(0x800,8);record.writeUInt16LE(8,10);record.writeUInt32LE(crc(bytes),16);record.writeUInt32LE(compressed.length,20);record.writeUInt32LE(bytes.length,24);record.writeUInt16LE(label.length,28);record.writeUInt32LE(offset,42);locals.push(header,label,compressed);records.push(record,label);offset+=header.length+label.length+compressed.length;}const central=Buffer.concat(records),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(parts.length,8);end.writeUInt16LE(parts.length,10);end.writeUInt32LE(central.length,12);end.writeUInt32LE(offset,16);return Buffer.concat([...locals,central,end]);}
async function upload(name,bytes){return a.files.upload({idempotencyKey:randomUUID(),fileName:name,byteSize:bytes.length},(async function*(){yield bytes;})());}
try{
 const text=await upload('private.md',Buffer.from('# safe\n<img src="https://evil.test/steal">\n<script>secret()</script>'));
 const preview=await inspectFilePreview(a.files,{contentId:text.contentId});equal(preview.kind,'markdown');equal(preview.previewMode,'safe-source');equal(preview.previewText.includes('<script>secret()'),true,'source remains inert text');
 await assert.rejects(()=>inspectFilePreview(b.files,{contentId:text.contentId}),error=>error.code==='not_found');checks++;
 const search=a.core.search.search({query:'private',types:['content']});equal(search.total,1,'NULL link URL does not exclude file metadata from search');equal(search.items[0].id,text.contentId);equal(b.core.search.search({query:'private',types:['content']}).total,0,'file search count excludes another Workspace');
 // Inject failure only after the real OS handle has actually closed. The
 // owner release function must still return every Workspace/instance read slot.
 let closeFailures=0,ownerReleases=0;const closedHandles=[];
 const failingCloseFiles={...a.files,async openRead(input){const opened=await a.files.openRead(input),ownerRelease=opened.release;closedHandles.push(opened.handle);return{...opened,release:async()=>{ownerReleases++;await ownerRelease();closeFailures++;throw Object.assign(new Error("synthetic post-close IO failure"),{code:"EIO"});}};}};
 for(let attempt=0;attempt<12;attempt++){
  await assert.rejects(()=>inspectFilePreview(failingCloseFiles,{contentId:text.contentId}),error=>error.code==='EIO');checks++;
  equal(ownerReleases,attempt+1,'owner release invoked despite post-close EIO');
  await assert.rejects(()=>closedHandles.at(-1).stat(),error=>error.code==='EBADF');checks++;
  const probe=await a.files.openRead({contentId:text.contentId});await probe.release();
 }
 equal(closeFailures,12,'exactly one real handle close per preview');equal(ownerReleases,12,'more than both read-slot capacities returned without exhaustion');
 const utf16=await upload('utf16.txt',Buffer.from([255,254,97,0,13,0,10,0]));equal((await inspectFilePreview(a.files,{contentId:utf16.contentId})).previewText,'a\r\n','shared text decoder preserves source newline');
 const directory=await upload('unsafe.zip',zip([['../../outside.txt','NEVER EXTRACT'],['nested.zip','nested bytes'],['<img onerror=steal()>','inert name']]));const listed=await inspectFilePreview(a.files,{contentId:directory.contentId});equal(listed.kind,'archive');equal(listed.previewMode,'directory-only');equal(listed.entries.length,3);equal(listed.entries[0].unsafePath,true,'path remains suspicious label');
 const docxParts=[['[Content_Types].xml','<Types><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'],['_rels/.rels','<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],['word/document.xml','<w:document xmlns:w="x"><w:p><w:r><w:t>PRIVATE &lt;script&gt;</w:t></w:r><w:br/><w:r><w:t>second</w:t></w:r></w:p></w:document>'],['word/embeddings/danger.exe','NEVER EXECUTE']];
 const document=await upload('plain.docx',zip(docxParts)),docPreview=await inspectFilePreview(a.files,{contentId:document.contentId});equal(docPreview.kind,'docx');equal(docPreview.previewMode,'plain-text-no-embedded-resources');equal(docPreview.previewText,'PRIVATE <script>\nsecond\n');
 const structured=await upload('layout.docx',zip(layoutDocx));const rendered=await inspectFilePreview(a.files,{contentId:structured.contentId});
 equal(rendered.docxLayout[0],{path:'body/p[1]',kind:'heading',headingLevel:2,runs:[{text:'Field notes',flags:1}],alignment:'center'});
 equal(rendered.docxLayout[1].path,'body/tbl[1]/tr[1]/tc[1]/p[1]');
 equal(rendered.docxLayout[1].runs[0].text,'Sample column');
 equal(JSON.stringify(rendered.docxLayout).includes('Hidden note'),false);
 equal(JSON.stringify(rendered.docxLayout).includes('example.test'),false);
 const offline=offlinePreviewSnapshot(rendered,rendered);equal(offline.docxLayout,rendered.docxLayout,'pinned fixed DOCX preserves the bounded layout');
 equal(offlinePreviewSnapshot(rendered,{...rendered,versionId:randomUUID()}),null,'another version cannot be pinned');
 const withImage=await upload('embedded.docx',zip(embeddedDocx));const imagePreview=await inspectFilePreview(a.files,{contentId:withImage.contentId});
 const images=imagePreview.docxLayout.flatMap(block=>block.runs.flatMap(run=>run.image?[run.image]:[]));
 equal(images.map(({mime,width,height})=>[mime,width,height]),[['image/png',1,1]],'only the embedded raster enters the preview');
 equal(JSON.stringify(imagePreview).includes('unused.png'),false,'remote relationships never enter the preview');
 const office=await upload('office-layout.docx',zip(officeLayoutDocx));
 const officePreview=await inspectFilePreview(a.files,{contentId:office.contentId});
 const [sample,anchor,,continuation,,malformed]=officePreview.docxLayout;
 equal(sample.page,{width:12240,left:1440,right:1080});
 equal(sample.spacing,{before:120,after:240});
 equal(sample.runs.map(run=>run.text ?? run.alt ?? (run.object ? 'static' : run.omittedObject ? 'omitted' : run.pageMarker ? 'break' : 'unknown')),
   ['Layout witness','break','Synthetic sheet diagram','static','omitted']);
 equal(sample.runs[2].displayWidth,80);
 equal(anchor.rowSpan,2);
 equal(continuation.mergedContinuation,true);
 equal(malformed.runs[0].text,'Keep malformed continuation');
 equal(JSON.stringify(officePreview).includes('Embedded package content'),false,'embedding bytes stay outside Viewer');
 equal(offlinePreviewSnapshot(officePreview,officePreview).docxLayout,officePreview.docxLayout,'fixed offline snapshot preserves inert presentation');
 const openedParts=[];const partsByName=new Map(officeLayoutDocx);
 const directLayout=await readDocxLayout(async name=>{openedParts.push(name);return Buffer.from(partsByName.get(name));});
 equal(directLayout,officePreview.docxLayout);
 const sections=new Map(layoutDocx);
 const pageSpec=width=>'<w:sectPr><w:pgSz w:w="'+width+'"/><w:pgMar w:left="600" w:right="780"/></w:sectPr>';
 sections.set('word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'+
   '<w:p><w:pPr><w:ind w:left="360" w:hanging="240"/><w:spacing w:line="360"/>'+pageSpec(12000)+'</w:pPr><w:r><w:t>One</w:t></w:r></w:p>'+
   '<w:p><w:r><w:t>Two</w:t></w:r></w:p>'+pageSpec(16000)+'</w:body></w:document>');
 const series=await readDocxLayout(async name=>Buffer.from(sections.get(name)));
 equal(series.map(block=>block.section.page.width),[12000,16000]);
 equal(series[0].indent,{start:360,hanging:240});
 equal(series[0].leading,{line:360,rule:'auto'});
 equal(openedParts.filter(name=>name.startsWith('word/embeddings/')),[],'non-renderable embedded bytes are never opened');
 equal(openedParts.filter(name=>name.startsWith('word/media/')),['word/media/picture.png'],'reused raster is resolved once');
 docxParts[2][1]='<!DOCTYPE x [<!ENTITY secret SYSTEM "file:///private">]><w:t>&secret;</w:t>';const entity=await upload('entity.docx',zip(docxParts));equal((await inspectFilePreview(a.files,{contentId:entity.contentId})).availability,'corrupted','entities never resolved');
 throws(()=>docxPlainText('<w:t>&unknown;</w:t>'),'file_corrupted');
 const headers={'Content-Type':'text/plain; charset=utf-8','Content-Length':'0','Idempotency-Key':randomUUID(),'X-Eremite-Content-Id':text.contentId,'X-Eremite-Expected-Version-Id':text.versionId};
 const empty=new Request('https://cloud.example.test/api/files/text',{method:'POST',headers});equal(parseFileHeaders(empty,'text').contentId,text.contentId);equal(await readTextBody(empty),'','empty text save is valid');
 const unicode=new Request('https://cloud.example.test/api/files/text',{method:'POST',headers:{'Content-Type':'text/plain'},body:'中'.repeat(400000)});equal((await readTextBody(unicode)).length,400000,'multibyte stream independent of JSON limits');
 await assert.rejects(()=>readTextBody(new Request('https://cloud.example.test/api/files/text',{method:'POST',body:Buffer.from([0xc3,0x28])})),error=>error.code==='unsupported_encoding');checks++;
 const controller=new AbortController();controller.abort();await assert.rejects(()=>readTextBody(new Request('https://cloud.example.test/api/files/text',{method:'POST',body:'private',signal:controller.signal})),error=>error.code==='file_upload_cancelled');checks++;
 const descriptorEntry=fileEntries.find(entry=>entry.operation==='descriptor');throws(()=>parseFileQuery(descriptorEntry,new URLSearchParams({contentId:text.contentId,workspaceId:b.context.workspaceId})),'invalid_request');
 const duplicated=new URLSearchParams();duplicated.append('contentId',text.contentId);duplicated.append('contentId',text.contentId);throws(()=>parseFileQuery(descriptorEntry,duplicated),'invalid_request');
 const traversal=new Request('https://cloud.example.test/api/files/upload',{method:'POST',headers:{'Content-Type':'application/octet-stream','Idempotency-Key':randomUUID(),'X-Eremite-File-Name':'..%2Foutside'}});throws(()=>parseFileHeaders(traversal,'upload'),'invalid_file_name');
 await assert.rejects(()=>readTextBody(new Request('https://cloud.example.test/api/files/text',{method:'POST',headers:{'Content-Length':'2'},body:'a'})),error=>error.code==='cloud_content_length_mismatch');checks++;
 throws(()=>parseFileHeaders(new Request('https://cloud.example.test/api/files/text',{method:'POST',headers:{...headers,'Content-Length':String(15*1024*1024+1)}}),'text'),'file_too_large');
 // Shorten only this pure stream-reader timer through a test-owned clock hook.
 // No database or HTTP Host is substituted; the real idle-reset callback runs.
 const nativeTimeout=globalThis.setTimeout,timeoutController=new AbortController();let cancelled=false,progressTimer,watchdog;
 try{globalThis.setTimeout=(callback,delay,...args)=>nativeTimeout(callback,delay===60000?20:delay,...args);const body=new ReadableStream({start(stream){stream.enqueue(Buffer.from('first'));progressTimer=nativeTimeout(()=>stream.enqueue(Buffer.from('second')),10);},cancel(){cancelled=true;}});watchdog=nativeTimeout(()=>timeoutController.abort(),500);await assert.rejects(()=>readTextBody(new Request('https://cloud.example.test/api/files/text',{method:'POST',body,duplex:'half',signal:timeoutController.signal})),error=>error.code==='file_upload_timeout');checks++;equal(cancelled,true,'idle timeout awaits actual body cancellation');}finally{globalThis.setTimeout=nativeTimeout;clearTimeout(progressTimer);clearTimeout(watchdog);}
 console.log(JSON.stringify({event:'cloud_preview_safety_pass',checks,realDatabase:'SQLite',realFilesystem:true,extraction:'none',provider:'none',platform:process.platform}));
}finally{fixture.cleanup();}
