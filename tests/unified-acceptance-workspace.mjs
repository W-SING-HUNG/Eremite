
import assert from 'node:assert/strict';

export function acceptanceProvider() {
  const calls=[];
  return { calls, async respond(prompt, outgoing) {
    const phase = ['请整理北岸采集记录，并列出后续行动。','再补充一份照片校对清单。','请检查归档前还有哪些遗漏。','重新整理归档建议。'].indexOf(prompt);
    if (phase < 0) return false;
    let release;
    const released=new Promise(resolve=>{release=resolve;});
    const call={prompt,release,closed:false};
    calls.push(call);
    if(phase === 2){
      outgoing.writeHead(502,{'Content-Type':'application/json'});
      outgoing.end(JSON.stringify({error:{message:'Synthetic upstream failure',type:'server_error'}}));
      return true;
    }
    outgoing.writeHead(200,{'Content-Type':'text/event-stream'});
    const emit=(delta, finish_reason=null)=>outgoing.write('data: '+JSON.stringify({
      id:'acceptance-'+calls.length,object:'chat.completion.chunk',created:1,model:'workspace-browser-fixture',
      choices:[{index:0,delta,finish_reason}],
    })+'\n\n');
    const closed=new Promise(resolve=>outgoing.once('close',()=>{call.closed=true;resolve();}));
    const paragraphs=['先核对采集日期，再关联原始照片。','补全地点、天气和拍摄方向。','把重复取景标为候选，保留原始版本。','对照地图核对路线名称与方位。'];
    if (phase===0) await new Promise(resolve=>setTimeout(resolve,450));
    emit({role:'assistant',content:phase===0?'根据北岸采集记录，建议分三步整理。':phase===1?'先保留已经核对的照片编号。':'已重新读取采集记录。'});
    if(phase===0){
      for(const place of ['东堤','栈桥','芦苇湾','观测站','松林','旧码头']){
        if(outgoing.destroyed)break;
        emit({content:'\n\n**'+place+'**\n\n'+paragraphs.join('\n\n')});
        await new Promise(resolve=>setTimeout(resolve,135));
      }
    }
    if(phase !== 3)await Promise.race([released,closed]);
    if(!outgoing.destroyed){
      emit({content:phase === 3?' 归档建议已整理完成。':' 整理完成。'});
      emit({},'stop');outgoing.end('data: [DONE]\n\n');
    }
    return true;
  }};
}

