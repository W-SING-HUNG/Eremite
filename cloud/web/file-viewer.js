const offlineImageTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);
const offlinePreviewLimit = 20 * 1024 * 1024;
const offlineTextLimit = 5 * 1024 * 1024;

// Keep only presentation data derived by the authenticated fixed-version inspection.
// No download URL, external resource, or executable content survives into the cache.
export function offlinePreviewSnapshot(file, preview) {
  if (preview?.availability !== 'ready' || preview.contentId !== file.contentId ||
      preview.versionId !== file.versionId || preview.sha256 !== file.sha256 ||
      preview.byteSize !== file.byteSize || preview.fileName !== file.fileName ||
      !Number.isSafeInteger(file.byteSize) || file.byteSize < 0 || file.byteSize > offlinePreviewLimit) return null;
  const { kind, detectedMimeType } = preview;
  const text = kind === 'text' || kind === 'markdown';
  const docx = kind === 'docx' && validDocxLayout(preview.docxLayout);
  if (text && (typeof preview.previewText !== 'string' || preview.previewText.length > offlineTextLimit)) return null;
  if (!text && !docx && !(kind === 'image' && offlineImageTypes.has(detectedMimeType)) &&
      !(kind === 'pdf' && detectedMimeType === 'application/pdf')) return null;
  return {
    contentId: file.contentId, versionId: file.versionId, fileName: file.fileName,
    byteSize: file.byteSize, kind, detectedMimeType, availability: 'ready',
    formatMismatch: preview.formatMismatch === true,
    ...(text ? { previewText: preview.previewText } : {}),
    ...(docx ? { docxLayout: preview.docxLayout } : {}),
  };
}

const wholeIn = (number, minimum, maximum) => Number.isInteger(number) && number >= minimum && number <= maximum;
const validPageWidth = page => page && wholeIn(page.width, 2880, 31680) &&
  wholeIn(page.left, 0, 4320) && wholeIn(page.right, 0, 4320) && page.width - page.left - page.right >= 1440;
function validDocxLayout(layout) {
  return Array.isArray(layout) && layout.length <= 400 && layout.every((block, index) => typeof block?.path === 'string' &&
    block.path.length <= 800 && Array.isArray(block.runs) && block.runs.length <= 3000 &&
    (block.page === undefined || index === 0 && validPageWidth(block.page)) &&
    (block.section === undefined || block.section && validPageWidth(block.section.page) &&
      typeof block.section.continuous === 'boolean') &&
    (block.indent === undefined || block.indent && typeof block.indent === 'object' &&
      Object.entries(block.indent).every(([key, n]) => ['start','end','firstLine','hanging'].includes(key) && wholeIn(n,0,4320))) &&
    (block.leading === undefined || block.leading && wholeIn(block.leading.line,120,2880) &&
      ['auto','exact','atLeast'].includes(block.leading.rule)) &&
    (block.rowSpan === undefined || wholeIn(block.rowSpan, 2, 400)) &&
    (block.mergedContinuation === undefined || block.mergedContinuation === true && !block.runs.length) &&
    (block.spacing === undefined || block.spacing && typeof block.spacing === 'object' &&
      Object.entries(block.spacing).every(([key, number]) => ['before','after'].includes(key) && wholeIn(number, 0, 2880))) &&
    block.runs.every(run => {
      if (typeof run?.text === 'string') return Number.isInteger(run.flags) && run.flags >= 0 && run.flags <= 7;
      if (run?.omittedObject === true || run?.pageMarker === true) return Object.keys(run).length === 1;
      const image = run?.image;
      return image && ['image/png','image/jpeg'].includes(image.mime) && typeof image.data === 'string' &&
        image.data.length <= 87400 && /^[A-Za-z0-9+/]+={0,2}$/u.test(image.data) &&
        wholeIn(image.width, 1, 1600) && wholeIn(image.height, 1, 1600) && image.width * image.height <= 1600000 &&
        (run.alt === undefined || typeof run.alt === 'string' && run.alt.length <= 240) &&
        (run.displayWidth === undefined || wholeIn(run.displayWidth, 1, 1600)) &&
        (run.object === undefined || run.object === true);
    })) &&
    new TextEncoder().encode(JSON.stringify(layout)).length <= 256 * 1024;
}

