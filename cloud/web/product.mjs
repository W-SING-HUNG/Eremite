import { accessHeader, brandAssets, brandIcon, identityBackdrop, signatureMark, skyCanvas } from './brand.mjs';

const escape = value => value.replace(/[&<>"']/gu, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);

export function readPublicRelease(raw) {
  if (!raw) return null;
  try {
    if (raw.length > 4096) throw new Error();
    const release = JSON.parse(raw);
    if (Object.keys(release).sort().join(',') !== 'download,sha256,version' ||
        !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/u.test(release.version) || !/^[a-f0-9]{64}$/u.test(release.sha256)) throw new Error();
    const target = new URL(release.download);
    if (target.protocol !== 'https:' || target.username || target.password || target.search || target.hash ||
        !/\.(zip|msix)$/iu.test(target.pathname)) throw new Error();
    return Object.freeze({ version: release.version, sha256: release.sha256, download: target.href });
  } catch {
    throw Object.assign(new Error('cloud_public_release_invalid'), { code: 'cloud_public_release_invalid' });
  }
}

export function renderSupportPage(admin, release) {
  const title = admin ? '支持工作台' : '支持工单';
  const content = admin ? `<p id="metrics"></p><section id="case" hidden></section>` : `<p>支持团队将收到您提交的问题说明。请勿填写密码、恢复码或访问令牌。</p>
    <p id="ticket-access" hidden><a class="support-signin" href="/login">登录后提交工单</a></p>
    <form id="new-ticket" method="post" action="/api/support/tickets"><fieldset disabled><label>主题<input name="subject" required maxlength="120"></label><label>说明<textarea name="body" required maxlength="4000" rows="5"></textarea></label></fieldset><button disabled>提交工单</button></form>`;
  return { type: 'text/html; charset=utf-8', body: `<!doctype html>
  <html lang="zh-CN" data-operations="${admin ? 'true' : 'false'}" data-release="${release}">
  <head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${title} · Eremite</title><link rel="stylesheet" href="/assets/access.css">${brandAssets(release, { motion: true })}
  </head><body class="access-body support-body">
    ${accessHeader(release, `<a href="${admin ? '/admin' : '/help'}">${admin ? '运营管理' : '帮助中心'}</a><a id="support-access" href="/login">登录</a>`)}
    <main><h1>${title}</h1><p id="notice" role="status"></p>${content}
      <h2>工单记录</h2><section id="tickets"></section><button id="more" hidden>加载更多</button>
    </main>${identityBackdrop}<script src="/assets/support.js" defer></script>
  </body></html>` };
}

const registrationLink = '<a class="product-button primary" href="/register">创建账号</a>';
const siteTitles = { product: '跨设备个人信息管理软件', download: '下载 Eremite', help: 'Eremite 帮助中心' };
const tour = [
  {
    id: 'library', label: '资料库', icon: 'folder', name: '资料管理', terms: '资料库 搜索 文件夹 标签 专案 归档',
    summary: '按专案和标签整理文件、笔记与链接',
    title: '统一管理个人资料',
    description: '将文件和网页链接归入专案，使用文件夹和标签分类。您可以按名称搜索，也可以按资料类型或处理状态筛选。',
    image: 'eremite-product-hero.webp', alt: '资料库界面，按专案整理的文件和链接',
  },
  {
    id: 'viewer', label: '文件预览', icon: 'file', name: '文件预览', terms: 'PDF Word DOCX 文本 图片 历史 恢复',
    summary: '查看原件、文件信息与历史版本',
    title: '查看文档与版本记录',
    description: '直接预览 PDF、图片和文本，查看文件信息与历史版本。将指定版本保留在本机，离线时仍可查阅。',
    image: 'eremite-tour-viewer.webp', alt: '文件预览界面，正在阅读摄影笔记',
  },
  {
    id: 'actions', label: '行动台', icon: 'tasks', name: '任务管理', terms: '行动台 待办 关联 草稿 待确认 已完成',
    summary: '设置优先级和截止日期，跟进任务进度',
    title: '从资料创建待办事项',
    description: '将待办事项与原始资料关联，在行动台设置优先级和截止日期。按待确认、待办或已完成查看任务，随时返回相关文件。',
    image: 'eremite-tour-automation.webp', alt: '行动台界面，按优先级查看待办事项',
  },
];

function renderProductTour() {
  return `<div class="product-tour" data-product-tour>
    <div class="product-tour-bar">
      <div class="product-tour-tabs" data-tour-tabs hidden>${tour.map(item =>
        `<button type="button" id="tour-tab-${item.id}" data-tour-tab="${item.id}" aria-controls="tour-panel-${item.id}">${item.label}</button>`
      ).join('')}</div>
      <button class="product-zoom" type="button" data-tour-expand aria-haspopup="dialog" hidden>放大查看</button>
    </div>
    <div class="product-tour-window" role="group" aria-label="工作区实拍，使用示例资料">
    ${tour.map((item, index) => `<figure class="product-tour-panel" id="tour-panel-${item.id}" data-tour-panel>
      <picture>
        <source media="(width < 640px)" srcset="/assets/eremite-mobile-${item.id}.webp" width="560" height="1213">
        <img src="/assets/${item.image}" width="1440" height="940" alt="${item.alt}" ${index === 0 ? 'fetchpriority="auto"' : 'decoding="async"'}>
      </picture>
    </figure>`).join('')}
    </div>
    <dialog class="product-lightbox" data-tour-dialog aria-labelledby="tour-image-title">
      <div class="product-lightbox-bar">
        <h2 id="tour-image-title"></h2>
        <div class="preview-device" role="group" aria-label="选择预览设备">
          <button type="button" data-device="desktop">电脑</button>
          <button type="button" data-device="mobile">手机</button>
        </div>
        <form method="dialog"><button class="product-zoom" autofocus>关闭</button></form>
      </div>
      <div class="product-image-scroll" tabindex="0"><img width="1440" height="940" alt=""></div>
    </dialog>
  </div>`;
}

const glyphs = {
  search: '<circle cx="10.5" cy="10.5" r="7.5"/><path d="m16 16 5 5"/>',
  folder: '<path d="M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 9h18"/>',
  arrow: '<path d="M4 12h16m-6-6 6 6-6 6"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8ZM14 2v6h6M8 12h8m-8 4h5"/>',
  tasks: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="m6 10 1 1 2-2m-3 6 1 1 2-2m3-4h6m-6 5h6"/>',
  spark: '<path d="M10 3c0 6-2 9-8 9 6 0 8 3 8 9 0-6 2-9 8-9-6 0-8-3-8-9ZM19 2v6m-3-3h6"/>',
  shield: '<path d="m12 2 8 3v6c0 5-3 8-8 11-5-3-8-6-8-11V5Zm-4 9 3 3 5-5"/>',
  devices: '<rect x="2" y="4" width="16" height="12" rx="2"/><path d="M6 20h5m-2-4v4"/><rect x="14" y="9" width="8" height="13" rx="2" fill="var(--device-screen, white)"/>',
  export: '<path d="M12 3v12m-4-4 4 4 4-4M3 15v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-4"/>',
};
function icon(name) {
  return `<svg width="20" height="20" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" fill="none" aria-hidden="true">${glyphs[name]}</svg>`;
}

function startLink(enabled) {
  return enabled ? registrationLink : '<a class="product-button primary" href="/login">登录工作区</a>';
}

// All feature links lead to real sections. No account or search request is made.
function renderFeatureIndex() {
  const items = [
    ...tour.map(item => ({...item, href: '#features', tab: item.id})),
    { href: '#intelligence', icon: 'spark', name: 'AI 助手', summary: '围绕文件提问，汇总信息并核对来源', terms: 'Ask Eremite 总结 摘要 引用 模型 授权' },
    { href: '#uses', icon: 'folder', name: '专案管理', summary: '在专案内关联资料、行动与文件夹', terms: '项目 工作 归档' },
    { href: '#file-tools', icon: 'file', name: '文件工具', summary: '转换文件格式，合并、拆分或重排 PDF', terms: '提取 旋转 自动化' },
    { href: '#devices', icon: 'devices', name: '跨设备同步', summary: '在电脑与手机上访问工作区，支持离线查阅', terms: '网络 本机 下载 Windows 网页' },
    { href: '#control', icon: 'shield', name: '账号安全', summary: '管理登录验证、设备授权和数据导出', terms: '安全 密码 邮箱 双重验证 登录 隐私 账户' },
  ];
  return `<section class="feature-index" aria-label="产品功能速览" data-feature-index>
    <div class="index-panel">
      <div class="index-toolbar">
        <span>工作区预览</span>
        <label class="index-search" hidden>${icon('search')}
          <input type="search" placeholder="搜索产品功能" aria-label="搜索产品功能" aria-controls="feature-results" autocomplete="off" maxlength="60">
        </label>
      </div>
      <div class="index-matches">
      <p class="index-title" role="status" aria-atomic="true">主要功能</p>
      <nav id="feature-results" aria-label="查看功能介绍">
        ${items.map(({href, icon: symbol, name, summary, terms, tab}, index) =>
          `<a href="${href}" data-keywords="${terms || ''}"${tab ? ` data-feature="${tab}"` : ''}${index > 3 ? ' hidden' : ''}>
            <span class="index-icon">${icon(symbol)}</span>
            <span><strong>${name}</strong><small>${summary}</small></span>
            ${icon('arrow')}
          </a>`).join('')}
      </nav>
      <p class="index-empty" hidden>请尝试其他关键词，或<a href="/help">访问帮助中心</a>。</p>
      </div>
      <a class="index-preview" href="#features" data-feature="library" aria-label="浏览资料库与文件预览">
        <picture>
          <source media="(width < 640px)" srcset="/assets/eremite-mobile-library.webp" width="560" height="1213">
          <img src="/assets/eremite-product-hero.webp" width="1440" height="940" fetchpriority="high" alt="Eremite 资料库界面">
        </picture>
        <span>浏览工作区 ${icon('arrow')}</span>
      </a>
    </div>
  </section>`;
}

function renderIntelligence() {
  return `<section class="product-width product-essay product-ai" id="intelligence" aria-labelledby="assistant-title">
    <div class="essay-copy">
      <p class="site-eyebrow">${icon('spark')}Ask Eremite</p>
      <h2 id="assistant-title">文档问答与内容摘要</h2>
      <p>阅读文档时，您可以直接提问或提取要点。回复附有引用时，点击即可返回原始资料。</p>
      <p>AI 可以拟定任务并提出文件处理建议。您可以先审阅内容，再确认执行。</p>
      <p class="site-note">AI 功能需要已配置的模型服务。与问题相关的内容可能发送至该服务。读取 PDF 或 DOCX 正文前，系统会请求单次授权。</p>
      <a class="site-link" href="/help#offline-files">了解离线阅读 ${icon('arrow')}</a>
    </div>
    <figure class="answer-scene">
      <img loading="lazy" src="/assets/eremite-ask.webp" width="780" height="1110" alt="Ask Eremite 对话界面，演示如何离线查看摄影笔记">
      <figcaption>工作区实拍 · 对话内容为示例</figcaption>
    </figure>
  </section>`;
}

const workflows = [
  ['专案管理', '关联资料与待办事项', '为每个专案建立独立的文件夹结构。将文件、链接和行动归入专案，集中查看进度与相关记录。'],
  ['文档归档', '管理同一文件的多个版本', '更新文件时保留历史版本。需要恢复时，可将旧版本保存为新的当前版本，保留原有修订记录。'],
  ['文件处理', '转换文件格式，整理 PDF 页面', '在自动化中心选择文件，执行格式转换或 PDF 合并、拆分、提取、旋转与重排。处理结果另存为新文件。网页和手机端需连接已配置的 Windows 文件处理服务。'],
];

function renderWorkflows() {
  return `<section class="product-width product-essay product-uses" id="uses" aria-labelledby="uses-title">
    <div class="folio-art"><img loading="lazy" src="/assets/eremite-folios.webp" width="1536" height="1024" alt=""></div>
    <div class="essay-copy">
      <p class="site-eyebrow">工作区功能</p>
      <h2 id="uses-title">专案与文件管理</h2>
      <div class="product-faq use-cases">
        ${workflows.map(([name, title, description], index) => `<details name="workflows"${index === 2 ? ' id="file-tools"' : ''}${index === 0 ? ' open' : ''}>
          <summary>${name}</summary><div><h3>${title}</h3><p>${description}</p></div>
        </details>`).join('')}
      </div>
    </div>
  </section>`;
}

function renderAssurances() {
  return `<section class="product-width ownership" id="control" aria-labelledby="control-title">
    <div class="section-heading"><h2 id="control-title">账号安全与数据管理</h2></div>
    <div class="assurance-list">
      <article>${icon('shield')}<h3>登录与验证</h3><p>登录时使用邮箱验证码或已绑定的验证器核实身份。您可以在「账号与安全」中启用验证器并保存恢复码。</p></article>
      <article>${icon('devices')}<h3>设备授权</h3><p>查看登录会话和已授权设备，撤销不再使用的设备。离线设备重新联网后，撤销操作才会生效。</p></article>
      <article>${icon('export')}<h3>数据导出</h3><p>验证身份后，可导出已同步的工作区记录与保留的原件。请先同步其他设备上的最新修改。</p></article>
    </div>
  </section>`;
}

function renderQuestions() {
  return `<section class="product-width product-questions" aria-labelledby="question-title">
    <div><h2 id="question-title">常见问题</h2><a class="site-link" href="/help">访问帮助中心 ${icon('arrow')}</a></div>
    <div class="product-faq">
      <details><summary>可以在手机上使用吗？</summary><p>可以。使用手机浏览器登录网页版，即可打开与电脑端相同的私人工作区。支持安装的浏览器还可以将工作区添加到主屏幕。</p></details>
      <details><summary>没有网络时，哪些内容仍可使用？</summary><p>注册、首次登录和设备授权需要联网。完成首次同步后，可离线访问本机已保存的资料和文件版本。重新联网后，待同步的修改会自动提交。如遇冲突，您可以核对差异并决定保留哪些内容。</p></details>
      <details><summary>文件转换和 PDF 工具如何使用？</summary><p>从自动化中心选择文件。PDF 工具支持合并、拆分、提取、旋转与重排页面，处理结果另存为新文件。网页和手机端需要连接已配置的 Windows 文件处理服务。</p></details>
      <details><summary>AI 可以读取哪些资料？</summary><p>根据当前对话和选择的资料，系统可能会将对话历史及部分 TXT 或 Markdown 正文发送至已配置的模型服务。读取 PDF 和 DOCX 正文需要您单次授权。</p></details>
    </div>
  </section>`;
}

function renderOverview(registrationEnabled, version) {
  return `<div data-product-story>
    <section class="product-hero" data-scene="day" aria-labelledby="product-title">
      ${skyCanvas}
      <div class="product-width product-intro" data-motion-intro>
        <div class="intro-copy">
          <div class="product-signature">
            ${signatureMark(version)}
            <h1 id="product-title" data-motion-line lang="en">Eremite</h1>
          </div>
          <p class="intro-promise" data-motion-line>跨设备个人信息管理软件</p>
          <p class="product-lead" data-motion-line>在一个工作区整理文件、笔记和链接。借助 AI 提取要点，将资料关联到待办事项，在电脑和手机上继续处理。</p>
          <div class="product-actions" data-motion-line>${startLink(registrationEnabled)}<a class="product-explore" href="#features">查看产品功能</a></div>
          ${registrationEnabled ? '' : '<p class="product-availability" data-motion-line>暂未开放自助注册。</p>'}
        </div>
        ${renderFeatureIndex()}
      </div>
    </section>
    <section class="product-story" id="features" aria-labelledby="story-title">
      <div class="product-story-title section-heading">
        <p class="site-eyebrow">工作区导览</p>
        <h2 id="story-title">资料管理与任务跟进</h2>
        <p>从资料库打开笔记，核对文件版本，再到行动台跟进相关任务。</p>
      </div>
      ${renderProductTour()}
      <div class="product-chapters">
        ${tour.map((item, index) => `<article class="product-chapter" data-tour-chapter="${item.id}">
          <div class="product-chapter-copy">
            <div class="product-step" aria-hidden="true"><span>0${index + 1}</span><span class="product-step-line"></span><span>0${tour.length}</span></div>
            <p class="product-category">${item.label}</p><h3>${item.title}</h3><p>${item.description}</p>
          </div>
        </article>`).join('')}
      </div>
    </section>
  </div>
  ${renderIntelligence()}
  ${renderWorkflows()}
  <section class="product-cross-device product-width" id="devices" aria-labelledby="product-devices">
    <div class="product-device-art" aria-hidden="true">${signatureMark(version, 'device-trace')}</div>
    <div><h2 id="product-devices">跨设备同步与离线访问</h2><p>在 Windows 版或手机、电脑浏览器中登录同一账号，即可访问同一工作区。离线时可查看已保存到设备的文件版本，重新联网后自动同步修改。</p></div>
    <a class="product-button secondary" href="/download">下载与安装</a>
  </section>
  ${renderAssurances()}
  ${renderQuestions()}
  <section class="product-width product-end" aria-labelledby="start-title">
    <h2 id="start-title">开始使用 Eremite</h2>
    <div class="product-actions">${startLink(registrationEnabled)}<a class="site-link" href="/download">查看可用版本 ${icon('arrow')}</a></div>
  </section>`;
}

function renderPageHeading(title, summary) {
  return `<div class="product-hero-copy" data-scene="day">
    ${skyCanvas}
    <h1>${title}</h1><p class="product-lead">${summary}</p>
  </div>`;
}

function renderHelp() {
  return `${renderPageHeading('帮助中心', '账号管理、资料同步与技术支持')}
    <div class="product-support-layout">
    <section class="product-panel product-faq" aria-labelledby="frequent-questions">
      <h2 id="frequent-questions">常见问题</h2>
      <details id="install-web"><summary>如何在手机上添加 Eremite？</summary><p>在手机浏览器中打开网页版，在分享菜单或浏览器菜单中选择「添加到主屏幕」或「安装应用」。如果没有此选项，可直接使用浏览器访问。</p></details>
      <details id="file-service"><summary>为什么文件转换或 PDF 工具不可用？</summary><p>网页和手机端需要已配置的 Windows 文件处理服务。请确认设备已联网，并检查自动化中心的工具状态。若服务尚未启用，可提交工单咨询。</p></details>
      <details id="offline-files"><summary>如何离线查看文件？</summary><p>联网登录后，预览所需的文件版本，选择「保留此版本供离线使用」。保存完成后，即可在当前设备上离线打开。</p></details>
      <details><summary>设备离线后如何恢复同步？</summary><p>请连接网络，使用原账号登录并解锁本机工作区。如果设备授权已撤销，请先导出尚未同步的修改，再重新授权。</p></details>
      <details><summary>如何重置密码？</summary><p><a href="/recover">前往密码重置页面</a>，填写账号绑定的邮箱地址，再按照邮件指引完成身份验证。</p></details>
      <details><summary>如何导出资料和原件？</summary><p><a href="/account/export">在账号设置中导出工作区</a>。下载完成后，请确认解压后的文件夹中包含完整性记录 complete.json。</p></details>
      <details><summary>如何减少动态效果？</summary><p>网站和工作区会遵循设备的动态效果设置。您也可以在当前标签页暂停背景动画。</p>
        <label class="motion-preference"><input type="checkbox" data-reduce-background>暂停背景动画</label></details>
    </section>
    <section class="product-panel product-feedback" aria-labelledby="feedback-title">
      <h2 id="feedback-title">联系支持团队</h2>
      <p>登录后可提交问题、查看处理进度和支持团队的回复。</p>
      <a class="product-button primary" href="/support">提交或查看工单</a>
      <details class="feedback-draft"><summary>保存问题说明到本机</summary>
        <p>仅下载文本文件，不会提交给支持团队。请勿填写密码或验证码。</p>
      <form id="feedback" method="dialog"><label for="feedback-details">问题描述与重现步骤</label><textarea id="feedback-details" name="details" required maxlength="4000" rows="4"></textarea><button class="product-button secondary">下载问题说明</button></form>
      </details>
    </section></div>
    <script src="/assets/product-feedback.js" defer></script>`;
}

function renderDownload(release) {
  return `${renderPageHeading('下载 Eremite', '在不同设备上访问同一个私人工作区。')}
    <div class="product-platforms">
      <section class="product-panel product-windows" aria-labelledby="windows-title"><svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-monitor platform-icon" aria-hidden="true"><rect width="20" height="14" x="2" y="3" rx="2"></rect><line x1="8" x2="16" y1="21" y2="21"></line><line x1="12" x2="12" y1="17" y2="21"></line></svg><h2 id="windows-title">Windows</h2>
        <p>适用于 Windows x64 电脑。首次登录和设备授权需要联网。</p>
        ${release ? `<p>Windows x64 · 版本 ${escape(release.version)}</p>
          <a class="product-button primary" href="${escape(release.download)}">下载 Windows x64 ${escape(release.version)}</a>
          <details class="product-checksum"><summary>查看 SHA-256 校验值</summary><code>${release.sha256}</code></details>`
        : '<p>Windows 版暂未开放下载。您可以先使用网页版。</p>'}
      </section>
      <section class="product-panel product-browser" aria-labelledby="web-title"><svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-panels-top-left platform-icon" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"></rect><path d="M3 9h18"></path><path d="M9 21V9"></path></svg><h2 id="web-title">网页与移动设备</h2>
        <p>无需下载安装。在电脑或手机的浏览器中登录，即可访问同一工作区。</p>
        <a class="product-button primary" href="/login">打开网页版</a>
        <a class="site-link" href="/help#install-web">添加到手机主屏幕 ${icon('arrow')}</a>
      </section>
    </div>
    <section class="product-install-info" aria-labelledby="prepare-title">
      <h2 id="prepare-title">使用前须知</h2>
      <dl>
        <div><dt>离线查看</dt><dd>请在联网时将所需文件版本保留在当前设备。<a href="/help#offline-files">了解离线访问</a></dd></div>
        <div><dt>文件处理</dt><dd>网页和手机端的格式转换与 PDF 工具需要已配置的 Windows 文件处理服务。<a href="/help#file-service">查看使用条件</a></dd></div>
      </dl>
    </section>`;
}

export function renderProductPage(asset, release, { registrationEnabled = false, version = 'source-tree' } = {}) {
  const product = asset === 'product';
  const brand = `<a class="product-brand" href="/product">${brandIcon(version)}Eremite</a>`;
  const title = siteTitles[asset] ?? siteTitles.download;
  const target = product ? '' : '/product';
  const content = product ? renderOverview(registrationEnabled, version) : asset === 'help' ? renderHelp() : renderDownload(release);
  return { type: 'text/html; charset=utf-8', body: `<!doctype html>
  <html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta name="description" content="在 Eremite 整理文件、笔记和链接，按专案管理资料，借助 AI 核对来源并跟进行动。在 Windows、网页和手机浏览器间同步。"><title>${title} · Eremite</title>
    <link rel="stylesheet" href="/assets/product.css">
    ${product ? `<link rel="preload" href="/assets/release/${version}/mark.svg" as="image">` : ''}
    ${brandAssets(version, { motion: true })}
    ${product ? '<script src="/assets/product-motion.js" defer></script>' : ''}
    <script src="/assets/product-tour.js" ${product ? 'data-home' : 'defer'}></script>
  </head><body${product ? ' class="product-home"' : ''}>
    <a class="product-skip" href="#page-content">跳到主要内容</a>
    <header class="product-header"><div class="product-width product-nav-layout">${brand}
      <button class="product-nav-toggle" type="button" aria-expanded="false" aria-controls="product-navigation" hidden>菜单</button>
      <nav class="product-nav" aria-label="产品导航" id="product-navigation">
        <a href="${target}#features">产品功能</a>
        <a href="${target}#intelligence">AI 助手</a>
        <a href="${target}#uses">专案与文件</a>
        <a href="${target}#control">账号与数据</a>
        <a href="/download"${asset === 'download' ? ' aria-current="page"' : ''}>下载</a>
        <a href="/help"${asset === 'help' ? ' aria-current="page"' : ''}>帮助中心</a>
      </nav>
      <div class="product-nav-actions"><a class="product-button secondary" href="/login">登录</a>${registrationEnabled ? registrationLink : ''}</div>
    </div></header>
    <main id="page-content" tabindex="-1"${product ? '' : ' class="product-subpage"'}>${content}</main>
    <footer class="product-footer"><div class="product-width product-footer-layout">
      <div>${brand}<p>跨设备个人信息管理软件</p></div>
      <nav aria-label="页脚导航">
        <div><strong>产品</strong><a href="${target}#features">工作区导览</a><a href="${target}#intelligence">AI 助手</a><a href="${target}#uses">专案与文件</a></div>
        <div><strong>访问</strong><a href="/login">登录</a><a href="/download">下载与安装</a><a href="${target}#devices">跨设备使用</a></div>
        <div><strong>支持</strong><a href="/help">帮助中心</a><a href="/recover">找回密码</a><a href="/support">支持工单</a></div>
      </nav>
    </div></footer>
  </body></html>` };
}
