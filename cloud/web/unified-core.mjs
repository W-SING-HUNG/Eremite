const { createElement: h, useEffect, useMemo, useRef, useState } = globalThis.React;
const labels = { projects: '专案与文件夹', actions: '行动台', tags: '标签', search: '搜索', trash: '回收站', ai: 'AI 对话', automation: '自动化中心' };
const tableForType = { automation: 'automation_runs', content: 'content_items', action: 'actions', project: 'projects', folder: 'folders' };
export const workspaceViews = [['library', '资料库'], ...Object.entries(labels)];
export const replicaRows = (state, table) => Object.values(state?.rows ?? {}).filter(entry => entry.table === table).map(entry => entry.row);
const titleOf = row => row?.title ?? row?.name ?? row?.target_name_snapshot ?? row?.automation_key ?? '';
const button = (text, onClick, disabled = false, extra = {}) => h('button', { type: 'button', className: 'quiet-button', onClick: event => { try { onClick?.(event)?.catch?.(() => {}); } catch {} }, disabled, ...extra }, text);

const quickTypes = {
  content_items: ['library', '资料'], actions: ['actions', '行动'], projects: ['projects', '专案'],
};
const normalizeQuery = value => value.normalize('NFKC').toLocaleLowerCase('zh-CN');

// Inspect the unlocked replica only. Results never outlive the dialog.
function quickMatches(state, key) {
  if (!state || !key) return [];
  const matches = [];
  for (const {table, row} of Object.values(state.rows ?? {})) {
    if (!Object.hasOwn(quickTypes, table) || !row) continue;
    const title = titleOf(row);
    const normalized = normalizeQuery(title);
    const at = normalized.indexOf(key);
    if (at < 0 || !visibleInWorkspace(row, table, state)) continue;
    const rank = normalized === key ? 0 : at === 0 ? 1 : 2;
    const updated = row.updated_at ?? '';
    const [view, kind] = quickTypes[table];
    const next = matches.findIndex(item => rank < item.rank || (rank === item.rank && updated > item.updated));
    if (next < 0 && matches.length === 5) continue;
    matches.splice(next < 0 ? matches.length : next, 0, {view, kind, title, rank, updated, id:row.id});
    if (matches.length > 5) matches.pop();
  }
  return matches;
}

