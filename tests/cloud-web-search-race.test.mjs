import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

// Exercise the form and navigation handlers in a VM.
// The transport fixture delivers responses out of order so an
// older search can finish after a newer query.
// The default source is the bundled client. Use --client-file
// to run the same scenarios against another client file.
const alternate=process.argv.indexOf('--client-file');
const source=readFileSync(alternate<0?new URL('../cloud/web/client.js',import.meta.url):process.argv[alternate+1],'utf8');
let checks=0,scenarios=0;
const eq=(actual,expected,message)=>{assert.equal(actual,expected,message);checks++;};
const ok=(actual,message)=>{assert.ok(actual,message);checks++;};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
async function flush(){for(let i=0;i<8;i++)await tick();}
function deferred(){let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return{promise,resolve,reject};}
class Element{
  constructor(tag='div'){this.tagName=tag.toUpperCase();this.children=[];this.parentElement=null;this.listeners=new Map();this.dataset={};this.attributes={};this.hidden=false;this.disabled=false;this.open=false;this.value='';this.checked=false;this._text='';}
  get childNodes(){return this.children;}
  get childElementCount(){return this.children.length;}
  get textContent(){return this._text+this.children.map(child=>child.textContent).join('');}
  set textContent(value){this.replaceChildren();this._text=String(value);}
  append(...children){for(const child of children){if(child.parentElement)child.parentElement.children=child.parentElement.children.filter(item=>item!==child);child.parentElement=this;this.children.push(child);}}
  replaceChildren(...children){for(const child of this.children)child.parentElement=null;this.children=[];this._text='';this.append(...children);}
  addEventListener(name,callback){const list=this.listeners.get(name)??[];list.push(callback);this.listeners.set(name,list);}
  async dispatch(name,extra={}){
    const event={target:this,currentTarget:this,defaultPrevented:false,preventDefault(){this.defaultPrevented=true;},...extra};
    const work=[];let current=this;
    do{event.currentTarget=current;for(const callback of current.listeners.get(name)??[])work.push(callback(event));current=['input','change'].includes(name)?current.parentElement:null;}while(current);
    await Promise.all(work);await flush();return event;
  }
  find(predicate){for(const child of this.children){if(predicate(child))return child;const found=child.find(predicate);if(found)return found;}return null;}
  querySelector(selector){return this.find(child=>child.tagName===selector.toUpperCase());}
  setAttribute(name,value){this.attributes[name]=String(value);}
  showModal(){this.open=true;}
  close(){this.open=false;}
  reportValidity(){return true;}
  focus(){}
}
function element(tag){const node=new Element(tag);return tag==='form'?new Proxy(node,{get(target,name,receiver){return name in target?Reflect.get(target,name,receiver):target.find(child=>child.name===name);}}):node;}
const response=(value,status=200)=>({ok:status>=200&&status<300,status,json:async()=>value});
const page=(title,nextCursor=null)=>({items:[{id:'synthetic-content',type:'content',title,status:'inbox'}],total:1,nextCursor});
const searchPath='/api/core/search/search';
async function fixture(){
  const ids=new Map(),calls=[],plans=[],timers=new Map();let timerId=0;
  const server={principal:{userId:'synthetic-a',workspaceId:'synthetic-workspace-a'}};
  const id=name=>{if(!ids.has(name))ids.set(name,element('div'));return ids.get(name);};
  for(const [name,fields]of Object.entries({'login-form':['login','password'],'mfa-form':['totp','recoveryCode'],'enrollment-form':['totp','ack']})){
    const form=element('form');ids.set(name,form);for(const name of fields){const input=element('input');input.name=name;form.append(input);}form.append(element('button'));
  }
  ids.set('editor',element('dialog'));id('editor').append(id('editor-title'),id('editor-body'));id('app').append(id('scope'),id('content'));
  const navs=['projects','search','inbox'].map(view=>{const nav=element('button');nav.dataset.view=view;return nav;});
  const fetch=async(path,options={})=>{
    const call={path,options};calls.push(call);
    const index=plans.findIndex(plan=>plan.path===path||plan.path===path.split('?')[0]);
    if(index>=0){const plan=plans.splice(index,1)[0];plan.started.resolve(call);return plan.promise;}
    if(path==='/api/session')return response({authenticated:true,principal:{...server.principal},csrfToken:'synthetic-csrf'});
    if(path.startsWith(searchPath+'?'))return response(page('INITIAL rows'));
    if(path.startsWith('/api/core/tags/list?'))return response({items:[{id:'tag-a',name:'Synthetic tag A'},{id:'tag-b',name:'Synthetic tag B'}],total:2,nextCursor:null});
    if(path.startsWith('/api/core/')&&options.method==='GET')return path.includes('/get?')?response({id:'project-a',name:'Synthetic project',revision:1,parent_id:null}):response({items:[{id:'project-b',name:'CURRENT other view',revision:1}],total:1,nextCursor:null});
    throw Error('unexpected controlled request '+path);
  };
  const context=vm.createContext({document:{getElementById:id,createElement:element,querySelectorAll:()=>navs},window:{addEventListener:()=>{}},fetch,confirm:()=>true,AbortController,URLSearchParams,setTimeout:(callback,ms)=>{timers.set(++timerId,{callback,ms});return timerId;},clearTimeout:key=>timers.delete(key),console});
  vm.runInContext(source,context,{filename:'cloud/web/client.js'});await flush();
  const api=vm.runInContext('({state,render,showAuth,activate,pendingRequests})',context);
  const hold=path=>{const plan={path,...deferred(),started:deferred()};plans.push(plan);return plan;};
  const form=()=>id('content').querySelector('form');
  async function startSearch(){api.state.view='search';api.state.project=undefined;api.state.search={query:'seed',types:'',tagId:''};api.state.cursor=null;await api.render();return form();}
  async function edit(form,name,value,event='input'){form[name].value=value;await form[name].dispatch(event);}
  function dispose(){for(const controller of api.pendingRequests)controller.abort();timers.clear();}
  return{api,id,calls,hold,form,startSearch,edit,server,navs,dispose};
}
async function test(name,run){const f=await fixture();try{await run(f);scenarios++;console.log(JSON.stringify({case:name,status:'PASS'}));}finally{f.dispose();await flush();}}