export async function acceptanceWorkspace({a,b,outsider,sessionA,sessionB,device,unlock,api,cdp,press,until,textIncludes,db,workspaceId,provider,capture,recordScene}){
  const measure = async id => cdp.evaluate(id, "(()=>{const n=document.querySelector('.ask-messages'),f=document.querySelector('.ask-compose').getBoundingClientRect(),p=document.querySelector('.ask-eremite-panel').getBoundingClientRect();return {top:n.scrollTop,gap:n.scrollHeight-n.clientHeight-n.scrollTop,scrollable:n.scrollHeight>n.clientHeight+30,composeBottom:f.bottom,composeTop:f.top,panelBottom:p.bottom,panelWidth:p.width,viewport:innerHeight,horizontal:n.scrollWidth-n.clientWidth};})()");
  async function send(prompt){
    await until(()=>cdp.evaluate(b, "(()=>{const f=document.querySelector('.ask-compose textarea');if(!f)return false;Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(f,"+JSON.stringify(prompt)+");f.dispatchEvent(new Event('input',{bubbles:true}));return true;})()"),'Ask composer');
    try { await press(b,'发送'); }
    catch(error) {
      const form=await cdp.evaluate(b,"(()=>{const f=document.querySelector('.ask-compose');return {value:f?.querySelector('textarea')?.value,button:f?.innerText,disabled:f?.querySelector('button[type=submit]')?.disabled,status:document.querySelector('.ask-status')?.innerText};})()");
      throw Error(error.message+' '+JSON.stringify(form));
    }
  }
  const answer=(text)=>cdp.evaluate(b,"[...document.querySelectorAll('.ask-message--assistant')].some(n=>n.textContent.includes("+JSON.stringify(text)+"))");
  const status=(text)=>cdp.evaluate(b,"document.querySelector('.ask-status')?.innerText.includes("+JSON.stringify(text)+")");
  await cdp.send('Page.bringToFront',{},b);
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false},b);
  await cdp.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]},b);
  await press(b,'AI 对话');
  await until(()=>textIncludes(b,'workspace-browser-fixture'),'synthetic provider ready');
  await press(b,'新对话');
  await until(()=>cdp.evaluate(b,"Boolean(document.querySelector('.ask-empty')) && [...document.querySelectorAll('.ask-toolbar button')].some(node=>node.textContent.trim()==='新对话'&&!node.disabled)"),'new thread initialization');
  const initial=await measure(b);
  await recordScene?.(b,true);
  await send('请整理北岸采集记录，并列出后续行动。');
  await until(()=>answer('根据北岸采集记录，建议分三步整理。'),'visible partial reply before provider finishes');
  assert.equal(await answer('整理完成。'),false);
  await until(async()=>{const m=await measure(b);return m.scrollable&&m.gap<56;},'stream follows latest by default');
  const streaming=await measure(b);
  await capture?.(b,'ask-stream-desktop');
  await cdp.evaluate(b,"(()=>{const n=document.querySelector('.ask-messages');n.scrollTop=0;n.dispatchEvent(new Event('scroll'));})()");
  await until(()=>textIncludes(b,'回到最新'),'manual scroll shows return to latest');
  provider.calls[0].release();
  await until(()=>status('回复已完成'),'stream persisted');
  assert.equal(await answer('整理完成。'),true);
  const manuallyScrolled=await measure(b);
  await capture?.(b,'ask-reading-history');
  assert.ok(manuallyScrolled.top<=20,'completion preserves the reader position');
  await press(b,'回到最新');
  await until(async()=>(await measure(b)).gap<56,'return to latest scrolls to end');

  await send('再补充一份照片校对清单。');
  await until(()=>answer('先保留已经核对的照片编号。'),'partial content visible before cancellation');
  await press(b,'停止');
  await until(()=>status('已停止，内容已保留'),'cancel state');
  await until(()=>provider.calls[1]?.closed,'provider connection closed by cancellation');
  assert.equal(await answer('先保留已经核对的照片编号。'),true);
  await capture?.(b,'ask-stopped');
  if(capture) await new Promise(resolve=>setTimeout(resolve,550));
  await send('请检查归档前还有哪些遗漏。');
  await until(()=>status('回复中断，已保留现有内容'),'upstream error appears as failed reply');
  await capture?.(b,'ask-failed');
  if(capture) await new Promise(resolve=>setTimeout(resolve,550));
  assert.equal(provider.calls.length,3,'no automatic repeat on failure');
  await send('重新整理归档建议。');
  await until(()=>status('回复已完成'),'explicit next send recovers after failure');
  assert.equal(await answer('归档建议已整理完成。'),true);
  assert.deepEqual(provider.calls.map(item=>item.prompt),['请整理北岸采集记录，并列出后续行动。','再补充一份照片校对清单。','请检查归档前还有哪些遗漏。','重新整理归档建议。']);
  const runStates=db.prepare('SELECT status FROM ai_runs WHERE workspace_id=? ORDER BY rowid').all(workspaceId).map(row=>row.status);
  assert.deepEqual(runStates,['completed','cancelled','failed','completed']);
  const complete=await measure(b);
  for(const geometry of [initial,streaming,manuallyScrolled,complete]){
    assert.ok(geometry.composeBottom<=geometry.panelBottom+1&&geometry.composeBottom<=geometry.viewport+1);
    assert.ok(geometry.horizontal<=1);
  }
  assert.ok(Math.abs(streaming.composeBottom-initial.composeBottom)<=2,'streaming keeps composer anchored');
  await recordScene?.(b,false);
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true},b);
  const mobile=await measure(b);
  await capture?.(b,'ask-complete-mobile');
  assert.ok(mobile.panelWidth<=390&&mobile.composeBottom<=mobile.viewport+1&&mobile.horizontal<=1);
  console.log(JSON.stringify({test:'acceptance-ask-live',providers:provider.calls.length,runStates,
    partialBeforeCompletion:true,stoppedPreservesPartial:true,manualScrollRetained:manuallyScrolled.top,
    composeBottomPx:{initial:initial.composeBottom,streaming:streaming.composeBottom,completed:complete.composeBottom},
    desktopWidth:1280,mobileViewportWidth:390,syntheticLoopbackOnly:true}));
  await press(b,'关闭');

  const principal = (await api('/api/session',undefined,outsider)).value.principal;
  assert.notEqual(principal.workspaceId,workspaceId,'second account has its own private Workspace');
  const foreign=await device(outsider);await unlock(foreign);
  const file=db.prepare("SELECT id,title FROM content_items WHERE workspace_id=? AND title='acceptance-image.jpg'").get(workspaceId);
  assert.ok(file?.id);
  assert.equal((await api('/api/files/descriptor?contentId='+file.id,undefined,outsider,404)).value.code,'not_found');
  assert.equal(await textIncludes(foreign,file.title),false);
  await cdp.send('Page.bringToFront',{},a);
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false},a);
  await press(a,'行动台');
  const network=offline=>cdp.send('Network.emulateNetworkConditions',{offline,latency:0,downloadThroughput:offline?0:-1,uploadThroughput:offline?0:-1},a);
  const enterAction=async title=>{
    await press(a,'新建行动');
    await until(()=>cdp.evaluate(a,"(()=>{const f=document.querySelector('.action-create-dialog input[name=title]');if(!f||f.disabled||f.closest('[inert]'))return false;Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(f,"+JSON.stringify(title)+");f.dispatchEvent(new Event('input',{bubbles:true}));f.dispatchEvent(new Event('change',{bubbles:true}));return true;})()"),'new action title field');
    await press(a,'创建行动');
    await until(()=>cdp.evaluate(a,"Boolean(document.querySelector('.action-create-dialog [role=status]')?.innerText.includes('等待同步确认'))"),'dialog shows durable queued status');
    assert.equal(await cdp.evaluate(a,"[...document.querySelectorAll('.action-create-dialog button')].some(n=>n.textContent==='待同步'&&n.disabled)"),true);
    await cdp.evaluate(a,"document.querySelector('.action-create-dialog form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))");
  };
  const count=title=>db.prepare('SELECT count(*) n FROM actions WHERE workspace_id=? AND title=?').get(workspaceId,title).n;
  const synced='Acceptance pending dialog sync';
  await network(true);await enterAction(synced);
  assert.equal(count(synced),0);
  await network(false);await cdp.evaluate(a,'window.dispatchEvent(new Event("online"))');
  await until(()=>cdp.evaluate(a,"!document.querySelector('.action-create-dialog')"),'receipt reconciles the open modal without a second submit');
  assert.equal(count(synced),1);
  assert.equal(await textIncludes(a,'等待同步确认'),false);
  await cdp.send('Page.bringToFront',{},b);
  await press(b,'行动台');
  await until(()=>textIncludes(b,synced),'peer receives the queued action once');
  await cdp.send('Page.bringToFront',{},a);
  if(await cdp.evaluate(a,"Boolean(document.querySelector('.action-inspector button[aria-label=关闭详情]'))")) await press(a,'关闭详情');
  const profile=await cdp.evaluate(a,"JSON.parse(localStorage.getItem('eremite:offline-device:v1'))");
  const snapshot=await api('/api/sync/snapshot?deviceId='+profile.deviceId,undefined,sessionA);
  const denied='Acceptance revoked queue must stay local';
  await network(true);await enterAction(denied);assert.equal(count(denied),0);
  const payload={deviceId:profile.deviceId,epoch:snapshot.value.epoch,operationId:crypto.randomUUID(),
    path:'/api/core/actions/create',input:{title:denied,priority:'normal',dueDate:'',projectId:null,contentItemIds:[],tagNames:[]}};
  assert.equal((await api('/api/sync/command',payload,outsider,404)).value.code,'not_found');
  await api('/api/sync/revoke',{deviceId:profile.deviceId},sessionB);
  assert.equal((await api('/api/sync/command',payload,sessionA,404)).value.code,'not_found');
  await network(false);await cdp.evaluate(a,'window.dispatchEvent(new Event("online"))');
  await until(()=>textIncludes(a,'设备绑定已失效'),'revoked browser locks after reconnect');
  assert.equal(await textIncludes(a,denied),false);
  assert.equal(count(denied),0);
  assert.equal(count(synced),1);
  console.log(JSON.stringify({test:'acceptance-queue-isolation',accounts:2,sameAccountDevices:2,queuedStatus:true,
    duplicateSubmitBlocked:true,visibleDialogReconciled:true,publishedCopies:1,crossAccountFileStatus:404,
    foreignCommandStatus:404,revokedCommandStatus:404,revokedBrowserLocked:true,revokedWrites:0}));
}