function renderDocx(article, blocks) {
  function sizePage(element, page) {
    const responsiveMargin = margin => `min(${margin / 20}pt, ${(100 * margin / page.width).toFixed(2)}%)`;
    element.style.width = `min(100%, ${page.width / 20}pt)`;
    element.style.paddingLeft = responsiveMargin(page.left);
    element.style.paddingRight = responsiveMargin(page.right);
  }
  if (blocks[0]?.page) sizePage(article, blocks[0].page);
  let section = article;
  const containers = new Map();
  const lists = new WeakMap();
  for (const block of blocks) {
    if (block.section) {
      section = document.createElement('section');
      section.className = block.section.continuous ? 'docx-section' : 'docx-section docx-new-section';
      sizePage(section, block.section.page);
      article.append(section);
      containers.clear();
    }
    let parent = section;
    let continuation = false;
    for (const match of block.path.matchAll(/\/tbl\[\d+\]\/tr\[\d+\]\/tc\[\d+\]/gu)) {
      const [table, row, cell] = match[0].slice(1).split('/');
      let key = block.path.slice(0, match.index);
      for (const [segment, tag] of [[table, 'table'], [row, 'tr'], [cell, 'td']]) {
        key += '/' + segment;
        if (!containers.has(key)) {
          lists.delete(parent);
          const element = document.createElement(tag);
          if (tag === 'td') {
            const directParagraph = block.path.slice(key.length).startsWith('/p[');
            if (directParagraph && block.mergedContinuation === true) { continuation = true; break; }
            const span = Number(/^gridSpan=(\d+);/u.exec(block.merge ?? '')?.[1]);
            if (span >= 2 && span <= 32) element.colSpan = span;
            if (directParagraph && block.rowSpan) element.rowSpan = block.rowSpan;
          }
          parent.append(element);
          containers.set(key, element);
        }
        parent = containers.get(key);
      }
      if (continuation) break;
    }
    if (continuation) continue;
    let tag = block.kind === 'heading' ? 'h' + Math.min(6, Math.max(1, Number(block.headingLevel) || 2)) : 'p';
    if (block.kind === 'list') {
      const key = JSON.stringify([block.list?.id, block.list?.level]);
      if (lists.get(parent)?.key !== key) {
        const node = document.createElement(block.list?.format === 'decimal' ? 'ol' : 'ul');
        parent.append(node);
        lists.set(parent, { key, node });
      }
      parent = lists.get(parent).node;
      tag = 'li';
    } else lists.delete(parent);
    const paragraph = document.createElement(tag);
    if (block.indent) {
      const { start = 0, end = 0, firstLine = 0, hanging = 0 } = block.indent;
      if (start || hanging) paragraph.style.marginInlineStart = 'min(' + Math.max(start, hanging) / 20 + 'pt, 28%)';
      if (end) paragraph.style.marginInlineEnd = 'min(' + end / 20 + 'pt, 28%)';
      if (firstLine || hanging) paragraph.style.textIndent = hanging
        ? 'max(-' + hanging / 20 + 'pt, -28%)' : 'min(' + firstLine / 20 + 'pt, 40%)';
    }
    if (block.leading) {
      const { line, rule } = block.leading;
      paragraph.style.lineHeight = rule === 'auto' ? String(Math.max(1, Math.min(line / 240, 6))) :
        'max(1em, ' + line / 20 + 'pt)';
    }
    const alignment = ['left', 'right', 'center', 'both'].includes(block.alignment) ? ' docx-align-' + block.alignment : '';
    paragraph.className = 'docx-paragraph' + alignment + (block.pageBreak === true ? ' docx-page-break' : '');
    if (block.spacing?.before !== undefined) paragraph.style.marginBlockStart = (block.spacing.before / 20) + 'pt';
    if (block.spacing?.after !== undefined) paragraph.style.marginBlockEnd = (block.spacing.after / 20) + 'pt';
    for (const run of block.runs) {
      if (run.pageMarker || run.omittedObject) {
        const marker = document.createElement('span');
        marker.className = run.pageMarker ? 'docx-inline-page-break' : 'docx-object-placeholder';
        marker.textContent = run.pageMarker ? '文档分页标记' : '内嵌对象无可用静态预览';
        paragraph.append(marker);
        continue;
      }
      if (run.image) {
        const image = document.createElement('img');
        image.alt = run.alt || (run.object ? '内嵌对象的静态预览' : '文档内嵌图片');
        image.width = run.image.width;
        image.height = run.image.height;
        if (run.displayWidth) image.style.width = run.displayWidth + 'px';
        image.src = `data:${run.image.mime};base64,${run.image.data}`;
        paragraph.append(image);
        continue;
      }
      const span = document.createElement('span');
      span.className = 'docx-run-' + run.flags;
      span.textContent = run.text;
      paragraph.append(span);
    }
    parent.append(paragraph);
  }
}

