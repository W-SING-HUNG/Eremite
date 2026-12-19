import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createIdentity } from '../cloud/identity/identity.mjs';
import { createSearchService } from '../cloud/modules/search.mjs';
import { createCoreServices } from '../cloud/modules/core.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'eremite-cloud-workspace-search-'));
const db = new DatabaseSync(path.join(root, 'synthetic.sqlite'));
const time = Date.now();
let assertions = 0;
const check = (actual, expected) => { assert.deepEqual(actual, expected); assertions++; };
const reject = (fn, code) => { assert.throws(fn, error => error.code === code); assertions++; };
const stamp = '2026-10-23T12:00:00.000Z';
const keys = { activeKeyId: 'v1', keys: new Map([['v1', Buffer.alloc(32, 7)]]) };
const expectedKeys = ['folder_id', 'id', 'project_id', 'revision', 'status', 'title', 'type', 'updated_at'];
try {
  db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF');
  db.exec(readFileSync(new URL('../cloud/migrations/0002_identity.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../cloud/migrations/0003_workspace.sql', import.meta.url), 'utf8'));
  const identity = createIdentity(db, keys, { now: () => time });
  const contexts = [];
  function project(w, id, title, { archived = null, trashed = null } = {}) {
    db.prepare('INSERT INTO projects(workspace_id,id,name,name_key,archived_at,trashed_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').run(w, id, title, title.toLowerCase(), archived, trashed, stamp, stamp);
  }
  function folder(w, id, projectId, parent, title, trashed = null) {
    db.prepare('INSERT INTO folders(workspace_id,id,project_id,parent_id,name,name_key,trashed_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)').run(w, id, projectId, parent, title, title.toLowerCase(), trashed, stamp, stamp);
  }
  function content(w, id, title, projectId = null, folderId = null, trashed = null, source = 'https://synthetic-private-source.example.test/value') {
    db.prepare("INSERT INTO content_items(workspace_id,id,kind,title,source_url,project_id,folder_id,trashed_at,created_at,updated_at) VALUES(?,?,'link',?,?,?,?,?,?,?)").run(w, id, title, source, projectId, folderId, trashed, stamp, stamp);
  }
  function action(w, id, title, projectId = null, trashed = null) {
    db.prepare('INSERT INTO actions(workspace_id,id,title,project_id,trashed_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(w, id, title, projectId, trashed, stamp, stamp);
  }
  for (let n = 1; n <= 2; n++) {
    const w = 'w' + n;
    const suffix = n === 1 ? '' : ' Secret';
    const token = randomBytes(32).toString('base64url');
    db.prepare("INSERT INTO accounts(id,login,password_record,status,mfa_cipher,created_at) VALUES(?,?,?,'active',?,?)").run('u' + n, 'owner' + n, 'synthetic-password-secret', 'synthetic-mfa-secret', time);
    db.prepare('INSERT INTO workspaces VALUES(?,?,?)').run(w, 'Workspace ' + n, time);
    db.prepare("INSERT INTO memberships VALUES(?,?,?,1,'owner')").run('m' + n, 'u' + n, w);
    db.prepare('INSERT INTO identity_sessions(id,user_id,membership_id,token_digest,csrf_salt,key_version,created_at,last_seen,absolute_expires,verified_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run('s' + n, 'u' + n, 'm' + n, createHash('sha256').update(token).digest('hex'), 'synthetic-csrf-secret', 'v1', time, time, time + 86400000, time);
    contexts.push(identity.resolveSession(token));
    project(w, 'shared', 'Needle Project' + suffix);
    project(w, 'project-trashed', 'Needle TrashedProject' + suffix, { trashed: stamp });
    project(w, 'project-archived', 'Needle ArchivedProject' + suffix, { archived: stamp });
    folder(w, 'shared', 'shared', null, 'Needle Root' + suffix);
    folder(w, 'child', 'shared', 'shared', 'Needle Child' + suffix);
    folder(w, 'trashed-root', 'shared', null, 'Needle TrashedRoot' + suffix, stamp);
    folder(w, 'hidden-child', 'shared', 'trashed-root', 'Needle HiddenChild' + suffix);
    folder(w, 'project-trash-folder', 'project-trashed', null, 'Needle FolderFromTrashedProject' + suffix);
    folder(w, 'project-archive-folder', 'project-archived', null, 'Needle FolderFromArchivedProject' + suffix);
    let parent = 'shared';
    for (let depth = 1; depth <= 70; depth++) {
      folder(w, 'deep-' + depth, 'shared', parent, depth === 70 ? 'Needle DeepFolder' + suffix : 'Level ' + depth);
      parent = 'deep-' + depth;
    }
    content(w, 'shared', 'Needle Link' + suffix, 'shared', 'shared');
    content(w, 'inbox', 'Needle Inbox' + suffix);
    content(w, 'trash-link', 'Needle TrashedLink' + suffix, null, null, stamp);
    content(w, 'hidden-link', 'Needle HiddenLink' + suffix, 'shared', 'hidden-child');
    content(w, 'deep-link', 'Needle DeepLink' + suffix, 'shared', 'deep-70');
    content(w, 'project-trash-link', 'Needle FromTrashedProject' + suffix, 'project-trashed');
    content(w, 'project-archive-link', 'Needle FromArchivedProject' + suffix, 'project-archived');
    content(w, 'tag-link', 'Unrelated Link' + suffix);
    action(w, 'shared', 'Needle Action' + suffix, 'shared');
    action(w, 'trash-action', 'Needle TrashedAction' + suffix, null, stamp);
    action(w, 'project-trash-action', 'Needle FromTrashedProjectAction' + suffix, 'project-trashed');
    action(w, 'project-archive-action', 'Needle FromArchivedProjectAction' + suffix, 'project-archived');
    action(w, 'tag-action', 'Unrelated Action' + suffix);
    db.prepare('INSERT INTO tags(workspace_id,id,name,name_key,created_at,updated_at) VALUES(?,?,?,?,?,?)').run(w, 'tag-shared', 'Needle Tag' + suffix, 'needle tag', stamp, stamp);
    db.prepare('INSERT INTO content_item_tags VALUES(?,?,?,?)').run(w, 'tag-link', 'tag-shared', stamp);
    db.prepare('INSERT INTO action_tags VALUES(?,?,?,?)').run(w, 'tag-action', 'tag-shared', stamp);
  }
  // Foreign matching rows dominate the global sort and exceed every page limit.
  for (let i = 0; i < 250; i++) content('w2', 'zz-secret-' + i, 'Needle Secret ' + i);
  project('w2', 'foreign-project-only', 'Needle Foreign Project');
  db.prepare('INSERT INTO tags(workspace_id,id,name,name_key,created_at,updated_at) VALUES(?,?,?,?,?,?)').run('w2', 'foreign-tag-only', 'Needle Foreign Tag', 'foreign tag', stamp, stamp);
  const [ctxA, ctxB] = contexts;
  const a = createSearchService(db, ctxA);
  const b = createSearchService(db, ctxB);
  const expected = [
    'project:shared', 'project:project-archived',
    'folder:shared', 'folder:child', 'folder:deep-70', 'folder:project-trash-folder', 'folder:project-archive-folder',
    'content:shared', 'content:inbox', 'content:deep-link', 'content:project-trash-link', 'content:project-archive-link', 'content:tag-link',
    'action:shared', 'action:project-trash-action', 'action:project-archive-action', 'action:tag-action',
  ].sort();
  const seen = [];
  let cursor;
  let first;
  do {
    const page = a.search({ query: 'Needle', limit: 2, ...(cursor ? { cursor } : {}) });
    first ??= page;
    check(page.total, 17);
    for (const row of page.items) {
      check(Object.keys(row).sort(), expectedKeys);
      assert.doesNotMatch(JSON.stringify(row), /Secret|synthetic-private-source|password|mfa|csrf|workspace_id|source_url/u); assertions++;
      seen.push(row.type + ':' + row.id);
    }
    cursor = page.nextCursor;
  } while (cursor);
  check(seen.sort(), expected);
  check(new Set(seen).size, expected.length);
  check(first.total, 17);
  check(b.search({ query: 'Needle', limit: 1 }).total, 268);
  reject(() => b.search({ query: 'Needle', cursor: first.nextCursor }), 'invalid_pagination');
  for (const changed of [{ query: 'other' }, { types: ['content'] }, { projectId: 'shared' }, { tagId: 'tag-shared' }]) {
    reject(() => a.search({ query: 'Needle', cursor: first.nextCursor, ...changed }), 'invalid_pagination');
  }
  for (const value of ['%', 'not_json', Buffer.from(JSON.stringify({ v: 1, scope: 'foreign', values: [] })).toString('base64url')]) reject(() => a.search({ query: 'Needle', cursor: value }), 'invalid_pagination');
  reject(() => a.search({ query: 'Needle', projectId: 'foreign-project-only' }), 'not_found');
  reject(() => a.search({ query: 'Needle', tagId: 'foreign-tag-only' }), 'not_found');
  reject(() => a.search({ query: 'Needle', projectId: 'missing' }), 'not_found');
  reject(() => a.search({ query: 'Needle', tagId: 'missing' }), 'not_found');
  reject(() => a.search({ query: '', tagId: 'foreign-tag-only' }), 'not_found');
  reject(() => a.search({ query: 'no match', projectId: 'foreign-project-only', types: ['action'] }), 'not_found');
  check(a.search({ query: 'no match', projectId: 'shared' }), { items: [], total: 0, nextCursor: null });
  check(a.search({ query: 'no match', tagId: 'tag-shared' }), { items: [], total: 0, nextCursor: null });
  // Exercise the actual owner-service composition as well as the standalone
  // fixed metadata read path; neither path may accept a foreign reference.
  const composed = createCoreServices(db, ctxA).search;
  reject(() => composed.search({ query: 'Needle', projectId: 'foreign-project-only' }), 'not_found');
  reject(() => composed.search({ query: 'Needle', tagId: 'foreign-tag-only' }), 'not_found');
  check(composed.search({ query: 'no match', projectId: 'shared', tagId: 'tag-shared' }), { items: [], total: 0, nextCursor: null });
  const tagged = a.search({ query: '', tagId: 'tag-shared' });
  check(tagged.total, 2);
  check(tagged.items.map(row => row.type + ':' + row.id).sort(), ['action:tag-action', 'content:tag-link']);
  check(a.search({ query: 'Needle', tagId: 'tag-shared' }).total, 2);
  check(a.search({ query: 'Needle', tagId: 'tag-shared', types: ['project', 'folder'] }), { items: [], total: 0, nextCursor: null });
  check(a.search({ query: '' }), { items: [], total: 0, nextCursor: null });
  check(a.search({ query: '  Deep  ' }).total, 2);
  db.prepare("UPDATE folders SET trashed_at=? WHERE workspace_id='w1' AND id='deep-1'").run(stamp);
  check(a.search({ query: 'deep' }).total, 0);
  check(a.search({ query: 'Needle' }).total, 15);
  db.exec("UPDATE folders SET trashed_at=NULL WHERE workspace_id='w1' AND id='deep-1'");
  check(a.search({ query: 'deep' }).total, 2);
  // Archived Projects are readable. A Project's trash does not silently change
  // the existing Local Content/Action/Folder read visibility rules.
  check(a.search({ query: 'ArchivedProject' }).total, 4);
  check(a.search({ query: 'TrashedProject' }).total, 3);
  check(a.search({ query: 'Needle', projectId: 'shared' }).total, 6);
  for (const type of ['project', 'folder', 'content', 'action']) {
    const page = a.search({ query: 'Needle', types: [type] });
    check(page.items.every(row => row.type === type), true);
    check(page.total, expected.filter(key => key.startsWith(type + ':')).length);
  }
  content('w1', 'literal', 'Literal % _ \\ value');
  check(a.search({ query: '%' }).items.map(row => row.id), ['literal']);
  check(a.search({ query: '_' }).items.map(row => row.id), ['literal']);
  check(a.search({ query: '\\' }).items.map(row => row.id), ['literal']);
  check(a.search({ query: "' OR 1=1 --" }).total, 0);
  content('w1', 'unicode', 'ＮｅＥｄＬｅ　CAFÉ');
  check(a.search({ query: 'needle café' }).items.map(row => row.id), ['unicode']);
  for (const invalid of [{ query: 'Needle', types: ['automation'] }, { query: 'Needle', types: ['content', 'content'] }, { query: 'Needle', workspaceId: 'w2' }, { query: 'Needle', order: 'id;DROP TABLE actions' }, { query: '\u0000' }, { query: 12 }]) reject(() => a.search(invalid), 'invalid_search');
  for (const limit of [0, -1, 101, 1.5, '2']) reject(() => a.search({ query: 'Needle', limit }), 'invalid_pagination');
  reject(() => createSearchService(db, { ...ctxA }), 'identity_required');
  assert.throws(() => content('w1', 'wrong-fk', 'Wrong FK', 'foreign-project-only')); assertions++;
  check(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.exec('PRAGMA foreign_keys=OFF');
  reject(() => a.search({ query: 'Needle' }), 'identity_foreign_keys_required');
  db.exec('PRAGMA foreign_keys=ON');
  identity.logout(ctxA);
  reject(() => a.search({ query: 'Needle' }), 'identity_required');
  db.exec("UPDATE memberships SET active=0 WHERE id='m2'");
  reject(() => b.search({ query: 'Needle' }), 'identity_required');
  check(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  console.log(`Cloud Workspace search: PASS (${assertions} assertions, real disk SQLite, 2 users / 2 Workspaces, 70-level Folders, scoped keyset/count/metadata).`);
} finally { db.close(); rmSync(root, { recursive: true, force: true }); }
