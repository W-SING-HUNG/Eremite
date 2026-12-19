import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { handleCloudRequest } from '../cloud/http/handler.mjs';
import { createPlatformMaintenance } from '../cloud/identity/access.mjs';
import { fileFixture } from './cloud-files-fixture.mjs';

const fixture = await fileFixture();
const origin = 'https://support.example.test';
const release = 'a'.repeat(64), proxyToken = 'b'.repeat(64);
const hostKey = Symbol.for('eremite.cloud.host.v1');
const [owner, other, operator] = fixture.sessions.map(session => session.context);
const tokens = JSON.parse(readFileSync(fixture.authFile, 'utf8')).tokens;
const prior = globalThis[hostKey];
globalThis[hostKey] = { target:'cloud', runtime:{ ...fixture.runtime, applicationIdentity:{sourceSha256:release} },
  keyring:{activeKeyId:'v1',keys:{v1:Buffer.alloc(32,19)}},http:{publicOrigin:origin,proxyToken} };

async function request(route, slot, data, status, extra = {}) {
  const headers = { host:'support.example.test','x-forwarded-host':'support.example.test','x-forwarded-proto':'https',
    'x-forwarded-port':'443','x-forwarded-for':'192.0.2.23','x-eremite-proxy-token':proxyToken,
    ...(slot !== null ? {cookie:'__Host-eremite_session=' + tokens[slot]} : {}), ...extra };
  if (data !== undefined) Object.assign(headers, {origin,'content-type':'application/json','x-eremite-client-release':release,
    'x-eremite-csrf':fixture.identity.csrfToken(fixture.sessions[slot].context)},extra);
  const result = await handleCloudRequest(new Request(origin+route,{headers,method:data===undefined?'GET':'POST',body:JSON.stringify(data)}));
  const value = await result.json();
  assert.equal(result.status,status,JSON.stringify(value));
  assert.match(result.headers.get('cache-control'), /no-store/u);
  return value;
}

try {
  createPlatformMaintenance(fixture.db).grantAdmin({userId:operator.userId,reason:'Synthetic support tests'});
  const content = {subject:'Synthetic UI',body:'Other workspaces cannot see my report.\n请查看图表。'};
  await request('/api/support/tickets',null,undefined,401);
  await request('/api/support/tickets',0,content,403,{'x-eremite-csrf':'none'});
  await request('/api/support/tickets',0,{...content,workspaceId:other.workspaceId},400);
  const first = await request('/api/support/tickets',0,content,201);
  assert.equal((await request('/api/support/tickets',0,undefined,200)).tickets[0].body,content.body);
  assert.deepEqual((await request('/api/support/tickets',1,undefined,200)).tickets,[]);
  assert.equal((await request('/api/support/tickets?after='+first.id,0,undefined,200)).tickets.length,0);
  await request('/api/admin/support/open',1,{id:first.id},403);
  const overview = await request('/api/admin/support',2,undefined,200);
  assert.equal(overview.counts.open,1);
  assert.equal(Object.hasOwn(overview.tickets[0],'body'),false);
  assert.equal(Object.hasOwn(overview.tickets[0],'workspace_id'),false);
  assert.equal((await request('/api/admin/support/open',2,{id:first.id},200)).subject,content.subject);
  await request('/api/admin/support/resolve',2,{id:first.id,reply:'Synthetic resolution'},200);
  await request('/api/admin/support/resolve',2,{id:first.id,reply:'Cannot overwrite'},409);
  assert.equal((await request('/api/support/tickets',0,undefined,200)).tickets[0].reply,'Synthetic resolution');
  assert.deepEqual(fixture.db.prepare('SELECT action FROM support_audit WHERE ticket_id=? ORDER BY rowid').all(first.id).map(row=>row.action),['submitted','opened','resolved']);
  const file = await fixture.sessions[0].files.upload({idempotencyKey:randomUUID(),fileName:'numbers.txt',byteSize:5},(async function*(){yield Buffer.from('A\r\nB\n');})());
  const route = '/api/files/text-profile?' + new URLSearchParams({contentId:file.contentId,versionId:file.versionId});
  assert.deepEqual(await request(route,0,undefined,200),{versionId:file.versionId,encoding:'utf-8',byteSize:5,codePoints:5,lines:2});
  await request(route,1,undefined,404);
  assert.equal(fixture.db.prepare('SELECT COUNT(*) AS n FROM support_tickets WHERE owner_id=?').get(owner.userId).n,1);
  console.log(JSON.stringify({test:'cloud-support',scopedTickets:true,aggregateOperatorView:true,auditedOperatorRead:true,auditedResolution:true,sharedTextProfile:true,syntheticOnly:true}));
} finally {
  if (prior === undefined) delete globalThis[hostKey]; else globalThis[hostKey]=prior;
  fixture.cleanup();
}
