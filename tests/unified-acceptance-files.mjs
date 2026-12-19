
import assert from 'node:assert/strict';
import { createCipheriv, createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import sharp from 'sharp';
import JSZip from 'jszip';
import { officeLayoutDocx } from './docx-layout-fixture.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
// Deterministic noise keeps the encoded originals reproducible across runs.
const fixturePixels = (label, length) => createCipheriv('aes-256-ctr', createHash('sha256').update(label).digest(), Buffer.alloc(16)).update(Buffer.alloc(length));
export async function generateFiles(root) {
  const image = join(root, 'acceptance-image.jpg');
  const width = 2800, height = 2200;
  const raw = fixturePixels('acceptance-jpeg', width * height * 3);
  let jpeg;
  for (let quality = 91; quality <= 98; quality++) {
    jpeg = await sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality, chromaSubsampling: '4:2:0' }).toBuffer();
    if (jpeg.length >= 5 * 2 ** 20) break;
  }
  assert.ok(jpeg.length >= 5 * 2 ** 20 && jpeg.length < 5.7 * 2 ** 20, 'JPEG fixture size');
  writeFileSync(image, jpeg);

  function pdf(name, rows) {
    const pixels = fixturePixels(name, 2800 * rows * 3);
    const page = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 300] /Resources << /XObject << /Picture 5 0 R >> >> /Contents 6 0 R >>';
    const op = 'q 400 0 0 300 0 0 cm /Picture Do Q';
    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>', page, page,
      Buffer.concat([Buffer.from('<< /Type /XObject /Subtype /Image /Width 2800 /Height '+rows+' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length '+pixels.length+' >>\nstream\n'), pixels, Buffer.from('\nendstream')]),
      '<< /Length '+op.length+' >>\nstream\n'+op+'\nendstream',
    ];
    const chunks=[Buffer.from('%PDF-1.4\n')], offsets=[];
    let length=chunks[0].length;
    for (const [index, value] of objects.entries()) {
      offsets.push(length);
      const head = Buffer.from((index+1)+' 0 obj\n'), tail = Buffer.from('\nendobj\n'), bytes=Buffer.from(value);
      chunks.push(head, bytes, tail);
      length += head.length + bytes.length + tail.length;
    }
    chunks.push(Buffer.from('xref\n0 7\n0000000000 65535 f \n'+offsets.map(value=>String(value).padStart(10,'0')+' 00000 n \n').join('')+
      'trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n'+length+'\n%%EOF\n'));
    const target=join(root,name);
    writeFileSync(target,Buffer.concat(chunks));
    return target;
  }
  return [image, pdf('acceptance-over-preview.pdf', 2684), pdf('acceptance-preview.pdf', 1450)];
}

