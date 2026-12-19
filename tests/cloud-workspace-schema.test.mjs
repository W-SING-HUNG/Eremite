import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = mkdtempSync(path.join(tmpdir(), 'eremite-cloud-workspace-schema-'));
const db = new DatabaseSync(path.join(root, 'synthetic.sqlite'));
let assertions = 0, success = false;
const rejects = (sql, params = []) => { assert.throws(() => db.prepare(sql).run(...params)); assertions++; };
try {
  db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;');
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  db.exec(readFileSync(new URL('../cloud/migrations/0002_identity.sql', import.meta.url),'utf8'));
  db.exec(readFileSync(new URL('../cloud/migrations/0003_workspace.sql', import.meta.url),'utf8'));
  for (const n of ['1','2']) {
    db.prepare("INSERT INTO accounts VALUES(?,?,'synthetic','active','synthetic',-1,0)").run('u'+n, 'owner'+n);
    db.prepare('INSERT INTO workspaces VALUES(?,?,0)').run('w'+n, 'Workspace '+n);
    db.prepare("INSERT INTO memberships VALUES(?,?,?,1,'owner')").run('m'+n,'u'+n,'w'+n);
    db.prepare("INSERT INTO projects(workspace_id,id,name,name_key,created_at,updated_at) VALUES(?,?,?,?, 'now','now')").run('w'+n,'p'+n,'Project '+n,'project '+n);
    db.prepare("INSERT INTO folders(workspace_id,id,project_id,name,name_key,created_at,updated_at) VALUES(?,?,?,?,?,'now','now')").run('w'+n,'f'+n,'p'+n,'Root','root');
    db.prepare("INSERT INTO content_items(workspace_id,id,kind,title,source_url,project_id,folder_id,created_at,updated_at) VALUES(?,?,'link','Title','https://example.test',?,?,'now','now')").run('w'+n,'c'+n,'p'+n,'f'+n);
    db.prepare("INSERT INTO actions(workspace_id,id,title,project_id,created_at,updated_at) VALUES(?,?,'Action',?,'now','now')").run('w'+n,'a'+n,'p'+n);
    db.prepare("INSERT INTO tags(workspace_id,id,name,name_key,created_at,updated_at) VALUES(?,?,'Tag','tag','now','now')").run('w'+n,'t'+n);
    db.prepare("INSERT INTO action_content_items VALUES(?,?,?,'now')").run('w'+n,'a'+n,'c'+n);
    db.prepare("INSERT INTO content_item_tags VALUES(?,?,?,'now')").run('w'+n,'c'+n,'t'+n);
    db.prepare("INSERT INTO action_tags VALUES(?,?,?,'now')").run('w'+n,'a'+n,'t'+n);
  }
  // Migrate a populated Core tree with FK enforcement continuously enabled.
  for(const migration of ['0004_files.sql','0005_coordination.sql','0006_database_tool.sql','0007_search_pagination.sql','0008_backup_recovery.sql','0009_restic_exports.sql','0010_private_identity.sql']){db.exec('BEGIN IMMEDIATE');try{db.exec(readFileSync(new URL('../cloud/migrations/'+migration,import.meta.url),'utf8'));db.exec('COMMIT');}catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys,1);assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);assertions+=2;}
  // Independent names and even IDs remain scoped. Identical names cannot collide across Workspaces.
  db.exec("INSERT INTO projects(workspace_id,id,name,name_key,created_at,updated_at) VALUES('w2','p1','Project 1','project 1','now','now')");
  rejects("INSERT INTO projects(id,name,name_key,created_at,updated_at) VALUES('missing-scope','X','x','now','now')");
  rejects("INSERT INTO projects(workspace_id,id,name,name_key,created_at,updated_at) VALUES(NULL,'null-scope','X','x','now','now')");
  rejects("INSERT INTO projects(workspace_id,id,name,name_key,created_at,updated_at) VALUES('unknown','bad','X','x','now','now')");
  rejects("INSERT INTO projects(workspace_id,id,name,name_key,created_at,updated_at) VALUES('w1','duplicate','Project 1','project 1','now','now')");
  rejects("UPDATE content_items SET project_id='p2' WHERE workspace_id='w1' AND id='c1'");
  rejects("UPDATE content_items SET project_id=NULL WHERE workspace_id='w1' AND id='c1'");
  rejects("UPDATE content_items SET restore_folder_id='f2' WHERE workspace_id='w1' AND id='c1'");
  rejects("UPDATE folders SET project_id=NULL WHERE workspace_id='w1' AND id='f1'");
  rejects("UPDATE folders SET restore_parent_id='f2' WHERE workspace_id='w1' AND id='f1'");
  rejects("INSERT INTO action_content_items VALUES('w1','a1','c2','now')");
  rejects("INSERT INTO action_content_items VALUES('w1','a2','c1','now')");
  rejects("INSERT INTO content_item_tags VALUES('w1','c1','t2','now')");
  rejects("INSERT INTO action_tags VALUES('w1','a2','t1','now')");
  rejects("UPDATE actions SET project_id='p2' WHERE workspace_id='w1' AND id='a1'");
  for (const table of ['projects','folders','content_items','actions','tags','action_content_items','content_item_tags','action_tags']) {
    rejects(`UPDATE ${table} SET workspace_id='w2' WHERE workspace_id='w1'`);
    const columns = db.prepare(`PRAGMA table_info(${table})`).all();
    const scope = columns.find(column => column.name==='workspace_id');
    assert.equal(scope.notnull,1); assert.equal(scope.dflt_value,null); assertions+=2;
  }
  db.exec("INSERT INTO projects(workspace_id,id,name,name_key,created_at,updated_at) VALUES('w1','p-other','Other','other','now','now')");
  // Wrong same-Workspace Project/Folder pairing fails, including deferred commit.
  rejects("INSERT INTO content_items(workspace_id,id,kind,title,source_url,project_id,folder_id,created_at,updated_at) VALUES('w1','bad-pair','link','Bad','https://example.test','p-other','f1','now','now')");
  db.exec('BEGIN IMMEDIATE');
  db.exec("UPDATE content_items SET title='must rollback' WHERE workspace_id='w1' AND id='c1'");
  db.exec("UPDATE content_items SET project_id='p-other' WHERE workspace_id='w1' AND id='c1'");
  assert.throws(() => db.exec('COMMIT')); db.exec('ROLLBACK'); assertions++;
  assert.equal(db.prepare("SELECT title FROM content_items WHERE workspace_id='w1' AND id='c1'").get().title,'Title'); assertions++;
  // Whole subtree legal moves rely only on the specifically deferred Project/Folder relationships.
  db.exec("INSERT INTO folders(workspace_id,id,project_id,parent_id,name,name_key,created_at,updated_at) VALUES('w1','child','p1','f1','Child','child','now','now')");
  rejects("UPDATE folders SET parent_id='child' WHERE workspace_id='w1' AND id='f1'");
  db.exec('BEGIN IMMEDIATE');
  db.exec("UPDATE folders SET project_id='p-other' WHERE workspace_id='w1' AND id IN('f1','child')");
  db.exec("UPDATE content_items SET project_id='p-other' WHERE workspace_id='w1' AND folder_id IN('f1','child')");
  db.exec('COMMIT');
  // File Content/Asset/current Version form scoped deferred pairs. Insert only
  // the valid cyclic relation together; every direct-SQL mismatch must reject.
  function insertFile(space,id,hash){db.exec('BEGIN IMMEDIATE');try{
    db.prepare('INSERT INTO file_blobs(workspace_id,id,storage_key,sha256,byte_size,created_at) VALUES(?,?,?,?,1,0)').run(space,'blob-'+id,hash,hash);
    db.prepare("INSERT INTO content_items(workspace_id,id,kind,title,file_asset_id,created_at,updated_at) VALUES(?,?,'file','Synthetic file',?,'now','now')").run(space,'file-'+id,'asset-'+id);
    db.prepare("INSERT INTO file_assets(workspace_id,id,content_item_id,current_version_id,created_at) VALUES(?,?,?,?,'now')").run(space,'asset-'+id,'file-'+id,'version-'+id);
    db.prepare("INSERT INTO file_versions(workspace_id,id,asset_id,blob_id,version_number,file_name,mime_type,created_at) VALUES(?,?,?,?,1,'x.txt','text/plain','now')").run(space,'version-'+id,'asset-'+id,'blob-'+id);
    db.exec('COMMIT');}catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}}
  insertFile('w1','one','1'.repeat(64));insertFile('w1','other','3'.repeat(64));insertFile('w2','two','2'.repeat(64));
  rejects("UPDATE file_assets SET current_version_id='version-two' WHERE workspace_id='w1' AND id='asset-one'");
  rejects("UPDATE file_assets SET current_version_id='version-other' WHERE workspace_id='w1' AND id='asset-one'");
  rejects("UPDATE file_assets SET content_item_id='file-other' WHERE workspace_id='w1' AND id='asset-one'");
  rejects("UPDATE content_items SET file_asset_id='asset-other' WHERE workspace_id='w1' AND id='file-one'");
  rejects("INSERT INTO file_versions(workspace_id,id,asset_id,blob_id,version_number,file_name,mime_type,created_at) VALUES('w1','bad-blob','asset-one','blob-two',2,'x','x','now')");
  rejects("INSERT INTO file_versions(workspace_id,id,asset_id,blob_id,version_number,file_name,mime_type,created_at) VALUES('w1','bad-asset','asset-two','blob-one',2,'x','x','now')");
  rejects("INSERT INTO file_versions(workspace_id,id,asset_id,blob_id,version_number,source_version_id,file_name,mime_type,created_at) VALUES('w1','bad-source','asset-one','blob-one',2,'version-other','x','x','now')");
  rejects("INSERT INTO file_versions(workspace_id,id,asset_id,blob_id,version_number,source_version_id,file_name,mime_type,created_at) VALUES('w1','bad-foreign-source','asset-one','blob-one',2,'version-two','x','x','now')");
  rejects("UPDATE file_versions SET file_name='rewritten' WHERE workspace_id='w1' AND id='version-one'");
  rejects("UPDATE file_blobs SET sha256='"+'4'.repeat(64)+"',storage_key='"+'4'.repeat(64)+"' WHERE workspace_id='w1' AND id='blob-one'");
  db.exec('BEGIN IMMEDIATE');db.exec("UPDATE file_assets SET current_version_id='version-other' WHERE workspace_id='w1' AND id='asset-one'");assert.throws(()=>db.exec('COMMIT'),/FOREIGN KEY/);db.exec('ROLLBACK');assertions++;
  assert.equal(db.prepare("SELECT current_version_id FROM file_assets WHERE workspace_id='w1' AND id='asset-one'").get().current_version_id,'version-one');assertions++;
  // Operation targets describe planned or past intent. They deliberately have
  // no live-object FK: a receiving upload has not created those objects yet,
  // and committed history must survive legal moves/deletion. HTTP/owner tests
  // verify live target authorization before IO and again before publication.
  db.prepare("INSERT INTO file_operations(workspace_id,id,idempotency_key,binding_sha256,kind,state,content_id,asset_id,expected_version_id,file_name,title,project_id,folder_id,reserved_bytes,owner_token,owner_pid,owner_identity,created_at,updated_at) VALUES('w1','planned','planned-key',?,'upload','receiving','future-content','future-asset','historical-version','planned.txt','Planned','past-project','past-folder',1,'synthetic-owner',1,'synthetic-identity',0,0)").run('a'.repeat(64));
  assert.equal(db.prepare("SELECT content_id FROM file_operations WHERE workspace_id='w1' AND id='planned'").get().content_id,'future-content');assertions++;
  assert.deepEqual(db.prepare('PRAGMA foreign_key_list(file_operations)').all().map(row=>[row.from,row.table,row.to]),[['workspace_id','workspaces','id']]);assertions++;
  db.prepare('INSERT INTO file_workspace_quotas VALUES(?,?,0)').run('w1',1000);db.prepare('INSERT INTO file_gc_orphans VALUES(?,?,1,0)').run('w1','e'.repeat(64));
  const runInsert="INSERT INTO database_tool_runs(workspace_id,id,tool_id,tool_version,idempotency_key,request_digest,status,input_snapshot_json,output_snapshot_json,created_at,completed_at) VALUES(?,?,?,?,?,?,'completed',?,?,'now','now')";
  for(const space of ['w1','w2'])db.prepare(runInsert).run(space,'run','core.content-to-action-drafts',1,'same-key','a'.repeat(64),JSON.stringify({contentIds:['past-source']}),JSON.stringify({actionIds:['past-action']}));
  rejects(runInsert,['w1','bad-tool','external.execute',1,'bad-tool-key','a'.repeat(64),'{}','{}']);
  rejects(runInsert,['w1','bad-version','core.content-to-action-drafts',2,'bad-version-key','a'.repeat(64),'{}','{}']);
  rejects(runInsert,['w1','bad-json','core.content-to-action-drafts',1,'bad-json-key','a'.repeat(64),'invalid','{}']);
  rejects("UPDATE database_tool_runs SET output_snapshot_json='{}' WHERE workspace_id='w1' AND id='run'");
  // Historical JSON snapshots do not gain live read authority or prevent purge.
  db.exec("INSERT INTO content_items(workspace_id,id,kind,title,source_url,created_at,updated_at) VALUES('w1','past-source','link','Past','https://example.test','now','now')");db.exec("DELETE FROM content_items WHERE workspace_id='w1' AND id='past-source'");assert.equal(db.prepare("SELECT COUNT(*) AS n FROM database_tool_runs WHERE workspace_id='w1'").get().n,1);assertions++;
  const business=['projects','folders','content_items','actions','tags','action_content_items','content_item_tags','action_tags','file_blobs','file_assets','file_versions','file_operations','file_workspace_quotas','file_gc_orphans','database_tool_runs'];
  for(const table of business){const columns=db.prepare('PRAGMA table_info('+table+')').all(),scope=columns.find(row=>row.name==='workspace_id');assert.equal(scope.notnull,1,table);assert.equal(scope.dflt_value,null,table);assert.equal(db.prepare('PRAGMA foreign_key_list('+table+')').all().some(row=>row.from==='workspace_id'&&row.table==='workspaces'&&row.to==='id'),true,table);assertions+=3;rejects('UPDATE '+table+" SET workspace_id='w2' WHERE workspace_id='w1'");}
  const operational=['cloud_writer_lease','cloud_writer_retirements','cloud_backup_operations','cloud_backup_catalog','cloud_backup_readers','cloud_runtime_control','cloud_operational_connections','cloud_backup_repository_health','cloud_restoration_identity','cloud_backup_exports','cloud_backup_repository_status','cloud_backup_repository_imports'];
  const identity=['accounts','workspaces','memberships','identity_sessions','identity_challenges','identity_recovery_codes','identity_enrollments','identity_failures','identity_security_events','identity_password_attempts','identity_private_spaces','identity_account_contacts','identity_account_access','identity_platform_roles','identity_platform_audit','identity_capabilities'];
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row=>row.name).sort(),[...business,...operational,...identity].sort());assertions++;
  for(const table of operational){assert.equal(db.prepare('PRAGMA table_info('+table+')').all().some(row=>row.name==='workspace_id'),false,table);assertions++;}
  db.exec("INSERT INTO cloud_operational_connections(id,dataset_id,owner_json,application_owner_token,purpose,state,started_at_ms) VALUES('active-ops','dataset','{}','app-owner','snapshot','active',0)");
  rejects("INSERT INTO cloud_operational_connections(id,dataset_id,owner_json,application_owner_token,purpose,state,started_at_ms) VALUES('invalid-purpose','dataset','{}','app-owner','business-write','active',0)");
  rejects("INSERT INTO cloud_operational_connections(id,dataset_id,owner_json,application_owner_token,purpose,state,started_at_ms) VALUES('invalid-owner','dataset','invalid','app-owner','inspect','active',0)");
  rejects("UPDATE cloud_operational_connections SET state='closed' WHERE id='active-ops'");
  rejects("UPDATE cloud_operational_connections SET state='retired',finished_at_ms=1 WHERE id='active-ops'");
  rejects("UPDATE cloud_operational_connections SET finished_at_ms=1 WHERE id='active-ops'");
  db.exec("UPDATE cloud_operational_connections SET state='retired',finished_at_ms=1,retired_by_json='{}' WHERE id='active-ops'");assert.equal(db.prepare("SELECT state FROM cloud_operational_connections WHERE id='active-ops'").get().state,'retired');assertions++;
  // Operational exceptions still enforce narrow singleton/state/owner/capacity
  // invariants; no generic unscoped business-data table is permitted.
  rejects("INSERT INTO cloud_writer_lease VALUES(2,'dataset','{}',0)");rejects("INSERT INTO cloud_writer_lease VALUES(1,'dataset','invalid',0)");rejects("UPDATE cloud_runtime_control SET maintenance=2 WHERE singleton=1");
  db.exec("INSERT INTO cloud_backup_operations(id,dataset_id,owner_json,state,hold_active,reserved_bytes,volume_id,started_at_ms) VALUES('hold','dataset','{}','holding',1,1,'volume',0)");
  rejects("INSERT INTO cloud_backup_operations(id,dataset_id,owner_json,state,hold_active,reserved_bytes,volume_id,started_at_ms) VALUES('second-hold','dataset','{}','holding',1,1,'volume',0)");
  rejects("UPDATE cloud_backup_operations SET hold_active=0 WHERE id='hold'");
  rejects("INSERT INTO cloud_backup_readers(id,backup_id,owner_json,state,started_at_ms) VALUES('reader','missing','{}','active',0)");
  rejects("INSERT INTO cloud_backup_catalog(id,dataset_id,snapshot_path,manifest_sha256,database_sha256,data_as_of_ms,snapshot_completed_ms,trusted) VALUES('unrestored','dataset','synthetic',?, ?,0,0,1)",['a'.repeat(64),'b'.repeat(64)]);
  rejects("INSERT INTO cloud_backup_catalog(id,dataset_id,snapshot_path,manifest_sha256,database_sha256,data_as_of_ms,snapshot_completed_ms,restored_ms,trusted) VALUES('missing-restore-digest','dataset','synthetic-null-proof',?, ?,0,0,1,1)",['a'.repeat(64),'b'.repeat(64)]);
  rejects("INSERT INTO cloud_backup_catalog(id,dataset_id,snapshot_path,manifest_sha256,database_sha256,data_as_of_ms,snapshot_completed_ms,restored_ms,restore_manifest_sha256,trusted) VALUES('wrong-restore-digest','dataset','synthetic-wrong-proof',?, ?,0,0,1,?,1)",['a'.repeat(64),'b'.repeat(64),'c'.repeat(64)]);
  for(const [name,leading] of [['content_items_search_metadata',['workspace_id','trashed_at','folder_id','id']],['actions_search_metadata',['workspace_id','trashed_at','id']]]){const columns=db.prepare('PRAGMA index_xinfo('+name+')').all().filter(row=>row.key===1);assert.deepEqual(columns.slice(0,leading.length).map(row=>row.name),leading);assert.equal(columns.filter(row=>row.cid===-2).length,5);assertions+=2;}
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE type='index' AND name IN('content_items_workspace_page','actions_workspace_page')").get().n,2);assertions++;
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok'); assertions+=2;
  success=true;console.log(`Cloud Workspace schema: PASS (${assertions} adversarial assertions, real disk SQLite, 2 users / 2 Workspaces).`);
} finally { db.close(); if(success){if(path.dirname(path.resolve(root))!==path.resolve(tmpdir())||!path.basename(root).startsWith('eremite-cloud-workspace-schema-'))throw Error('unsafe schema fixture cleanup');rmSync(root,{recursive:true,force:true});}else console.log(JSON.stringify({event:'cloud_schema_failure_fixture_retained',directory:root})); }

