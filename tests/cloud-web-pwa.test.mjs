import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

// Exercise the client and its registered event handlers in a VM.
// The DOM and transport fixtures control the order of responses
// so connection failures can be reproduced consistently.
const source=readFileSync(new URL('../cloud/web/client.js',import.meta.url),'utf8');
let checks=0,scenarios=0;
const eq=(actual,expected,message)=>{assert.equal(actual,expected,message);checks++;};
const ok=(value,message)=>{assert.ok(value,message);checks++;};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
async function flush(){for(let i=0;i<6;i++)await tick();}
function deferred(){let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return{promise,resolve,reject};}
class Element {
  constructor(tag='div'){this.tagName=tag.toUpperCase();this.children=[];this.parentElement=null;this.listeners=new Map();this.dataset={};this.attributes={};this.hidden=false;this.disabled=false;this.open=false;this.value='';this.checked=false;this._text='';}
  get childNodes(){return this.children;}
  get childElementCount(){return this.children.length;}
  get textContent(){return this._text+this.children.map(child=>child.textContent).join('');}
  set textContent(value){this.replaceChildren();this._text=String(value);}
  append(...children){for(const child of children){if(child.parentElement)child.parentElement.children=child.parentElement.children.filter(item=>item!==child);child.parentElement=this;this.children.push(child);}}
  replaceChildren(...children){for(const child of this.children)child.parentElement=null;this.children=[];this._text='';this.append(...children);}
  addEventListener(name,callback){const callbacks=this.listeners.get(name)??[];callbacks.push(callback);this.listeners.set(name,callbacks);}
  async dispatch(name,extra={}){const event={target:this,currentTarget:this,defaultPrevented:false,preventDefault(){this.defaultPrevented=true;},...extra};await Promise.all((this.listeners.get(name)??[]).map(callback=>callback(event)));await flush();return event;}
  find(predicate){for(const child of this.children){if(predicate(child))return child;const found=child.find(predicate);if(found)return found;}return null;}
  querySelector(selector){return this.find(element=>element.tagName===selector.toUpperCase());}
  setAttribute(name,value){this.attributes[name]=String(value);}
  showModal(){this.open=true;}
  close(){this.open=false;}
  reportValidity(){return true;}
  focus(){}
}
function element(tag){const result=new Element(tag);return tag==='form'?new Proxy(result,{get(target,name,receiver){return name in target?Reflect.get(target,name,receiver):target.find(child=>child.name===name);}}):result;}
const response=(value,status=200)=>({ok:status>=200&&status<300,status,json:async()=>value});
async function fixture(){
  const ids=new Map(),windowListeners=new Map(),calls=[],plans=[],confirms=[],answers=[],timers=new Map();let timerId=0;
  const xhrs=[];
  class XHR {
    constructor(){this.listeners=new Map();this.headers={};this.aborted=false;this.upload={listeners:new Map(),addEventListener(name,callback){const values=this.listeners.get(name)??[];values.push(callback);this.listeners.set(name,values);},async emit(name,event={}){for(const callback of this.listeners.get(name)??[])callback(event);await flush();}};xhrs.push(this);}
    open(method,path){this.method=method;this.path=path;}
    setRequestHeader(name,value){this.headers[name]=value;}
    addEventListener(name,callback){const values=this.listeners.get(name)??[];values.push(callback);this.listeners.set(name,values);}
    send(body){this.body=body;}
    abort(){this.aborted=true;for(const callback of this.listeners.get('abort')??[])callback();}
    async respond(status,value){this.status=status;this.responseText=JSON.stringify(value);for(const callback of this.listeners.get('load')??[])callback();await flush();}
  }
  const server={valid:true,principal:{userId:'owner-a',workspaceId:'workspace-a'}};
  const id=name=>{if(!ids.has(name))ids.set(name,element('div'));return ids.get(name);};
  for(const [name,fields]of Object.entries({'login-form':['login','password'],'mfa-form':['totp','recoveryCode'],'enrollment-form':['totp','ack']})){
    const form=element('form');ids.set(name,form);for(const name of fields){const input=element('input');input.name=name;form.append(input);}form.append(element('button'));
  }
  ids.set('editor',element('dialog'));id('editor').append(id('editor-title'),id('editor-body'));
  id('app').append(id('scope'),id('content'));id('auth').hidden=true;
  const fetch=async(path,options={})=>{
    const call={path,options};calls.push(call);
    const index=plans.findIndex(plan=>plan.path===path||plan.path===path.split('?')[0]);if(index>=0){const plan=plans.splice(index,1)[0];if(plan.wait){
      call.wait=plan.wait;plan.wait.started.resolve();if(!plan.ignoreAbort)options.signal.addEventListener('abort',()=>plan.wait.reject(options.signal.reason),{once:true});return plan.wait.promise;
    }return plan.run(call);}
    if(path==='/api/files/quota')return response({usedBytes:0,limitBytes:10737418240,reservedBytes:0,pendingGcBytes:0});
    if(path==='/api/session')return server.valid?response({authenticated:true,principal:{...server.principal},csrfToken:'csrf-current'}):response({code:'identity_required'},401);
    if(path==='/api/auth/login')return response({challengeToken:'synthetic-challenge'});
    if(path==='/api/auth/challenge'){server.valid=true;return response({authenticated:true,csrfToken:'csrf-current'});}
    if(path.startsWith('/api/core/')&&options.method==='GET')return path.includes('/get?')?response({id:'private-project',name:'fresh project',revision:1,parent_id:null}):response({items:[],total:0,nextCursor:null});
    throw Error('unexpected controlled request '+path);
  };
const documentListeners=new Map();let reloadCount=0;
  class BrowserEvent{constructor(type){this.type=type;this.defaultPrevented=false;}preventDefault(){this.defaultPrevented=true;}}
  const documentSurface={getElementById:id,createElement:element,querySelectorAll:()=>[],documentElement:{dataset:{eremiteRelease:'a'.repeat(64)}},visibilityState:'visible',addEventListener:(name,callback)=>documentListeners.set(name,callback)};
  const windowSurface={location:{reload(){reloadCount++;}},addEventListener:(name,callback)=>windowListeners.set(name,callback),dispatchEvent:event=>{windowListeners.get(event.type)?.(event);return !event.defaultPrevented;}};
  const context=vm.createContext({document:documentSurface,window:windowSurface,Event:BrowserEvent,fetch,crypto:{randomUUID},Blob,XMLHttpRequest:XHR,confirm:text=>{confirms.push(text);return answers.length?answers.shift():true;},AbortController,URLSearchParams,setTimeout:(callback,ms)=>{timers.set(++timerId,{callback,ms});return timerId;},clearTimeout:key=>timers.delete(key),console});
  vm.runInContext(source,context,{filename:'cloud/web/client.js'});await flush();
  const api=vm.runInContext('({state,logout,activate,request,render,openEditor,field,saveForm,showAuth,pendingRequests,uploadFile,editFileText,transferFile,cleanEditor,filePreviews,activeFileTransfers,reloadPageForUpdate,revalidatePageSession,lockProtectedViewForResume})',context);
  function draft(value='UNSAVED private draft'){
    const form=api.openEditor('PRIVATE editor title');const input=api.field(form,'title','Title',{value});form.listeners.get('input')[0]();
    api.state.project='private-project';api.state.folder='private-folder';api.state.folderName='PRIVATE folder';api.state.search={query:'PRIVATE query',types:'content',tagId:'private-tag'};
    id('scope').textContent='PRIVATE scope';id('content').textContent='PRIVATE rendered rows';
    return{form,input};
  }
  const plan=(path,run)=>plans.push({path,run});
  const hold=(path,ignoreAbort=false)=>{const wait=deferred();wait.started=deferred();plans.push({path,wait,ignoreAbort});return wait;};
  async function reauthenticate(principal=server.principal){server.principal={...principal};id('login-form').login.value='synthetic-owner';id('login-form').password.value='synthetic valid password';await id('login-form').dispatch('submit');id('mfa-form').totp.value='123456';await id('mfa-form').dispatch('submit');}
  function unload(){const event={prevented:false,preventDefault(){this.prevented=true;}};windowListeners.get('beforeunload')(event);return event;}
  function dispose(){for(const controller of api.pendingRequests)controller.abort();timers.clear();}
  return{api,id,calls,server,plans,plan,hold,answers,confirms,timers,draft,reauthenticate,unload,dispose,xhrs,reloads:()=>reloadCount,windowEvent:async(name,event={})=>{await windowListeners.get(name)?.(event);await flush();},visibility:async value=>{documentSurface.visibilityState=value;await documentListeners.get('visibilitychange')?.({});await flush();}};
}
async function test(name,run){const f=await fixture();try{await run(f);scenarios++;console.log(JSON.stringify({case:name,status:'PASS'}));}finally{f.dispose();await flush();}}