export function WorkspaceCommands({ navigate, search, icon, state, openMatch, shortcuts = [] }) {
  const dialog = useRef(null), input = useRef(null), returnFocus = useRef(null);
  const [filter, setFilter] = useState('');
  useEffect(() => {
    const open = event => {
      if (!dialog.current || document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return false;
      returnFocus.current = event.type === 'eremite:open-command' ? event.target : document.activeElement;
      setFilter('');
      dialog.current.showModal();
      input.current?.focus();
      return true;
    };
    const shortcut = event => {
      if (!event.defaultPrevented && !event.isComposing && !event.repeat && !event.altKey && !event.shiftKey &&
          (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && open(event)) event.preventDefault();
    };
    window.addEventListener('keydown', shortcut);
    window.addEventListener('eremite:open-command', open);
    return () => {
      window.removeEventListener('keydown', shortcut);
      window.removeEventListener('eremite:open-command', open);
    };
  }, []);
  const value = filter.trim();
  const key = normalizeQuery(value);
  const matches = useMemo(() => quickMatches(state, key), [state, key]);
  const commands = shortcuts.filter(item => !key || normalizeQuery(item.title).includes(key));
  const options = workspaceViews.filter(([name, label]) => !key || normalizeQuery(name + ' ' + label).includes(key));
  function restoreFocus() {
    const target = returnFocus.current;
    returnFocus.current = null;
    if (target?.isConnected) target.focus({ preventScroll:true });
  }
  const close = () => { dialog.current?.close(); restoreFocus(); };
  const run = action => {
    close();
    action();
  };
  return h('dialog', { ref: dialog, className: 'unified-command-dialog', 'aria-labelledby': 'unified-command-title',
    onClose: event => {
      // The dialog may have reopened before the previous close event runs.
      if (event.currentTarget.open) return;
      setFilter('');
      restoreFocus();
    },
    onCancel: event => { event.preventDefault(); close(); },
    onKeyDown: event => {
      if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.metaKey || event.ctrlKey) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const items = [input.current, ...dialog.current.querySelectorAll('li button')];
      const current = items.indexOf(event.target);
      if (current < 0 || items.length < 2) return;
      event.preventDefault();
      const index = (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[index].focus({preventScroll:true});
      items[index].scrollIntoView({block:'nearest'});
    } },
    h('header', null, h('h2', { id: 'unified-command-title' }, '搜索与跳转'), button(h(icon, { view: 'close' }), close, false, { 'aria-label': '关闭命令', title: '关闭命令' })),
    h('form', { onSubmit: event => { event.preventDefault(); if (value) run(() => search(value)); } },
      h('label', null, h(icon, { view: 'search' }), h('input', { ref: input, name: 'command-search', type: 'search', value: filter,
        'aria-label': '查找工作区入口或搜索资料', placeholder: '搜索资料、专案和行动',
        maxLength: 160, onChange: event => setFilter(event.currentTarget.value) })),
      value && h('button', { type: 'submit', className: 'primary-button' }, `搜索“${value}”`)),
    key && h('p', {className:'command-caption', role:'status'}, matches.length
      ? '匹配的标题' : options.length || commands.length ? '工作区入口' : '未找到匹配的标题。可在工作区中继续搜索。'),
    matches.length > 0 && h('ul', { 'aria-label':'匹配的标题', className:'command-results' }, matches.map(item =>
      h('li', { key:item.view + ':' + item.id }, button([
        h(icon, { key:'icon', view:item.view }), h('strong', { key:'title' }, item.title),
        h('small', { key:'kind' }, item.kind),
      ], () => run(() => openMatch(item)))))),
    commands.length > 0 && h('ul', { 'aria-label':'快捷操作', className:'command-results' }, commands.map(item =>
      h('li', { key:item.title }, button([
        h(icon, { key:'icon', view:item.view }), h('strong', { key:'title' }, item.title),
        h('small', { key:'kind' }, item.tool ? '工具' : '创建'),
      ], () => run(item.invoke), item.disabled)))),
    options.length > 0 && h('ul', { 'aria-label': '工作区入口' }, options.map(([name, label]) =>
      h('li', { key: name }, button([h(icon, { key: 'icon', view: name }), label], () => run(() => navigate(name)), false, { 'aria-label': `前往${label}` })))),
    h('footer', null, '↑ ↓ 选择', h('span', null, 'Enter 确认'), h('span', null, 'Esc 关闭')));
}

const visibilityIndexes = new WeakMap();
export function visibleInWorkspace(row, table, state) {
  if (!state || row.trashed_at) return false;
  let index = visibilityIndexes.get(state);
  if (!index) {
    index = {
      projects: new Map(replicaRows(state, 'projects').map(project => [project.id, project])),
      folders: new Map(replicaRows(state, 'folders').map(folder => [folder.id, folder])),
    };
    visibilityIndexes.set(state, index);
  }
  if (row.project_id && index.projects.get(row.project_id)?.trashed_at) return false;
  let parent = table === 'folders' ? row.parent_id : row.folder_id;
  const seen = new Set();
  while (parent) {
    if (seen.has(parent)) return false;
    seen.add(parent);
    const folder = index.folders.get(parent);
    if (!folder || folder.trashed_at) return false;
    parent = folder.parent_id;
  }
  return true;
}

function Confirm({ label, detail, disabled, run, destructive = true }) {
  const actionClass = destructive ? 'danger-button' : 'primary-button';
  const [confirm, setConfirm] = useState(false);
  return confirm ? h('div', { className: 'dialog-actions', role: 'group', 'aria-label': label },
    h('p', null, detail), button('取消', () => setConfirm(false), disabled),
    button('确认' + label, async () => { try { await run(); setConfirm(false); } catch {} }, disabled, { className: actionClass })) :
    button(label, () => setConfirm(true), disabled, { className: destructive ? actionClass : 'quiet-button' });
}

export function FileReadOnly({ row, query, fetchOriginal, cachedPreview, fetchCachedOriginal, pin, online, versionId, mode, zoom = 1, onImageReady, MarkdownContent, mediaSource }) {
  const readOriginal = online ? fetchOriginal : fetchCachedOriginal;
  const target = useRef(null), generation = useRef(0);
  const [failure, setFailure] = useState(''), [descriptor, setDescriptor] = useState(null), [pinState, setPinState] = useState('');
  const [retry, setRetry] = useState(0), [loading, setLoading] = useState(true), [stage, setStage] = useState('正在读取文件信息…');
  const [profile, setProfile] = useState(null);
  useEffect(() => {
    const current = ++generation.current, abort = new AbortController(); let dispose, previewUrl;
    setFailure(''); setDescriptor(null); setPinState(''); setProfile(null); setLoading(true); setStage('正在读取文件信息…');
    if (target.current) target.current.scrollTop = 0;
    (async () => {
      try {
        const value = online
          ? await query('/api/files/preview?' + new URLSearchParams({ contentId: row.id, ...(versionId ? { versionId } : {}) }), abort.signal)
          : await cachedPreview(row.id, versionId);
        if (value.contentId !== row.id || (versionId && value.versionId !== versionId)) throw Error('preview_version_mismatch');
        if (generation.current !== current || abort.signal.aborted) return;
        if (mode && (value.kind !== 'image' || value.availability !== 'ready' ||
          (mode === 'thumbnail' && value.byteSize > 2 * 1024 * 1024))) {
          if (mode === 'inspector') setFailure('无法直接预览此图片，可打开文件预览查看详情。');
          return;
        }
        setDescriptor(value);
        if (MarkdownContent && value.kind === 'markdown' && value.availability === 'ready' && typeof value.previewText === 'string') return;
        setStage(value.kind === 'pdf' ? '正在读取 PDF 原件…' : '正在打开文件…');
        const viewer = await import('./file-viewer.js');
        if (generation.current !== current || abort.signal.aborted) return;
        if (online && value.kind === 'video' && value.availability === 'ready' && mediaSource) {
          value.contentUrl = await mediaSource(row.id, value.versionId, abort.signal);
          if (generation.current !== current || abort.signal.aborted) return;
        }
        if (readOriginal && value.availability === 'ready' && ['pdf', 'image'].includes(value.kind)) {
          // Fixed-version native previews use the authenticated loopback bridge.
          // PDF's existing reader remains bounded. Media receives only a safe MIME.
          if (value.kind !== 'pdf') {
            const type = ['image/png','image/jpeg','image/webp'];
            if (!type.includes(value.detectedMimeType) || !Number.isSafeInteger(value.byteSize) || value.byteSize > 20 * 1024 * 1024) {
              setFailure('该文件可下载，超出本机页面的安全预览范围。');
              return;
            }
            const read = await readOriginal(row.id, value.versionId, abort.signal);
            const bytes = await viewer.readPreviewBytes(read, () => generation.current === current && !abort.signal.aborted, value.byteSize);
            if (generation.current !== current || abort.signal.aborted) return;
            previewUrl = URL.createObjectURL(new Blob([bytes], { type: value.detectedMimeType }));
            value.contentUrl = previewUrl;
          }
        }
        dispose = await viewer.mountFilePreview(target.current, value, { signal: abort.signal, isCurrent: () => generation.current === current,
          ...(readOriginal ? { fetchContent: (_path, options) => readOriginal(row.id, value.versionId, options.signal) } : {}),
          onProgress: step => { if (generation.current === current) setStage(step === 'rendering' ? '正在绘制 PDF 首页…' : '正在加载 PDF 页面…'); },
          onError: () => { if (generation.current === current) setFailure('无法安全预览此文件，可下载后查看。'); } });
        const image = target.current?.querySelector('img');
        if (image && value.kind === 'image') {
          await image.decode();
          if (previewUrl && current === generation.current && !abort.signal.aborted) {
            onImageReady?.({ contentId: row.id, versionId: value.versionId, url: previewUrl });
          }
        }
      } catch {
        if (!abort.signal.aborted) setFailure(online ? '文件当前不可读取，请检查登录与网络后重试。' : '此固定版本未保存到本机或无法验证。请联网保留该版本后再离线查看。');
      } finally {
        if (generation.current === current && !abort.signal.aborted) setLoading(false);
      }
    })();
    return () => {
      generation.current++;
      abort.abort();
      dispose?.();
      if (previewUrl) {
        onImageReady?.(null);
        URL.revokeObjectURL(previewUrl);
      }
    };
  }, [row.id, row.revision, online, versionId, retry, mode, onImageReady, MarkdownContent, mediaSource]);
  if (mode) return h('div', { className: 'unified-inline-image unified-inline-image--' + mode, 'aria-hidden': mode === 'thumbnail' || undefined },
    h('div', { ref: target, className: 'unified-inline-image-media' }),
    mode === 'inspector' && loading && h('p', { role: 'status' }, '正在读取图片…'),
    mode === 'inspector' && failure && h('p', null, failure));
  const markdown = MarkdownContent && descriptor?.kind === 'markdown' && descriptor.availability === 'ready' && typeof descriptor.previewText === 'string';
  const canProfile = online && descriptor?.availability === 'ready' && /\.(?:txt|md|markdown)$/iu.test(descriptor.fileName);
  return h('section', { className: 'viewer-content', 'aria-label': '文件只读预览' },
    h('div', { className: 'unified-preview-stage' },
      loading && h('p', { role: 'status', className: 'unified-preview-load' }, stage),
      h('div', { className: 'unified-preview-canvas', tabIndex: 0, 'aria-label': '只读文件画布', 'aria-busy': loading },
        h('div', { ref: target, className: 'unified-preview-media', 'data-kind': descriptor?.kind, hidden: Boolean(markdown),
          'data-zoomed': zoom > 1 || undefined, style: { '--preview-zoom': zoom } }),
        markdown && h('article', { className: 'unified-markdown-reading' }, h(MarkdownContent, { source: descriptor.previewText })))),
    h('div', { className: 'unified-preview-actions' },
    failure && h('div', { className: 'unified-preview-error', role: 'alert' },
      h('p', null, failure), button('重试预览', () => setRetry(value => value + 1))),
    pinState && h('p', { role: 'status' }, pinState === 'pending' ? '正在保留固定版本…' : pinState),
    !online && descriptor && h('p', { role: 'status' }, '离线副本 · 固定版本'),
    canProfile && button('统计文本', async () => {
      const current = generation.current;
      setProfile('正在统计文本…');
      try {
        const stats = await query('/api/files/text-profile?' + new URLSearchParams({ contentId: row.id, versionId: descriptor.versionId }));
        if (generation.current === current && stats.versionId === descriptor.versionId) {
          setProfile(`${stats.lines} 行 · ${stats.codePoints} 个 Unicode 字符 · ${stats.byteSize} 字节 · ${stats.encoding}`);
        }
      } catch { if (generation.current === current) setProfile('无法统计当前版本的文本。'); }
    }, profile === '正在统计文本…'),
    profile && h('p', { role: 'status' }, profile),
    online && descriptor && pin && button('保留此版本供离线使用', async () => {
      const current = generation.current;
      setPinState('pending');
      try {
        const entry = await pin(row.id, descriptor.versionId);
        if (generation.current === current) setPinState(entry.preview ? '已保留，可离线查看此版本。' : '已保留原件，可离线下载。');
      } catch { if (generation.current === current) setPinState('未能保留此版本，请检查设备授权、网络和存储空间。'); }
    }, pinState === 'pending'),
    descriptor && (readOriginal ? button('下载原件', async () => {
      const current = generation.current;
      try {
        const response = await readOriginal(row.id, descriptor.versionId);
        const bytes = await response.blob();
        if (!target.current || generation.current !== current) return;
        const url = URL.createObjectURL(bytes);
        Object.assign(document.createElement('a'), { href: url, download: descriptor.fileName }).click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } catch { setFailure('未能下载原件，请核对设备授权与网络。'); }
    }) : online && h('a', { className: 'quiet-button', href: '/api/files/download?' + new URLSearchParams({ contentId: row.id, ...(descriptor.versionId ? { versionId: descriptor.versionId } : {}) }), download: '' }, '下载原件')),
    ));
}

export function DraftCommand({ row, executeDrafts, disabled }) {
  return h(Confirm, { label: '生成行动草稿', detail: '使用当前资料的标题和关联关系生成待确认行动。', disabled, run: () => executeDrafts(row), destructive: false });
}

const conflictValues = {
  inbox: '待整理', processed: '已整理', archived: '已归档', draft: '待确认',
  active: '进行中', done: '已完成', cancelled: '已取消', high: '高', normal: '普通', medium: '中', low: '低',
};

export function SyncConflict({ comparison, restored, disabled, reapply, keepServer, projectName }) {
  const [selected, setSelected] = useState([]);
  const valueText = value => value === null || value === undefined || value === '' ? '空白' : String(value);
  const display = (field, value) => {
    if (field.key === 'projectId') return value === null ? '未分配专案' : projectName(value) ?? '专案不可用';
    return ['status', 'priority'].includes(field.key) && Object.hasOwn(conflictValues, value) ? conflictValues[value] : valueText(value);
  };
  return h('section', { className: 'unified-conflict', 'aria-labelledby': 'unified-conflict-heading' },
    h('h2', { id: 'unified-conflict-heading' }, '核对待同步修改'),
    h('p', { role: 'status' }, restored
      ? '服务器已从备份恢复。本机修改已保留，请核对当前资料后再决定如何处理。'
      : '服务器未接受这项修改。此修改处理后，其余操作会继续同步。'),
    comparison && h('p', null, comparison.name ? `${comparison.label} · ${comparison.name}` : comparison.label),
    comparison && comparison.revision !== null && h('fieldset', { disabled },
      h('legend', null, comparison.canReapply ? '选择要重新提交的本机字段' : '比较本机修改与服务器版本'),
      comparison.fields.filter(field => field.differs).map(field => h('div', { key: field.key, className: 'unified-conflict-field' },
        comparison.canReapply ? h('label', null, h('input', { type: 'checkbox', checked: selected.includes(field.key), onChange: event => {
          const checked = event.currentTarget.checked;
          setSelected(before => checked ? [...before, field.key] : before.filter(key => key !== field.key));
        } }), field.label) : h('strong', null, field.label),
        h('dl', null, h('div', null, h('dt', null, '服务器版本'), h('dd', null, display(field, field.server))),
          h('div', null, h('dt', null, '本机修改'), h('dd', null, display(field, field.local))))))),
    h('div', { className: 'dialog-actions' },
      button('采用服务器版本，保留本机记录', keepServer, disabled),
      comparison?.canReapply && button('重新提交所选字段', () => reapply(selected), disabled || selected.length === 0, { className: 'primary-button' })));
}

export function WorkspaceSearch({ state, query, online, onOpen, searchForm, initialSearch, header: Header }) {
  const [search, setSearch] = useState({ query: '', items: [], nextCursor: null, message: '' });
  const searchGeneration = useRef(0);
  async function runSearch(fields, more = false) {
    const sequence = ++searchGeneration.current;
    const filters = more ? search.filters : Object.fromEntries(
      ['projectId', 'folderId', 'tagId'].flatMap(key => fields.get(key) ? [[key, String(fields.get(key))]] : []),
    );
    const text = more ? search.query : String(fields.get('q') ?? '').trim();
    if (!text && !filters.tagId) {
      setSearch({ query: '', items: [], nextCursor: null, message: '请输入搜索内容或选择标签。' });
      return;
    }
    if (!online) {
      const byFolder = new Map(replicaRows(state, 'folders').map(row => [row.id, row]));
      const includesFolder = start => {
        const seen = new Set();
        let id = start;
        while (id && !seen.has(id)) {
          if (id === filters.folderId) return true;
          seen.add(id);
          id = byFolder.get(id)?.parent_id;
        }
        return false;
      };
      const references = {
        content: ['content_item_tags', 'content_item_id'],
        action: ['action_tags', 'action_id'],
        automation: ['automation_run_tags', 'automation_run_id'],
      };
      const tagged = new Map(Object.entries(references).map(([type, [table, key]]) => [type,
        new Set(replicaRows(state, table).filter(row => row.tag_id === filters.tagId).map(row => row[key]))]));
      const allowed = (row, type, table) =>
        visibleInWorkspace(row, table, state) &&
        (!filters.projectId || (type !== 'project' && row.project_id === filters.projectId)) &&
        (!filters.folderId || (type === 'content' && includesFolder(row.folder_id)) ||
          (type === 'folder' && row.id !== filters.folderId && includesFolder(row.id))) &&
        (!filters.tagId || tagged.get(type)?.has(row.id)) &&
        titleOf(row).normalize('NFKC').toLowerCase().includes(text.normalize('NFKC').toLowerCase());
      const items = Object.entries(tableForType).flatMap(([type, table]) => replicaRows(state, table)
        .filter(row => allowed(row, type, table)).map(row => ({ id: row.id, type, title: titleOf(row) })));
      setSearch({ query: text, filters, items, complete: true, nextCursor: null, message: '离线：在本机已同步的标题和名称中搜索。' });
      return;
    }
    setSearch(more
      ? { ...search, pending: true, message: '正在加载更多结果…' }
      : { query: text, filters, items: [], nextCursor: null, pending: true, message: '正在搜索…' });
    try {
      const value = await query('/api/core/search/search?' + new URLSearchParams({ query: text, limit: '50', ...filters,
        ...(more && search.nextCursor ? { cursor: search.nextCursor } : {}) }));
      if (sequence !== searchGeneration.current) return;
      setSearch({ query: text, filters, items: more ? [...search.items, ...value.items] : value.items,
        complete: true, nextCursor: value.nextCursor, message: '在线搜索 · 共 ' + value.total + ' 项' });
    } catch {
      if (sequence === searchGeneration.current) setSearch(previous => ({ ...previous, pending: false, complete: false, message: '搜索未完成，请检查筛选条件、登录状态和网络。' }));
    }
  }
  function searchResult({ type, id }) {
    const table = tableForType[type];
    const row = replicaRows(state, table).find(item => item.id === id);
    if (!row || !visibleInWorkspace(row, table, state)) {
      setSearch(previous => ({ ...previous, message: '此项目已更改或尚未同步。请同步后重新搜索。' }));
      return;
    }
    if (type === 'folder') onOpen({ view: 'projects', id: row.project_id, folderId: id });
    else if (type === 'automation') onOpen({ view: 'automation', id });
    else onOpen({ view: quickTypes[table][0], id });
  }
  useEffect(() => {
    if (!initialSearch) return;
    const fields = new FormData();
    fields.set('q', initialSearch);
    void runSearch(fields);
  }, [initialSearch]);
  const results = h('div', { className: 'unified-search' }, searchForm(fields => void runSearch(fields)),
      h('p', { role: 'status', className: 'unified-search-status' }, search.message),
      !search.message && !initialSearch && h('div', { className: 'search-guidance' },
        h('strong', null, online ? '按关键词或标签查找' : '离线搜索'),
        h('p', null, online ? '输入名称，或在「筛选」中选择标签。可限定专案和文件夹范围。' : '仅搜索本机已同步的标题和名称。')),
      search.complete && !search.items.length &&
        h('p', { className: 'search-guidance' }, '未找到匹配的内容。请缩短关键词或调整筛选条件。'),
      search.items.length > 0 && h('ul', { className: 'unified-search-results', 'aria-label': '搜索结果' },
        search.items.map(result => h('li', { key: result.type + ':' + result.id },
          h('button', { className: 'unified-search-row', type: 'button', onClick: () => searchResult(result) },
            h('strong', null, result.title),
            h('span', null, ({ automation: '运行记录', content: '资料', project: '专案', folder: '文件夹', action: '行动' })[result.type]))))),
      search.nextCursor && button('更多搜索结果', () => runSearch(null, true), Boolean(search.pending)));
  return h('section', { className: 'workspace-view search-view', 'aria-label': labels.search },
    h(Header, { title: labels.search, description: '查找资料、行动、专案与运行记录。' }),
    h('div', { className: 'workspace-split' }, h('div', { className: 'list-workspace' }, results)));
}
