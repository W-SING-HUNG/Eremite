// The preview lives only inside the existing isolated acceptance fixture.
// All writes use the same authenticated product services as the other scenarios.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createCloudFiles } from '../cloud/modules/files.mjs';
import { getCloudHost } from '../cloud/runtime/host.mjs';

async function populate({ session, api, runtime }) {
  const create = async (scope, input) => {
    const { value } = await api('/api/core/' + scope + '/create', input, session);
    const id = (value.result ?? value).id;
    assert(id);
    return id;
  };
  const projects = [];
  for (const [name, description] of [
    ['摄影课程', '课程资料、拍摄练习与作品选集'],
    ['阅读计划', '本月书目与读书笔记'],
    ['旅行准备', '整理行程、预订和行李清单'],
  ]) projects.push(await create('projects', {name, description}));

  const materials = [
    ['摄影构图基础', 0, '完成本周构图练习', '练习'],
    ['建筑摄影参考资料', 0, '整理建筑摄影作品集', '摄影'],
    ['本月阅读书单', 1, '选定本月阅读书目', '阅读'],
    ['出行前的准备事项', 2, '确认车票与住宿信息', '出行'],
    ['自然光拍摄指南', 0, '记录三种光线下的拍摄效果', '摄影'],
  ];
  for (const [index, [title, group, task, tag]] of materials.entries()) {
    const projectId = projects[group];
    const id = await create('inbox', {title, url:'https://example.test/guide/' + index, projectId});
    await create('actions', { title:task, priority:index % 3 ? 'normal' : 'high', projectId,
      contentItemIds:[id], tagNames:[tag] });
  }

  const { identity } = getCloudHost();
  const context = identity.resolveSession(session.cookie.split('=')[1]);
  const files = createCloudFiles(runtime, context, {identity});
  const examples = [
    ['课程时间表.csv', '课程,日期,地点\n构图练习,周二,图书馆\n光影练习,周六,公园'],
    ['拍摄器材清单.txt', '相机与镜头\n电池与存储卡\n三脚架、快门线\n清洁布与镜头盖'],
    ['摄影笔记.md', '# 光线与构图\n\n## 自然光的方向\n\n清晨和傍晚的光线较柔和。侧光能强调材质的纹理，逆光则适合表现人物或建筑的轮廓。\n\n## 取景练习\n\n- 固定拍摄位置，分别观察顺光、侧光和逆光。\n- 利用街道、窗框或阴影引导视线。\n- 调整拍摄角度，为主体保留适当的空间。\n\n## 照片整理\n\n按拍摄日期归档，记录光线、焦距和构图方式。'],
  ];
  for (const [fileName, body] of examples) {
    const bytes = Buffer.from(body);
    await files.upload({ fileName, byteSize:bytes.length, idempotencyKey:randomUUID() }, Readable.from([bytes]));
  }
}