await test('JSON and file writes carry the current document release', async f => {
  f.plan('/api/core/projects/create',call=>{eq(call.options.headers['X-Eremite-Client-Release'],'a'.repeat(64));return response({id:'created'});});
  await f.api.request('/api/core/projects/create',{method:'POST',body:{name:'Synthetic'}});
  const transfer=f.api.transferFile('upload',{size:1},{},()=>{});await flush();eq(f.xhrs[0].headers['X-Eremite-Client-Release'],'a'.repeat(64));await f.xhrs[0].respond(200,{});await transfer;
});
await test('stale JSON write preserves the exact dirty form and never replays', async f => {
  const draft=f.draft();f.api.saveForm(draft.form,()=>f.api.request('/api/core/projects/create',{method:'POST',body:{name:draft.input.value}}));
  f.plan('/api/core/projects/create',()=>response({code:'cloud_client_stale'},409));await draft.form.dispatch('submit');
  eq(f.api.state.stale,true);eq(f.api.state.dirty,true);eq(f.id('editor-body').children[0],draft.form);eq(draft.input.value,'UNSAVED private draft');eq(f.reloads(),0);ok(f.unload().prevented);
  const before=f.calls.length;await draft.form.dispatch('submit');eq(f.calls.length,before,'old page cannot repeat a rejected write');ok(f.id('editor-body').textContent.includes('复制后更新页面'));
});
await test('stale upload preserves actual file choice and immutable-version input', async f => {
  await f.api.uploadFile();const form=f.id('editor-body').children[0],file={name:'private.txt',size:17};form.file.files=[file];await form.dispatch('input');
  const sent=form.dispatch('submit');await flush();await f.xhrs[0].respond(409,{code:'cloud_client_stale'});await sent;
  eq(form.file.files[0],file);eq(f.api.state.dirty,true);eq(f.api.state.stale,true);eq(f.xhrs.length,1);eq(f.reloads(),0);eq(f.id('editor').open,true);
});
await test('cancelled update leaves private input and unload protection intact', async f => {
  const draft=f.draft();f.answers.push(false);eq(f.api.reloadPageForUpdate(),false);eq(f.reloads(),0);eq(draft.input.value,'UNSAVED private draft');eq(f.api.state.dirty,true);ok(f.unload().prevented);
});
await test('approved update does not clear input before navigation commits', async f => {
  const draft=f.draft();eq(f.api.reloadPageForUpdate(),true);eq(f.reloads(),1);eq(draft.input.value,'UNSAVED private draft');eq(f.api.state.dirty,true);eq(f.unload().prevented,false,'explicit navigation consent suppresses only its prompt');
  for(const timer of [...f.timers.values()])if(timer.ms===2000)timer.callback();ok(f.unload().prevented,'failed navigation regains its unload protection');eq(f.id('editor-body').children[0],draft.form);
});
await test('update cannot abort a request with an unknown commit outcome', async f => {
  const draft=f.draft(),sent=f.api.transferFile('upload',{size:1},{},()=>{});await flush();
  eq(f.api.reloadPageForUpdate(),false);eq(f.reloads(),0);eq(f.xhrs[0].aborted,false);eq(f.confirms.length,0);eq(draft.input.value,'UNSAVED private draft');await f.xhrs[0].respond(200,{});await sent;
});
await test('BFCache hides private UI and revalidates before recovering same-account edits', async f => {
  const draft=f.draft();await f.windowEvent('pagehide',{persisted:true});eq(f.id('app').hidden,true);eq(f.id('auth').hidden,true);eq(f.id('editor').open,false);eq(f.api.state.csrf,null);eq(draft.input.value,'UNSAVED private draft');
  const wait=f.hold('/api/session');const resumed=f.windowEvent('pageshow',{persisted:true});await wait.started.promise;eq(f.id('app').hidden,true);eq(f.id('editor').open,false);
  wait.resolve(response({authenticated:true,principal:{...f.server.principal},csrfToken:'fresh-csrf'}));await resumed;await flush();eq(f.id('app').hidden,false);eq(f.id('editor').open,true);eq(f.api.state.csrf,'fresh-csrf');eq(f.api.state.dirty,true);eq(f.id('editor-body').children[0],draft.form);
});
await test('expired BFCache session retains the draft behind reauthentication', async f => {
  const draft=f.draft();f.server.valid=false;await f.windowEvent('pagehide',{persisted:true});await f.windowEvent('pageshow',{persisted:true});await flush();
  eq(f.id('app').hidden,true);eq(f.id('auth').hidden,false);eq(f.id('editor').open,false);eq(f.api.state.dirty,true);eq(draft.input.value,'UNSAVED private draft');eq(f.calls.filter(call=>call.options.method==='POST').length,0);
  await f.reauthenticate();eq(f.id('editor').open,true);eq(draft.input.value,'UNSAVED private draft');
});
await test('different account on resume erases previous private state before its render', async f => {
  f.draft();await f.windowEvent('pagehide',{persisted:true});f.server.principal={userId:'owner-b',workspaceId:'workspace-b'};
  const wait=f.hold('/api/core/projects/list');const resumed=f.windowEvent('pageshow',{persisted:true});await wait.started.promise;eq(f.api.state.dirty,false);eq(f.id('editor-body').childElementCount,0);eq(f.id('editor-title').textContent,'');eq(f.id('content').textContent,'');
  wait.resolve(response({items:[],total:0,nextCursor:null}));await resumed;await flush();eq(JSON.parse(f.api.state.principal).userId,'owner-b');
});
await test('resume network failure never assumes that the session remains valid', async f => {
  const draft=f.draft();f.plan('/api/session',()=>{throw new TypeError('offline');});await f.windowEvent('pagehide',{persisted:true});await f.windowEvent('pageshow',{persisted:true});await flush();
  eq(f.id('app').hidden,true);eq(f.api.state.csrf,null);eq(f.id('editor').open,false);eq(draft.input.value,'UNSAVED private draft');eq(f.api.state.dirty,true);ok(f.id('notice').textContent.includes('无法确认'));
});
await test('visibility and pageshow share one in-flight session validation', async f => {
  f.draft();await f.visibility('hidden');const before=f.calls.filter(call=>call.path==='/api/session').length,wait=f.hold('/api/session');
  const visible=f.visibility('visible');await wait.started.promise;const shown=f.windowEvent('pageshow',{persisted:true});await flush();eq(f.calls.filter(call=>call.path==='/api/session').length,before+1);
  wait.resolve(response({authenticated:true,principal:{...f.server.principal},csrfToken:'resumed'}));await visible;await shown;await flush();eq(f.id('editor').open,true);
});
await test('an obsolete resume cannot hide a newer account or editor', async f => {
  f.draft();const wait=f.hold('/api/session',true),resuming=f.api.revalidatePageSession();await wait.started.promise;
  f.api.showAuth();f.server.principal={userId:'owner-b',workspaceId:'workspace-b'};await f.api.activate();const draft=f.draft('NEW PRIVATE DRAFT');
  wait.resolve(response({code:'identity_required'},401));await resuming;await flush();eq(f.id('app').hidden,false);eq(draft.input.value,'NEW PRIVATE DRAFT');eq(f.api.state.dirty,true);eq(JSON.parse(f.api.state.principal).userId,'owner-b');
});
await test('a pending logout remains authoritative across background transitions', async f => {
  f.draft();const wait=f.hold('/api/auth/logout'),operation=f.api.logout();await wait.started.promise;await f.visibility('hidden');eq(f.calls.find(call=>call.path==='/api/auth/logout').options.signal.aborted,false);
  wait.resolve(response({loggedOut:true}));await operation;eq(f.api.state.principal,null);eq(f.api.state.dirty,false);eq(f.id('editor-body').childElementCount,0);
});
await test('late stale errors cannot mark a newer account response as current', async f => {
  f.draft();const wait=f.hold('/api/core/projects/create',true),writing=f.api.request('/api/core/projects/create',{method:'POST',body:{name:'old'}}).catch(error=>error);
  await wait.started.promise;f.api.showAuth();f.server.principal={userId:'owner-b',workspaceId:'workspace-b'};await f.api.activate();const draft=f.draft('NEW OWNER INPUT');
  wait.resolve(response({code:'cloud_client_stale'},409));eq((await writing).code,'stale_response');eq(f.api.state.stale,false);eq(draft.input.value,'NEW OWNER INPUT');eq(f.id('app').hidden,false);
});

await test('one-time MFA enrollment material cannot be discarded by an application update',async f=>{
 f.api.state.enrollment='synthetic-enrollment-capability';f.id('enrollment-secret').value='ONE-TIME SYNTHETIC SECRET';f.id('enrollment-codes').value='ONE-TIME SYNTHETIC CODES';f.id('enrollment-form').totp.value='123456';f.id('enrollment-form').ack.checked=true;
 eq(f.api.reloadPageForUpdate(),false);eq(f.reloads(),0);eq(f.confirms.length,0);eq(f.id('enrollment-secret').value,'ONE-TIME SYNTHETIC SECRET');ok(f.unload().prevented,'unfinished enrollment is protected before unload');
 f.plan('/api/auth/enrollment/complete',()=>response({reenrolled:true}));await f.id('enrollment-form').dispatch('submit');eq(f.api.state.enrollment,null);eq(f.id('enrollment-secret').value,'');eq(f.id('enrollment-codes').value,'');eq(f.unload().prevented,false);
});

console.log(JSON.stringify({event:'cloud_web_pwa_behavior_pass',scenarios,checks,execution:'entire actual client in node:vm; real registered handlers and controlled transport order',browser:'NOT VERIFIED',iPhone:'NOT VERIFIED'}));
