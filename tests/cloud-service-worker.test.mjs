import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash,webcrypto} from 'node:crypto';
import vm from 'node:vm';
const raw=readFileSync(new URL('../cloud/web/service-worker.js',import.meta.url),'utf8');
const release=createHash('sha256').update(raw).digest('hex');
const assetPath=name=>'/assets/release/'+release+'/'+name;
const definitions=Object.fromEntries(Object.entries({
 'cloud.js':'client.js','cloud.css':'cloud.css','pwa.js':'pwa.js','icon.svg':'icon.svg','unified-shell.html':'unified-shell.html',
}).map(([name,file])=>[assetPath(name),file]));
const bodies=Object.fromEntries(Object.entries(definitions).map(([pathname,name])=>[pathname,readFileSync(new URL('../cloud/web/'+name,import.meta.url))]));
const assets=Object.fromEntries(Object.entries(bodies).map(([pathname,bytes])=>[pathname,{sha256:createHash('sha256').update(bytes).digest('hex'),byteSize:bytes.length}]));
const source=raw.replace('"__EREMITE_RELEASE__"',JSON.stringify(release)).replace('{}; // __EREMITE_ASSETS__',JSON.stringify(assets)+';');
const origin='https://cloud.example.test',prefix='eremite-public-static-v1-';
let checks=0,scenarios=0;const eq=(actual,expected,label)=>{assert.equal(actual,expected,label);checks++;};const ok=(value,label)=>{assert.ok(value,label);checks++;};
function basic(response){const clone=response.clone.bind(response);Object.defineProperty(response,'type',{value:'basic'});Object.defineProperty(response,'clone',{value:()=>basic(clone())});return response;}
function fixture(viewerAssets = {}){
 const cacheAssets={...assets,...Object.fromEntries(Object.entries(viewerAssets).map(([pathname,{bytes,...bounds}])=>[pathname,{sha256:createHash('sha256').update(bytes).digest('hex'),byteSize:bytes.length,...bounds}]))};
 const publicBodies={...bodies,...Object.fromEntries(Object.entries(viewerAssets).map(([pathname,value])=>[pathname,value.bytes]))};
 const listeners=new Map(),stores=new Map(),cacheCalls=[],networkCalls=[];let skipCount=0,networkOffline=false,cacheOpenFailure=false,cachePutFailure=false,corrupt=false,privateClones=0;
 const caches={async open(name){cacheCalls.push({operation:'open',name});if(cacheOpenFailure)throw Error('cache unavailable');if(!stores.has(name))stores.set(name,new Map());const store=stores.get(name);return{async put(key,response){cacheCalls.push({operation:'put',name,key:String(key)});if(cachePutFailure)throw Error('quota');store.set(String(key),response.clone());},async match(key){cacheCalls.push({operation:'match',name,key:String(key)});return store.get(String(key))?.clone();}};},async keys(){cacheCalls.push({operation:'keys'});return[...stores.keys()];},async delete(name){cacheCalls.push({operation:'delete',name});return stores.delete(name);}};
 const privateResponse=new Response('PRIVATE_SYNTHETIC_RESPONSE',{headers:{'Content-Type':'application/json','Cache-Control':'no-store, private'}});
 Object.defineProperty(privateResponse,'clone',{value:()=>{privateClones++;throw Error('private response clone forbidden');}});
 const fetch=async(request,options)=>{networkCalls.push({request,options});if(networkOffline)throw Error('network offline');const url=new URL(request.url);if(Object.hasOwn(cacheAssets,url.pathname)){const expected=cacheAssets[url.pathname];return basic(new Response(corrupt?'tampered static source':publicBodies[url.pathname],{headers:{'Content-Type':url.pathname.endsWith('.css')?'text/css':url.pathname.endsWith('.svg')?'image/svg+xml':url.pathname.endsWith('.html')?'text/html':'text/javascript','X-Eremite-Public-Asset':release,'X-Eremite-Asset-Sha256':expected.sha256,'Cache-Control':'no-store, private'}}));}return privateResponse;};
 const self={location:{origin},addEventListener:(name,callback)=>listeners.set(name,callback),skipWaiting:async()=>{skipCount++;}};
 const script=Object.keys(viewerAssets).length?raw.replace('"__EREMITE_RELEASE__"',JSON.stringify(release)).replace('{}; // __EREMITE_ASSETS__',JSON.stringify(cacheAssets)+';'):source;
 vm.runInNewContext(script,{self,caches,fetch,crypto:webcrypto,URL,Request,Response,Uint8Array,Set,console},{filename:'cloud/web/service-worker.js'});
 async function event(name,properties={}){const waiting=[];let reply;const current={...properties,waitUntil:promise=>waiting.push(Promise.resolve(promise)),respondWith:promise=>{reply=Promise.resolve(promise);}};listeners.get(name)(current);const response=reply?await reply:undefined;await Promise.all(waiting);return response;}
 return{event,stores,cacheCalls,networkCalls,privateResponse,skips:()=>skipCount,privateClones:()=>privateClones,set offline(value){networkOffline=value;},set openFailure(value){cacheOpenFailure=value;},set putFailure(value){cachePutFailure=value;},set corrupt(value){corrupt=value;},clearCalls(){cacheCalls.length=0;networkCalls.length=0;}};
}
async function test(name,work,viewerAssets){const f=fixture(viewerAssets);await work(f);scenarios++;console.log(JSON.stringify({case:name,status:'PASS'}));}
await test('install caches only digest-verified fixed public resources and does not activate itself',async f=>{
 await f.event('install');eq(f.skips(),0);eq(f.stores.size,1);const entries=[...f.stores.values()][0];eq(entries.size,Object.keys(definitions).length);
 for(const url of entries.keys()) {
  ok(Object.hasOwn(definitions,new URL(url).pathname),'only fixed release-path assets may enter the cache');
  eq(new URL(url).search,'');
 }
 for(const call of f.networkCalls)eq(call.request.credentials,'omit','precache is unauthenticated public code');
});
await test('private API and file replies are network-only and never cloned or cached',async f=>{
 for(const [method,path]of [['GET','/api/session'],['GET','/api/core/search/search?query=PRIVATE'],['POST','/api/core/projects/create'],['GET','/api/files/download?contentId=private'],['HEAD','/api/files/content?contentId=private'],['POST','/api/auth/logout'],['GET','/']]){
  const request=method==='POST'?new Request(origin+path,{method,body:'PRIVATE_SYNTHETIC_INPUT'}):new Request(origin+path,{method});
  const response=await f.event('fetch',{request});eq(response,f.privateResponse);eq(f.networkCalls.at(-1).request,request,'same request forwarded once');
 }eq(f.cacheCalls.length,0);eq(f.privateClones(),0);eq(f.networkCalls.length,7);
});
await test('offline private responses reveal no previous body or cached authentication state',async f=>{
 await f.event('install');f.clearCalls();f.offline=true;const response=await f.event('fetch',{request:new Request(origin+'/api/core/inbox/list')});eq(response.status,503);const body=await response.text();ok(!body.includes('PRIVATE'));eq(JSON.parse(body).code,'network_unavailable');eq(f.cacheCalls.length,0);eq(f.privateClones(),0);
});
await test('offline navigation is a generic no-store document instead of a saved page',async f=>{
 f.offline=true;const response=await f.event('fetch',{request:{url:origin+'/',method:'GET',mode:'navigate'}});eq(response.status,503);eq(response.headers.get('Cache-Control'),'no-store, private');ok(!(await response.text()).includes('PRIVATE'));eq(f.cacheCalls.length,0);
});
await test('offline workspace navigation reuses one verified public shell for supported route state',async f=>{
 await f.event('install');
 const key=origin+assetPath('unified-shell.html');
 const template=bodies[assetPath('unified-shell.html')].toString().replaceAll('__UNIFIED_SHELL_RELEASE__',release);
 const id='018f154a-7eb5-7a3c-89ce-830538b329ad';
 const paths=['/workspace', ...['library','projects','actions','tags','search','trash','ai','automation'].map(view=>'/workspace?view='+view),
   '/workspace?view=library&material='+id,'/workspace?action='+id+'&view=actions','/workspace?project='+id, '/workspace?view=projects&project='+id+'&tab=actions', '/workspace?view=projects&project='+id+'&folder='+id];
 f.clearCalls();
 const online=await f.event('fetch',{request:{url:origin+paths[1],method:'GET',mode:'navigate'}});
 eq(online,f.privateResponse);
 eq(f.cacheCalls.length,0);
 f.offline=true;
 for(const path of paths){
  const response=await f.event('fetch',{request:{url:origin+path,method:'GET',mode:'navigate'}});
  eq(response.status,200);
  eq(await response.text(),template);
 }
 eq(f.cacheCalls.filter(call=>call.operation==='match').length,paths.length);
 ok(f.cacheCalls.every(call=>call.operation==='open'||call.operation==='match'&&call.key===key));
 eq(f.privateClones(),0);
});
await test('unsupported workspace queries, methods, and routes never read the offline shell',async f=>{
 await f.event('install');
 f.clearCalls();f.offline=true;
 const paths=['/workspace?tab=actions','/workspace?view=projects&folder=PRIVATE','/workspace?token=PRIVATE','/workspace?view=library&account=PRIVATE','/workspace?view=library&view=actions',
   '/workspace?view=unknown','/workspace?action=PRIVATE','/workspace?view=','/account?view=library','/workspace/?view=library'];
 for(const request of [
  ...paths.map(path=>({url:origin+path,method:'GET',mode:'navigate'})),
  {url:origin+'/workspace?view=library',method:'POST',mode:'navigate'},
  {url:'https://foreign.example.test/workspace?view=library',method:'GET',mode:'navigate'},
  new Request(origin+'/workspace?view=library'),
 ]){
  const response=await f.event('fetch',{request});
  eq(response.status,503);
  eq(response.headers.get('Cache-Control'),'no-store, private');
  ok(!(await response.text()).includes('PRIVATE'));
 }
 eq(f.cacheCalls.length,0);eq(f.privateClones(),0);
});
await test('a tampered cached shell cannot open a parameterized workspace offline',async f=>{
 await f.event('install');
 const key=origin+assetPath('unified-shell.html');
 const entries=f.stores.get(prefix+release);
 entries.set(key,basic(new Response('tampered cached shell',{headers:entries.get(key).headers})));
 f.clearCalls();f.offline=true;
 const response=await f.event('fetch',{request:{url:origin+'/workspace?view=library',method:'GET',mode:'navigate'}});
 eq(response.status,503);
 ok(!(await response.text()).includes('tampered'));
 eq(f.cacheCalls.filter(call=>call.operation==='put').length,0);
});
await test('verified public asset falls back to its exact same-version cache while offline',async f=>{
 await f.event('install');f.clearCalls();f.offline=true;const response=await f.event('fetch',{request:new Request(origin+assetPath('cloud.css'))});eq(response.status,200);eq(await response.text(),bodies[assetPath('cloud.css')].toString());eq(f.networkCalls.length,1);ok(f.cacheCalls.some(call=>call.operation==='match'));
});
await test('versionless, foreign-version, extra-query and private-looking URLs never enter cache',async f=>{
 for(const url of [origin+'/assets/cloud.js',origin+'/assets/file-viewer.js',origin+'/assets/release/'+'a'.repeat(64)+'/cloud.js',
  origin+assetPath('cloud.js')+'?account=PRIVATE',origin+assetPath('cloud.js')+'?',origin+assetPath('unknown.js'),
  origin+'/api/files/content?v='+release,'https://foreign.example.test'+assetPath('cloud.js')]) {
  await f.event('fetch',{request:new Request(url)});
  eq(f.networkCalls.at(-1).request.url,url,'released paths are never rewritten into another cache');
 }
 eq(f.cacheCalls.length,0);
});
await test('corrupt or forged public bytes are neither executed nor stored',async f=>{
 f.corrupt=true;const response=await f.event('fetch',{request:new Request(origin+assetPath('cloud.js'))});eq(response.status,503);eq([...f.stores.values()].reduce((sum,store)=>sum+store.size,0),0);ok(!(await response.text()).includes('tampered'));
});
await test('cache open failure cannot block a verified online response',async f=>{
 f.openFailure=true;const response=await f.event('fetch',{request:new Request(origin+assetPath('cloud.css'))});eq(response.status,200);eq(await response.text(),bodies[assetPath('cloud.css')].toString());
});
await test('cache quota failure cannot turn a successful online resource into failure',async f=>{
 f.putFailure=true;const response=await f.event('fetch',{request:new Request(origin+assetPath('cloud.css'))});eq(response.status,200);eq(await response.text(),bodies[assetPath('cloud.css')].toString());
});
await test('install integrity failure preserves the old worker and deletes only the incomplete cache',async f=>{
 f.stores.set('unrelated-cache',new Map());f.corrupt=true;await assert.rejects(()=>f.event('install'));checks++;eq(f.skips(),0);eq(f.stores.has(prefix+release),false);eq(f.stores.has('unrelated-cache'),true);
});
await test('activation keeps at most two public releases and never forces a client reload',async f=>{
 f.stores.set(prefix+'a'.repeat(64),new Map());f.stores.set(prefix+'b'.repeat(64),new Map());f.stores.set(prefix+release,new Map());f.stores.set('unrelated-cache',new Map());await f.event('activate');eq(f.stores.has(prefix+'a'.repeat(64)),false);eq(f.stores.has(prefix+'b'.repeat(64)),true);eq(f.stores.has(prefix+release),true);eq(f.stores.has('unrelated-cache'),true);eq(f.skips(),0);
});
await test('only an explicit same-origin application client can activate an update',async f=>{
 for(const message of [{data:{type:'ACTIVATE_UPDATE'}},{data:{type:'ACTIVATE_UPDATE'},source:{url:'https://foreign.example/'}},{data:{type:'ACTIVATE_UPDATE'},source:{url:'not-a-url'}},{data:{type:'ACTIVATE_UPDATE'},source:{url:origin+'/api/files/content'}},{data:{type:'UNKNOWN'},source:{url:origin+'/'}}])await f.event('message',message);eq(f.skips(),0);await f.event('message',{data:{type:'ACTIVATE_UPDATE'},source:{url:origin+'/'}});eq(f.skips(),1);
 await f.event('message',{data:{type:'ACTIVATE_UPDATE'},source:{url:origin+'/compatibility'}});eq(f.skips(),2);
 await f.event('message',{data:{type:'ACTIVATE_UPDATE'},source:{url:origin+'/workspace?view=actions'}});eq(f.skips(),3);
 await f.event('message',{data:{type:'ACTIVATE_UPDATE'},source:{url:origin+'/login'}});eq(f.skips(),4);
 await f.event('message',{data:{type:'ACTIVATE_UPDATE'},source:{url:origin+'/register'}});eq(f.skips(),4);
});
const viewerAssets = {
 [assetPath('file-viewer.js')]:{bytes:readFileSync(new URL('../cloud/web/file-viewer.js',import.meta.url))},
 [assetPath('pdf.mjs')]:{bytes:readFileSync(new URL('../cloud/web/vendor/pdf.mjs',import.meta.url)),maximumBytes:512*1024},
 [assetPath('pdf.worker.mjs')]:{bytes:readFileSync(new URL('../cloud/web/vendor/pdf.worker.mjs',import.meta.url)),maximumBytes:1280*1024},
};
await test('offline Viewer uses only fixed digest-verified public modules',async f=>{
 await f.event('install');f.clearCalls();f.offline=true;
 for(const [url,input] of Object.entries(viewerAssets)) {
   const response=await f.event('fetch',{request:new Request(origin+url)});
   eq(response.status,200);
   eq(createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex'),createHash('sha256').update(input.bytes).digest('hex'));
 }
 eq((await f.event('fetch',{request:new Request(origin+assetPath('pdf.mjs')+'?personal=1')})).status,503);
 eq(f.privateClones(),0);
},viewerAssets);
await test('an oversized PDF script fails closed without dropping the default asset limit',async f=>{
 await assert.rejects(()=>f.event('install'),/static_integrity_failed/u);checks++;
 eq(f.stores.size,0);
},{...viewerAssets,[assetPath('pdf.mjs')]:{...viewerAssets[assetPath('pdf.mjs')],maximumBytes:262144}});
console.log(JSON.stringify({event:'cloud_service_worker_behavior_pass',scenarios,checks,execution:'entire worker in node:vm with Fetch/crypto interfaces and bounded event/cache adapters',privateBodiesCached:false,browser:'NOT VERIFIED',iPhone:'NOT VERIFIED'}));
