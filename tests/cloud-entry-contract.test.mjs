import {handleDatabaseToolRequest} from '../cloud/http/database-tool-handler.mjs';
import {fileEntries} from '../cloud/http/file-entries.mjs';
import {parseFileQuery,parseFileHeaders} from '../cloud/http/file-handler.mjs';
import {databaseToolEntries} from '../cloud/http/database-tool-entries.mjs';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { entries, findEntry } from '../cloud/http/entries.mjs';
import { coreEntries, parseCoreInput } from '../cloud/http/core-entries.mjs';
import { handleCloudRequest } from '../cloud/http/handler.mjs';
import { checkCloudImports, cloudInputs } from '../scripts/cloud-build.mjs';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temporary = mkdtempSync(path.join(tmpdir(), 'eremite-cloud-entry-contract-'));
let checks = 0;
const equal = (actual, expected) => { assert.deepEqual(actual, expected); checks++; };
const invalid = (entry, value, query = false) => {
  assert.throws(() => parseCoreInput(entry, query ? new URLSearchParams(value) : value, { query }), error => error.code === 'invalid_request' && error.status === 400);
  checks++;
};
const route = (owner, operation) => {
  const entry = coreEntries.find(value => value.path === `/api/core/${owner}/${operation}`);
  assert.ok(entry, `required core entry ${owner}/${operation}`); checks++;
  return entry;
};
try {
  // This allowlist is the product surface: adding another operation requires an
  // explicit contract/test decision, even if its handler has valid syntax.
  const surface = {
    projects: { GET: ['list', 'get'], POST: ['create', 'update', 'pin', 'archive', 'unarchive', 'trash', 'restore'] },
    folders: { GET: ['list', 'get', 'breadcrumbs'], POST: ['create', 'rename', 'move', 'trash', 'restore'] },
    inbox: { GET: ['list', 'get'], POST: ['create', 'update', 'process', 'processWithNewAction', 'processWithLinkedDraft', 'move', 'processMany', 'trashMany', 'trash', 'restore'] },
    actions: { GET: ['list', 'get'], POST: ['create', 'update', 'status', 'confirm', 'reject', 'trash', 'restore', 'replaceLinks'] },
    tags: { GET: ['list', 'get', 'forObject'], POST: ['create', 'rename', 'merge', 'delete', 'assign', 'remove', 'setByNames'] },
    automation: { GET: [], POST: ['restore'] },
    search: { GET: ['search'], POST: [] },
  };
  const accepted = new Set(Object.entries(surface).flatMap(([owner, methods]) => Object.entries(methods).flatMap(([method, operations]) => operations.map(operation => `${method} /api/core/${owner}/${operation}`))));
  equal(new Set(entries.map(entry => `${entry.method} ${entry.path}`)).size, entries.length);
  equal(new Set(coreEntries.map(entry => `${entry.method} ${entry.path}`)), accepted);
  for (const entry of coreEntries) {
    equal(entry.identity, true);
    equal(entry.csrf, entry.method === 'POST');
    equal(entry.kind, 'core');
    assert.ok(Object.isFrozen(entry) && Object.isFrozen(entry.fields)); checks++;
    assert.ok(!Object.keys(entry.fields).some(field => /workspace|userId|membership|dataset|database|path|sql/iu.test(field))); checks++;
    equal(findEntry(entry.method, entry.path)?.identity, true);
    equal(findEntry(entry.method === 'POST' ? 'GET' : 'POST', entry.path), undefined);
  }
  for (const [owner, operation] of [['projects', 'trash'], ['folders', 'trash'], ['inbox', 'trash'], ['inbox', 'trashMany'], ['actions', 'trash'], ['actions', 'reject'], ['tags', 'merge'], ['tags', 'delete']]) equal(route(owner, operation).recent, true);

  // P3 file paths retain independent explicit request forms and fixed methods.
  const fileSurface={GET:['descriptor','preview','versions','content','download','text','text-profile','quota','operation'],HEAD:['content','download'],POST:['upload','replace','text','restore','delete']};
  equal(new Set(fileEntries.map(entry=>entry.method+' '+entry.path)),new Set(Object.entries(fileSurface).flatMap(([method,operations])=>operations.map(operation=>method+' /api/files/'+operation))));
  for(const entry of fileEntries){equal(entry.identity,true);equal(entry.csrf,entry.method==='POST');equal(entry.kind,'file');equal(findEntry(entry.method,entry.path),entry.method&&entries.find(value=>value.path===entry.path&&value.method===entry.method));assert.ok(Object.isFrozen(entry)&&Object.isFrozen(entry.fields));checks++;assert.ok(!Object.keys(entry.fields).some(field=>/workspace|userId|dataset|path|sql/iu.test(field)));checks++;}
  equal(fileEntries.find(entry=>entry.operation==='delete').recent,true);
  equal(fileEntries.filter(entry=>entry.body==='binary').map(entry=>entry.operation),['upload','replace']);
  equal(fileEntries.filter(entry=>entry.body==='text').map(entry=>entry.operation),['text']);
  const ownId='00000000-0000-4000-8000-000000000001',versionId='00000000-0000-4000-8000-000000000002';
  const descriptor=fileEntries.find(entry=>entry.operation==='descriptor');
  equal(parseFileQuery(descriptor,new URLSearchParams({contentId:ownId,versionId})),{contentId:ownId,versionId});
  for(const fields of ['contentId='+ownId+'&workspaceId=foreign','contentId='+ownId+'&contentId='+versionId,'contentId='+ownId+'&path=../../outside']){assert.throws(()=>parseFileQuery(descriptor,new URLSearchParams(fields)),error=>error.code==='invalid_request');checks++;}
  const binaryHeaders={'Content-Type':'application/octet-stream','Idempotency-Key':ownId,'X-Eremite-File-Name':'name.txt'};
  equal(parseFileHeaders(new Request('https://cloud.example.test/api/files/upload',{method:'POST',headers:binaryHeaders}),'upload').fileName,'name.txt');
  for(const forged of [{'X-Eremite-Workspace-Id':ownId},{'X-Eremite-Path':'../../outside'},{'X-Eremite-File-Name':'..%2Foutside'},{'X-Eremite-File-SHA256':'invalid'}]){assert.throws(()=>parseFileHeaders(new Request('https://cloud.example.test/api/files/upload',{method:'POST',headers:{...binaryHeaders,...forged}}),'upload'));checks++;}
  equal(databaseToolEntries.map(entry=>entry.method+' '+entry.path),['POST /api/tools/content-to-action-drafts/execute','GET /api/tools/content-to-action-drafts/runs','GET /api/tools/content-to-action-drafts/run']);
  for(const entry of databaseToolEntries){equal(entry.identity,true);equal(entry.csrf,entry.method==='POST');assert.ok(!Object.hasOwn(entry.fields,'toolId')&&!Object.hasOwn(entry.fields,'toolVersion'));checks++;}

  for(const suffix of ['?workspaceId=foreign','?toolId=core.file-converter']){let reads=0;const request=new Request('https://cloud.example.test/api/tools/content-to-action-drafts/execute'+suffix,{method:'POST'});Object.defineProperty(request,'body',{get(){reads++;throw Error('query rejection touched body');}});await assert.rejects(()=>handleDatabaseToolRequest(request,databaseToolEntries[0],undefined,undefined),error=>error.code==='invalid_request'&&error.status===400);checks++;equal(reads,0);}
  const projects = route('projects', 'list');
  equal(parseCoreInput(projects, new URLSearchParams('limit=2&includeArchived=false&trashOnly=true'), { query: true }), { limit: 2, includeArchived: false, trashOnly: true });
  for (const input of ['limit=2&limit=3', 'includeArchived=false&includeArchived=true', 'workspaceId=foreign', 'userId=foreign', 'datasetId=foreign', '__proto__=foreign', 'constructor=foreign', 'includeArchived=0', 'includeArchived=False', 'limit=01', 'limit=1e2', 'limit=1.0', 'limit=-1', 'limit=0']) invalid(projects, input, true);
  const createProject = route('projects', 'create');
  for (const value of [{ name: null }, { name: false }, { name: { toString: 'owned' } }, { name: ['owned'] }, { description: 'missing name' }, { name: 'Owned', workspaceId: 'foreign' }, JSON.parse('{"name":"Owned","__proto__":{"workspaceId":"foreign"}}')]) invalid(createProject, value);
  const createAction = route('actions', 'create');
  const action = { title: 'Human action', priority: 'normal' };
  equal(parseCoreInput(createAction, { ...action, draft: false, contentItemIds: [] }), { ...action, draft: false, contentItemIds: [] });
  for (const value of [{ ...action, draft: 'false' }, { ...action, draft: 0 }, { ...action, contentItemIds: 'one,two' }, { ...action, contentItemIds: [null] }, { ...action, contentItemIds: Array(101).fill('id') }, { ...action, projectId: {} }]) invalid(createAction, value);
  const assignNames = route('tags', 'setByNames');
  const assignment = { type: 'action', objectId: 'one', names: ['First'], observedTags: [{ id: 'tag', expectedRevision: 1 }] };
  equal(parseCoreInput(assignNames, assignment), assignment);
  for (const observedTags of [null, ['tag'], [{ id: 'tag', expectedRevision: '1' }], [{ id: 'tag', expectedRevision: 1, workspaceId: 'foreign' }]]) invalid(assignNames, { ...assignment, observedTags });
  invalid(createAction, { ...action, tagNames: ['x'.repeat(257)] });
  const folders = route('folders', 'list');
  equal(parseCoreInput(folders, new URLSearchParams('projectId=project&parentId=null&trashOnly=false'), { query: true }), { projectId: 'project', parentId: null, trashOnly: false });
  invalid(folders, 'projectId=null&parentId=folder&workspaceId=foreign', true);
  invalid(folders, 'projectId=project&parentId=null&parentId=folder', true);
  const move = route('inbox', 'move');
  const validMove = { ids: [{ id: 'link', expectedRevision: 1 }], projectId: null, folderId: null };
  equal(parseCoreInput(move, validMove), validMove);
  // Explicit nulls express the unassigned destination. Transport does not
  // coerce booleans/strings into null or silently discard a forged scope.
  for (const value of [
    { ...validMove, projectId: false }, { ...validMove, folderId: 0 },
    { ...validMove, ids: [{ id: 'link', expectedRevision: '1' }] },
    { ...validMove, ids: [{ id: 'link', expectedRevision: 1, workspaceId: 'foreign' }] },
    { ...validMove, ids: [{ id: 'link', expectedRevision: 0 }] },
    { ...validMove, ids: [{ id: 'link', expectedRevision: 1.5 }] },
    { ...validMove, ids: [] }, { ...validMove, ids: ['link'] },
  ]) invalid(move, value);
  const search = route('search', 'search');
  equal(parseCoreInput(search, new URLSearchParams('query=hello&types=content,action&limit=2'), { query: true }), { query: 'hello', types: ['content', 'action'], limit: 2 });
  for (const input of ['query=hello&types=content&types=action', 'query=hello&query=secret', 'query=hello&sql=SELECT+*+FROM+accounts', 'query=hello&projectId=%20foreign']) invalid(search, input, true);

  // Real Request/Response dispatch proves disabled paths reject before even
  // resolving a Host or accessing a body, independent of Content-Length.
  const hostKey = Symbol.for('eremite.cloud.host.v1');
  const originalHost = globalThis[hostKey];
  delete globalThis[hostKey];
  try {
    for (const [method, pathname] of [
      ['POST', '/uploads/files'], ['POST', '/api/ai'], ['POST', '/api/auth/claim'], ['POST', '/api/auth/activate'],
      ['POST', '/api/core/projects/delete'], ['GET', '/api/core/projects/create'], ['POST', '/api/core/search/search'],
      ['POST', '/api/core/workspaces/create'], ['POST','/api/tools/unknown/execute'], ['POST','/api/tools/content-to-action-drafts/retry'], ['POST','/api/tools/content-to-action-drafts/run'], ['GET','/api/tools/content-to-action-drafts/execute'], ['POST','/api/files/gc'], ['POST','/api/files/move'], ['GET', '/api/core/projects/list/'], ['OPTIONS', '/api/core/inbox/list'],
    ]) {
      equal(findEntry(method, pathname), undefined);
      let bodyAccess = 0;
      const request = new Request('https://cloud.example.test' + pathname, { method, headers: { 'Content-Length': String(512 * 1024 * 1024) } });
      Object.defineProperty(request, 'body', { get() { bodyAccess++; throw Error('disabled route touched body'); } });
      const response = await handleCloudRequest(request);
      equal(response.status, 403);
      equal(await response.json(), { code: 'capability_disabled' });
      equal(bodyAccess, 0);
      equal(response.headers.get('cache-control'), 'no-store, private');
    }
  } finally { if (originalHost === undefined) delete globalThis[hostKey]; else globalThis[hostKey] = originalHost; }

  // Invited registration is now inventoried explicitly; closed-intake before-body
  // rejection is exercised with a real SQLite/Host fixture in cloud-p2-http.
  equal(findEntry('POST', '/api/auth/register')?.kind, 'p2');
  equal(findEntry('POST', '/api/auth/register')?.identity, false);
  equal(findEntry('GET', '/api/auth/register'), undefined);

  const fixture = path.join(temporary, 'source');
  for (const relative of cloudInputs) {
    const target = path.join(fixture, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    assert.ok(existsSync(path.join(source, relative)), `missing authorized build input ${relative}`);
    copyFileSync(path.join(source, relative), target);
  }
  const require = createRequire(path.join(source, 'package.json'));
  const { parse } = require('next/dist/compiled/acorn');
  checkCloudImports(fixture, parse); checks++;
  const poisons = [
    ['cloud/modules/inbox.mjs', "import {readFileSync} from 'node:fs';"],
    ['cloud/modules/search.mjs', "import {DatabaseSync} from 'node:sqlite';"],
    ['cloud/modules/projects.mjs', "export {readFileSync as forbiddenRead} from 'node:fs';"],
    ['src/modules/projects/rules.mjs', "import 'node:fs/promises';"],
    ['src/modules/actions/rules.mjs', "import 'node:net';"],
    ['src/platform/shared/normalization-rules.mjs', "import 'node:fs';"],
    ['cloud/modules/search.mjs', "import '../../src/platform/db/database.ts';"],
    ['cloud/modules/actions.mjs', "import '../../src/modules/ai/service.server.ts';"],
    ['cloud/modules/search.mjs', "const forbiddenName='node:fs'; await import(forbiddenName);"],
    ['cloud/modules/search.mjs', "await import('node:'+'sqlite');"],
    ['cloud/modules/search.mjs', "const loader=require; loader('node:fs');"],
    ['cloud/modules/search.mjs', "import {createOwnerMaintenance} from '../identity/identity.mjs';", 'cloud_operational_authority_boundary'],
    ['cloud/http/p2-handler.mjs', "import {createPlatformMaintenance} from '../identity/access.mjs';", 'cloud_operational_authority_boundary'],
    ['cloud/http/p2-handler.mjs', "import * as platformAuthority from '../identity/access.mjs';", 'cloud_operational_authority_boundary'],
    ['cloud/http/p2-handler.mjs', "await import('../identity/access.mjs');", 'cloud_operational_authority_boundary'],
  ];
  for (const [relative, poison, code = 'cloud_import_boundary'] of poisons) {
    const file = path.join(fixture, relative);
    const original = readFileSync(file, 'utf8');
    try {
      writeFileSync(file, poison + '\n' + original);
      assert.throws(() => checkCloudImports(fixture, parse), error => error.code === code, `${relative} must reject ${poison}`); checks++;
    } finally { writeFileSync(file, original); }
  }
  // Technical random IDs remain allowed without granting filesystem or DB opens.
  const safeFile = path.join(fixture, 'cloud/modules/search.mjs');
  writeFileSync(safeFile, "import {randomUUID as generatedId} from 'node:crypto';\n" + readFileSync(safeFile, 'utf8'));
  checkCloudImports(fixture, parse); checks++;
  console.log(JSON.stringify({ event: 'cloud_entry_contract_pass', checks, transport: 'native Request/Response', parser: 'real acorn', fixture: 'isolated allowlisted source copies', completeBuildInputs: true, databaseHostCoverage: 'separate real SQLite and Cloud standalone suites' }));
} finally {
  const resolved = path.resolve(temporary);
  assert.equal(path.dirname(resolved), path.resolve(tmpdir()));
  assert.ok(path.basename(resolved).startsWith('eremite-cloud-entry-contract-'));
  rmSync(resolved, { recursive: true, force: true });
}