export async function previewWorkspace(fixture) {
  const {interactive, chrome, cdp, origin, session, cookie, unlock, browserTab,
    press, pressSecondary, rowIncludes, until, textIncludes, manifest, browserVersion} = fixture;
  await populate(fixture);
  let id;
  if (interactive) {
    const target = await until(async () => (await cdp.send('Target.getTargets')).targetInfos
      .find(t => t.type === 'page' && t.url === 'about:blank'), 'private preview window');
    id = (await cdp.send('Target.attachToTarget', { targetId:target.targetId, flatten:true })).sessionId;
    for (const method of ['Page.enable','Runtime.enable','Network.enable']) await cdp.send(method, {}, id);
  } else id = await browserTab();
  await cookie(id, session);
  await cdp.send('Page.navigate', {url:origin + '/workspace'}, id);
  await unlock(id);
  await until(() => rowIncludes(id, '摄影笔记.md'), 'authenticated sample library');
  await until(() => textIncludes(id, '已同步'), 'synced preview');
  if (interactive) {
    console.log('已打开独立的示例工作区。请勿输入真实资料。关闭整个预览窗口后，示例环境将清除。');
    if (process.argv.includes('--check-preview')) {
      const screen = await cdp.evaluate(id, "({width:innerWidth,height:innerHeight,files:document.querySelectorAll('button.content-row').length,display:navigator.platform})");
      assert.equal(screen.files,8);
      assert(screen.width >= 320 && screen.height > 0);
      console.log(JSON.stringify({test:'visible-preview',artifact:manifest.artifactSha256,...screen}));
      return;
    }
    await chrome.closed;
    return;
  }
  const out = realpathSync(process.env.EREMITE_ENTRY_SCREENSHOTS);
  const ev = expression => cdp.evaluate(id, expression);
  const frames = [];
  for (const [device,width,height,scale] of [['desktop',1440,940,1],['mobile',375,812,560/375]]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {width,height,deviceScaleFactor:scale,mobile:device==='mobile'}, id);
    async function snap(view) {
      console.log('capture',device,view);
      await ev('document.fonts.ready.then(()=>true)');
      // Hidden and previously dismissed overlays can keep an animation pending.
      // Check the visible scope and its ancestors, including the backdrop.
      await until(()=>ev(`(() => {
        const roots = document.querySelectorAll('.ui-dialog-backdrop[data-state="open"],.unified-command-dialog[open],.unified-section:not([hidden]),.unified-originals:not([hidden]),.unified-nav-primary');
        return [...roots].every(root => {
          if (!root.getClientRects().length) return true;
          if (root.getAnimations({subtree:true}).some(a =>
            a.effect?.target?.getClientRects?.().length && a.playState==='running' &&
            Number.isFinite(a.effect?.getComputedTiming().endTime))) return false;
          for (let parent = root; parent; parent=parent.parentElement) {
            if (Number(getComputedStyle(parent).opacity) < .999) return false;
          }
          return true;
        });
      })()`), view+' is visible and settled');
      const geometry = await ev('({width:innerWidth,height:innerHeight,scrollWidth:document.documentElement.scrollWidth})');
      assert.equal(geometry.width, width);
      assert.equal(geometry.scrollWidth,width,view + ' horizontal overflow');
      const file = device + '-' + view + '.png';
      const {data} = await cdp.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false},id);
      writeFileSync(path.join(out,file),Buffer.from(data,'base64'),{flag:'wx'});
      frames.push({file,...geometry});
    }
    await cdp.send('Page.bringToFront',{},id);
    await press(id,'资料库');
    await until(()=>rowIncludes(id,'摄影笔记.md'),'library');
    await until(()=>ev("getComputedStyle(document.querySelector('.unified-workspace-content')).transform === 'none' && document.querySelectorAll('button.content-row').length === 8"), 'complete library');
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:1,y:1},id);
    await snap('library');
    const titles = () => ev("[...document.querySelectorAll('button.content-row strong')].map(s=>s.textContent)");
    const before = await titles();
    await ev("document.querySelector('.resource-list-actions button[title=筛选与排序]').click()");
    const choose = async (from, to) => {
      await until(()=>ev(`(() => {
        const select = [...document.querySelectorAll('.resource-filter-popover .ui-select__trigger')]
          .find(b=>b.innerText.trim()===${JSON.stringify(from)});
        if (!select) return false;
        select.click();
        return true;
      })()`),'choose ' + from);
      await until(()=>ev(`(() => {
        const choice = [...document.querySelectorAll('[role=option]')].find(b=>b.textContent.trim()===${JSON.stringify(to)});
        if (!choice) return false;
        choice.click();
        return true;
      })()`),'apply ' + to);
      await until(()=>ev("!document.querySelector('[role=listbox]')"),'list closed');
    };
    await choose('所有类型','文件');
    await until(async()=> (await titles()).length===3,'file filter');
    await choose('最近修改','名称升序');
    await until(()=>ev("document.querySelectorAll('.applied-filters button').length===2"),'combined sort and filter');
    for (const type of ['keyDown','keyUp']) await cdp.send('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27},id);
    await until(()=>ev("!document.querySelector('.resource-filter-popover')"),'return to filtered list');
    await snap('filters');
    const files = await titles();
    assert.equal(files.length,3);
    assert.deepEqual(files,[...files].sort(new Intl.Collator('zh-CN',{numeric:true,sensitivity:'base'}).compare));
    await press(id,'移除类型筛选：文件');
    await until(async()=> (await titles()).length===8,'restore links without losing ordering');
    assert.deepEqual(await titles(),[...before].sort(new Intl.Collator('zh-CN',{numeric:true,sensitivity:'base'}).compare));
    await press(id,'恢复按最近修改排序');
    await until(()=>ev("!document.querySelector('.applied-filters')"),'clear order');
    assert.deepEqual(await titles(),before);
    if (device==='mobile') {
      await ev("window.scrollTo({top:document.body.scrollHeight,behavior:'instant'})");
      await until(()=>ev("document.querySelector('button.content-row:last-child').getBoundingClientRect().bottom <= document.querySelector('.unified-nav-primary').getBoundingClientRect().top"),'last row clears phone navigation');
      await ev("window.scrollTo({top:0,behavior:'instant'})");
    }
    await press(id,'搜索与跳转');
    await until(()=>ev("document.activeElement.name === 'command-search'"),'open command');
    await cdp.send('Input.insertText',{text:'摄影'},id);
    await until(()=>ev("document.querySelectorAll('.command-results strong').length >= 2"),'find local titles');
    await snap('commands');
    await cdp.send('Input.insertText',{text:'笔记.md'},id);
    await until(()=>ev("document.querySelector('.command-results strong')?.textContent === '摄影笔记.md'"),'closest matching title first');
    await ev(`[...document.querySelectorAll('.command-results button')].find(b=>b.querySelector('strong').textContent==='摄影笔记.md').click()`);
    await until(()=>textIncludes(id,'快速预览'),'jump to file details');
    if (device === 'mobile') assert(await ev(`(() => {
      const box = document.querySelector('.responsive-inspector-backdrop > .resource-inspector').getBoundingClientRect();
      return Math.abs(box.bottom - innerHeight) <= 1 && box.top <= 1;
    })()`), 'mobile inspector fills its overlay');
    await snap('inspector');
    await press(id,'关闭详情');
    await until(()=>ev("!document.querySelector('.resource-inspector')"),'close inspector');
    await ev(`[...document.querySelectorAll('button.content-row')].find(r=>r.querySelector('strong')?.textContent==='摄影笔记.md').click()`);
    const point=await ev(`(() => {
      const control=[...document.querySelectorAll('button')].find(b=>b.getClientRects().length &&
        (b.innerText.trim()==='快速预览'||b.getAttribute('aria-label')==='快速预览'));
      const r=control.getBoundingClientRect();
      return {x:r.left+r.width/2,y:r.top+r.height/2};
    })()`);
    for (const type of ['mousePressed','mouseReleased']) await cdp.send('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1},id);
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:1,y:1},id);
    await until(()=>textIncludes(id,'自然光的方向'),'document loaded');
    await until(()=>ev("getComputedStyle(document.querySelector('.unified-preview-dialog').closest('.ui-dialog-backdrop')).opacity==='1'"),'opaque viewer');
    await snap('viewer');
    await press(id,'关闭预览');
    await press(id,'关闭详情');
    for (const [label,key] of [['行动台','actions'],['专案与文件夹','projects'],['搜索','search'],['AI 对话','ask'],
      ['标签','tags'],['回收站','trash'],['自动化中心','tools'],['本机原件','originals']]) {
      if (['actions','projects','search','ask'].includes(key)) await press(id,label);
      else await pressSecondary(id,label);
      await until(()=>ev(key==='ask' ? '!!document.querySelector(".ask-eremite-panel")' :
        'document.querySelector("main")?.getAttribute("aria-label")==='+JSON.stringify(label)), key);
      if (key==='projects') assert(await ev(`[...document.querySelectorAll('.project-card-link')].some(card =>
        card.querySelector('strong').textContent==='摄影课程' && card.innerText.includes('3 条资料') && card.innerText.includes('3 项待办'))`));
      if (key==='actions') await until(()=>textIncludes(id,'完成本周构图练习'),'action rows');
      if (key === 'ask') await until(() => ev("!!document.querySelector('.ask-notice')"),'unconfigured AI status');
      if (key !== 'ask') assert(await ev(`(() => {
        const headings = [...document.querySelectorAll('main .workspace-toolbar h1')].filter(node => node.offsetWidth);
        return headings.length === 1 && headings[0].closest('.workspace-title-block')?.querySelector('p')?.offsetHeight > 0;
      })()`), key + ' renders one visible title and description');
      await snap(key);
      if (key === 'projects') {
        await ev("[...document.querySelectorAll('.project-card-link')].find(a=>a.innerText.includes('摄影课程')).click()");
        await until(()=>ev("document.querySelectorAll('.project-tabs a').length===3"),'project details');
        await ev("document.querySelectorAll('.project-tabs a')[1].click()");
        const selected = () => ev("document.querySelector('.project-tabs [aria-current=page]')?.innerText==='行动' && new URLSearchParams(location.search).get('tab')==='actions'");
        await until(selected, 'project actions route');
        await ev('history.back()');
        await until(()=>ev("document.querySelector('.project-tabs [aria-current=page]')?.innerText==='资料'"),'back to project materials');
        await ev('history.forward()');
        await until(selected,'forward to the same project');
        await cdp.send('Page.reload', {ignoreCache:false}, id);
        await until(()=>ev("!!document.querySelector('input[name=phrase]')"),'same device stays encrypted');
        await unlock(id);
        await until(selected,'reload restores the scoped action tab');
        assert.equal(await ev("document.querySelector('.unified-section .workspace-toolbar h1')?.innerText"), '摄影课程');
        await ev("document.querySelector('.unified-topbar-search').click()");
        await until(()=>ev("[...document.querySelectorAll('.unified-command-dialog[open] button strong')].some(node=>node.innerText==='PDF 工具')"),'tool command');
        await ev("[...document.querySelectorAll('.unified-command-dialog[open] button strong')].find(node=>node.innerText==='PDF 工具').click()");
        await until(()=>ev("document.querySelector('.tool-launcher-header h2')?.innerText==='PDF 工具'"),'tool shortcut uses the real launcher');
      }
      if (key === 'tools') {
        await ev("document.querySelector('.automation-view-tabs [aria-selected=true]').focus()");
        for (const [keyName, panel] of [['End', 'runs-panel'], ['Home', 'tool-launcher-panel']]) {
          for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: keyName, code: keyName }, id);
          await until(() => ev(`(() => {
            const tab = document.activeElement;
            const panel = document.getElementById(tab.getAttribute('aria-controls'));
            return tab.matches('[role=tab][aria-selected=true]') && panel?.getAttribute('aria-labelledby') === tab.id &&
              !!panel.querySelector('.${panel}');
          })()`), 'keyboard opens ' + panel);
        }
      }
      if (key==='ask') {
        await press(id,'关闭');
        await until(()=>ev('!document.querySelector(".ask-eremite-panel")'),'close Ask');
      }
    }
  }
  const result={source:manifest.sourceSha256,artifact:manifest.artifactSha256,synthetic:true,browser:browserVersion.product,frames};
  writeFileSync(path.join(out,'source.json'),JSON.stringify(result,null,2));
  console.log(JSON.stringify({test:'workspace-capture',artifact:manifest.artifactSha256,frames:frames.length}));
}
