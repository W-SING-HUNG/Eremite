import assert from 'node:assert/strict';
import {mountFilePreview,boundedPdfScale,boundedPdfCanvas,readPreviewBytes} from '../cloud/web/file-viewer.js';
let checks=0;const equal=(a,b,label)=>{assert.deepEqual(a,b,label);checks++;};
class Element {
 constructor(tag){this.tagName=tag.toUpperCase();this.children=[];this.value='';this._text='';this.style={};this.listeners=new Map();this.loaded=0;}
 append(...children){this.children.push(...children);}
 replaceChildren(...children){this.children=children;this._text='';}
 set textContent(value){this._text=String(value);this.children=[];}
 get textContent(){return this._text+this.children.map(child=>child.textContent).join('');}
 set innerHTML(_){throw Error('unsafe HTML sink');}
 removeAttribute(name){delete this[name];}
 load(){this.loaded++;}
 addEventListener(name,callback){this.listeners.set(name,callback);}
}
const previousDocument=globalThis.document,previousFetch=globalThis.fetch;let requests=0;
globalThis.document={createElement:tag=>new Element(tag)};globalThis.fetch=()=>{requests++;throw Error('unexpected document network resource');};
try{
 equal([...await readPreviewBytes(new Response(Uint8Array.of(1,2,3)),()=>true,3)],[1,2,3],'chunked preview uses the fixed-version size');
 for(const [data,headers,expected] of [
   [[1],{},2],[[1,2,3],{},2],[[1,2],{'Content-Length':'3'},2],[[1,2],{'Content-Length':'bad'},2],[[1,2],{'Content-Encoding':'gzip'},2],
 ]){
   await assert.rejects(()=>readPreviewBytes(new Response(Uint8Array.from(data),{headers}),()=>true,expected),/预览/u); checks++;
 }
 for(const [width,height]of [[0,1],[-1,1],[-1,-1],[NaN,1],[Infinity,1],[1,Infinity],[10000001,1]]){assert.throws(()=>boundedPdfScale(width,height));checks++;}
 for(const [width,height]of [[595,842],[10000000,1],[1,10000000],[10000000,10000000]]){const scale=boundedPdfScale(width,height),pixels=boundedPdfCanvas({width:width*scale,height:height*scale});assert.ok(pixels.width>=1&&pixels.height>=1&&pixels.width<=8192&&pixels.height<=8192&&pixels.width*pixels.height<=8000000);checks++;}
 for(const viewport of [null,{}, {width:0,height:1},{width:-1,height:-1},{width:NaN,height:1},{width:1,height:Infinity},{width:8193,height:1},{width:8192,height:8192},{width:4000.01,height:2000}]){assert.throws(()=>boundedPdfCanvas(viewport));checks++;}
 equal(boundedPdfCanvas({width:1.2,height:3.1}),{width:2,height:4},'second supplier viewport is checked before integer canvas allocation');
 for(const kind of ['text','markdown','docx']){const box=new Element('div'),secret='<img src="https://evil.test/steal" onerror="secret()"><script>secret()</script>';const dispose=await mountFilePreview(box,{kind,availability:'ready',previewText:secret});equal(box.children.at(-1).tagName,'PRE');equal(box.children.at(-1).textContent,secret,'document text remains inert');equal(requests,0,'renderer does not follow embedded resources');dispose();equal(box.children.length,0,'dispose clears private document text');}
 const archive=new Element('div');const clearArchive=await mountFilePreview(archive,{kind:'archive',availability:'ready',entries:[{name:'../../private/<img onerror=secret()>',uncompressedSize:12,unsafePath:true}]});equal(archive.children.at(-1).children[0].textContent.includes('../../private/<img'),true,'archive path is a text label');equal(requests,0,'no extraction or resource request');clearArchive();
 const docxBox = new Element('div');
 await mountFilePreview(docxBox, {kind:'docx',availability:'ready',docxLayout:[{kind:'heading',headingLevel:2,path:'body/p[1]',runs:[{text:'Synthetic title',flags:1}]}]});
 equal(docxBox.children[0].children[0].tagName,'H2','structured DOCX uses the real mounted renderer');
 equal(docxBox.children[0].children[0].children[0].className,'docx-run-1','paragraph emphasis is preserved');
 const segmented=new Element('div');
 const section={page:{width:10800,left:600,right:600},continuous:false};
 await mountFilePreview(segmented,{kind:'docx',availability:'ready',docxLayout:[
   {path:'body/p[1]',section,runs:[],indent:{start:360,firstLine:240},leading:{line:360,rule:'auto'}},
   {path:'body/p[2]',section,runs:[]}]});
 equal(segmented.children[0].children.length,2);
 equal(segmented.children[0].children[0].children[0].style.lineHeight,'1.5');
 equal(segmented.children[0].children[0].children[0].style.textIndent,'min(12pt, 40%)');
 const presentation=new Element('div');
 const presentationLayout=[
   {path:'body/p[1]',page:{width:12240,left:1440,right:1080},spacing:{before:100,after:200},runs:[{pageMarker:true},{omittedObject:true}]},
   {path:'body/tbl[1]/tr[1]/tc[1]/p[1]',merge:'gridSpan=2;vMerge=restart',rowSpan:2,runs:[{text:'anchor',flags:0}]},
   {path:'body/tbl[1]/tr[2]/tc[1]/p[1]',mergedContinuation:true,runs:[]},
   {path:'body/tbl[1]/tr[2]/tc[2]/p[1]',runs:[{text:'neighbor',flags:0}]},
 ];
 await mountFilePreview(presentation,{kind:'docx',availability:'ready',docxLayout:presentationLayout});
 const [spacing,table]=presentation.children[0].children;
 equal(presentation.children[0].style,{width:'min(100%, 612pt)',paddingLeft:'min(72pt, 11.76%)',paddingRight:'min(54pt, 8.82%)'});
 equal(spacing.style,{marginBlockStart:'5pt',marginBlockEnd:'10pt'});
 equal(table.children[0].children[0].rowSpan,2);
 equal(table.children[0].children[0].colSpan,2);
 equal(table.children[1].children.map(cell=>cell.textContent),['neighbor']);
 equal(spacing.children[1].textContent,'内嵌对象无可用静态预览');
 equal(requests,0,'an embedded object never starts a network request');
 for(const kind of ['image','video']){const box=new Element('div'),controller=new AbortController();const dispose=await mountFilePreview(box,{kind,availability:'ready',fileName:'PRIVATE secret',contentUrl:'/api/files/content?contentId=synthetic'},{signal:controller.signal});const media=box.children[0];equal(media.src.startsWith('/api/files/content?'),true,'media uses authenticated route');controller.abort();equal(media.src,undefined,'session abort releases media URL');equal(box.children.length,0,'session abort removes private media');if(kind==='video')equal(media.loaded,1,'video decoder reset');dispose();}
 const box=new Element('div'),controller=new AbortController();let aborted=false;globalThis.fetch=(_url,options)=>new Promise((resolve,reject)=>{requests++;options.signal.addEventListener('abort',()=>{aborted=true;reject(Error('cancelled'));},{once:true});});const mounting=mountFilePreview(box,{kind:'pdf',availability:'ready',contentUrl:'/api/files/content?contentId=synthetic'},{signal:controller.signal,onError:()=>{throw Error('obsolete PDF error became visible');}});controller.abort();const dispose=await mounting;equal(aborted,true,'PDF fetch receives real cancellation signal');equal(box.children.length,0,'pending PDF private UI cleared on abort');dispose();
 console.log(JSON.stringify({event:'cloud_file_viewer_behavior_pass',checks,execution:'actual shipped browser module with bounded DOM/transport adapter',realBrowser:'NOT VERIFIED',externalResources:0}));
}finally{if(previousDocument===undefined)delete globalThis.document;else globalThis.document=previousDocument;globalThis.fetch=previousFetch;}
