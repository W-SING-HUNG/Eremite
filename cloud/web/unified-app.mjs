import { createReplica, describeMetadataConflict } from './replica.mjs';
import { retainedCopies, retainCopy, exportWork, exportConflicts, localWork, RetainedCopies } from './unified-recovery.mjs';
import { openVault } from './unified-vault.mjs';
import { createBrowserFiles } from './unified-files.mjs';
import { startNativeSession } from './unified-native.mjs';
import { normalizeLinkInput, validateContentMetadata } from './unified-inbox-rules.mjs';
import { ViewerMarkdownContent, WorkspaceAsk } from './unified-workspace-ask.mjs';
import { nativeToolOptions, workspaceTools as toolCatalog, SharedActions, SharedInbox, SharedSearchScope, WorkspaceHeader, WorkspaceAutomations, WorkspaceNavIcon } from './unified-local-actions.mjs';
import { WorkspaceSearch, replicaRows as getRows, DraftCommand, FileReadOnly, SyncConflict, WorkspaceCommands, workspaceViews, visibleInWorkspace } from './unified-core.mjs';

const { createElement: h, useEffect, useRef, useState } = globalThis.React;
const release = document.documentElement.dataset.eremiteRelease;
const nativeHost = document.documentElement.dataset.eremiteHost === 'native';
const profileKey = 'eremite:offline-device:v1';
const catalogKey = 'eremite:offline-device-catalog:v1';
const sessionUrl = '/api/session';

function isProfile(value) {
  return Boolean(value && ['accountId', 'workspaceId', 'deviceId'].every(field => typeof value[field] === 'string'));
}

function storedJson(key) {
  try { return JSON.parse(localStorage.getItem(key)); }
  catch { return null; }
}

function deviceSlot(accountId, workspaceId) {
  return catalogKey + ':' + JSON.stringify([accountId, workspaceId]);
}

function readProfile(session) {
  const active = storedJson(profileKey);
  if (!session) return isProfile(active) ? active : null;
  const { userId, workspaceId } = session.principal;
  const stored = storedJson(deviceSlot(userId, workspaceId));
  if (isProfile(stored) && sameAccount(session, stored)) return stored;
  return isProfile(active) && sameAccount(session, active) ? active : null;
}

function rememberProfile(profile) {
  localStorage.setItem(deviceSlot(profile.accountId, profile.workspaceId), JSON.stringify(profile));
}