// Treat renderer dimensions as untrusted supplier output before canvas allocation.
export function boundedPdfScale(width,height){
  if(!Number.isFinite(width)||!Number.isFinite(height)||width<=0||height<=0||width>10000000||height>10000000)throw Error('PDF 页面尺寸无法安全渲染。');
  // Reserve the maximum integer-rounding margin before ceil() allocates pixels.
  return Math.min(1.5,8192/width,8192/height,Math.sqrt((8000000-16385)/(width*height)));
}
export function boundedPdfCanvas(viewport){
  const {width,height}=viewport??{};
  if(!Number.isFinite(width)||!Number.isFinite(height)||width<=0||height<=0||width>8192||height>8192)throw Error('PDF 画布尺寸超过安全预览范围。');
  const pixels={width:Math.ceil(width),height:Math.ceil(height)};
  if(pixels.width*pixels.height>8000000)throw Error('PDF 画布超过安全预览像素上限。');
  return pixels;
}
// Prefer the version descriptor, which survives HTTP framing changes.
export async function readPreviewBytes(response, current, expectedSize) {
  const contentLength = response.headers.get('content-length');
  const encoding = response.headers.get('content-encoding');
  const declared = contentLength === null ? null : Number(contentLength);
  const length = expectedSize ?? declared;
  if (response.status !== 200 || (encoding !== null && encoding !== 'identity') || !response.body ||
      (contentLength !== null && !/^(0|[1-9][0-9]{0,8})$/u.test(contentLength)) ||
      (length !== null && (!Number.isSafeInteger(length) || length < 0 || length > offlinePreviewLimit)) ||
      (declared !== null && declared !== length)) {
    await response.body?.cancel();
    throw Error('无法核对预览响应与文件版本长度。');
  }
  const reader = response.body.getReader();
  const output = length === null ? null : new Uint8Array(length), parts = [];
  let count = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!current() || count + value.byteLength > (length ?? offlinePreviewLimit)) throw Error('文件预览已取消或超过安全上限。');
      if (output) output.set(value, count); else parts.push(value);
      count += value.byteLength;
    }
    if (length !== null && count !== length) throw Error('预览原件读取不完整。');
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (output) return output;
  const data = new Uint8Array(count);
  let offset = 0;
  for (const part of parts) { data.set(part, offset); offset += part.byteLength; }
  return data;
}

