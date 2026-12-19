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
    if(path==='/api/session')return server.valid?response({authenticated:true,principal:{...server.principal},csrfToken:'csrf-current'}):response({code:'identity_required'},401);
    if(path==='/api/auth/login')return response({challengeToken:'synthetic-challenge'});
    if(path==='/api/auth/challenge'){server.valid=true;return response({authenticated:true,csrfToken:'csrf-current'});}
    if(path.startsWith('/api/core/')&&options.method==='GET')return path.includes('/get?')?response({id:'private-project',name:'fresh project',revision:1,parent_id:null}):response({items:[],total:0,nextCursor:null});
    throw Error('unexpected controlled request '+path);
  };
  const context=vm.createContext({document:{getElementById:id,createElement:element,querySelectorAll:()=>[]},window:{addEventListener:(name,callback)=>windowListeners.set(name,callback)},fetch,confirm:text=>{confirms.push(text);return answers.length?answers.shift():true;},AbortController,URLSearchParams,setTimeout:(callback,ms)=>{timers.set(++timerId,{callback,ms});return timerId;},clearTimeout:key=>timers.delete(key),console});
  vm.runInContext(source,context,{filename:'cloud/web/client.js'});await flush();
  const api=vm.runInContext('({state,logout,activate,request,render,openEditor,field,saveForm,showAuth,pendingRequests})',context);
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
  return{api,id,calls,server,plans,plan,hold,answers,confirms,timers,draft,reauthenticate,unload,dispose};
}
async function test(name,run){const f=await fixture();try{await run(f);scenarios++;console.log(JSON.stringify({case:name,status:'PASS'}));}finally{f.dispose();await flush();}}
const logoutPath=all=>'/api/auth/'+(all?'logout-all':'logout');
for(const all of [false,true]){
  const kind=all?'all':'ordinary';
  // Check pending edits before signing out so a navigation event
  // cannot silently discard the current draft.
  await test(kind+' transport failure retains draft and distrusts session',async f=>{
    const {form,input}=f.draft();f.plan(logoutPath(all),()=>{throw new TypeError('connection lost');});await f.api.logout(all).catch(()=>{});await flush();
    eq(f.api.state.dirty,true,'failed logout must preserve dirty state');eq(f.id('editor-body').children[0],form,'failed logout must retain the actual form');eq(input.value,'UNSAVED private draft');
    eq(f.api.state.csrf,null,'failure must not assume the old session remains usable');eq(f.id('app').hidden,true);eq(f.id('auth').hidden,false);eq(f.id('editor').open,false);
    ok(f.id('notice').textContent.includes('未确认'));ok(f.id('notice').textContent.includes('保留'));ok(f.unload().prevented,'unload protection remains active');
    eq(f.calls.filter(call=>call.path===logoutPath(all)).length,1,'no write replay');
  });
  await test(kind+' cancellation uses dirty-aware confirmation and changes nothing',async f=>{
    const {form,input}=f.draft();const before=f.calls.length;f.answers.push(false);await f.id(all?'logout-all':'logout').dispatch('click');
    eq(f.calls.length,before);eq(f.api.state.dirty,true);eq(f.id('editor').open,true);eq(f.id('editor-body').children[0],form);eq(input.value,'UNSAVED private draft');
    eq(f.api.state.csrf,'csrf-current');ok(f.confirms.at(-1).includes('尚未保存'),'actual button confirmation names the draft being discarded');
  });
  await test(kind+' pending request retains input; confirmed success clears private data',async f=>{
    const {form,input}=f.draft();for(const [id,name]of [['login-form','login'],['login-form','password'],['mfa-form','totp'],['mfa-form','recoveryCode'],['enrollment-form','totp']])f.id(id)[name].value='PRIVATE auth input';
    f.id('enrollment-secret').value='PRIVATE secret';f.id('enrollment-codes').value='PRIVATE codes';f.id('enrollment-form').ack.checked=true;
    const wait=f.hold(logoutPath(all));const operation=f.api.logout(all);await flush();
    eq(f.api.state.dirty,true);eq(f.id('editor-body').children[0],form);eq(input.value,'UNSAVED private draft');eq(f.id('app').hidden,true);eq(f.id('editor').open,false);eq(f.id('logout').disabled,true);eq(f.id('logout-all').disabled,true);
    wait.resolve(response({loggedOut:true}));await operation;await flush();
    eq(f.api.state.dirty,false);eq(f.api.state.csrf,null);eq(f.api.state.principal,null);eq(f.api.state.project,undefined);eq(f.api.state.folder,null);eq(f.api.state.folderName,'根目录');eq(f.api.state.search.query,'');
    for(const id of ['editor-body','editor-title','content','scope'])eq(f.id(id).textContent,'','success erases '+id);
    for(const [id,name]of [['login-form','login'],['login-form','password'],['mfa-form','totp'],['mfa-form','recoveryCode'],['enrollment-form','totp']])eq(f.id(id)[name].value,'','success erases '+name);
    eq(f.id('enrollment-secret').value,'');eq(f.id('enrollment-codes').value,'');eq(f.id('enrollment-form').ack.checked,false);eq(f.unload().prevented,false);
    eq(f.id('auth').hidden,false);eq(f.id('app').hidden,true);eq(f.id('logout').hidden,true);eq(f.id('logout-all').hidden,true);
  });
  for(const mode of ['http-403','http-500','invalid-response','timeout'])await test(kind+' '+mode+' retains editor',async f=>{
    const {form,input}=f.draft();let operation;
    if(mode==='timeout'){const wait=f.hold(logoutPath(all));operation=f.api.logout(all);await flush();for(const timer of [...f.timers.values()])if(timer.ms===20000)timer.callback();await operation;}
    else{f.plan(logoutPath(all),()=>mode==='invalid-response'?{ok:true,status:200,json:async()=>{throw Error('truncated response');}}:response({code:mode==='http-403'?'identity_reauthentication_required':'cloud_request_failed'},Number(mode.slice(5))));await f.api.logout(all);}
    await flush();eq(f.api.state.dirty,true);eq(f.id('editor-body').children[0],form);eq(input.value,'UNSAVED private draft');eq(f.api.state.csrf,null);eq(f.id('app').hidden,true);eq(f.api.pendingRequests.size,0);ok(f.id('notice').textContent.includes('未确认'));
  });
  await test(kind+' revoked server session plus lost response recovers same-account draft',async f=>{
    const {form,input}=f.draft();f.plan(logoutPath(all),()=>{f.server.valid=false;throw new TypeError('response lost after revoke');});await f.api.logout(all);await flush();
    eq(f.server.valid,false);eq(f.api.state.csrf,null);eq(f.id('app').hidden,true);ok(f.id('notice').textContent.includes('可能'),'unknown outcome is not reported as an active session');
    await f.reauthenticate();eq(f.api.state.dirty,true);eq(f.id('editor-body').children[0],form);eq(input.value,'UNSAVED private draft');eq(f.id('editor').open,true);eq(f.id('app').hidden,false);
    eq(f.calls.filter(call=>call.path===logoutPath(all)).length,1,'same-account reauthentication never replays logout');
  });
  await test(kind+' different-account login clears retained private state before new render',async f=>{
    f.draft();f.plan(logoutPath(all),()=>{f.server.valid=false;throw new TypeError('response lost');});await f.api.logout(all);const wait=f.hold('/api/core/projects/list');
    const auth=f.reauthenticate({userId:'owner-b',workspaceId:'workspace-b'});await wait.started.promise;await flush();
    eq(f.api.state.dirty,false);eq(f.id('editor-body').childElementCount,0);eq(f.id('editor-title').textContent,'');eq(f.id('scope').textContent,'');eq(f.id('content').textContent,'');
    wait.resolve(response({items:[],total:0,nextCursor:null}));await auth;eq(JSON.parse(f.api.state.principal).userId,'owner-b');eq(f.id('editor').open,false);
  });
}
await test('duplicate logout attempts cannot issue another mutation',async f=>{
  f.draft();const wait=f.hold(logoutPath(false));const first=f.api.logout();await flush();await f.api.logout(true);eq(f.calls.filter(call=>call.options.method==='POST').length,1);wait.resolve(response({}));await first;
});
await test('logout cancellation does not abort an existing request',async f=>{
  f.draft();const wait=f.hold('/api/core/projects/list?diagnostic=cancel');const read=f.api.request('/api/core/projects/list?diagnostic=cancel');f.answers.push(false);await f.api.logout();eq(f.calls.at(-1).options.signal.aborted,false);wait.resolve(response({items:[]}));await read;
});
await test('logout aborts old requests and classifies native abort as stale',async f=>{
  f.draft();f.hold('/api/core/projects/list?diagnostic=abort');const read=f.api.request('/api/core/projects/list?diagnostic=abort').catch(error=>error.code);const pending=f.calls.at(-1);f.plan(logoutPath(false),()=>response({}));await f.api.logout();eq(pending.options.signal.aborted,true);eq(await read,'stale_response');eq(f.api.pendingRequests.size,0);
});
await test('old render ignoring cancellation cannot expose private rows after logout',async f=>{
  f.api.state.project=undefined;const wait=f.hold('/api/core/projects/list',true);const render=f.api.render().catch(error=>error.code);f.plan(logoutPath(false),()=>response({}));await f.api.logout();wait.resolve(response({items:[{id:'old',name:'PRIVATE late project',revision:1}],total:1,nextCursor:null}));eq(await render,'stale_response');eq(f.id('content').textContent,'');eq(f.id('scope').textContent,'');
});
for(const result of ['success','failure'])await test('obsolete logout '+result+' cannot clear a newer account editor',async f=>{
  f.draft();const wait=f.hold(logoutPath(false),true);const operation=f.api.logout();f.api.showAuth();f.server.principal={userId:'owner-b',workspaceId:'workspace-b'};await f.api.activate();const fresh=f.draft('NEW account draft');
  result==='success'?wait.resolve(response({})):wait.reject(new TypeError('late old failure'));await operation;await flush();eq(JSON.parse(f.api.state.principal).userId,'owner-b');eq(f.api.state.csrf,'csrf-current');eq(f.id('editor-body').children[0],fresh.form);eq(fresh.input.value,'NEW account draft');eq(f.api.state.dirty,true);eq(f.id('app').hidden,false);
});
await test('old save completion cannot erase retained editor after logout failure',async f=>{
  const {form,input}=f.draft();const work=deferred();f.api.saveForm(form,()=>work.promise);const saving=form.dispatch('submit');await flush();f.plan(logoutPath(false),()=>{throw new TypeError('lost');});await f.api.logout();work.resolve();await saving;eq(f.api.state.dirty,true);eq(f.id('editor-body').children[0],form);eq(input.value,'UNSAVED private draft');ok(f.id('notice').textContent.includes('未确认'));
});
await test('old save still cannot close another dirty editor in the same session',async f=>{
  const old=f.draft();const work=deferred();f.api.saveForm(old.form,()=>work.promise);const saving=old.form.dispatch('submit');await flush();const fresh=f.draft('newer edit');work.resolve();await saving;eq(f.id('editor-body').children[0],fresh.form);eq(fresh.input.value,'newer edit');eq(f.api.state.dirty,true);
});
await test('same-session render generation still rejects obsolete commits',async f=>{
  f.api.state.project=undefined;const old=f.hold('/api/core/projects/list');const older=f.api.render();const fresh=f.hold('/api/core/projects/list');const newer=f.api.render();
  fresh.resolve(response({items:[{id:'new',name:'NEW render',revision:1}],total:1,nextCursor:null}));await newer;old.resolve(response({items:[{id:'old',name:'PRIVATE obsolete render',revision:1}],total:1,nextCursor:null}));await older;ok(f.id('content').textContent.includes('NEW render'));eq(f.id('content').textContent.includes('PRIVATE obsolete render'),false);
});
console.log(JSON.stringify({event:'cloud_web_logout_behavior_pass',scenarios,checks,execution:'entire actual client in node:vm with DOM/event adapter and controlled transport',browser:'NOT VERIFIED',databaseHost:'separate real SQLite/Cloud HTTP verify gates'}));
