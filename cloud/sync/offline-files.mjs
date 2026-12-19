import { offlinePreviewSnapshot } from '../web/file-viewer.js';
import { createNativeReplicaProtection } from './native-replica-protection.mjs';
import { Readable } from 'node:stream';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync, createReadStream } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';

export const installedOfflineRoot = path.resolve(fileURLToPath(new URL('../../../workspace-originals/', import.meta.url)));
export const syntheticOfflineRoot = path.resolve(fileURLToPath(new URL('../../../offline-file-fixtures/', import.meta.url)));
const maximumBytes = 512 * 1024 * 1024;
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);
const fail = (code, status = 400) => { throw Object.assign(new Error(code), { code, status }); };
const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
function directoryChain(target) {
  const parsed = path.parse(target); let current = parsed.root;
  for (const part of target.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part); const stat = lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !same(realpathSync.native(current), current)) fail('offline_file_link_forbidden');
  }
}
function regular(filename) {
  const stat = lstatSync(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !same(realpathSync.native(filename), filename)) fail('offline_file_link_forbidden');
  return stat;
}
function admitted(directory, identity, protectedFiles, installed) {
  if (installed && (process.platform !== 'win32' || !protectedFiles)) fail('offline_file_protection_required');
  const base = installed ? installedOfflineRoot : syntheticOfflineRoot;
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) fail('offline_file_synthetic_path_required');
  const root = path.resolve(directory);
  if (!same(path.dirname(root), base) || !/^files-[a-zA-Z0-9-]{1,100}$/u.test(path.basename(root))) fail('offline_file_synthetic_path_required');
  directoryChain(path.dirname(base));
  for (const folder of [base, root, path.join(root, 'blobs'), path.join(root, 'staging')]) {
    if (!existsSync(folder)) mkdirSync(folder);
    directoryChain(folder);
  }
  const marker = path.join(root, '.synthetic-offline-files.json');
  const expected = JSON.stringify({ purpose: installed ? 'eremite-windows-files' : 'eremite-synthetic-offline-files', version: protectedFiles ? 2 : 1, identity });
  if (!existsSync(marker)) writeFileSync(marker, expected, { flag: 'wx', mode: 0o600 });
  regular(marker);
  if (readFileSync(marker, 'utf8') !== expected) fail('offline_file_partition_mismatch');
  return root;
}
async function verify(filename, expected, protection) {
  const stat = regular(filename);
  if (!protection && stat.size !== expected.byteSize) fail('offline_file_integrity', 503);
  const hash = createHash('sha256'); let header;
  const bytes = protection ? protection.read(filename, expected.byteSize, { captureHeader: value => { header = value; } }) : createReadStream(filename);
  for await (const chunk of bytes) hash.update(chunk);
  if (hash.digest('hex') !== expected.sha256) fail('offline_file_integrity', 503);
  return header;
}
function metadata(input) {
  const fileName = input?.fileName;
  if (typeof fileName !== 'string' || !fileName || fileName.length > 255 || /[\u0000-\u001f\u007f/\\]/u.test(fileName) || ['.', '..'].includes(fileName)) fail('offline_file_invalid_name');
  if (!Number.isSafeInteger(input.byteSize) || input.byteSize < 0 || input.byteSize > maximumBytes) fail('file_too_large', 413);
  if (input.sha256 !== undefined && !/^[a-f0-9]{64}$/u.test(input.sha256)) fail('offline_file_invalid_hash');
  for (const key of ['contentId', 'expectedVersionId', 'projectId', 'folderId']) if (input[key] != null && !uuid(input[key])) fail('offline_file_invalid_id');
  if (input.kind !== undefined && !['upload', 'replace'].includes(input.kind)) fail('offline_file_invalid_kind');
  if (input.kind === 'replace' && (!uuid(input.contentId) || !uuid(input.expectedVersionId))) fail('offline_file_invalid_id');
  if (input.title !== undefined && typeof input.title !== 'string') fail('offline_file_invalid_title');
  const title = input.title?.normalize('NFKC').trim();
  if (title && title.length > 500) fail('offline_file_invalid_title');
  if (typeof input.epoch !== 'string' || !/^[a-f0-9]{64}$/u.test(input.epoch)) fail('offline_file_epoch_required');
  return { kind: input.kind ?? 'upload', fileName, byteSize: input.byteSize, epoch: input.epoch, ...(title ? { title } : {}),
    ...(input.kind === 'replace' ? { contentId: input.contentId, expectedVersionId: input.expectedVersionId } : { projectId: input.projectId ?? null, folderId: input.folderId ?? null }) };
}