// Render authenticated, bounded Host descriptors. No renderer writes a file or
// follows embedded URLs; all document strings enter the DOM as textContent.
export async function mountFilePreview(container, descriptor, {signal, isCurrent=()=>true, onError=()=>{}, onProgress=()=>{}, fetchContent=fetch}={}) {
  let disposed=false, failed=false, loading, pdf, worker, rendering, media, generation=0;
  const transfer = new AbortController();
  const current=()=>!disposed&&!failed&&!signal?.aborted&&isCurrent();
  const report=error=>{if(current()&&error.name!=='RenderingCancelledException')onError(error);};
  const add=(tag,text)=>{const element=document.createElement(tag);if(text!==undefined)element.textContent=String(text);container.append(element);return element;};
  const dispose=()=>{if(disposed)return;disposed=true;transfer.abort();generation++;rendering?.cancel();if(loading)void loading.destroy().catch(()=>{}).finally(()=>worker?.destroy());else worker?.destroy();if(media){media.removeAttribute('src');if(media.tagName==='VIDEO')media.load();}container.replaceChildren();signal?.removeEventListener('abort',dispose);};
  signal?.addEventListener('abort',dispose,{once:true});
  if(!current()){dispose();return dispose;}
  if(descriptor.availability!=='ready'){add('p',({unsupported:'此格式暂不支持浏览器预览。',too_large:'文件超过安全预览上限，可下载后查看。',corrupted:'文件格式或编码无法安全预览。'})[descriptor.availability]??'无法预览此文件。');return dispose;}
  if(descriptor.formatMismatch)add('p','检测到的文件格式与名称不一致；预览采用服务端检测结果。');
  try {
    if (descriptor.kind === 'docx' && validDocxLayout(descriptor.docxLayout)) {
      const article = add('article');
      article.className = 'docx-structured-preview';
      renderDocx(article, descriptor.docxLayout);
      return dispose;
    }
    if(['text','markdown','docx'].includes(descriptor.kind)) {
      if(descriptor.kind==='markdown')add('p','Markdown 安全源码预览；不加载外部图片或执行 HTML。');
      if(descriptor.kind==='docx')add('p','DOCX 纯文本预览；不加载嵌入对象、图片、链接或布局。');
      add('pre',descriptor.previewText);return dispose;
    }
    if(descriptor.kind==='archive'){
      add('p','仅显示目录；不会解压、进入嵌套压缩包或打开条目。');
      const list=add('ul');for(const entry of descriptor.entries){const row=document.createElement('li');row.textContent=(entry.unsafePath?'⚠ 可疑名称（仅显示） ':'')+entry.name+' · '+entry.uncompressedSize+' 字节';list.append(row);}return dispose;
    }
    if(descriptor.kind==='image'){media=add('img');media.alt=descriptor.fileName;media.src=descriptor.contentUrl;return dispose;}
    if(descriptor.kind==='video'){media=add('video');media.controls=true;media.playsInline=true;media.preload='metadata';media.addEventListener('error',()=>report(new Error('media_unavailable')));media.src=descriptor.contentUrl;return dispose;}
    if(descriptor.kind!=='pdf'){add('p','此格式暂不支持浏览器预览。');return dispose;}
    const notice=add('p','PDF 仅渲染页面，不执行脚本、注释、表单或外部资源。');
    const started = performance.now();
    let headersAt, bodyAt, workerAt;
    const original = (async () => {
      const response = await fetchContent(descriptor.contentUrl, { credentials:'same-origin', cache:'no-store', signal: transfer.signal });
      headersAt = performance.now();
      if (!current()) { await response.body?.cancel(); return null; }
      if (!response.ok) throw Object.assign(new Error('文件读取失败。'), { status: response.status });
      const bytes = await readPreviewBytes(response, current, descriptor.byteSize);
      bodyAt = performance.now();
      return bytes;
    })();
    const engine = import('./pdf.mjs').then(library => {
      if (!current()) return null;
      library.GlobalWorkerOptions.workerSrc = new URL('./pdf.worker.mjs', import.meta.url).href;
      worker = library.PDFWorker.create();
      void worker.promise.then(() => { workerAt = performance.now(); }).catch(() => {});
      return library;
    });
    const [data, library] = await Promise.all([original, engine]);
    if (!current() || !data || !library) return dispose;
    onProgress('parsing');
    loading = library.getDocument({data,worker,isEvalSupported:false,enableXfa:false,useSystemFonts:false,disableFontFace:true,disableAutoFetch:true,disableStream:true,stopAtErrors:true,maxImageSize:16000000,canvasMaxAreaInBytes:64*1024*1024,isOffscreenCanvasSupported:typeof OffscreenCanvas==='function',isImageDecoderSupported:false});
    pdf = await loading.promise;
    if(!current()){dispose();return dispose;}
    if(!Number.isSafeInteger(pdf.numPages)||pdf.numPages<1||pdf.numPages>10000)throw Error('PDF 页数超过安全预览范围。');
    const parsedAt = performance.now();
    onProgress('rendering');
    const controls=add('div'),previous=document.createElement('button'),caption=document.createElement('span'),next=document.createElement('button'),canvas=add('canvas');let pageNumber=1, pageReadyAt;
    previous.textContent='上一页';next.textContent='下一页';previous.type=next.type='button';controls.append(previous,caption,next);
    async function render(){
      const attempt=++generation;rendering?.cancel();previous.disabled=true;next.disabled=true;
      const page=await pdf.getPage(pageNumber);let task;
      if(pageReadyAt===undefined)pageReadyAt=performance.now();
      try{
        if(!current()||attempt!==generation)return;
        const original=page.getViewport({scale:1}),scale=boundedPdfScale(original.width,original.height);
        const viewport=page.getViewport({scale}),pixels=boundedPdfCanvas(viewport);
        canvas.width=pixels.width;canvas.height=pixels.height;
        task=page.render({canvasContext:canvas.getContext('2d'),viewport,annotationMode:0});rendering=task;
        await task.promise;
        if(!current()||attempt!==generation)return;
        caption.textContent=pageNumber+' / '+pdf.numPages;previous.disabled=pageNumber===1;next.disabled=pageNumber===pdf.numPages;notice.textContent='PDF 页面预览';
      }finally{if(rendering===task)rendering=null;page.cleanup();}
    }
    previous.addEventListener('click',()=>{pageNumber--;render().catch(report);});next.addEventListener('click',()=>{pageNumber++;render().catch(report);});
    await render();
    if (current()) {
      const finished = performance.now();
      try { performance.measure('eremite.pdf.first-page', { start: started, end: finished, detail: {
        responseMs: headersAt - started, readMs: bodyAt - headersAt, workerReadyMs: workerAt === undefined ? null : workerAt - started,
        parseMs: Math.max(0, parsedAt - Math.max(bodyAt, workerAt ?? bodyAt)), pageLookupMs: pageReadyAt - parsedAt, paintMs: finished - pageReadyAt, pageMs: finished - parsedAt,
      } }); } catch { /* Local timing is optional. */ }
    }
    return dispose;
  }catch(error){if(current()){container.replaceChildren();add('p','无法安全预览此文件，可尝试下载。');report(error);}
    failed = true; transfer.abort();
    if (loading) { void loading.destroy().catch(()=>{}).finally(()=>worker?.destroy()); loading = undefined; }
    else { worker?.destroy(); worker = undefined; }
    return dispose;}
}