export async function acceptanceFiles({ reproduce, viewerDeltaOnly, temporary, nativeHost, desktop, cdp, press, rowIncludes, until, db, workspaceId, responseLog }) {
  const files=viewerDeltaOnly?[]:await generateFiles(temporary);
  const report=[];
  async function saveFromInbox(file) {
    await press(desktop,'新建资料');
    await press(desktop,'上传文件');
    const dom=await cdp.send('DOM.getDocument', {}, desktop);
    const input=await cdp.send('DOM.querySelector',{ nodeId:dom.root.nodeId,selector:'.ui-dialog input[name="file"]' },desktop);
    assert.ok(input.nodeId);
    await cdp.send('DOM.setFileInputFiles',{nodeId:input.nodeId,files:[file]},desktop);
    const started=performance.now();
    await press(desktop,'保存资料');
    const outcome=await until(async()=>{
      if(await rowIncludes(desktop,basename(file)))return 'published';
      if(await cdp.evaluate(desktop,"Boolean(document.querySelector('.upload-error'))"))return 'stage_rejected';
    },'original save '+basename(file),45000);
    return {outcome,ms:Math.round(performance.now()-started)};
  }
  async function nativeStage(bytes,fileName,title) {
    const response=await fetch(nativeHost.origin+'/api/native/files/stage',{
      method:'POST', headers:{Authorization:'Bearer '+nativeHost.capability,Origin:nativeHost.origin,
        'Content-Type':'application/octet-stream','X-Eremite-File-Metadata':encodeURIComponent(JSON.stringify({fileName,byteSize:bytes.length,title}))},body:bytes,
    });
    return {status:response.status,body:await response.json()};
  }
  async function viewer(file,kind) {
    const name=basename(file);
    await cdp.evaluate(desktop,"[...document.querySelectorAll('button.content-row')].find(row=>row.querySelector('strong')?.textContent === "+JSON.stringify(name)+").click()");
    const started=performance.now();
    await press(desktop,'快速预览');
    const selector=kind==='image'? "(()=>{const i=document.querySelector('.viewer-content img');return i?.complete&&i.naturalWidth===2800&&i.naturalHeight===2200;})()" :
      kind==='pdf'? "document.querySelector('.viewer-content')?.innerText.includes('1 / 2')" :
      "document.querySelector('.viewer-content')?.innerText.includes('文件超过安全预览上限')";
    await until(()=>cdp.evaluate(desktop,selector),'viewer '+name,30000);
    const previewMs=Math.round(performance.now()-started);
    let nextPageMs;
    if(kind==='pdf'){
      const start=performance.now();
      await press(desktop,'下一页');
      await until(()=>cdp.evaluate(desktop,"document.querySelector('.viewer-content')?.innerText.includes('2 / 2')"),'PDF next page');
      nextPageMs=Math.round(performance.now()-start);
      await press(desktop,'上一页');
      await until(()=>cdp.evaluate(desktop,selector),'PDF previous page');
    }
    await press(desktop,'关闭预览'); await press(desktop,'关闭详情');
    return {previewMs,nextPageMs};
  }
  if(!reproduce&&!viewerDeltaOnly) {
    const invalid=await nativeStage(readFileSync(files[0]),'invalid-title.jpg','x'.repeat(501));
    assert.equal(invalid.status,400);
    assert.equal(invalid.body.code,'offline_file_invalid_title');
  }
  for (const [index,file] of files.entries()) {
    if(reproduce&&index===2)break;
    const bytes=readFileSync(file), name=basename(file);
    const save=await saveFromInbox(file);
    if(reproduce){
      assert.equal(save.outcome,'stage_rejected');
      const rejected=await nativeStage(bytes,name,'');
      assert.equal(rejected.status,400);
      assert.equal(rejected.body.code,'offline_file_invalid_title');
      assert.equal(db.prepare('SELECT count(*) n FROM file_operations WHERE workspace_id=? AND file_name=?').get(workspaceId,name).n,0);
      const control=await nativeStage(bytes,'control-'+name,undefined);
      assert.equal(control.status,201,JSON.stringify(control.body));
      await until(()=>rowIncludes(desktop,'control-'+name),'HTTP same-size request without optional title published',45000);
      await press(desktop,'关闭');
      report.push({name,bytes:bytes.length,sha256:hash(bytes),browser:save.outcome,stageStatus:rejected.status,code:rejected.body.code,omittedTitleControl:control.status});
      continue;
    }
    assert.equal(save.outcome,'published');
    const [receipt]=db.prepare('SELECT i.id contentId,v.id versionId,o.state,o.declared_size,b.byte_size,b.sha256 FROM file_operations o JOIN content_items i ON i.id=o.content_id AND i.workspace_id=o.workspace_id JOIN file_assets a ON a.content_item_id=i.id AND a.workspace_id=i.workspace_id JOIN file_versions v ON v.id=a.current_version_id AND v.workspace_id=i.workspace_id JOIN file_blobs b ON b.id=v.blob_id AND b.workspace_id=i.workspace_id WHERE o.workspace_id=? AND i.title=?').all(workspaceId,name);
    const {contentId,versionId,...verified}=receipt;
    assert.deepEqual(verified,{state:'committed',declared_size:bytes.length,byte_size:bytes.length,sha256:hash(bytes)});
    const preview=await viewer(file,['image','limit','pdf'][index]);
    const started=performance.now();
    const response=await fetch(nativeHost.origin+'/api/native/files/remote?'+new URLSearchParams({contentId,versionId}),{headers:{Authorization:'Bearer '+nativeHost.capability}});
    assert.equal(response.status,200);
    const downloaded=Buffer.from(await response.arrayBuffer());
    assert.equal(downloaded.length,bytes.length);
    assert.equal(hash(downloaded),hash(bytes));
    report.push({name,bytes:bytes.length,sha256:hash(bytes),saveMs:save.ms,...preview,downloadMs:Math.round(performance.now()-started)});
  }
  let safeMarkdown = false, formattedDocx = false, streamingVideo = false;
  if (!reproduce) {
    const office = join(temporary, 'acceptance-layout.docx');
    const zip = new JSZip();
    for (const [part, text] of officeLayoutDocx) zip.file(part, text);
    writeFileSync(office, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
    assert.equal((await saveFromInbox(office)).outcome, 'published');
    await cdp.evaluate(desktop, "[...document.querySelectorAll('button.content-row')].find(row=>row.querySelector('strong')?.textContent === 'acceptance-layout.docx').click()");
    await press(desktop, '快速预览');
    try { formattedDocx = await until(() => cdp.evaluate(desktop, `(() => {
      const article = document.querySelector('.docx-structured-preview');
      const picture = article?.querySelector('img[alt="Synthetic sheet diagram"]');
      const anchor = article?.querySelector('td[rowspan="2"][colspan="2"]');
      const expected = document.createElement('div');
      expected.style.width = 'min(100%, 612pt)';
      return article?.querySelector('h2 .docx-run-1')?.textContent === 'Field notes' &&
        anchor?.textContent === 'Merged witness' && article.querySelectorAll('img').length === 3 &&
        picture?.naturalWidth === 1 && picture?.style.width === '80px' && article.style.width === expected.style.width &&
        picture.src.startsWith('data:image/png;base64,') && article.querySelector('.docx-inline-page-break') &&
        article.querySelector('img[alt="内嵌对象的静态预览"]')?.complete &&
        article.querySelector('.docx-object-placeholder') && !article.textContent.includes('Embedded package content') &&
        !article.textContent.includes('Hidden note');
    })()`), 'structured DOCX matches safe title and table in the Windows viewer'); }
    catch (error) {
      const row = db.prepare("SELECT id FROM content_items WHERE workspace_id=? AND title='acceptance-layout.docx'").get(workspaceId);
      const query='/api/files/preview?'+new URLSearchParams({contentId:row.id});
      const endpoint=await fetch(nativeHost.origin+'/api/native/query?'+new URLSearchParams({path:query}),{headers:{Authorization:'Bearer '+nativeHost.capability}});
      const value=await endpoint.json();
      const page=await cdp.evaluate(desktop,"document.querySelector('.viewer-content')?.innerText.slice(0,500)");
      const layout = await cdp.evaluate(desktop, `(() => {
        const article = document.querySelector('.docx-structured-preview');
        return article && { width: article.style.width, title: article.querySelector('h2')?.textContent,
          merged: article.querySelector('td[rowspan][colspan]')?.textContent,
          images: [...article.querySelectorAll('img')].map(({alt, naturalWidth, style}) => ({alt, naturalWidth, width:style.width})) };
      })()`);
      throw Error(error.message + ' ' + JSON.stringify({ status:endpoint.status, kind:value.kind, mode:value.previewMode, availability:value.availability, blocks:value.docxLayout?.length, layout, page }));
    }
    await press(desktop, '关闭预览'); await press(desktop, '关闭详情');
    if (process.env.EREMITE_TEST_VIDEO_FILE) {
      const video = join(temporary, 'acceptance-stream.webm');
      const sample = readFileSync(process.env.EREMITE_TEST_VIDEO_FILE);
      assert.ok(sample.length > 200 && sample.length < 16 * 1024 * 1024);
      writeFileSync(video, sample);
      assert.equal((await saveFromInbox(video)).outcome, 'published');
      await cdp.evaluate(desktop, "[...document.querySelectorAll('button.content-row')].find(row=>row.querySelector('strong')?.textContent === 'acceptance-stream.webm').click()");
      await press(desktop, '快速预览');
      await until(() => cdp.evaluate(desktop, 'document.querySelector(".viewer-content video")?.videoWidth === 80'), 'native streaming video resolves a decoded frame');
      streamingVideo = await cdp.evaluate(desktop, "new URL(document.querySelector('.viewer-content video').src).pathname.startsWith('/api/native/media/')");
      assert.equal(streamingVideo, true, 'browser uses the range-aware native media URL');
      await cdp.evaluate(desktop,"document.querySelector('.viewer-content video').currentTime = 1.2");
      await until(() => cdp.evaluate(desktop, "(() => { const video=document.querySelector('.viewer-content video'); return !video.seeking && video.readyState>=2 && Math.abs(video.currentTime-1.2)<0.1; })()"), 'Chromium seeks and decodes via the media route');
      await press(desktop, '关闭预览'); await press(desktop, '关闭详情');
    }
    const markdown = join(temporary, 'acceptance-notes.md');
    writeFileSync(markdown, '## Field notes\n\n| Site | State |\n| --- | --- |\n| Wharf | Checked |\n\n![Remote photo](https://example.test/photo.png)\n\n<strong id="ignored-markup">Raw HTML</strong>\n');
    assert.equal((await saveFromInbox(markdown)).outcome, 'published');
    await cdp.evaluate(desktop, "[...document.querySelectorAll('button.content-row')].find(row=>row.querySelector('strong')?.textContent === 'acceptance-notes.md').click()");
    await press(desktop, '快速预览');
    safeMarkdown = await until(() => cdp.evaluate(desktop, `(() => {
      const article = document.querySelector('.unified-markdown-reading');
      return article?.querySelector('h2')?.textContent === 'Field notes' &&
        article.querySelector('tbody')?.textContent.includes('Wharf') &&
        !article.querySelector('img, #ignored-markup');
    })()`), 'Workspace Markdown uses shared GFM and does not mount remote images or raw HTML');
    await press(desktop, '统计文本');
    try {
      await until(() => cdp.evaluate(desktop, 'document.querySelector(".unified-preview-actions")?.textContent.includes("个 Unicode 字符")'), 'native Viewer invokes the shared Host text Tool');
    } catch (error) {
      const signals = await cdp.evaluate(desktop, 'document.querySelector(".unified-preview-actions")?.textContent');
      throw new Error(error.message + ': ' + JSON.stringify({ signals, host: responseLog.filter(entry => entry.path === '/api/files/text-profile') }));
    }
    await press(desktop, '关闭预览');
    await press(desktop, '关闭详情');
  }
  console.log(JSON.stringify({test:reproduce?'file-acceptance-baseline':'file-acceptance',files:report,safeMarkdown,formattedDocx,streamingVideo,nativeHttp:responseLog.filter(entry=>entry.path==='/api/files/upload')}));
}

