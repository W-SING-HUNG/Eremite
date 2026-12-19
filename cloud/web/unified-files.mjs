import { offlinePreviewSnapshot } from './file-viewer.js';

// Web Crypto processes one original at a time. Large original queues use the Windows Host.
const maximumOfflineBytes = 64 * 1024 * 1024;
const sha256 = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
const fail = (code, status = 400) => { throw Object.assign(new Error(code), { code, status }); };
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const allowedName = value => typeof value === 'string' && value.length > 0 && value.length <= 255 && !/[\u0000-\u001f\u007f/\\]/u.test(value) && !['.', '..'].includes(value);

async function boundedBytes(response, expected) {
  const reader = response.body.getReader();
  const bytes = new Uint8Array(expected);
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if (size + part.value.length > expected) fail('offline_original_length');
      bytes.set(part.value, size);
      size += part.value.length;
    }
    if (size !== expected) fail('offline_original_length');
    return bytes;
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export function createBrowserFiles({ vault, store, profile, release }) {
  const partition = 'offline-original-queue';
  const state = async () => (await vault.read(partition)) ?? { entries: [] };
  const update = work => vault.transact(partition, current => {
    const value = current ?? { entries: [] };
    work(value.entries);
    return value;
  });
  const list = async () => (await state()).entries;
  let syncing, saving = false;

  async function epoch() {
    const { epoch: current } = await store.getState();
    if (!hash(current)) fail('offline_original_requires_snapshot', 409);
    return current;
  }
  async function request(path, current, options = {}) {
    const principal = await fetch('/api/session', { cache: 'no-store', credentials: 'same-origin', redirect: 'error' });
    if (!principal.ok) {
      const body = principal.status === 503 ? await principal.json().catch(() => null) : null;
      if (body?.code === 'network_unavailable') fail('network_unavailable', 503);
      fail('identity_required', principal.status);
    }
    const session = await principal.json();
    if (session.principal?.userId !== profile.accountId || session.principal?.workspaceId !== profile.workspaceId)
      fail('offline_original_account_mismatch', 403);
    const headers = new Headers(options.headers);
    headers.set('X-Eremite-Sync-Epoch', current);
    headers.set('X-Eremite-Sync-Device', profile.deviceId);
    headers.set('X-Eremite-CSRF', session.csrfToken);
    headers.set('X-Eremite-Client-Release', release);
    const response = await fetch(path, { ...options, headers, cache: 'no-store', credentials: 'same-origin', redirect: 'error' });
    if (!response.ok) {
      const value = await response.json().catch(() => null);
      fail(typeof value?.code === 'string' ? value.code : 'offline_original_request_failed', response.status);
    }
    return response;
  }

  async function saveOriginal(metadata, getBytes) {
    if (saving) fail('offline_original_busy', 409);
    if (!allowedName(metadata.fileName) || !Number.isSafeInteger(metadata.byteSize) || metadata.byteSize < 0 ||
        metadata.byteSize > maximumOfflineBytes) fail('offline_original_size_or_name', 413);
    saving = true;
    try {
      const localId = crypto.randomUUID();
      const bytes = await getBytes();
      if (bytes.byteLength !== metadata.byteSize) fail('offline_original_length');
      const digest = await sha256(bytes);
      if (metadata.sha256 && digest !== metadata.sha256) fail('offline_original_digest');
      const entry = { ...metadata, localId, sha256: digest, operationId: crypto.randomUUID() };
      await vault.putOriginal(localId, bytes);
      await update(entries => entries.push(entry));
      return entry;
    } finally { saving = false; }
  }
  async function stage(file, { title = '', projectId = null, folderId = null, kind = 'upload', contentId, expectedVersionId } = {}) {
    title = typeof title === 'string' ? title.normalize('NFKC').trim() : '';
    if (title.length > 500 || (projectId !== null && !uuid(projectId)) || (folderId !== null && (!projectId || !uuid(folderId))))
      fail('offline_original_invalid_metadata');
    if (!['upload','replace'].includes(kind) || (kind === 'replace' && (!uuid(contentId) || !uuid(expectedVersionId))))
      fail('offline_original_reference');
    const target = kind === 'replace' ? { kind, contentId, expectedVersionId } : { kind, title, projectId, folderId };
    return saveOriginal({ fileName: file.name, byteSize: file.size, ...target, epoch: await epoch(), status: 'queued' }, () => file.arrayBuffer());
  }
  async function pin(contentId, versionId) {
    if (!uuid(contentId) || !uuid(versionId)) fail('offline_original_reference');
    const current = await epoch();
    const query = new URLSearchParams({ contentId, versionId });
    const descriptor = await (await request('/api/files/descriptor?' + query, current)).json();
    if (descriptor.contentId !== contentId || descriptor.versionId !== versionId || !hash(descriptor.sha256)) fail('offline_original_reference');
    const instructions = await (await request('/api/files/preview?' + query, current, { headers: { Accept: 'application/json' } })).json();
    const preview = offlinePreviewSnapshot(descriptor, instructions);
    const existing = (await list()).find(entry => entry.contentId === contentId && entry.versionId === versionId && entry.status === 'cached' && entry.epoch === current);
    if (existing) {
      await verifiedBytes(existing);
      await update(entries => { const entry = entries.find(row => row.localId === existing.localId); entry.preview = preview; });
      return { ...existing, preview };
    }
    return saveOriginal({ fileName: descriptor.fileName, byteSize: descriptor.byteSize, sha256: descriptor.sha256,
      epoch: current, status: 'cached', contentId, versionId, preview }, async () =>
      boundedBytes(await request('/api/files/download?' + query, current), descriptor.byteSize));
  }
  async function verifiedBytes(entry) {
    const bytes = await vault.readOriginal(entry.localId);
    if (bytes.byteLength !== entry.byteSize || await sha256(bytes) !== entry.sha256) fail('offline_original_digest');
    return bytes;
  }
  async function download(localId, fileName) {
    const entry = (await list()).find(item => item.localId === localId);
    if (!entry) fail('offline_original_missing', 404);
    const bytes = await verifiedBytes(entry);
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
    Object.assign(document.createElement('a'), { href: url, download: fileName }).click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  async function settle(entry, result) {
    if (!result || result.sha256 !== entry.sha256 || result.byteSize !== entry.byteSize ||
        !uuid(result.contentId) || !uuid(result.versionId) || (entry.kind === 'replace' && result.contentId !== entry.contentId)) fail('offline_original_receipt_mismatch', 503);
    await update(entries => Object.assign(entries.find(item => item.localId === entry.localId), {
      status: 'uploaded', contentId: result.contentId, versionId: result.versionId, error: null,
    }));
  }
  async function syncWork() {
    const current = await epoch();
    let uploaded = 0;
    for (const entry of await list()) {
      if (!['queued', 'uploading'].includes(entry.status)) continue;
      if (entry.epoch !== current) {
        await update(entries => Object.assign(entries.find(item => item.localId === entry.localId), { status: 'needs-rebase', error: 'sync_epoch_changed' }));
        continue;
      }
      try {
        let receipt = null;
        try { receipt = await (await request('/api/files/operation?' + new URLSearchParams({ idempotencyKey: entry.operationId }), current)).json(); }
        catch (error) { if (error.status !== 404 || error.code !== 'not_found') throw error; }
        if (receipt?.state === 'committed') { await settle(entry, receipt.result); uploaded++; continue; }
        if (receipt && !['failed', 'cancelled', 'reconciled'].includes(receipt.state)) break;
        if (receipt) {
          const nextId = crypto.randomUUID();
          const confirmed = await update(entries => {
            const row = entries.find(item => item.localId === entry.localId);
            if (row.operationId === entry.operationId && ['queued', 'uploading'].includes(row.status))
              Object.assign(row, { operationId: nextId, previousAttempt: entry.operationId });
          });
          const row = confirmed.entries.find(item => item.localId === entry.localId);
          if (!['queued', 'uploading'].includes(row.status)) continue;
          entry.operationId = row.operationId;
        }
        const bytes = await verifiedBytes(entry);
        await update(entries => Object.assign(entries.find(item => item.localId === entry.localId), { status: 'uploading', error: null }));
        const replacing = entry.kind === 'replace';
        const response = await request(replacing ? '/api/files/replace' : '/api/files/upload', current, { method: 'POST', body: bytes, headers: {
          'Content-Type': 'application/octet-stream', 'Idempotency-Key': entry.operationId,
          'X-Eremite-File-Name': encodeURIComponent(entry.fileName), 'X-Eremite-File-Sha256': entry.sha256,
          ...(replacing ? { 'X-Eremite-Content-Id': entry.contentId, 'X-Eremite-Expected-Version-Id': entry.expectedVersionId }
            : { 'X-Eremite-File-Title': encodeURIComponent(entry.title || entry.fileName), 'X-Eremite-Project-Id': entry.projectId ?? 'null',
              'X-Eremite-Folder-Id': entry.folderId ?? 'null' }),
        } });
        await settle(entry, await response.json());
        uploaded++;
      } catch (error) {
        const code = error.code ?? 'network_unavailable';
        await update(entries => {
          const row = entries.find(item => item.localId === entry.localId);
          row.error = code;
          if (code === 'sync_epoch_changed') row.status = 'needs-rebase';
          else if (error.code === 'revision_conflict') row.status = 'conflict';
          else if ([400, 410, 413, 415, 422].includes(error.status)) row.status = 'failed';
        });
        if (error.status === 401 || error.status === 403 || code === 'not_found') throw error;
        break;
      }
    }
    return { uploaded };
  }
  const draftsSlot='workspace-text-drafts';
  const draftKey=(contentId,versionId)=>{
    if(!uuid(contentId)||!uuid(versionId))fail('offline_original_reference');
    return contentId+':'+versionId;
  };
  async function storeDraft(key,change){
    return vault.transact(draftsSlot,value=>{
      const records=value??{};
      const next=change(records[key]);
      if(next)records[key]=next;
      else delete records[key];
      const bytes=new TextEncoder().encode(JSON.stringify(records)).byteLength;
      if(Object.keys(records).length>24||bytes>32*1024*1024)fail('offline_text_draft_capacity',507);
      return records;
    });
  }
  async function readText(contentId,versionId){
    if(!uuid(contentId)||(versionId!==undefined&&!uuid(versionId)))fail('offline_original_reference');
    let snapshot;
    const initial=versionId?draftKey(contentId,versionId):null;
    try{
      snapshot=await (await request('/api/files/text?'+new URLSearchParams({contentId,...(versionId?{versionId}:{})}),await epoch())).json();
    }catch(error){
      if(initial&&(error instanceof TypeError||error.code==='network_unavailable')){
        const saved=(await vault.read(draftsSlot))?.[initial];
        if(saved)return {...saved.base,localDraft:saved.draft??undefined};
      }
      throw error;
    }
    if(snapshot.contentId!==contentId||(versionId&&snapshot.versionId!==versionId)||typeof snapshot.text!=='string')fail('offline_original_reference');
    const key=draftKey(contentId,snapshot.versionId);
    try{
      const records=await storeDraft(key,previous=>({base:snapshot,...(previous?.draft!==undefined?{draft:previous.draft}:{})}));
      return {...snapshot,localDraft:records[key]?.draft??undefined};
    }catch(error){
      if(error.code!=='offline_text_draft_capacity'&&error.name!=='QuotaExceededError')throw error;
      return snapshot;
    }
  }
  async function saveOfflineText({contentId,expectedVersionId,text}){
    const key=draftKey(contentId,expectedVersionId);
    if(typeof text!=='string'||new TextEncoder().encode(text).byteLength>5*1024*1024)fail('offline_text_draft_capacity',507);
    await storeDraft(key,previous=>{
      if(!previous)fail('offline_text_base_unavailable',409);
      return {base:previous.base,draft:text};
    });
    return {draftSaved:true};
  }
  async function fetchOriginal(contentId, versionId, signal) {
    if (!uuid(contentId) || !uuid(versionId)) fail('offline_original_reference');
    return request('/api/files/download?' + new URLSearchParams({ contentId, versionId }), await epoch(), { signal });
  }
  async function cachedFile(contentId, versionId) {
    if (!uuid(contentId) || !uuid(versionId)) fail('offline_original_reference');
    const current = await epoch();
    const entry = (await list()).find(item => item.status === 'cached' && item.epoch === current &&
      item.contentId === contentId && item.versionId === versionId);
    if (!entry) fail('offline_original_missing', 404);
    return entry;
  }
  return Object.freeze({ stage, pin, download, list, fetchOriginal,
    async drafts() {
      const records = await vault.read(draftsSlot) ?? {};
      return Object.entries(records).filter(([, value]) => typeof value.draft === 'string')
        .map(([reference, value]) => ({ reference, text: value.draft }));
    },
    async recoveryBytes(id) {
      const entry = (await list()).find(item => item.localId === id);
      if (!entry) fail('offline_original_missing', 404);
      return verifiedBytes(entry);
    },
    async cachedPreview(contentId, versionId) {
      const entry = await cachedFile(contentId, versionId);
      if (!entry.preview) fail('offline_preview_unavailable', 404);
      await verifiedBytes(entry);
      return entry.preview;
    },
    async fetchCachedOriginal(contentId, versionId, signal) {
      signal?.throwIfAborted();
      const entry = await cachedFile(contentId, versionId);
      const bytes = await verifiedBytes(entry);
      signal?.throwIfAborted();
      return new Response(bytes, { headers: { 'Content-Length': String(entry.byteSize), 'Content-Type': 'application/octet-stream' } });
    },
    readText,
    async hasOfflineText(contentId,versionId,{draftOnly=false}={}){
      const saved=(await vault.read(draftsSlot))?.[draftKey(contentId,versionId)];
      return Boolean(saved&&(draftOnly?saved.draft!==undefined:saved.base));
    },
    async saveText(input,{offline=false}={}) {
      if(offline)return saveOfflineText(input);
      const {contentId,expectedVersionId,idempotencyKey,text,convertToUtf8}=input;
      const key=draftKey(contentId,expectedVersionId);
      try{
        const result=await (await request('/api/files/text',await epoch(),{method:'POST',body:text,headers:{
          'Content-Type':'text/plain; charset=utf-8','Idempotency-Key':idempotencyKey,
          'X-Eremite-Content-Id':contentId,'X-Eremite-Expected-Version-Id':expectedVersionId,'X-Eremite-Convert-To-UTF8':String(convertToUtf8),
        }})).json();
        if(result.contentId!==contentId||!uuid(result.versionId))fail('offline_original_receipt_mismatch',503);
        await storeDraft(key,previous=>previous?{base:previous.base}:null).catch(()=>{});
        return result;
      }catch(error){
        if(error instanceof TypeError||error.code==='network_unavailable')return saveOfflineText(input);
        throw error;
      }
    },
    async restore(input) {
      return (await request('/api/files/restore', await epoch(), { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) })).json();
    },
    sync() {
    if (!syncing) syncing = syncWork().finally(() => { syncing = null; });
    return syncing;
  } });
}