async function jsonRequest(path, options = {}) {
  let response;
  try { response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', ...options }); }
  catch { throw Object.assign(new Error('network_unavailable'), { code: 'network_unavailable' }); }
  let value;
  try { value = await response.json(); }
  catch { throw Object.assign(new Error('invalid_response'), { status: response.status }); }
  if (!response.ok) throw Object.assign(new Error(value.code), { code: value.code, status: response.status });
  return value;
}

function sameAccount(session, profile) {
  return session.principal?.userId === profile?.accountId && session.principal?.workspaceId === profile?.workspaceId;
}

const revocationKey = profile => 'eremite:revoked-device:' + JSON.stringify([profile.accountId, profile.workspaceId, profile.deviceId]);
const rememberRevocation = profile => localStorage.setItem(revocationKey(profile), '1');
const wasRevoked = profile => localStorage.getItem(revocationKey(profile)) === '1';

async function recoverRetained(profile, phrase) {
  const owner = async () => sameAccount(await jsonRequest(sessionUrl), profile);
  if (!await owner()) throw Error('identity_changed');
  const vault = await openVault({ ...profile, phrase });
  try {
    const store = createReplica({ ...profile, serverOrigin: location.origin, store: vault });
    const files = createBrowserFiles({ vault, store, profile, release });
    await exportWork(store, files, owner);
  } finally { vault.close(); }
}

function offlineAiResult(state, query) {
  const threads = getRows(state,'ai_threads').sort((a,b)=>b.updated_at.localeCompare(a.updated_at)||b.id.localeCompare(a.id));
  const thread = query.get('threadId');
  const send = value => Response.json(value,{headers:{'Cache-Control':'private, no-store'}});
  if(!thread){
    const offset=Math.max(0,Number(query.get('offset')??0));
    return send({threads:threads.slice(offset,offset+40),provider:{configured:false,model:null}});
  }
  const selected=threads.find(row=>row.id===thread);
  if(!selected)return Response.json({code:'ai_not_found'},{status:404});
  const messages=getRows(state,'ai_messages').filter(row=>row.thread_id===thread&&row.ordinal<Number(query.get('before')??Number.MAX_SAFE_INTEGER))
    .sort((a,b)=>b.ordinal-a.ordinal);
  const runs=new Map(getRows(state,'ai_runs').map(row=>[row.message_id,row]));
  const sources=getRows(state,'ai_message_sources');
  const documents=new Map(getRows(state,'ai_document_reads').map(row=>[row.id,row]));
  const activities=getRows(state,'ai_message_activities');
  return send({thread:selected,hasOlder:messages.length>100,messages:messages.slice(0,100).reverse().map(row=>{
    const run=runs.get(row.id);
    return { ...row,status:run?.status==='running'?'failed':run?.status??null,
      error_code:run?.status==='running'?'ai_interrupted':run?.error_code??null,model:run?.model??null,run_id:run?.id??null,
      sources:sources.filter(source=>source.message_id===row.id).map(source=>{
        let document;
        try{ document=JSON.parse(documents.get(source.document_read_id)?.evidence_json??'null')??undefined; }catch{}
        return {module:source.module,entity:source.entity,id:source.entity_id,revision:source.revision,label:source.label,
          fileVersionId:source.file_version_id??undefined,href:source.href,document};
      }),
      activities:activities.filter(entry=>entry.message_id===row.id).sort((a,b)=>a.ordinal-b.ordinal).map(({kind,state,code})=>({kind,state,code})),
      actionDrafts:[],actionUpdates:[],actionDisambiguations:[],toolRunProposals:[] };
  })});
}

function NativeFiles({ session, selected, state, onSync, visible, copies }) {
  const [entries, setEntries] = useState([]);
  const [message, setMessage] = useState('');
  const [trackedFile, setTrackedFile] = useState(null);
  const [chosenName, setChosenName] = useState('');
  const [pending, setPending] = useState(false);
  useEffect(() => {
    if (!visible) return;
    let active = true;
    session.files.list().then(value => { if (active) setEntries(value); }).catch(() => {});
    return () => { active = false; };
  }, [session, state, visible]);
  const asset = selected && getRows(state, 'file_assets').find(row => row.content_item_id === selected.id);
  const version = asset?.current_version_id;
  async function perform(work) {
    if (pending) return;
    setPending(true);
    try { await work(); setEntries(await session.files.list()); }
    catch { setMessage('文件操作暂未完成，请检查网络、设备授权或存储空间。'); }
    finally { setPending(false); }
  }
  const entry = entries.find(item => item.localId === trackedFile);
  const fileNotice = message || ({ queued: '原件已保存到本机，待同步。', uploading: '原件正在同步。', uploaded: '原件已同步。',
    failed: '原件同步失败，本机原件已保留。', conflict: '原件版本存在冲突，本机原件已保留。', 'needs-rebase': '原件需要核对恢复版本。' }[entry?.status] ?? '');
  return h('section', { className: 'workspace-view originals-view', 'aria-labelledby': 'unified-originals-heading' },
    h(WorkspaceHeader, { title: '本机原件', headingId: 'unified-originals-heading', description: '保存文件到本机，离线时也可查看。' }),
    copies.length > 0 && h(RetainedCopies, { copies, profile:session.profile, onExport:recoverRetained }),
    h('form', { className: 'originals-form', onSubmit: event => {
      event.preventDefault();
      const form = event.currentTarget;
      const file = new FormData(form).get('original');
      if (!file?.name) return;
      void perform(async () => {
        const saved = await session.files.stage(file);
        form.reset();
        setChosenName('');
        setTrackedFile(saved.localId);
        setMessage('');
        void onSync();
      });
    } },
    h('label', { className: 'originals-chooser' },
      h(WorkspaceNavIcon, { view: 'upload' }),
      h('span', null, h('strong', null, chosenName || '选择文件'),
        h('small', { id: 'originals-limit' }, nativeHost ? '保存在此设备，联网后自动同步。' : '网页离线单个文件上限 64 MiB。更大的文件请使用 Windows 版。')),
      h('input', { name: 'original', type: 'file', required: true, disabled: pending, 'aria-label': '选择文件',
        'aria-describedby': 'originals-limit', onChange: event => setChosenName(event.currentTarget.files[0]?.name ?? '') })),
    h('button', { className: 'primary-button', disabled: pending || !chosenName }, '保存原件到本机')),
    version && h('button', { type: 'button', className: 'quiet-button', disabled: pending, onClick: () => void perform(async () => {
      const saved = await session.files.pin(selected.id, version);
      setMessage(saved.preview ? '已保存选定版本，可离线查看或下载。' : '已保存选定版本，可离线下载。');
    }) }, '保留当前版本供离线使用'),
    fileNotice && h('p', { role: 'status' }, fileNotice),
    entries.length > 0 && h('ul', { className: 'originals-list' }, entries.map(entry => h('li', { key: entry.localId },
      h('span', null, h('strong', null, entry.fileName), h('small', null, ({ queued: '待上传', uploading: '等待服务器确认', uploaded: '已上传', cached: '离线可用',
        'needs-rebase': '需要核对恢复版本', conflict: '版本冲突', failed: '上传未接受' }[entry.status] ?? entry.status))),
      h('button', { type: 'button', className: 'quiet-button', disabled: pending,
        onClick: () => void perform(() => session.files.download(entry.localId, entry.fileName)) }, h(WorkspaceNavIcon, { view: 'download' }), '下载本机原件')))));
}

const primary = ['library', 'actions', 'projects', 'search', 'ai'];
const compactNames = { projects: '专案' };

// Keep the destination unchanged while the finger is exploring. Only a
// release inside the bar commits a horizontal gesture; a tap stays native.
function PrimaryNavigation({ active, navigate }) {
  const gesture = useRef(null);
  const ignoreClick = useRef(false);

  function slotAt(drag, x) {
    return Math.max(0, Math.min(primary.length - 1, (x - drag.center) / drag.pitch));
  }

  function begin(event) {
    if (!event.isPrimary || event.button !== 0) return;
    ignoreClick.current = false;
    if (!matchMedia('(width < 840px)').matches) return;
    const bar = event.currentTarget;
    const buttons = bar.querySelectorAll('button');
    const first = buttons[0].getBoundingClientRect();
    const last = buttons[buttons.length - 1].getBoundingClientRect();
    gesture.current = {
      id: event.pointerId, start: event.clientX, center: first.left + first.width / 2,
      pitch: (last.left - first.left) / (buttons.length - 1), bounds: bar.getBoundingClientRect(),
    };
  }

  function move(event) {
    const drag = gesture.current;
    if (!drag || event.pointerId !== drag.id || !drag.pitch) return;
    const bar = event.currentTarget;
    if (!drag.tracking) {
      if (Math.abs(event.clientX - drag.start) < 7) return;
      drag.tracking = true;
      ignoreClick.current = true;
      bar.setPointerCapture(drag.id);
      bar.dataset.tracking = '';
    }
    const position = slotAt(drag, event.clientX);
    bar.style.setProperty('--tracking-index', String(position));
    bar.dataset.preview = primary[Math.round(position)];
  }

  function end(event) {
    // Moving implicit touch capture from the icon to the bar also bubbles
    // a lost-capture event from the icon. Only loss by the bar cancels it.
    if (event.type === 'lostpointercapture' && event.currentTarget !== event.target) return;
    const drag = gesture.current;
    if (!drag || event.pointerId !== drag.id) return;
    gesture.current = null;
    if (!drag.tracking) return;
    const bar = event.currentTarget;
    const { left, top, right, bottom } = drag.bounds;
    const destination = primary[Math.round(slotAt(drag, event.clientX))];
    delete bar.dataset.tracking;
    delete bar.dataset.preview;
    bar.style.removeProperty('--tracking-index');
    if (event.type === 'pointerup' && event.clientX >= left && event.clientX <= right &&
        event.clientY >= top && event.clientY <= bottom && primary.includes(destination) && destination !== active) {
      navigate(destination);
    }
  }

  return h('div', {
    className: 'unified-nav-primary', 'data-active': primary.includes(active) ? active : undefined,
    onPointerDown: begin, onPointerMove: move, onPointerUp: end, onPointerCancel: end, onLostPointerCapture: end,
    onClickCapture: event => {
      if (ignoreClick.current && event.detail) { event.preventDefault(); event.stopPropagation(); }
      ignoreClick.current = false;
    },
  }, primary.map(name => {
    const label = workspaceViews.find(([key]) => key === name)[1];
    return h('button', { key: name, type: 'button', className: 'unified-nav-item', 'data-view': name,
      'aria-label': label, 'aria-pressed': active === name, onClick: () => navigate(name) },
    h(WorkspaceNavIcon, { view: name }), h('span', { className: 'nav-name' }, label),
    compactNames[name] && h('span', { className: 'nav-short', 'aria-hidden': true }, compactNames[name]));
  }));
}

const projectTabs = new Set(['content', 'actions', 'automations', 'settings']);
function projectFromUrl() {
  const params = new URLSearchParams(location.search);
  const id = params.get('project');
  if (!id || (params.has('view') && params.get('view') !== 'projects')) return null;
  const tab = projectTabs.has(params.get('tab')) ? params.get('tab') : 'content';
  return { id, tab, folderId: tab === 'content' ? params.get('folder') : null };
}

function validRoute(route, state) {
  if (!route?.id) return null;
  const project = getRows(state, 'projects').find(row => row.id === route.id && !row.trashed_at);
  if (!project) return null;
  const folder = route.folderId && getRows(state, 'folders').find(row => row.id === route.folderId);
  if (route.folderId && (!folder || folder.project_id !== route.id || !visibleInWorkspace(folder, 'folders', state)))
    return { id: route.id, tab: 'content', folderId: null };
  return route;
}

function startView(profile) {
  if (profile?.preferred === 'tags') return 'tags';
  if (profile?.preferred === 'projects') return 'projects';
  return 'library';
}

async function loadPersonalization(vault, profile, online) {
  const slot = 'workspace-preferences-v1';
  const stored = await vault.read(slot);
  if (!online) return stored;
  try {
    const [account, setup] = await Promise.all([
      jsonRequest('/api/account/preferences'), jsonRequest('/api/account/onboarding'),
    ]);
    if (!sameAccount(await jsonRequest(sessionUrl), profile)) throw Error('identity_changed');
    const value = {
      title: setup.workspaceName === 'Personal' ? '' : setup.workspaceName, display: account.displayName,
      preferred: setup.completed || account.organizingPreference === 'tags' ||
        (account.revision > 0 && setup.step !== 1) ? account.organizingPreference : 'later',
    };
    if (JSON.stringify(value) !== JSON.stringify(stored)) await vault.transact(slot, () => value);
    return value;
  } catch (error) {
    if (error.message === 'identity_changed' || [401,403].includes(error.status)) throw error;
    return stored;
  }
}

function App() {
  const [state, setState] = useState(null);
  const [ready, setReady] = useState(false);
  const [entry, setEntry] = useState('opening');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [status, setStatus] = useState('locked');
  const [selectedId, setSelectedId] = useState(() => new URLSearchParams(location.search).get('action') ?? new URLSearchParams(location.search).get('material'));
  const [inboxSelection, setInboxSelection] = useState(null);
  const [showOriginals, setShowOriginals] = useState(false);
  const [projectRoute, setProjectRoute] = useState(projectFromUrl);
  const [personal, setPersonal] = useState(null);
  const [shortcut, setShortcut] = useState(null);
  const [tool, setTool] = useState(null);
  const routeChange = useRef(false);
  const [searchScope, setSearchScope] = useState(null);
  const [historyId, setHistoryId] = useState(null);
  const [askTarget, setAskTarget] = useState(undefined);
  const [sourceVersion,setSourceVersion] = useState(undefined);
  const [prior, setPrior] = useState(null);
  const [copies, setCopies] = useState([]);
  const [localSummary, setLocalSummary] = useState({ files: 0, drafts: 0 });
  const [exporting, setExporting] = useState(false);
  const [revokedProfile, setRevokedProfile] = useState(null);
  const [view, setView] = useState(() => {
    const params = new URLSearchParams(location.search);
    if (params.has('action')) return 'actions';
    if (params.has('material')) return 'library';
    if (projectFromUrl()) return 'projects';
    const previous = params.get('view');
    return !nativeHost && workspaceViews.some(([name]) => name === previous) ? previous : 'library';
  });
  const live = useRef(null);
  const desktopQuit = useRef(null);
  const mutationPending = useRef(false);
  const commandObservers = useRef(new Set());
  const pendingSync = useRef(null);
  const currentSession = useRef(null);
  const resumeOnReturn = useRef(false);

  useEffect(() => {
    if (!ready || nativeHost) return;
    const url = new URL(location.href);
    const route = view === 'projects' ? validRoute(projectRoute, state) : null;
    if (view === 'projects' && projectRoute?.id && route !== projectRoute) {
      setProjectRoute(route);
      setNotice('原位置已更改或不可用，已返回可访问的位置。');
    }
    url.searchParams.set('view', view);
    for (const name of ['project','folder','tab']) url.searchParams.delete(name);
    if (route) {
      url.searchParams.set('project', route.id);
      if (route.tab && route.tab !== 'content') url.searchParams.set('tab', route.tab);
      if (route.folderId) url.searchParams.set('folder', route.folderId);
    }
    if (view !== 'actions') url.searchParams.delete('action');
    if (view !== 'library') url.searchParams.delete('material');
    if (url.href !== location.href) {
      if (routeChange.current) history.pushState(null, '', url.href);
      else history.replaceState(history.state, '', url.href);
    }
    routeChange.current = false;
  }, [ready, view, projectRoute, state]);

  useEffect(() => {
    if (!ready || nativeHost) return;
    function back() {
      const params = new URLSearchParams(location.search);
      const route = projectFromUrl();
      const view = route ? 'projects' : params.get('view');
      navigateWorkspace(workspaceViews.some(([id]) => id === view) ? view : 'library');
      setProjectRoute(route);
      setSelectedId(params.get('action') ?? params.get('material'));
    }
    window.addEventListener('popstate', back);
    return () => window.removeEventListener('popstate', back);
  }, [ready]);

  function lock(message = '本机副本已锁定。', reason = 'unlock') {
    if (reason === 'manual' && live.current?.profile) {
      try { globalThis.EremiteDevice.forget(live.current.profile); }
      catch { message = '无法访问浏览器存储，请退出账号。'; }
    }
    setLocalSummary({ files: 0, drafts: 0 });
    setPersonal(null); setTool(null); setShortcut(null);
    setCopies([]); setPrior(null); setRevokedProfile(null);
    setEntry(reason === 'signin' ? 'signin' : 'unlock');
    const replica = live.current;
    live.current = null;
    for (const observer of commandObservers.current) observer(null, null);
    replica?.close();
    currentSession.current = null;
    setState(null);
    setSelectedId(null);
    setInboxSelection(null);
    setShowOriginals(false);
    setProjectRoute(null);
    setSearchScope(null);
    setHistoryId(null);
    setAskTarget(undefined);
    setSourceVersion(undefined);
    setView('library');
    setReady(false);
    setStatus('locked');
    setNotice(message);
  }

  const workGeneration = useRef(0);
  const refreshLocalWork = async replica => {
    if (!replica?.files) return;
    const revision = ++workGeneration.current;
    const work = await localWork(replica.files);
    if (live.current === replica && revision === workGeneration.current) setLocalSummary({ files: work.files.length, drafts: work.drafts.length });
  };
  useEffect(() => {
    if (ready) void refreshLocalWork(live.current).catch(() => setNotice('未能核对本机修改，请重新打开工作区。'));
  }, [ready]);
  async function saveLocalWork() {
    const active = live.current;
    if (exporting || !active) return;
    setExporting(true);
    try {
      await exportWork(active.store, active.files, () => live.current === active);
      if (live.current === active) setNotice('已生成恢复文件。请核对下载并妥善保管。');
    } catch {
      if (live.current === active) setNotice('导出未完成，请核对本机存储与同步状态后重试。原记录仍保留。');
    } finally { setExporting(false); }
  }

  async function publishReplica(replica) {
    const snapshot = await replica.store.getState();
    if (live.current !== replica) return false;
    publishSnapshot(replica, snapshot);
    return true;
  }

  function publishSnapshot(replica, snapshot) {
    setState(snapshot);
    for (const observer of commandObservers.current) observer(replica, snapshot);
  }

  function waitForCommand(replica, operationId, signal) {
    return new Promise((resolve, reject) => {
      if (signal.aborted || live.current !== replica) { reject(new Error('identity_changed')); return; }
      function finish(error, result) {
        if (!commandObservers.current.delete(observe)) return;
        signal.removeEventListener('abort', cancel);
        if (error) reject(error); else resolve(result);
      }
      function cancel() { finish(new Error('command_observation_cancelled')); }
      function observe(owner, snapshot) {
        if (owner !== replica) { finish(new Error('identity_changed')); return; }
        const receipt = snapshot.receipts[operationId];
        if (receipt) { finish(null, receipt.result); return; }
        const pending = snapshot.outbox.find(entry => entry.operationId === operationId);
        if (pending?.status === 'conflict' || pending?.status === 'needs-rebase') finish(new Error('command_conflict'));
        else if (!pending) finish(new Error('command_unavailable'));
      }
      commandObservers.current.add(observe);
      signal.addEventListener('abort', cancel, { once: true });
      replica.store.getState().then(snapshot => observe(live.current, snapshot), error => finish(error));
    });
  }

  async function run() {
    if (pendingSync.current) return pendingSync.current;
    const replica = live.current;
    if (!replica) return;
    const work = (async () => {
      try {
        if (nativeHost) {
          const result = await replica.store.syncOnce();
          if (live.current !== replica) return;
          if (result.status === 'authentication-required' || result.code === 'not_found') {
            lock('账号或设备授权需要重新验证。请从本机宿主重新打开。');
            return;
          }
          setStatus(result.status === 'unavailable' && result.code === 'network_unavailable' ? 'offline' : result.status);
          await publishReplica(replica);
          return;
        }
        const online = await jsonRequest(sessionUrl);
        if (live.current !== replica) return;
        if (!sameAccount(online, replica.profile)) {
          lock('会话账号已变化。本机副本已锁定。');
          return;
        }
        currentSession.current = online;
        const result = await replica.store.syncOnce();
        if (live.current !== replica) return;
        if (result.code === 'not_found') {
          try { rememberRevocation(replica.profile); }
          finally {
            setRevokedProfile(replica.profile);
            lock('设备绑定已失效。本机副本已锁定。');
          }
          return;
        }
        if (result.status === 'authentication-required') {
          lock('会话需要重新登录。本机副本已锁定。', 'signin');
          return;
        }
        if (result.status === 'synced' && (await replica.files.sync()).uploaded) await replica.store.syncOnce();
        if (live.current !== replica) return;
        if (result.code === 'cloud_client_stale') window.dispatchEvent(new Event('eremite-client-stale'));
        setStatus(result.status);
        await publishReplica(replica);
      } catch (error) {
        if (live.current !== replica) return;
        if (error.code === 'network_unavailable') setStatus('offline');
        else if (error.status === 401 || error.status === 403) lock('会话需要重新登录。本机副本已锁定。', 'signin');
        else setStatus('unavailable');
      }
    })();
    pendingSync.current = work;
    try { await work; }
    finally {
      if (pendingSync.current === work) pendingSync.current = null;
      if (live.current === replica) void refreshLocalWork(replica).catch(() => {});
    }
  }

  useEffect(() => {
    if (!ready) return;
    const sync = () => { void run(); };
    const timer = setInterval(() => { if (document.visibilityState === 'visible') sync(); }, 2500);
    const pagehide = event => {
      if (event.persisted && live.current) {
        resumeOnReturn.current = !nativeHost;
        globalThis.ReactDOM.flushSync(() => lock());
      }
    };
    window.addEventListener('pagehide', pagehide);
    window.addEventListener('online', sync);
    document.addEventListener('visibilitychange', sync);
    return () => {
      clearInterval(timer);
      window.removeEventListener('pagehide', pagehide);
      window.removeEventListener('online', sync);
      document.removeEventListener('visibilitychange', sync);
    };
  }, [ready]);

  useEffect(() => {
    if (!nativeHost) return;
    let active = true;
    setBusy(true);
    startNativeSession().then(async replica => {
      desktopQuit.current=replica.quitDesktop??null;
      if (!active) { replica.close(); return; }
      const state = await replica.store.getState();
      if (!active) { replica.close(); return; }
      live.current = replica;
      setPersonal(replica.preferences);
      setView(startView(replica.preferences));
      setState(state);
      setReady(true);
      void run();
    }).catch(() => {
      if (active) { setEntry('error'); setNotice('请从已启动的本机宿主打开工作区。'); }
    }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (nativeHost) return;
    const restore = event => {
      if (!event.persisted || !resumeOnReturn.current) return;
      resumeOnReturn.current = false;
      void unlock();
    };
    window.addEventListener('pageshow', restore);
    void unlock();
    return () => window.removeEventListener('pageshow', restore);
  }, []);

  useEffect(() => {
    const launch = document.getElementById('workspace-launch');
    if (!launch || launch.hidden || !ready && entry === 'opening') return;
    if (!ready || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      launch.hidden = true;
      return;
    }
    launch.dataset.exit = '';
    const done = () => { launch.hidden = true; };
    const timer = setTimeout(done, 500);
    return () => { clearTimeout(timer); done(); };
  }, [ready, entry]);

  async function unlock(event) {
    event?.preventDefault();
    if (busy) return;
    const form = event?.currentTarget;
    if (!form) setEntry('opening');
    const phrase = form ? new FormData(form).get('phrase') : undefined;
    const action = event?.nativeEvent.submitter?.value;
    const rebuilding = action === 'rebuild';
    let observedProfile = null;
    let vault = null;
    let replica = null;
    setBusy(true);
    setNotice('');
    try {
      if (form && !rebuilding && (typeof phrase !== 'string' || phrase.length < 12 || phrase.length > 256)) throw new Error('vault_passphrase_length');
      let session = null;
      try { session = await jsonRequest(sessionUrl); }
      catch (error) { if (error.code !== 'network_unavailable') throw error; }
      // Preserve the formerly active identity before a different account
      // opens its own vault. The old single-profile storage remains readable.
      const active = readProfile(null);
      if (session && active) rememberProfile(active);
      let profile = readProfile(session);
      if (!session && !profile) throw new Error('offline_requires_first_login');
      if (!session && !form) { setEntry('offline'); return; }
      const accountKey = session ? await globalThis.EremiteDevice.resume(session) : null;
      if (!form && !accountKey) { setEntry('unlock'); return; }
      observedProfile = profile;
      if (rebuilding) {
        if (!accountKey || !session || !profile || !sameAccount(session, prior) ||
            prior.deviceId !== profile.deviceId || wasRevoked(profile)) throw Error('identity_required');
        profile = null;
      } else if (profile && wasRevoked(profile)) {
        if (!session || !sameAccount(session, profile)) throw new Error('offline_device_not_authorized');
        setRevokedProfile(profile);
        if (action === 'recover') {
          await recoverRetained(profile, phrase);
          setNotice('已生成恢复文件，包含未同步记录、文件与文本草稿。请妥善保管。');
          form.reset();
          return;
        }
        if (action !== 'reauthorize') throw new Error('offline_device_not_authorized');
        profile = null;
      }
      const creating = session && !profile;
      if (creating) {
        if (!accountKey) {
          await jsonRequest('/api/account/device-access', { method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Eremite-CSRF': session.csrfToken, 'X-Eremite-Client-Release': release },
            body: JSON.stringify({ currentPassword: phrase }) });
        }
        profile = { accountId: session.principal.userId, workspaceId: session.principal.workspaceId, deviceId: crypto.randomUUID() };
        await jsonRequest('/api/sync/device', { method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Eremite-CSRF': session.csrfToken, 'X-Eremite-Client-Release': release },
          body: JSON.stringify({ deviceId: profile.deviceId, label: 'Eremite Browser' }) });
      }
      if (!profile) throw new Error('offline_requires_first_login');
      currentSession.current = session;
      vault = await openVault({ ...profile, phrase, accountKey, allowCreate: Boolean(creating) });
      const store = createReplica({ ...profile, serverOrigin: location.origin, store: vault,
        headers: () => ({ 'X-Eremite-Client-Release': release, 'X-Eremite-CSRF': currentSession.current?.csrfToken ?? '' }) });
      const files = createBrowserFiles({ vault, store, profile, release });
      const retainAskIntent = async proposed => {
        const expiresAt=Date.now()+24*60*60*1000;
        const result=await vault.transact('workspace-ask-intents',previous=>{
          const live=(previous??[]).filter(row=>row.expiresAt>Date.now());
          if(live.some(row=>row.key===proposed.key))return live;
          if(live.length>=16)throw Error('ai_unavailable');
          return [...live,{...proposed,expiresAt}];
        });
        return result.find(row=>row.key===proposed.key);
      };
      const releaseAskIntent=id=>vault.transact('workspace-ask-intents',previous=>(previous??[]).filter(row=>row.requestId!==id));
      const callHostTools = async (input) => {
        if (live.current !== replica) throw Error('identity_changed');
        const authority = await jsonRequest(sessionUrl);
        const { epoch } = await store.getState();
        if (live.current !== replica || !sameAccount(authority, profile) || authority.workspaceTools !== 'host' || !epoch)
          throw Error('native_executor_required');
        const headers = { 'X-Eremite-Sync-Device': profile.deviceId, 'X-Eremite-Sync-Epoch': epoch,
          'X-Eremite-Client-Release': release, 'X-Eremite-CSRF': authority.csrfToken };
        const result = await jsonRequest('/api/workspace/host-tools', input === undefined ? { headers } : {
          method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(input),
        });
        if (live.current !== replica) throw Error('identity_changed');
        return result;
      };
      const hostTools = Object.freeze({ deviceId: profile.deviceId, mode: 'host',
        async availability(id) {
          const engines = await callHostTools();
          return id === 'core.pdf-tools' ? engines.pdf : engines.converter;
        },
        async options(id, query, signal) {
          const snapshot = await store.getState();
          signal?.throwIfAborted();
          if (live.current !== replica) throw Error('identity_changed');
          const params = new URLSearchParams(query);
          params.set('toolId', id);
          return nativeToolOptions(snapshot, params);
        },
        async execute(input) {
          try { return await callHostTools({ ...input, action: 'begin' }); }
          catch (error) {
            if (error.code !== 'network_unavailable') throw error;
            return callHostTools({ action: 'status', operationId: input.operationId }).catch(() => { throw error; });
          }
        },
      });
      replica = { profile, store, files, retainAskIntent, releaseAskIntent, hostTools, fetchOriginal: files.fetchOriginal, close: () => store.close() };
      const initial = await store.getState();
      if (!session && initial.epoch === null) throw new Error('offline_requires_first_login');
      if (session) {
        const result = await store.syncOnce();
        if (result.code === 'not_found') {
          rememberRevocation(profile);
          setRevokedProfile(profile);
          throw new Error('offline_device_not_authorized');
        }
        if (result.status === 'authentication-required') throw new Error('identity_reauthentication_required');
        if ((await store.getState()).epoch === null) throw new Error(result.code ?? 'initial_sync_incomplete');
        if (creating && observedProfile) {
          if (readProfile(session)?.deviceId !== observedProfile.deviceId) throw Error('identity_changed');
          retainCopy(observedProfile);
        }
        setCopies(retainedCopies(profile));
        rememberProfile(profile);
        localStorage.setItem(profileKey, JSON.stringify(profile));
        void navigator.storage?.persist?.().catch(() => {});
        setStatus(result.status);
      } else setStatus('offline');
      const preferences = await loadPersonalization(vault, profile, Boolean(session));
      setPersonal(preferences);
      if (!location.search) setView(startView(preferences));
      live.current = replica;
      setState(await store.getState());
      if (!session) setCopies(retainedCopies(profile));
      setReady(true);
      setPrior(null);
      setRevokedProfile(null);
      form?.reset();
    } catch (error) {
      replica?.close();
      const reason = error.code ?? error.message;
      if (['unauthorized', 'identity_required', 'identity_reauthentication_required', 'offline_requires_first_login'].includes(reason)) setEntry('signin');
      else if (!form && observedProfile && ['vault_legacy','vault_unlock_failed','vault_missing'].includes(reason)) {
        setPrior(observedProfile); setEntry('legacy');
      }
      else if (!form) setEntry(reason === 'offline_device_not_authorized' ? 'unlock' : 'retry');
      if (!replica) vault?.close();
      currentSession.current = null;
      const messages = {
        offline_requires_first_login: '请先联网登录并完成首次同步。',
        offline_device_not_authorized: '设备授权已失效。请联网登录后重新授权。旧副本会保留在本机。',
        vault_passphrase_length: '请检查密码长度。',
        vault_missing: '未找到已加密的离线副本，请检查浏览器存储。',
        vault_legacy: '',
        unauthorized: '',
        identity_required: '',
        identity_invalid: '账号密码不正确，请重试。',
        vault_unlock_failed: '无法解锁本机副本，请检查口令。',
        identity_reauthentication_required: '会话已过期，请重新登录。',
      };
      setNotice(!form && reason === 'vault_unlock_failed' ? '' : messages[reason] ?? '无法打开资料库，请检查登录、设备存储和网络状态。');
    } finally { setBusy(false); }
  }

  async function discardConflict() {
    const replica = live.current;
    const conflict = state?.outbox?.[0];
    if (!replica || !conflict || !['conflict', 'needs-rebase'].includes(conflict.status)) return;
    try {
      await replica.store.resolveCommand(conflict.operationId);
      if (!await publishReplica(replica)) return;
      setNotice('已采用服务器版本。本机原修改保留在恢复记录中。');
      void run();
    } catch { setNotice('无法保存冲突处理结果。'); }
  }

  async function reapplyConflict(operationId, revision, fields) {
    const replica = live.current;
    if (!replica || mutationPending.current) return;
    mutationPending.current = true;
    setBusy(true);
    try {
      const replacementOperationId = crypto.randomUUID();
      await replica.store.reapplyMetadataConflict(operationId, { revision, fields, replacementOperationId });
      if (!await publishReplica(replica)) return;
      setNotice({ operationId: replacementOperationId });
      await run();
    } catch {
      if (live.current === replica) setNotice('无法重新提交所选字段。请同步最新版本并重新核对。');
    } finally {
      mutationPending.current = false;
      setBusy(false);
    }
  }

  async function askRequest(input, init = {}) {
    const replica = live.current;
    if (!replica) throw Error('ai_unavailable');
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url,location.origin);
    const method=(init.method??'GET').toUpperCase();
    if (url.origin!==location.origin || url.pathname!=='/api/ai' || !['GET','POST'].includes(method)) throw Error('ai_invalid_input');
    const local=await replica.store.getState();
    if(live.current!==replica) throw Error('identity_changed');
    let response;
    try {
      if(nativeHost) response=await replica.askRequest(url.search,init);
      else {
        const authority=await jsonRequest(sessionUrl,{signal:init.signal});
        if (live.current!==replica || !sameAccount(authority,replica.profile)){
          if(live.current===replica)lock('会话账号已变化。本机副本已锁定。');
          throw Error('identity_changed');
        }
        const headers=new Headers(init.headers);
        headers.set('X-Eremite-CSRF',authority.csrfToken);
        headers.set('X-Eremite-Client-Release',release);
        headers.set('X-Eremite-Sync-Device',replica.profile.deviceId);
        headers.set('X-Eremite-Sync-Epoch',local.epoch);
        response=await fetch('/api/workspace/ai'+url.search,{...init,headers,credentials:'same-origin',cache:'no-store',redirect:'error'});
      }
    } catch(error) {
      if (method==='GET' && live.current===replica && !init.signal?.aborted && (error.code==='network_unavailable'||error instanceof TypeError))
        return offlineAiResult(local,url.searchParams);
      throw error;
    }
    if(live.current!==replica){await response.body?.cancel().catch(()=>{});throw Error('identity_changed');}
    if (method==='GET' && response.status>=500) {
      await response.body?.cancel().catch(()=>{});
      return offlineAiResult(local,url.searchParams);
    }
    return response;
  }

  function openAskPath(path) {
    const target=new URL(path,location.origin);
    if(target.origin!==location.origin)return;
    const params=target.searchParams;
    const project=params.get('project')??/^\/projects\/([^/]+)/u.exec(target.pathname)?.[1];
    const action=params.get('action')??(target.pathname==='/actions'?params.get('selected'):null);
    const material=params.get('material')??(target.pathname==='/inbox'?params.get('selected'):null)??/^\/viewer\/([^/]+)/u.exec(target.pathname)?.[1];
    if(target.pathname==='/trash'){setView('trash');return;}
    if(target.pathname==='/automations'){setHistoryId(params.get('selected'));setView('automation');return;}
    if(action){setSelectedId(action);setView('actions');}
    else if(material){setSelectedId(material);setSourceVersion(params.get('version')??undefined);setView('library');}
    else if(project){setSelectedId(null);setProjectRoute({id:project,folderId:null});setView('projects');}
  }

  async function query(path, signal) {
    const replica = live.current;
    if (!replica || !/^\/api\/(?:core\/search\/search|files\/(?:preview|text-profile))\?/u.test(path)) throw new Error('query_unavailable');
    if (nativeHost) return replica.query(path, signal);
    const before = await jsonRequest(sessionUrl, { signal });
    if (live.current !== replica || !sameAccount(before, replica.profile)) { lock('会话账号已变化。本机副本已锁定。'); throw new Error('identity_required'); }
    const { epoch } = await replica.store.getState();
    const value = await jsonRequest(path, { signal, headers: { 'X-Eremite-Sync-Device': replica.profile.deviceId, 'X-Eremite-Sync-Epoch': epoch } });
    const after = await jsonRequest(sessionUrl, { signal });
    if (live.current !== replica || !sameAccount(after, replica.profile)) { lock('会话账号已变化。本机副本已锁定。'); throw new Error('identity_required'); }
    return value;
  }

  async function submitDraftTool(replica,input,epoch){
    if(!epoch||live.current!==replica)throw Error('identity_required');
    if(nativeHost)return replica.executeDrafts(input,epoch);
    const session=await jsonRequest(sessionUrl);
    if(live.current!==replica||!sameAccount(session,replica.profile))throw Error('identity_required');
    return jsonRequest('/api/tools/content-to-action-drafts/execute',{method:'POST',
      headers:{'Content-Type':'application/json','X-Eremite-CSRF':session.csrfToken,'X-Eremite-Client-Release':release,
        'X-Eremite-Sync-Device':replica.profile.deviceId,'X-Eremite-Sync-Epoch':epoch},body:JSON.stringify(input)});
  }

  async function executeWorkspaceTool(input){
    const replica=live.current;
    if(!replica||mutationPending.current)throw Error('mutation_busy');
    mutationPending.current=true;
    setBusy(true);
    try{
      const local=await replica.store.getState();
      const completed=await submitDraftTool(replica,input,local.epoch);
      if(live.current!==replica)throw Error('identity_changed');
      await run();
      return completed;
    }finally{mutationPending.current=false;setBusy(false);}
  }

  async function executeDrafts(row) {
    const replica = live.current;
    if (!replica || mutationPending.current) throw new Error('mutation_busy');
    mutationPending.current = true;
    setBusy(true);
    try {
      const state = await replica.store.getState();
      if (!state.epoch) throw new Error('replica_snapshot_required');
      // The same observed item produces the same explicit intent on either host.
      // No Tool command is placed in the automatic reconnect queue.
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(
        JSON.stringify(['content-to-action-drafts', replica.profile.workspaceId, row.id, row.revision]))));
      digest[6] = (digest[6] & 0x0f) | 0x40;
      digest[8] = (digest[8] & 0x3f) | 0x80;
      const hex = [...digest.slice(0,16)].map(value => value.toString(16).padStart(2,'0')).join('');
      const input = {
        idempotencyKey: [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-'),
        contentItemIds: [row.id], expectedRevision: row.revision,
      };
      const result = await submitDraftTool(replica,input,state.epoch);
      if (live.current !== replica) return;
      await run();
      if (live.current === replica) setNotice('已生成 ' + result.created.length + ' 条待确认行动，跳过 ' + result.skipped.length + ' 条。');
    } catch (error) {
      if (live.current === replica) setNotice('未能确认工具结果。请检查联网状态和资料版本，再明确重试。');
      throw error;
    } finally {
      mutationPending.current = false;
      setBusy(false);
    }
  }

  async function mutate(path, input) {
    const replica = live.current;
    if (!replica || mutationPending.current) throw new Error('mutation_busy');
    mutationPending.current = true; setBusy(true);
    try {
      const before = await replica.store.getState();
      if (before.outbox.some(entry => !['pending', 'acknowledged'].includes(entry.status))) throw new Error('resolve_conflict_first');
      // Keep the existing optimistic link flow while the original Inbox renders it.
      const creating = path === '/api/core/inbox/create';
      const updating = path === '/api/core/inbox/update';
      let projection = [];
      let provisional = null;
      if (creating) {
        const values = normalizeLinkInput(input);
        if (values.title.length > 500 || !/^https?:/u.test(values.url)) throw Error('invalid_metadata');
        input = { ...input, ...values };
      }
      if (updating) input = { ...input, title: validateContentMetadata(input, code => { throw Error(code); }) };
      const commandInput = entry => {
        if (!creating) return entry.input;
        const { clientId, ...fields } = entry.input;
        return fields;
      };
      const existing = before.outbox.find(entry => entry.path === path && JSON.stringify(commandInput(entry)) === JSON.stringify(input));
      const operationId = existing?.operationId ?? crypto.randomUUID();
      if (creating) {
        const id = existing?.input.clientId ?? crypto.randomUUID();
        const timestamp = new Date().toISOString();
        input = { ...input, clientId: id };
        provisional = { id };
        projection = [{ table: 'content_items', key: id, row: {
          id, kind: 'link', title: input.title, source_url: input.url, status: 'inbox', revision: 1,
          project_id: input.projectId ?? null, folder_id: input.folderId ?? null, trashed_at: null,
          created_at: timestamp, updated_at: timestamp,
        } }];
      }
      if (updating) {
        const current = getRows(before, 'content_items').find(row => row.id === input.id);
        if (!existing && current?.revision !== input.expectedRevision) throw Error('command_conflict');
        provisional = { id: input.id };
        if (current) projection = [{ table: 'content_items', key: current.id,
          row: { ...current, title: input.title, status: input.status, revision: input.expectedRevision + 1, updated_at: new Date().toISOString() } }];
      }
      if (!existing) await replica.store.enqueueCommand({ operationId, path, input, projection });
      if (!await publishReplica(replica)) throw new Error('identity_changed');
      setNotice({ operationId });
      await run();
      if (live.current !== replica) throw new Error('identity_changed');
      const next = await replica.store.getState();
      if (live.current !== replica) throw new Error('identity_changed');
      publishSnapshot(replica, next);
      if (next.receipts[operationId]) { setNotice('操作已同步。'); return next.receipts[operationId].result; }
      const pending = next.outbox.find(entry => entry.operationId === operationId);
      if (pending?.status === 'conflict' || pending?.status === 'needs-rebase') { setNotice('操作未被服务器接受，输入已保留。请核对冲突后继续。'); throw new Error('command_conflict'); }
      if (provisional) return provisional;
      if (!pending) throw new Error('command_unavailable');
      return { waitForSync: signal => waitForCommand(replica, operationId, signal) };
    } catch (error) {
      if (live.current === replica && error.message !== 'command_conflict') setNotice('操作尚未完成。请保留输入，检查网络、登录或待处理冲突。');
      throw error;
    } finally { mutationPending.current = false; setBusy(false); }
  }

  const items = getRows(state, 'content_items').filter(item => visibleInWorkspace(item, 'content_items', state));
  const selected = items.find(item => item.id === inboxSelection);
  const actionReplica = live.current;
  const workspaceTools = actionReplica?.nativeTools ?? (currentSession.current?.workspaceTools === 'host' ? actionReplica?.hostTools : undefined);
  const isOnline = !['offline', 'unavailable', 'authentication-required'].includes(status);
  const useFiles = async (method, ...args) => {
    if (!actionReplica || live.current !== actionReplica) throw Error('identity_changed');
    const result = await actionReplica.files[method](...args);
    if (live.current !== actionReplica) throw Error('identity_changed');
    if (['saveText', 'stage', 'replace'].includes(method)) void refreshLocalWork(actionReplica).catch(() => {});
    return result;
  };
  const downloadVersion = async (id, versionId, name) => {
    if (!versionId || live.current !== actionReplica) return;
    try {
      const response = await actionReplica.fetchOriginal(id, versionId);
      const blob = await response.blob();
      if (live.current !== actionReplica) return;
      const url = URL.createObjectURL(blob);
      Object.assign(document.createElement('a'), { href: url, download: name ?? 'Eremite 文件' }).click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch { if (live.current === actionReplica) setNotice('无法下载这个版本。请检查设备授权与网络。'); }
  };
  const downloadToolResult=(id,versionId,name)=>downloadVersion(id,versionId??getRows(state,'file_assets').find(asset=>asset.content_item_id===id)?.current_version_id,name);
  const trackedOperation = typeof notice === 'object' ? notice.operationId : null;
  const trackedEntry = state?.outbox?.find(entry => entry.operationId === trackedOperation);
  const noticeText = !trackedOperation ? notice : state?.receipts?.[trackedOperation] ? '操作已同步。'
    : !trackedEntry || ['conflict', 'needs-rebase'].includes(trackedEntry.status) ? '操作未同步，请核对修改。'
    : '操作已保存到本机，等待同步。';
  const pending = state?.outbox?.[0];
  const conflict = pending && ['conflict', 'needs-rebase'].includes(pending.status);
  const comparison = conflict ? describeMetadataConflict(state, pending) : null;
  const localCount = localSummary.files + localSummary.drafts;
  const recovery = state?.history?.filter(entry => entry.resolution) ?? [];
  const statusText = { synced: '已同步', offline: '离线', unavailable: '暂时无法同步', 'authentication-required': '需重新验证',
    conflict: '有待处理的冲突', 'needs-rebase': '服务器已恢复，需核对待提交修改', 'waiting-for-changes': '等待同步确认', 'more-pending': '正在同步' }[status];
  const viewName = workspaceViews.find(([name]) => name === view)?.[1] ?? '资料库';
  const sectionName = showOriginals ? '本机原件' : viewName;
  useEffect(() => {
    if (!ready) return;
    // The desktop reading pane and the phone document scroll independently.
    document.getElementById('workspace-content')?.scrollTo({ top:0, behavior:'instant' });
    if (matchMedia('(width < 840px)').matches) window.scrollTo({ top:0, behavior:'instant' });
  }, [ready, view, showOriginals]);
  const commandHint = /Mac|iPad|iPhone/u.test(navigator.userAgentData?.platform ?? navigator.platform) ? '⌘ K' : 'Ctrl K';
  function navigateWorkspace(name) {
    setTool(null); setShortcut(null);
    setView(name); setSelectedId(null); setProjectRoute(null); setInboxSelection(null); setSearchScope(null);
    setHistoryId(null); setAskTarget(undefined); setSourceVersion(undefined); setShowOriginals(false);
  }
  function openResult({ view: destination, id, folderId = null }) {
    navigateWorkspace(destination);
    if (destination === 'projects') { routeChange.current = true; setProjectRoute({ id, folderId, tab:'content' }); }
    else if (destination === 'automation') setHistoryId(id);
    else setSelectedId(id);
  }
  const workNav = (name, label) => h('button', { key: name, type: 'button', className: 'unified-nav-item',
    'aria-pressed': view === name && !showOriginals, onClick: () => navigateWorkspace(name) },
    h(WorkspaceNavIcon, { view: name }), h('span', null, label));
  const originals = ready && live.current?.files && h('button', { type: 'button', className: 'unified-nav-item',
    'aria-pressed': showOriginals, onClick: () => { if (view === 'ai') navigateWorkspace('library'); setShowOriginals(value => !value); } },
    h(WorkspaceNavIcon, { view: 'originals' }), h('span', null, '本机原件'));
  const accountLink = (!nativeHost || live.current?.accountOrigin) && h('a', { className: 'unified-nav-item',
    href: nativeHost ? live.current.accountOrigin + '/account' : '/account',
    ...(nativeHost && { target:'_blank', rel:'noopener noreferrer' }) },
    h(WorkspaceNavIcon, { view: 'settings' }), h('span', null, '账号与安全'));
  const brand = h('a', { className: 'unified-wordmark', href: '/workspace' },
    h('img', { src: new URL('./mark.svg', import.meta.url).href, alt: '', width: 32, height: 32 }), h('span', null, 'Eremite'));
  if (!ready && entry === 'opening') return null;
  if (!ready && !nativeHost) {
    const legacy = entry === 'legacy';
    const signIn = entry === 'signin';
    const retry = entry === 'retry';
    return h('div', { className: 'identity-unlock', 'data-unlock-state': entry },
      h('header', null,
        h('a', { className: 'brand', href: '/' },
          h('img', { src: new URL('./mark.svg', import.meta.url).href, alt: '', width: 32, height: 32 }), 'Eremite'),
        h('a', { href: '/help' }, '帮助中心'), accountLink),
      h('main', { id: 'workspace-content' },
        h('section', { id: 'auth' },
          h('div', { className: 'identity-wordmark', lang: 'en', 'aria-hidden': true }, 'Eremite'),
          h('h1', null, retry ? '无法打开工作区' : signIn ? '登录 Eremite' : legacy ? '连接已有的离线资料' : entry === 'offline' ? '离线访问' : '工作区已锁定'),
          !retry && h('p', { className: 'unlock-summary' }, signIn ? '请先登录，再访问您的私人工作区。'
            : legacy ? '请输入此前的本机口令或旧密码。验证成功后，您可以使用当前账号密码访问离线资料。'
            : '使用账号密码打开此设备上的资料。'),
          noticeText && h('p', { role: 'status', className: 'unlock-status' }, noticeText),
          retry ? h('button', { className: 'access-primary-link', onClick: () => void unlock() }, '重试') :
          signIn ? h('a', { className: 'access-primary-link', href: '/login' }, '前往登录') :
          h('form', { className: 'unified-unlock', onSubmit: unlock },
            h('label', null, legacy ? '原口令或旧密码' : '账号密码', h('input', { type: 'password', name: 'phrase', autoComplete: 'off', minLength: 12, maxLength: 256, required: true, disabled: busy })),
            h('button', { type: 'submit', disabled: busy }, busy ? '正在解锁…' : '解锁资料库'),
            legacy && prior && h('details', { className:'unlock-fallback' },
              h('summary', null, '忘记旧密码？'),
              h('p', null, '从服务器重新同步已保存的资料。仅保存在此设备上的文件和修改会继续加密保留，仍需旧密码才能在「本机原件」中导出。'),
              h('button', { type:'submit', formNoValidate:true, className:'secondary', value:'rebuild', disabled:busy }, '保留旧副本并重新同步')),
            revokedProfile && h('div', { className: 'unlock-recovery' },
              h('p', null, '恢复文件包含未同步的记录、原件及文本草稿，下载后请妥善保管。'),
              h('button', { className: 'secondary', value: 'recover', disabled: busy }, '导出旧副本的修改'),
              h('button', { className: 'secondary', value: 'reauthorize', disabled: busy }, '重新授权此浏览器')),
            h('div', { className: 'auth-links' }, h('a', { href: '/login' }, '前往账号登录'))))));
  }
  return h('div', { className: 'unified-shell', 'data-ready': ready },
    h('a', { className: 'unified-skip-link', href: '#workspace-content' }, '跳到工作区内容'),
    ready && h(WorkspaceCommands, { icon: WorkspaceNavIcon, state, navigate: navigateWorkspace,
      shortcuts: [
        ...[['library','新建资料'], ['actions','新建行动']].map(([target,title]) => ({
          title, view:target, disabled:Boolean(conflict), invoke:() => { navigateWorkspace(target); setShortcut(crypto.randomUUID()); },
        })),
        ...toolCatalog.map(item => ({ tool:true, title:item.name, view:'automation',
          invoke:() => { navigateWorkspace('automation'); setTool(item.id); },
        })),
      ],
      openMatch: openResult, search: text => {
      navigateWorkspace('search');
      setSearchScope({ query: text, scope: 'global', commandId: crypto.randomUUID() });
    } }),
    h('aside', { className: 'unified-sidebar' }, brand,
      ready && h('nav', { 'aria-label': '工作区导航' },
        h('span', { className: 'unified-nav-label', title: personal?.title }, personal?.title || '常用功能'),
        h(PrimaryNavigation, { active: showOriginals ? undefined : view, navigate: navigateWorkspace }),
        h('div', { className: 'unified-nav-secondary' },
          h('span', { className: 'unified-nav-label' }, '管理'),
          workspaceViews.filter(([name]) => !primary.includes(name)).map(([name, label]) => workNav(name, label)),
          originals)),
      accountLink && h('div', { className: 'unified-sidebar-footer' }, personal?.display && h('span', { className:'profile-display' }, personal.display), accountLink)),
    h('div', { className: 'unified-main' },
    h('header', { className: 'unified-topbar' },
      h('div', { className: 'unified-topbar-start' },
        h('details', {
          className: 'unified-mobile-menu',
          onClick: event => {
            if (!event.target.closest('nav button, nav a')) return;
            event.currentTarget.open = false;
            event.currentTarget.querySelector('summary')?.focus();
          },
          onBlur: event => {
            if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
          },
          onKeyDown: event => {
            if (event.key !== 'Escape' || !event.currentTarget.open) return;
            event.preventDefault();
            event.stopPropagation();
            event.currentTarget.open = false;
            event.currentTarget.querySelector('summary')?.focus();
          },
        },
          h('summary', { 'aria-label': '更多工作区入口' }, h(WorkspaceNavIcon, { view: 'menu' })),
          h('nav', { 'aria-label': '更多入口' }, ready && workspaceViews.filter(([name]) => !primary.includes(name)).map(([name, label]) => workNav(name, label)),
            originals, personal?.display && h('span', { className:'profile-display' }, personal.display), accountLink)),
        h('span', { className: 'workspace-name', title: personal?.title }, personal?.title || '私人工作区'),
        ready && h('button', { type: 'button', className: 'quiet-button unified-topbar-search',
          'aria-keyshortcuts': 'Control+K Meta+K', 'aria-label':'搜索与跳转', 'aria-haspopup': 'dialog',
          onClick: event => event.currentTarget.dispatchEvent(new Event('eremite:open-command', { bubbles: true })) },
          h(WorkspaceNavIcon, { view: 'search' }), h('span', null, '搜索与跳转'), h('kbd', { 'aria-hidden': true }, commandHint))),
      h('div', { className: 'unified-topbar-end' },
        ready && h('p', { role: 'status', className: 'unified-sync', 'data-status': status, 'data-pending': (state.outbox.length + localCount) || undefined },
          status === 'synced' && !state.outbox.length && !localCount && h(WorkspaceNavIcon, { view: 'synced' }),
          status === 'synced' && localSummary.files ? '本机' : statusText ?? '正在连接',
          localSummary.files > 0 && ' · ' + localSummary.files + ' 份待传',
          localSummary.drafts > 0 && ' · ' + localSummary.drafts + ' 份草稿仅存本机',
          state.outbox.length ? ' · ' + state.outbox.length + ' 项待同步' : ''),
        ready && h('button', { type: 'button', className: 'quiet-button workspace-lock', 'aria-label': '锁定本机', title: '锁定本机', onClick: () => lock('', 'manual') }, h(WorkspaceNavIcon, { view: 'lock' }), h('span', null, '锁定本机')),
        desktopQuit.current && h('button', { className: 'quiet-button', disabled:busy, onClick: async () => {
          try { await desktopQuit.current(); desktopQuit.current=null; lock('已退出 Windows 宿主，本机副本已锁定。'); }
          catch { setNotice('未能退出宿主，请稍后重试。'); }
        } }, '退出 Windows 宿主'))),
    h('main', { className: 'unified-workspace-content', id: 'workspace-content', tabIndex: -1, 'aria-label': sectionName },
    noticeText && h('p', { role: 'status', className: 'unified-notice' }, noticeText),
    !ready ? h('p', { role: 'status' }, busy ? '正在读取本机工作区…' : '请从桌面应用重新打开工作区。') :
    h(globalThis.React.Fragment, null,
      live.current?.files && h('div', { hidden: !showOriginals, className: 'unified-originals' },
        h(NativeFiles, { session: live.current, selected, state, copies, onSync: () => {
          // File writes have a separate durable queue. Update the indicator
          // before any network attempt, even during an existing sync.
          void refreshLocalWork(actionReplica).catch(() => {});
          void run();
        }, visible: showOriginals })),
      (state.outbox.length > 0 || recovery.length > 0 || localCount > 0) && h('div', { className: 'unified-recovery-actions' },
        (state.outbox.length > 0 || localCount > 0) && h('button', { className: 'quiet-button', disabled: exporting, onClick: saveLocalWork }, exporting ? '正在核验…' : '导出待同步修改'),
        localCount > 0 && h('small', null, '含本机待传文件及文本草稿。导出文件含明文，请妥善保管。'),
        recovery.length > 0 && h('button', { className: 'quiet-button', onClick: () => exportConflicts(recovery) }, '导出本机冲突记录')),
      conflict && h(SyncConflict, { key: `${pending.operationId}:${comparison?.revision ?? ''}`, comparison,
        disabled: busy, restored: pending.status === 'needs-rebase', keepServer: discardConflict,
        projectName: id => getRows(state, 'projects').find(row => row.id === id)?.name,
        reapply: fields => reapplyConflict(pending.operationId, comparison.revision, fields) }),
      h('div', { key: view, hidden: showOriginals, className: 'unified-section' },
      view === 'trash' && h(WorkspaceHeader, { title: '回收站', description: '查看并恢复已移除的项目。' }),
      view === 'automation' ? h(WorkspaceAutomations,{key:historyId??tool??'automation',state,initialToolId:tool??undefined,initialRunId:historyId??undefined,
        readOnly:!isOnline||Boolean(conflict),refresh:run,executeTool:executeWorkspaceTool,native:workspaceTools,downloadResult:downloadToolResult,navigate:openAskPath}) :
      view === 'ai' ? h(WorkspaceAsk,{ request:askRequest,target:askTarget,openPath:openAskPath,historyRevision:getRows(state,'ai_threads').map(row=>row.id+':'+row.revision).join(','),retainIntent:actionReplica?.retainAskIntent,releaseIntent:actionReplica?.releaseAskIntent,close:()=>{setAskTarget(undefined);setView('library');} }) :
      view === 'actions' ? h(SharedActions, { key: shortcut ?? selectedId ?? 'actions', state, initialCreate: Boolean(shortcut),
        initialSelectedId: selectedId ?? undefined, readOnly: Boolean(conflict), refresh: () => { if (live.current === actionReplica) void run(); },
        mutate: (path, input) => {
          if (live.current !== actionReplica) throw new Error('identity_changed');
          return mutate(path, input);
        }, onNavigate: setView, openContent: id => openResult({ view: 'library', id }) }) :
      view === 'search' ? h(WorkspaceSearch, {
        key: searchScope?.commandId ?? view, state, query, header: WorkspaceHeader, onOpen: openResult,
        initialSearch: searchScope?.commandId ? searchScope.query : undefined,
        searchForm: onSearch => h(SharedSearchScope, { state, initial: { query: '', scope: 'global', ...searchScope }, onSearch }),
        online: !['offline', 'unavailable'].includes(status) }) : h(SharedInbox, {
        key: JSON.stringify([view, selectedId, projectRoute, sourceVersion, shortcut]), state, initialCreate: Boolean(shortcut), initialSelectedId: selectedId ?? undefined, initialFileVersion:sourceVersion,
        projectMode: view === 'projects', tagsMode: view === 'tags', trashMode: view === 'trash', initialProjectId: projectRoute?.id, initialFolderId: projectRoute?.folderId,
        initialTab: projectRoute?.tab, onRoute: route => {
          routeChange.current = true;
          setProjectRoute(route.id ? route : null);
          setSelectedId(null); setSourceVersion(undefined);
        },
        history: projectId => h(WorkspaceAutomations,{key:projectId,state,projectId,readOnly:!isOnline||Boolean(conflict),refresh:run,executeTool:executeWorkspaceTool,native:workspaceTools,downloadResult:downloadToolResult,navigate:openAskPath}),
        readOnly: Boolean(conflict), refresh: () => { if (live.current === actionReplica) void run(); },
        mutate: (path, input) => {
          if (live.current !== actionReplica) throw Error('identity_changed');
          return mutate(path, input);
        },
        onNavigate: (next, scope) => { if (next === 'search') setSearchScope(scope ?? null); setView(next); },
        openContent: id => setSelectedId(id),
        openAction: id => openResult({ view: 'actions', id }),
        select: setInboxSelection,
        openAsk: item=>{setAskTarget({target:{kind:'content',id:item.id},label:item.title});setView('ai');},
        uploadLimit: nativeHost ? '单个文件最大 512 MiB。原件先保存在本机，联网后自动上传。' : '单个离线原件最大 64 MiB。原件先保存在本机，联网后自动上传。',
        upload: async (file, location) => {
          if (live.current !== actionReplica || file.size <= 0) throw Error('upload_unavailable');
          await useFiles('stage', file, location);
          if (live.current === actionReplica) { setNotice(''); void run(); }
        },
        download: item => downloadVersion(item.id, item.current_version_id, item.original_name ?? item.title),
        fileOnline: isOnline && !conflict,
        fileOperations: {
          download: (id, version) => downloadVersion(id, version, getRows(state, 'file_versions').find(row => row.id === version)?.file_name),
          replace: async (file, target) => { await useFiles('stage', file, { kind: 'replace', ...target }); void run(); },
          readText: (...args) => useFiles('readText', ...args),
          hasOfflineText: !nativeHost?(...args)=>useFiles('hasOfflineText',...args):undefined,
          saveText: input => useFiles('saveText', input, {offline:!isOnline}),
          restore: input => useFiles('restore', input),
        },
        extras: row => row.status !== 'archived' && h(DraftCommand, { row, executeDrafts, disabled: busy || Boolean(conflict) || ['offline', 'unavailable'].includes(status) }),
        preview: (id, versionId, options) => {
          const row = items.find(item => item.id === id);
          const fixedVersion = versionId ?? getRows(state, 'file_assets').find(asset => asset.content_item_id === id)?.current_version_id;
          return row && fixedVersion && h(FileReadOnly, {
            key: id + ':' + fixedVersion, row, versionId: fixedVersion, query, mode: options?.mode, zoom: options?.zoom, onImageReady: options?.onImageReady, fetchOriginal: actionReplica?.fetchOriginal, online: isOnline, MarkdownContent: ViewerMarkdownContent,
            cachedPreview: (...args) => useFiles('cachedPreview', ...args),
            mediaSource: actionReplica?.mediaSource,
            fetchCachedOriginal: (...args) => useFiles('fetchCachedOriginal', ...args),
            pin: (...args) => useFiles('pin', ...args),
          });
        },
      }))))));
}

const mount = document.getElementById('unified-workspace');
globalThis.ReactDOM.createRoot(mount).render(h(App));