/** Immutable bytes on disk; the supplied SQLite store owns only queue metadata. */
export function createOfflineFiles({ directory, store, accountId, workspaceId, deviceId, serverOrigin, protectionKey, request, installedAccount = false } = {}) {
  if (![accountId, workspaceId, deviceId].every(uuid) || !store?.transact || typeof request !== 'function') fail('offline_file_invalid_options');
  const identity = JSON.stringify([new URL(serverOrigin).origin, accountId, workspaceId, deviceId]);
  const root = admitted(directory, identity, protectionKey !== undefined, installedAccount); const partition = 'offline-files:' + identity;
  const protection = protectionKey === undefined ? null : createNativeReplicaProtection(protectionKey, partition);
  const check = () => directoryChain(root);
  const stateOf = value => {
    const state = value ?? { version: 1, identity, entries: [] };
    if (state.version !== 1 || state.identity !== identity) fail('offline_file_partition_mismatch');
    return state;
  };
  const update = work => store.transact(partition, value => { const state = stateOf(value); work(state); return state; });
  const state = async () => { check(); return stateOf(await store.read(partition)); };
  const blobPath = sha => { if (!/^[a-f0-9]{64}$/u.test(sha)) fail('offline_file_invalid_hash'); check(); directoryChain(path.join(root, 'blobs')); return path.join(root, 'blobs', protection ? protection.filename(sha) : sha); };
  const stream = (filename, entry, expectedHeader) => protection ? Readable.from(protection.read(filename, entry.byteSize, { expectedHeader })) : createReadStream(filename);
  let active = null;
  async function persist(input, body) {
    check(); directoryChain(path.join(root, 'staging'));
    const stage = path.join(root, 'staging', randomUUID() + '.part');
    const handle = await open(stage, 'wx', 0o600); const hash = createHash('sha256'); let size = 0; let closed = false;
    let encrypted;
    try {
      if (protection) encrypted = await protection.writer(handle, input.byteSize);
      for await (const chunk of body ?? []) {
        if (!(chunk instanceof Uint8Array)) fail('offline_file_invalid_body');
        size += chunk.byteLength;
        if (size > maximumBytes || size > input.byteSize) fail('file_too_large', 413);
        hash.update(chunk);
        if (encrypted) await encrypted.append(chunk);
        else {
          let offset = 0;
          while (offset < chunk.byteLength) { const result = await handle.write(chunk, offset, chunk.byteLength - offset); if (!result.bytesWritten) fail('offline_file_write_failed', 507); offset += result.bytesWritten; }
        }
      }
      if (size !== input.byteSize) fail('offline_file_length_mismatch');
      const sha256 = hash.digest('hex');
      if (input.sha256 && input.sha256 !== sha256) fail('offline_file_integrity');
      await encrypted?.finish();
      await handle.sync(); await handle.close(); closed = true;
      const destination = blobPath(sha256);
      if (existsSync(destination)) { await verify(destination, { byteSize: size, sha256 }, protection); await unlink(stage); }
      else { regular(stage); await rename(stage, destination); }
      await verify(destination, { byteSize: size, sha256 }, protection);
      return { sha256, byteSize: size };
    } catch (error) {
      if (!closed) await handle.close().catch(() => {});
      if (existsSync(stage)) { regular(stage); await unlink(stage); }
      throw error;
    } finally { encrypted?.clear(); }
  }
  async function stage(input, body) {
    const prepared = metadata(input); const bytes = await persist(input, body); const localId = randomUUID();
    const entry = { ...prepared, ...bytes, localId, status: 'queued', attemptKeys: [randomUUID()], error: null, createdAt: new Date().toISOString() };
    await update(current => { current.entries.push(entry); });
    return structuredClone(entry);
  }
  async function jsonRequest(route, options) {
    const response = await request(route, options); let value;
    try { value = await response.json(); } catch { fail('offline_file_invalid_response', 503); }
    if (!response.ok) fail(typeof value?.code === 'string' && /^[a-z][a-z0-9_]{0,100}$/u.test(value.code) ? value.code : 'offline_file_http_error', response.status);
    return value;
  }
  async function receipt(entry) {
    try { return await jsonRequest('/api/files/operation?' + new URLSearchParams({ idempotencyKey: entry.attemptKeys.at(-1) })); }
    catch (error) { if (error.status === 404 && error.code === 'not_found') return null; throw error; }
  }
  async function saveResult(entry, result) {
    if (!result || result.sha256 !== entry.sha256 || result.byteSize !== entry.byteSize || !uuid(result.contentId) || !uuid(result.versionId)) fail('offline_file_receipt_mismatch', 503);
    await update(current => { const row = current.entries.find(item => item.localId === entry.localId); row.status = 'uploaded'; row.result = result; row.error = null; });
  }
  async function syncWork(epoch) {
    let uploaded = 0;
    for (const entry of (await state()).entries) {
      if (!['queued', 'uploading'].includes(entry.status)) continue;
      try {
        const prior = await receipt(entry);
        if (entry.epoch !== epoch) {
          await update(current => { const row = current.entries.find(item => item.localId === entry.localId); row.status = 'needs-rebase'; row.error = 'sync_epoch_changed'; if (prior?.state === 'committed') row.priorReceipt = prior.result; });
          continue;
        }
        if (prior?.state === 'committed') { await saveResult(entry, prior.result); uploaded++; continue; }
        if (prior && !['failed', 'cancelled', 'reconciled'].includes(prior.state)) return { status: 'waiting-for-server', uploaded };
        if (prior) {
          const previous = entry.attemptKeys.at(-1), next = randomUUID();
          const confirmed = await update(current => {
            const row = current.entries.find(item => item.localId === entry.localId);
            if (row.attemptKeys.at(-1) === previous && ['queued', 'uploading'].includes(row.status)) {
              row.attemptKeys.push(next);
              row.lastFailedAttempt = prior;
            }
          });
          const row = confirmed.entries.find(item => item.localId === entry.localId);
          if (!['queued', 'uploading'].includes(row.status)) continue;
          entry.attemptKeys = row.attemptKeys;
        }
        const filename = blobPath(entry.sha256); const verifiedHeader = await verify(filename, entry, protection);
        await update(current => { const row = current.entries.find(item => item.localId === entry.localId); row.status = 'uploading'; row.error = null; });
        const headers = { 'Content-Type': 'application/octet-stream', 'Content-Length': String(entry.byteSize), 'Idempotency-Key': entry.attemptKeys.at(-1),
          'X-Eremite-File-Name': encodeURIComponent(entry.fileName), 'X-Eremite-File-Sha256': entry.sha256, 'X-Eremite-Sync-Epoch': entry.epoch, 'X-Eremite-Sync-Device': deviceId,
          ...(entry.kind === 'replace' ? { 'X-Eremite-Content-Id': entry.contentId, 'X-Eremite-Expected-Version-Id': entry.expectedVersionId }
            : { 'X-Eremite-File-Title': encodeURIComponent(entry.title ?? entry.fileName), 'X-Eremite-Project-Id': entry.projectId ?? 'null', 'X-Eremite-Folder-Id': entry.folderId ?? 'null' }) };
        const body = stream(filename, entry, verifiedHeader);
        try { await saveResult(entry, await jsonRequest('/api/files/' + entry.kind, { method: 'POST', headers, body, duplex: 'half' })); uploaded++; }
        finally { body.destroy(); }
      } catch (error) {
        const code = typeof error.code === 'string' ? error.code : 'network_unavailable';
        await update(current => { const row = current.entries.find(item => item.localId === entry.localId); row.error = code;
          if (code === 'sync_epoch_changed') row.status = 'needs-rebase';
          else if (error.status === 409 && code !== 'file_operation_conflict') row.status = 'conflict';
          else if ([400, 404, 410, 413, 415, 422].includes(error.status)) row.status = 'failed'; });
        return { status: error.status === 401 || error.status === 403 ? 'authentication-required' : 'pending', code, uploaded };
      }
    }
    return { status: 'complete', uploaded };
  }
  function sync(epoch) {
    if (typeof epoch !== 'string' || !/^[a-f0-9]{64}$/u.test(epoch)) fail('offline_file_epoch_required');
    if (!active) active = syncWork(epoch).finally(() => { active = null; });
    return active;
  }
  async function pin({ contentId, versionId, epoch }) {
    if (!uuid(contentId) || !uuid(versionId)) fail('offline_file_invalid_id');
    if (typeof epoch !== 'string' || !/^[a-f0-9]{64}$/u.test(epoch)) fail('offline_file_epoch_required');
    const binding = { headers: { 'X-Eremite-Sync-Epoch': epoch, 'X-Eremite-Sync-Device': deviceId } };
    const query = new URLSearchParams({ contentId, versionId });
    const descriptor = await jsonRequest('/api/files/descriptor?' + query, binding);
    if (descriptor.contentId !== contentId || descriptor.versionId !== versionId) fail('offline_file_receipt_mismatch');
    metadata({ ...descriptor, epoch });
    const preview = offlinePreviewSnapshot(descriptor, await jsonRequest('/api/files/preview?' + query, binding));
    const existing = (await state()).entries.find(entry => entry.kind === 'cache' && entry.contentId === contentId && entry.versionId === versionId && entry.epoch === epoch);
    if (existing) {
      await verify(blobPath(existing.sha256), existing, protection);
      await update(current => { const entry = current.entries.find(row => row.localId === existing.localId); entry.preview = preview; });
      return { ...existing, preview };
    }
    const response = await request('/api/files/download?' + query, binding);
    if (!response.ok) { await response.body?.cancel(); fail('offline_file_download_failed', response.status); }
    const bytes = await persist(descriptor, response.body);
    const entry = { ...descriptor, ...bytes, preview, epoch, localId: randomUUID(), status: 'cached', kind: 'cache', createdAt: new Date().toISOString() };
    await update(current => { current.entries.push(entry); }); return entry;
  }
  async function read(localId) {
    if (!uuid(localId)) fail('offline_file_invalid_id');
    const entry = (await state()).entries.find(item => item.localId === localId); if (!entry) fail('not_found', 404);
    const filename = blobPath(entry.sha256); const verifiedHeader = await verify(filename, entry, protection);
    return { descriptor: entry, body: stream(filename, entry, verifiedHeader) };
  }
  async function preview(localId, epoch) {
    if (!uuid(localId)) fail('offline_file_invalid_id');
    const entry=(await state()).entries.find(item=>item.localId===localId && item.status==='cached' && item.epoch===epoch);
    if (!entry?.preview) fail('not_found',404);
    await verify(blobPath(entry.sha256),entry,protection);
    return entry.preview;
  }
  return Object.freeze({ stage, pin, read, preview, sync, close(){protection?.destroy();}, async list() { return (await state()).entries; } });
}
