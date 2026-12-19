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
  const context=vm.createContext({document:{getElementById:id,createElement:element,querySelectorAll:()=>[]},window:{addEventListener:(name,callback)=>windowListeners.set(name,callback)},fetch,crypto:{randomUUID},Blob,XMLHttpRequest:XHR,confirm:text=>{confirms.push(text);return answers.length?answers.shift():true;},AbortController,URLSearchParams,setTimeout:(callback,ms)=>{timers.set(++timerId,{callback,ms});return timerId;},clearTimeout:key=>timers.delete(key),console});
  vm.runInContext(source,context,{filename:'cloud/web/client.js'});await flush();
  const api=vm.runInContext('({state,logout,activate,request,render,openEditor,field,saveForm,showAuth,pendingRequests,uploadFile,editFileText,transferFile,cleanEditor,filePreviews,activeFileTransfers})',context);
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
  return{api,id,calls,server,plans,plan,hold,answers,confirms,timers,draft,reauthenticate,unload,dispose,xhrs};
}
async function test(name,run){const f=await fixture();try{await run(f);scenarios++;console.log(JSON.stringify({case:name,status:'PASS'}));}finally{f.dispose();await flush();}}
await test('upload rejection preserves actual selected file, dirty editor and progress until acknowledgement',async f=>{
 await f.api.uploadFile();const form=f.id('editor-body').children[0],chosen=form.file;const synthetic={name:'private.txt',size:123};chosen.files=[synthetic];await form.dispatch('input');
 const submitted=form.dispatch('submit');await flush();const xhr=f.xhrs[0];ok(xhr,'real client sent XHR');eq(xhr.body,synthetic,'same chosen file sent');eq(xhr.headers['Content-Type'],'application/octet-stream','binary transport');
 await xhr.upload.emit('progress',{loaded:123,total:123,lengthComputable:true});await xhr.upload.emit('load');eq(f.api.state.dirty,true,'transfer completion does not clear dirty');eq(f.id('editor').open,true,'server confirmation required');ok(form.textContent.includes('等待服务端校验'),'visible awaiting-server status');
 await xhr.respond(503,{code:'file_unavailable'});await submitted;eq(chosen.files[0],synthetic,'selected file retained');eq(f.api.state.dirty,true,'dirty preserved on rejection');eq(form.parentElement,f.id('editor-body'),'same editor retained');
});
await test('text conflict retains input and uses expected immutable version header',async f=>{
 f.plan('/api/files/text',()=>response({contentId:'file-a',versionId:'version-one',versionNumber:1,text:'original private',encoding:'utf8'}));await f.api.editFileText({id:'file-a'});const form=f.id('editor-body').children[0];form.text.value='UNSAVED new text';await form.dispatch('input');
 const submitted=form.dispatch('submit');await flush();const xhr=f.xhrs[0];eq(xhr.body,'UNSAVED new text','actual current text sent');eq(xhr.headers['X-Eremite-Expected-Version-Id'],'version-one','CAS bound version');eq(xhr.headers['Content-Type'],'text/plain; charset=utf-8','independent text stream');
 await xhr.respond(409,{code:'revision_conflict'});await submitted;eq(form.text.value,'UNSAVED new text','conflict retains input');eq(f.api.state.dirty,true,'conflict dirty preserved');eq(f.id('editor').open,true,'conflict stays editable');
});
await test('logout unknown result aborts file transfer and retains same account draft',async f=>{
 const draft=f.draft();const transfer=f.api.transferFile('upload',{size:10},{},()=>{}).catch(error=>error);await flush();f.plan('/api/auth/logout',()=>response({code:'cloud_request_failed'},503));await f.api.logout();const error=await transfer;eq(error.code,'stale_response','aborted transfer belongs to old epoch');eq(f.xhrs[0].aborted,true,'actual XHR aborted');eq(draft.input.value,'UNSAVED private draft','draft retained');eq(f.api.state.dirty,true,'dirty retained');eq(f.api.state.csrf,null,'outcome unknown is authentication locked');await f.reauthenticate();eq(draft.input.value,'UNSAVED private draft','same principal restores draft');
});
await test('cancelled discard neither aborts current upload nor erases text',async f=>{
 const draft=f.draft();const sent=f.api.transferFile('upload',{size:1},{},()=>{});await flush();f.answers.push(false);eq(f.api.cleanEditor(),false,'discard cancelled');eq(f.xhrs[0].aborted,false,'still sending');eq(draft.input.value,'UNSAVED private draft','input unchanged');await f.xhrs[0].respond(200,{ok:true});await sent;
});
await test('confirmed editor close aborts upload and late network completion cannot erase a newer editor',async f=>{
 f.draft();const sent=f.api.transferFile('upload',{size:1},{},()=>{}).catch(error=>error);await flush();f.api.cleanEditor();const draft=f.draft('NEW PRIVATE INPUT');const previous=f.xhrs[0];await previous.respond(200,{contentId:'obsolete'});eq((await sent).code,'file_result_unknown','close reports unknown commit outcome');eq(draft.input.value,'NEW PRIVATE INPUT','new input retained');eq(f.api.state.dirty,true,'new dirty retained');eq(f.api.activeFileTransfers.size,0,'transfer admission cleared');
});
await test('expired file session locks UI while preserving text input',async f=>{
 const draft=f.draft();const sent=f.api.transferFile('text','private input',{},()=>{}).catch(error=>error);await flush();await f.xhrs[0].respond(401,{code:'identity_required'});eq((await sent).status,401,'expired session response');eq(f.id('app').hidden,true,'private app hidden');eq(draft.input.value,'UNSAVED private draft','draft retained');eq(f.api.state.dirty,true,'dirty retained');eq(f.id('editor').open,false,'private editor hidden until same-account verification');
});
await test('session invalidation disposes mounted previews even when logout response is lost',async f=>{
 const draft=f.draft();let disposed=0;f.api.filePreviews.add(()=>{disposed++;});f.plan('/api/auth/logout',()=>{throw Error('lost network response');});await f.api.logout();eq(disposed,1,'preview resources disposed');eq(f.api.filePreviews.size,0,'preview registry empty');eq(draft.input.value,'UNSAVED private draft','text input retained separately');eq(f.api.state.dirty,true,'dirty unchanged');
});
await test('lost upload response retains chosen file and queries the same idempotency key without replaying a write',async f=>{
 await f.api.uploadFile();const form=f.id('editor-body').children[0],chosen=form.file,synthetic={name:'private-unknown.txt',size:42};chosen.files=[synthetic];await form.dispatch('input');const submitted=form.dispatch('submit');await flush();const xhr=f.xhrs[0],key=xhr.headers['Idempotency-Key'];for(const callback of xhr.listeners.get('error')??[])callback();await submitted;eq(chosen.files[0],synthetic,'lost response retains actual file');eq(f.api.state.dirty,true,'unknown outcome remains dirty');eq(f.xhrs.length,1,'no automatic mutation replay');
 f.plan('/api/files/operation',call=>{eq(new URLSearchParams(call.path.split('?')[1]).get('idempotencyKey'),key,'status uses same key');return response({state:'committed',result:{contentId:'committed-file'}});});const query=form.find(child=>child.tagName==='BUTTON'&&child.textContent==='查询本次操作结果');await query.dispatch('click');ok(form.textContent.includes('服务端已确认完成'),'actual committed status shown');eq(f.xhrs.length,1,'status query sends no second write');eq(chosen.files[0],synthetic,'explicit status does not silently erase input');
});
console.log(JSON.stringify({event:'cloud_web_file_behavior_pass',scenarios,checks,execution:'entire actual client in node:vm; DOM/event and XHR failure-order adapter',browser:'NOT VERIFIED',databaseHost:'separate actual Cloud HTTP suite'}));
