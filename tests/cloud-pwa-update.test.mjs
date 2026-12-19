import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

// Exercise the client and its registered event handlers in a VM.
// The DOM and transport fixtures control the order of responses
// so connection failures can be reproduced consistently.
const source=readFileSync(new URL('../cloud/web/client.js',import.meta.url),'utf8');
const pwaSource=readFileSync(new URL('../cloud/web/pwa.js',import.meta.url),'utf8');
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
async function fixture({supported=true,waiting=true,workspace=false}={}){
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
  const documentSurface={getElementById:id,createElement:element,querySelectorAll:()=>[],documentElement:{dataset:{eremiteRelease:'a'.repeat(64),eremiteWorkspace:String(workspace)}},visibilityState:'visible',addEventListener:(name,callback)=>documentListeners.set(name,callback)};
  const windowSurface={location:{reload(){reloadCount++;}},addEventListener:(name,callback)=>windowListeners.set(name,callback),dispatchEvent:event=>{windowListeners.get(event.type)?.(event);return !event.defaultPrevented;}};

  class Target {
    constructor(){this.listeners=new Map();}
    addEventListener(name,callback){const set=this.listeners.get(name)??new Set();set.add(callback);this.listeners.set(name,set);}
    removeEventListener(name,callback){this.listeners.get(name)?.delete(callback);}
    emit(name,event={}){for(const callback of [...(this.listeners.get(name)??[])])callback(event);}
  }
  const registrations=[],messages=[];const container=new Target();container.controller={scriptURL:'/service-worker.js'};
  const worker=new Target();worker.state='installed';worker.mode='activate';
  const registration=new Target();registration.waiting=waiting?worker:null;registration.installing=null;registration.updates=0;registration.update=async()=>{registration.updates++;};
  worker.postMessage=message=>{messages.push(message);if(worker.mode==='fail')throw Error('activation failed');if(worker.mode==='activate'){worker.state='activated';registration.waiting=null;worker.emit('statechange');container.emit('controllerchange');}};
  container.register=async(url,options)=>{registrations.push({url,options});return registration;};
  const navigatorSurface={onLine:true,standalone:false,serviceWorker:supported?container:undefined};
  windowSurface.isSecureContext=supported;windowSurface.matchMedia=()=>({matches:false});

  const context=vm.createContext({document:documentSurface,window:windowSurface,navigator:navigatorSurface,Event:BrowserEvent,fetch,crypto:{randomUUID},Blob,XMLHttpRequest:XHR,confirm:text=>{confirms.push(text);return answers.length?answers.shift():true;},AbortController,URLSearchParams,setTimeout:(callback,ms)=>{timers.set(++timerId,{callback,ms});return timerId;},clearTimeout:key=>timers.delete(key),console});
  vm.runInContext(source,context,{filename:'cloud/web/client.js'});await flush();
  id('update-app').hidden=true;id('install-app').hidden=true;vm.runInContext(pwaSource,context,{filename:'cloud/web/pwa.js'});await flush();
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
  return{api,id,calls,server,plans,plan,hold,answers,confirms,timers,draft,reauthenticate,unload,dispose,xhrs,pwa:{registrations,messages,registration,worker,container,navigator:navigatorSurface},reloads:()=>reloadCount,windowEvent:async(name,event={})=>{await windowListeners.get(name)?.(event);await flush();},visibility:async value=>{documentSurface.visibilityState=value;await documentListeners.get('visibilitychange')?.({});await flush();}};
}
async function test(name,run,options){const f=await fixture(options);try{await run(f);scenarios++;console.log(JSON.stringify({case:name,status:'PASS'}));}finally{f.dispose();await flush();}}