// A stale response must preserve the current input.
await test('A response cannot replace newer unsent B input or its visible list',async f=>{
  const form=await f.startSearch();await f.edit(form,'query','older A');const old=f.hold(searchPath);const submitting=form.dispatch('submit');await old.started.promise;
  await f.edit(form,'query','newer B, still typing');const stateAfterEdit=JSON.stringify(f.api.state.search),listAfterEdit=f.id('content').textContent;
  old.resolve(response(page('OBSOLETE A rows')));await submitting;
  eq(f.form(),form,'old response must retain the actual live form after a newer input event');eq(f.form().query.value,'newer B, still typing','newer unsent input must remain visible');
  eq(JSON.stringify(f.api.state.search),stateAfterEdit,'old response cannot change newer search state');eq(f.id('content').textContent,listAfterEdit,'old response cannot publish obsolete rows');
});
await test('B response wins when submitted A resolves last',async f=>{
  const form=await f.startSearch();await f.edit(form,'query','older A');const old=f.hold(searchPath),a=form.dispatch('submit');await old.started.promise;
  await f.edit(form,'query','newer B');const fresh=f.hold(searchPath),b=form.dispatch('submit');await fresh.started.promise;
  fresh.resolve(response(page('CURRENT B rows')));await b;const current=f.form(),list=f.id('content').textContent;
  eq(current.query.value,'newer B');ok(list.includes('CURRENT B rows'));old.resolve(response(page('OBSOLETE A rows')));await a;
  eq(f.form(),current);eq(f.id('content').textContent,list);eq(f.api.state.search.query,'newer B');
});
for(const [name,value]of [['types','action'],['tag','tag-b']])await test('pending query cannot overwrite newer '+name+' selection',async f=>{
  const form=await f.startSearch();const old=f.hold(searchPath),a=form.dispatch('submit');await old.started.promise;
  await f.edit(form,name,value,'change');const state=JSON.stringify(f.api.state.search),list=f.id('content').textContent;
  old.resolve(response(page('OBSOLETE filter rows')));await a;
  eq(f.form(),form);eq(f.form()[name].value,value);eq(JSON.stringify(f.api.state.search),state);eq(f.id('content').textContent,list);
});
await test('old transport failure cannot overwrite a newer successful query notice or list',async f=>{
  const form=await f.startSearch();await f.edit(form,'query','older A');const old=f.hold(searchPath),a=form.dispatch('submit');await old.started.promise;
  await f.edit(form,'query','newer B');const fresh=f.hold(searchPath),b=form.dispatch('submit');await fresh.started.promise;fresh.resolve(response(page('CURRENT B rows')));await b;
  f.id('notice').textContent='CURRENT notice';const list=f.id('content').textContent;old.reject(new TypeError('synthetic old connection failure'));await a;
  eq(f.id('notice').textContent,'CURRENT notice');eq(f.id('content').textContent,list);eq(f.form().query.value,'newer B');
});
await test('late tags lookup cannot change an already newer search render',async f=>{
  const form=await f.startSearch();await f.edit(form,'query','older A');const oldTags=f.hold('/api/core/tags/list'),a=form.dispatch('submit');await oldTags.started.promise;
  await f.edit(form,'query','newer B');const fresh=f.hold(searchPath),b=form.dispatch('submit');await fresh.started.promise;fresh.resolve(response(page('CURRENT B after tags')));await b;
  const list=f.id('content').textContent;oldTags.resolve(response({items:[],total:0,nextCursor:null}));await a;
  eq(f.form().query.value,'newer B');eq(f.id('content').textContent,list);eq(f.api.state.search.query,'newer B');
});
await test('navigation rejects a delayed old search render',async f=>{
  const form=await f.startSearch(),old=f.hold(searchPath),a=form.dispatch('submit');await old.started.promise;
  await f.navs.find(nav=>nav.dataset.view==='projects').dispatch('click');const list=f.id('content').textContent;ok(list.includes('CURRENT other view'));
  old.resolve(response(page('OBSOLETE private search rows')));await a;eq(f.api.state.view,'projects');eq(f.id('content').textContent,list);
});
await test('typing into old search form during delayed navigation cannot cancel the selected view',async f=>{
  const form=await f.startSearch(),next=f.hold('/api/core/projects/list');
  const navigation=f.navs.find(nav=>nav.dataset.view==='projects').dispatch('click');await next.started.promise;
  await f.edit(form,'query','typing during navigation');
  next.resolve(response({items:[{id:'project-b',name:'CURRENT selected Projects',revision:1}],total:1,nextCursor:null}));await navigation;await flush();
  eq(f.api.state.view,'projects');eq(f.form(),null,'obsolete form input must not cancel the selected Projects render');
  ok(f.id('content').textContent.includes('CURRENT selected Projects'));eq(f.id('content').textContent.includes('INITIAL rows'),false);
});
await test('session switch discards old search even when transport ignores abort',async f=>{
  const form=await f.startSearch(),old=f.hold(searchPath),a=form.dispatch('submit');await old.started.promise;
  f.api.showAuth();f.server.principal={userId:'synthetic-b',workspaceId:'synthetic-workspace-b'};await f.api.activate();const list=f.id('content').textContent;
  old.resolve(response(page('OBSOLETE other Workspace rows')));await a;eq(JSON.parse(f.api.state.principal).workspaceId,'synthetic-workspace-b');eq(f.id('content').textContent,list);eq(f.id('content').textContent.includes('OBSOLETE'),false);
});
await test('pagination keeps query filters and project, then cannot override a newer query',async f=>{
  await f.startSearch();f.api.state.project='project-a';f.api.state.search={query:'scoped A',types:'content',tagId:'tag-a'};const first=f.hold(searchPath),r=f.api.render();const firstCall=await first.started.promise;
  let query=new URL(firstCall.path,'https://synthetic.test').searchParams;eq(query.get('query'),'scoped A');eq(query.get('types'),'content');eq(query.get('tagId'),'tag-a');eq(query.get('projectId'),'project-a');eq(query.has('workspaceId'),false,'Workspace comes from authenticated Host context, never a client override');
  first.resolve(response(page('CURRENT first page','synthetic-cursor-a')));await r;
  const next=f.hold(searchPath),paging=f.id('content').find(node=>node.tagName==='BUTTON'&&node.textContent==='下一页').dispatch('click');const nextCall=await next.started.promise;
  query=new URL(nextCall.path,'https://synthetic.test').searchParams;eq(query.get('cursor'),'synthetic-cursor-a');eq(query.get('query'),'scoped A');eq(query.get('projectId'),'project-a');eq(query.get('tagId'),'tag-a');eq(query.get('types'),'content');
  const form=f.form();await f.edit(form,'query','scoped B');const fresh=f.hold(searchPath),b=form.dispatch('submit');const freshCall=await fresh.started.promise;
  query=new URL(freshCall.path,'https://synthetic.test').searchParams;eq(query.has('cursor'),false,'new query must discard the previous query cursor');eq(query.get('projectId'),'project-a');
  fresh.resolve(response(page('CURRENT scoped B rows')));await b;const list=f.id('content').textContent;next.resolve(response(page('OBSOLETE cursor page')));await paging;
  eq(f.id('content').textContent,list);eq(f.form().query.value,'scoped B');eq(f.api.state.cursor,null);
});
await test('old visible next-page control cannot carry A cursor into an unsent B draft',async f=>{
  await f.startSearch();const first=f.hold(searchPath),r=f.api.render();await first.started.promise;first.resolve(response(page('A rows','cursor-bound-to-A')));await r;
  const form=f.form();await f.edit(form,'query','newer B');await f.edit(form,'types','action','change');
  const next=f.hold(searchPath),paging=f.id('content').find(node=>node.tagName==='BUTTON'&&node.textContent==='下一页').dispatch('click');const call=await next.started.promise;
  const query=new URL(call.path,'https://synthetic.test').searchParams;eq(query.get('query'),'newer B');eq(query.get('types'),'action');eq(query.has('cursor'),false,'A cursor must be discarded when the old control starts a B query');
  next.resolve(response(page('CURRENT B first page')));await paging;eq(f.form().query.value,'newer B');eq(f.api.state.cursor,null);ok(f.id('content').textContent.includes('CURRENT B first page'));
});
console.log(JSON.stringify({event:'cloud_web_search_race_pass',scenarios,checks,execution:'entire actual client in node:vm, bubbling DOM events and deliberately reordered transport',independentBrowserAcceptance:false,workspaceIsolation:'unchanged real SQLite/HTTP tests are separate gates'}));
