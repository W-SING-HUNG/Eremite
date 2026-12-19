// Retired replicas remain encrypted in their own device partition. The index
// contains no names, credentials, plaintext records or keys.
const indexKey = profile => 'eremite:retained:v1:' + JSON.stringify([profile.accountId, profile.workspaceId]);
const isId = value => typeof value === 'string' && /^[a-f0-9-]{36}$/i.test(value);
export function retainedCopies(profile) {
  const entries = JSON.parse(localStorage.getItem(indexKey(profile)) ?? '[]');
  if (!Array.isArray(entries) || !entries.every(entry => isId(entry.deviceId) && Number.isSafeInteger(entry.savedAt)))
    throw Error('recovery_index_invalid');
  return entries.filter(entry => entry.deviceId !== profile.deviceId);
}

export function retainCopy(profile) {
  if (!isId(profile.deviceId)) throw Error('recovery_index_invalid');
  const saved = [{ deviceId: profile.deviceId, savedAt: Date.now() }, ...retainedCopies(profile)];
  localStorage.setItem(indexKey(profile), JSON.stringify(saved));
}

function save(parts, name) {
  const url = URL.createObjectURL(new Blob(parts, { type: 'application/json' }));
  try { Object.assign(document.createElement('a'), { href: url, download: name }).click(); }
  finally { setTimeout(() => URL.revokeObjectURL(url), 30000); }
}

function base64Parts(buffer) {
  const bytes = new Uint8Array(buffer);
  const parts = [];
  // Alignment avoids intermediate padding. Never spread a whole file.
  for (let i = 0; i < bytes.length; i += 24576)
    parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 24576))));
  return new Blob(parts);
}

const digest = async bytes => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
  .map(b => b.toString(16).padStart(2, '0')).join('');

export async function localWork(files) {
  const [entries, drafts] = await Promise.all([files.list(), files.drafts?.() ?? []]);
  return { files: entries.filter(row => !['cached', 'uploaded'].includes(row.status)), drafts };
}

// Never replay an operation from a download. Every file and text draft is
// bound to the original identifiers so restoration can be reviewed manually.
export async function exportWork(store, files, allowed) {
  const snapshot = await store.getState();
  const work = await localWork(files);
  const drafts = [];
  for (const { reference, text } of work.drafts) {
    const bytes = new TextEncoder().encode(text);
    drafts.push({ reference, text, bytes: bytes.length, sha256: await digest(bytes) });
  }
  const header = { format: 'eremite.local-work.v2', epoch: snapshot.epoch, pending: snapshot.outbox,
    conflicts: snapshot.history?.filter(entry => entry.resolution) ?? [], drafts };
  const parts = [JSON.stringify(header).slice(0, -1), ',"files":['];
  for (const [i, entry] of work.files.entries()) {
    if (!await allowed()) throw Error('identity_changed');
    const bytes = await files.recoveryBytes(entry.localId);
    if (bytes.byteLength !== entry.byteSize || await digest(bytes) !== entry.sha256)
      throw Error('recovery_integrity');
    const { localId, operationId, fileName, byteSize, sha256, kind, title, contentId, expectedVersionId, projectId, folderId, status } = entry;
    const meta = { localId, operationId, fileName, byteSize, sha256, kind, title, contentId, expectedVersionId, projectId, folderId, status };
    parts.push(i ? ',' : '', JSON.stringify(meta).slice(0, -1), ',"base64":"', base64Parts(bytes), '"}');
  }
  const refreshed = await store.getState();
  if (JSON.stringify(work) !== JSON.stringify(await localWork(files)) ||
      snapshot.epoch !== refreshed.epoch || JSON.stringify(snapshot.outbox) !== JSON.stringify(refreshed.outbox) ||
      JSON.stringify(snapshot.history) !== JSON.stringify(refreshed.history)) throw Error('recovery_changed');
  if (!await allowed()) throw Error('identity_changed');
  parts.push('],"complete":true}');
  save(parts, 'eremite-pending-operations.json');
}

export function exportConflicts(records) {
  save([JSON.stringify({ recovered: records }, null, 2)], 'eremite-sync-recovery.json');
}

export function RetainedCopies({ profile, copies, onExport }) {
  const { createElement: h, useState } = globalThis.React;
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  if (!copies.length) return null;
  return h('details', { className: 'retained-copies' },
    h('summary', null, '已保留的加密副本（' + copies.length + '）'),
    h('p', null, '输入对应的旧密码或原本机口令，导出当时未同步的记录、文件和文本草稿。导出文件含明文，请妥善保管。'),
    h('form', { onSubmit: async event => {
      event.preventDefault();
      if (pending) return;
      const form = event.currentTarget;
      const fields = new FormData(form);
      const deviceId = fields.get('copy');
      if (!copies.some(entry => entry.deviceId === deviceId)) return;
      setPending(true); setMessage('');
      try {
        await onExport({ ...profile, deviceId }, fields.get('oldPassword'));
        setMessage('已生成恢复文件。请核对下载内容后再手动恢复。');
      } catch { setMessage('导出未完成。请检查旧密码、当前登录账号和网络连接。原副本仍保留。'); }
      finally { form.reset(); setPending(false); }
    } },
    h('label', null, '副本保存时间', h('select', { name: 'copy', disabled: pending },
      copies.map(item => h('option', { key: item.deviceId, value: item.deviceId }, new Date(item.savedAt).toLocaleString('zh-CN', { hour12:false }))))),
    h('label', null, '旧密码或原本机口令', h('input', { type:'password', name:'oldPassword', autoComplete:'off', required:true, disabled:pending })),
    h('button', { className:'quiet-button', disabled:pending }, pending ? '正在核验…' : '导出保留的修改')),
    message && h('p', { role: 'status' }, message));
}