await test('registration uses the fixed same-origin script with uncached update checks',async f=>{
 eq(f.pwa.registrations.length,1);eq(f.pwa.registrations[0].url,'/service-worker.js');eq(f.pwa.registrations[0].options.scope,'/');eq(f.pwa.registrations[0].options.updateViaCache,'none');eq(f.pwa.registration.updates,1);eq(f.reloads(),0);eq(f.pwa.messages.length,0);
});
await test('controller replacement never reloads or clears a dirty tab',async f=>{
 const draft=f.draft();f.pwa.container.emit('controllerchange');await flush();eq(f.reloads(),0);eq(draft.input.value,'UNSAVED private draft');eq(f.api.state.dirty,true);eq(f.id('editor').open,true);eq(f.id('update-app').hidden,false);ok(f.unload().prevented);
});
await test('failed activation never asks to discard or reloads the page',async f=>{
 const draft=f.draft();f.pwa.worker.mode='fail';await f.id('update-app').dispatch('click');eq(f.reloads(),0);eq(f.confirms.length,0);eq(f.api.state.dirty,true);eq(draft.input.value,'UNSAVED private draft');ok(f.id('pwa-status').textContent.includes('尚未确认'));eq(f.id('update-app').disabled,false);
});
await test('cancelled dirty-tab refresh keeps exact inputs after public worker activation',async f=>{
 const draft=f.draft();f.answers.push(false);await f.id('update-app').dispatch('click');eq(f.pwa.messages.length,1);eq(f.pwa.messages[0].type,'ACTIVATE_UPDATE');eq(f.reloads(),0);eq(f.api.state.dirty,true);eq(f.id('editor-body').children[0],draft.form);eq(draft.input.value,'UNSAVED private draft');ok(f.unload().prevented);
});
await test('explicit refresh is authorized only by the actual current editor',async f=>{
 const draft=f.draft();await f.id('update-app').dispatch('click');eq(f.reloads(),1);eq(f.confirms.length,1);ok(f.confirms[0].includes('尚未保存'));eq(draft.input.value,'UNSAVED private draft','input not erased before navigation commits');eq(f.api.state.dirty,true);
});
await test('Workspace activation preserves the mounted form and delegates reopening to the user',async f=>{
 const draft=f.draft();await f.id('update-app').dispatch('click');
 eq(f.pwa.messages.length,1);eq(f.pwa.messages[0].type,'ACTIVATE_UPDATE');
 eq(f.reloads(),0);eq(f.confirms.length,0);eq(f.id('editor-body').children[0],draft.form);
 eq(draft.input.value,'UNSAVED private draft');eq(f.id('update-app').hidden,true);
 ok(f.id('pwa-status').textContent.includes('当前页面和输入仍保留'));
},{workspace:true});
await test('offline update neither activates a worker nor replays any business request',async f=>{
 const draft=f.draft(),before=f.calls.length;f.pwa.navigator.onLine=false;await f.windowEvent('offline');await f.id('update-app').dispatch('click');eq(f.calls.length,before);eq(f.pwa.messages.length,0);eq(f.reloads(),0);eq(draft.input.value,'UNSAVED private draft');ok(f.id('pwa-status').textContent.includes('网络离线'));
});
await test('dismissed native install does not disturb unsaved business content',async f=>{
 const draft=f.draft();let prompted=0,prevented=0;await f.windowEvent('beforeinstallprompt',{preventDefault(){prevented++;},async prompt(){prompted++;},userChoice:Promise.resolve({outcome:'dismissed'})});await f.id('install-app').dispatch('click');eq(prevented,1);eq(prompted,1);eq(f.reloads(),0);eq(f.api.state.dirty,true);eq(draft.input.value,'UNSAVED private draft');ok(f.id('pwa-status').textContent.includes('取消'));
});
await test('browser-menu install help opens only on an explicit action',async f=>{
 eq(f.id('install-help').open,false);await f.id('install-app').dispatch('click');eq(f.id('install-help').open,true);await f.id('install-help-close').dispatch('click');eq(f.id('install-help').open,false);eq(f.reloads(),0);
});
await test('unsupported service worker still keeps the online page and manual update guard',async f=>{
 const draft=f.draft();f.answers.push(false);await f.windowEvent('eremite-client-stale');await f.id('update-app').dispatch('click');eq(f.pwa.registrations.length,0);eq(f.reloads(),0);eq(draft.input.value,'UNSAVED private draft');eq(f.api.state.dirty,true);
},{supported:false});
await test('password reveal is temporary and alternate verification clears the inactive secret', async f => {
 const login = f.id('login-form'), challenge = f.id('mfa-form');
 const reveal = f.id('reveal-login-password'), alternate = f.id('use-recovery');
 login.login.value = 'synthetic@example.test'; login.password.value = 'synthetic fixture password';
 reveal.checked = true; await reveal.dispatch('change');
 eq(login.password.type,'text');
 await f.visibility('hidden');
 eq(login.password.type,'password'); eq(reveal.checked,false);
 await login.dispatch('submit');
 eq(login.password.value,''); eq(challenge.hidden,false); eq(challenge.totp.required,true);
 challenge.totp.value = '123456'; alternate.checked = true; await alternate.dispatch('change');
 eq(challenge.totp.value,''); eq(challenge.totp.disabled,true); eq(challenge.recoveryCode.required,true);
 challenge.recoveryCode.value = 'synthetic-recovery'; alternate.checked = false; await alternate.dispatch('change');
 eq(challenge.recoveryCode.value,''); eq(challenge.recoveryCode.disabled,true); eq(challenge.totp.required,true);
 await f.id('restart-login').dispatch('click');
 eq(login.login.value,'synthetic@example.test'); eq(login.password.value,''); eq(f.api.state.challenge,null);
});
console.log(JSON.stringify({event:'cloud_pwa_update_behavior_pass',scenarios,checks,execution:'entire actual business client and PWA bootstrap in node:vm with event adapters',browser:'NOT VERIFIED',iPhone:'NOT VERIFIED'}));
