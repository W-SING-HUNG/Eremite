/** Same-origin bridge supplied by the Windows Host. */
export async function startNativeSession() {
  if (location.protocol !== 'http:' || location.hostname !== '127.0.0.1' ||
      document.documentElement.dataset.eremiteHost !== 'native') throw new Error('native_origin_required');
  const match = /^#device=([A-Za-z0-9_-]{43})$/u.exec(location.hash);
  if (!match) throw new Error('native_launch_required');
  history.replaceState(null, '', location.pathname);
  let capability = match[1];
  let bound;
  const request = async (path, options = {}, readError = true) => {
    if (!capability || !path.startsWith('/api/native/')) throw new Error('native_closed');
    const headers = new Headers(options.headers);
    headers.set('Authorization', 'Bearer ' + capability);
    const response = await fetch(path, { ...options, headers, cache: 'no-store', credentials: 'omit', redirect: 'error' });
    if (!response.ok && readError) {
      const detail = await response.json().catch(() => null);
      throw Object.assign(new Error(detail?.code ?? 'native_unavailable'), { code: detail?.code, status: response.status });
    }
    return response;
  };
  const json = async (path, input) => (await request(path, input === undefined ? {} :
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) })).json();
  const state = async () => {
    const result = await json('/api/native/state');
    if (!bound) bound = Object.freeze(result.profile);
    if (['accountId','workspaceId','deviceId'].some(field => !bound?.[field] || result.profile?.[field] !== bound[field]))
      throw new Error('native_account_mismatch');
    return result;
  };
  const connection = await state();
  const close = () => { capability = null; };
  const store = Object.freeze({
    async getState() { return (await state()).replica; },
    async enqueueCommand(command) { return json('/api/native/command', command); },
    async resolveCommand(operationId) { return json('/api/native/resolve', { operationId }); },
    async reapplyMetadataConflict(operationId, choice) { return json('/api/native/resolve', { operationId, choice }); },
    async syncOnce() { return (await json('/api/native/sync', {})).replica; },
    close,
  });
  async function cachedFile(contentId, versionId) {
    const snapshot = await state();
    const entry = snapshot.files.find(item => item.status === 'cached' && item.epoch === snapshot.replica.epoch &&
      item.contentId === contentId && item.versionId === versionId);
    if (!entry) throw new Error('offline_original_missing');
    return entry;
  }
  const files = Object.freeze({
    async cachedPreview(contentId, versionId) {
      const entry = await cachedFile(contentId, versionId);
      return json('/api/native/files/cached-preview?' + new URLSearchParams({ localId: entry.localId }));
    },
    async fetchCachedOriginal(contentId, versionId, signal) {
      const entry = await cachedFile(contentId, versionId);
      return request('/api/native/files/content?' + new URLSearchParams({ localId: entry.localId }), { signal });
    },
    async list() { return (await state()).files; },
    async stage(file, target = {}) {
      const metadata = { ...target, fileName: file.name, byteSize: file.size };
      return (await request('/api/native/files/stage', { method: 'POST', headers: {
        'Content-Type': 'application/octet-stream', 'X-Eremite-File-Metadata': encodeURIComponent(JSON.stringify(metadata)),
      }, body: file })).json();
    },
    readText(contentId, versionId) {
      const path = '/api/files/text?' + new URLSearchParams({ contentId, ...(versionId ? { versionId } : {}) });
      return json('/api/native/query?' + new URLSearchParams({ path }));
    },
    async saveText({ contentId, expectedVersionId, idempotencyKey, text, convertToUtf8 }) {
      return (await request('/api/native/files/text', { method: 'POST', body: text, headers: {
        'Content-Type': 'text/plain; charset=utf-8', 'Idempotency-Key': idempotencyKey,
        'X-Eremite-Content-Id': contentId, 'X-Eremite-Expected-Version-Id': expectedVersionId,
        'X-Eremite-Convert-To-UTF8': String(convertToUtf8),
      } })).json();
    },
    restore(input) { return json('/api/native/files/restore', input); },
    async pin(contentId, versionId) { return json('/api/native/files/pin', { contentId, versionId }); },
    async recoveryBytes(localId) {
      return (await request('/api/native/files/content?' + new URLSearchParams({ localId }))).arrayBuffer();
    },
    async download(localId, name) {
      const blob = await (await request('/api/native/files/content?' + new URLSearchParams({ localId }))).blob();
      const url = URL.createObjectURL(blob);
      const anchor = Object.assign(document.createElement('a'), { href: url, download: name });
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
  });
  const nativeTools=Object.freeze({deviceId:bound.deviceId,mode:connection.nativeTools?'device':'host',
    async availability(id){const engines=await json('/api/native/tools/availability');return id==='core.pdf-tools'?engines.pdf:engines.converter;},
    async options(id,query,signal){const search=new URLSearchParams(query);search.set('toolId',id);return (await request('/api/native/tools/options?'+search,{signal})).json();},
    execute(input){return json('/api/native/tools/execute', input);},
  });
  const quitDesktop=connection.nativeTools?async ()=>{
    const response=await fetch('/api/native/shutdown',{method:'POST',credentials:'omit',redirect:'error',
      headers:{Authorization:'Bearer '+match[1],'Content-Type':'application/json'},body:'{}'});
    if(!response.ok)throw Error('native_shutdown_unavailable');
  }:undefined;
  return Object.freeze({ profile: bound, store, files, close, nativeTools, quitDesktop,
    preferences: connection.preferences, accountOrigin: connection.accountOrigin,
    async mediaSource(contentId, versionId, signal) {
      const response = await request('/api/native/media', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contentId, versionId }), signal });
      const { path } = await response.json();
      if (!/^\/api\/native\/media\/[A-Za-z0-9_-]{43}$/u.test(path ?? '')) throw new Error('native_media_not_available');
      return path;
    },
    fetchOriginal(contentId, versionId, signal) {
      return request('/api/native/files/remote?' + new URLSearchParams({ contentId, versionId }), { signal });
    },
    askRequest(query, options) { return request('/api/native/ai' + query, options, false); },
    executeDrafts(input, epoch) { return json('/api/native/draft-tool', { input, epoch }); },
    async query(path, signal) { return (await request('/api/native/query?' + new URLSearchParams({ path }), { signal })).json(); },
  });
}
