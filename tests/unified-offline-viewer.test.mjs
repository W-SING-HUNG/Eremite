import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createBrowserFiles } from '../cloud/web/unified-files.mjs';
import { offlinePreviewSnapshot } from '../cloud/web/file-viewer.js';

const profile = { accountId: randomUUID(), workspaceId: randomUUID(), deviceId: randomUUID() };
const cache = new Map(), records = new Map();
let epoch = 'a'.repeat(64), disconnected = false, requests = 0, principal = profile.accountId;
const store = { getState: async () => ({epoch}) };
const vault = {
  read: async part => structuredClone(cache.get(part) ?? null),
  transact: async (part, update) => { const value = update(await vault.read(part)); cache.set(part, value); return structuredClone(value); },
  putOriginal: async (id, bytes) => records.set(id, bytes),
  readOriginal: async id => records.get(id),
};
const fixtures = [
  ['witness.png', 'image', 'image/png', Buffer.from('89504e470d0a1a0a', 'hex'), {}],
  ['witness.pdf', 'pdf', 'application/pdf', Buffer.from('%PDF-1.7\n'), {}],
  ['witness.txt', 'text', 'text/plain', Buffer.from('fixed historical text'), {previewText:'fixed historical text'}],
].map(([fileName, kind, detectedMimeType, bytes, extra]) => {
  const file={contentId:randomUUID(),versionId:randomUUID(),fileName,byteSize:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  return {file,bytes,preview:{...file,kind,detectedMimeType,availability:'ready',contentUrl:'https://example.invalid/never-read',...extra}};
});
globalThis.fetch = async (route, {headers} = {}) => {
  requests++;
  assert.equal(disconnected, false, 'offline preview must perform zero network calls');
  if (route === '/api/session') return Response.json({principal:{userId:principal,workspaceId:profile.workspaceId},csrfToken:'synthetic'});
  assert.equal(headers.get('X-Eremite-Sync-Epoch'), epoch);
  assert.equal(headers.get('X-Eremite-Sync-Device'), profile.deviceId);
  const url = new URL(route,'https://local.test');
  const found=fixtures.find(({file})=>file.contentId===url.searchParams.get('contentId')&&file.versionId===url.searchParams.get('versionId'));
  assert.ok(found,'transport observes the requested fixed version');
  if(url.pathname==='/api/files/descriptor')return Response.json(found.file);
  if(url.pathname==='/api/files/preview')return Response.json(found.preview);
  assert.equal(url.pathname,'/api/files/download');
  return new Response(found.bytes);
};
const open=()=>createBrowserFiles({vault,store,profile,release:'synthetic'});
const browser=open();
for(const {file,preview} of fixtures) {
  assert.equal(offlinePreviewSnapshot(file,{...preview,sha256:'0'.repeat(64)}),null);
  assert.equal(offlinePreviewSnapshot(file,{...preview,availability:'corrupted'}),null);
  assert.equal(offlinePreviewSnapshot(file,{...preview,kind:'archive'}),null);
  const entry=await browser.pin(file.contentId,file.versionId);
  assert.equal(entry.preview.kind,preview.kind);
  assert.equal(Object.hasOwn(entry.preview,'contentUrl'),false);
  assert.equal((await browser.pin(file.contentId,file.versionId)).localId,entry.localId,'repin preserves one immutable copy');
}
assert.equal(records.size,3);
principal=randomUUID();
await assert.rejects(browser.pin(fixtures[0].file.contentId,fixtures[0].file.versionId),{code:'offline_original_account_mismatch'});
disconnected=true;
const reopened=open(), netBefore=requests;
for(const {file,bytes,preview} of fixtures) {
  const snapshot=await reopened.cachedPreview(file.contentId,file.versionId);
  assert.equal(snapshot.kind,preview.kind);
  assert.equal(snapshot.previewText,preview.previewText);
  assert.deepEqual(Buffer.from(await (await reopened.fetchCachedOriginal(file.contentId,file.versionId)).arrayBuffer()), bytes);
}
const {file,bytes}=fixtures[0];
await assert.rejects(reopened.cachedPreview(file.contentId,randomUUID()),{code:'offline_original_missing'});
const entry=(await reopened.list()).find(row=>row.contentId===file.contentId);
records.set(entry.localId,new Uint8Array(bytes.length));
await assert.rejects(reopened.cachedPreview(file.contentId,file.versionId),{code:'offline_original_digest'});
epoch='b'.repeat(64);
await assert.rejects(reopened.fetchCachedOriginal(file.contentId,file.versionId),{code:'offline_original_missing'});
assert.equal(requests,netBefore);
console.log(JSON.stringify({test:'unified-offline-viewer',image:true,pdf:true,text:true,wrongVersionDenied:true,epochChangeDenied:true,tamperDenied:true,reopen:true,offlineRequests:requests-netBefore}));
