import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { backup } from 'node:sqlite';
import { fixtureMarker, planUnifiedImport, schemaDatabase, syntheticImportRoot } from '../scripts/unified-import-plan.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const workspaceId = '3ef80fd8-6b07-4ff2-b531-ff764f31402e';
const secondWorkspaceId = 'cef80fd8-6b07-4ff2-b531-ff764f31402f';
const datasetId = '3ef80fd8-6b07-4ff2-b531-ff764f31402a';
await mkdir(syntheticImportRoot, { recursive: true });
const runRoot = await mkdtemp(path.join(syntheticImportRoot, 'test-'));
let assertions = 0;
const unverified = [];
function check(value, message) { assert.ok(value, message); assertions++; }
async function reject(source, pattern, options = {}) { await assert.rejects(() => planUnifiedImport({ source, workspaceId, ...options }), pattern); assertions++; }
async function seal(directory, lineage = 'local') {
  await writeFile(path.join(directory, fixtureMarker), JSON.stringify({ format: 'eremite-unified-synthetic-import-v1', synthetic: true, lineage, ...(lineage === 'cloud' ? { datasetId, sourceWorkspaceId: workspaceId } : {}), databaseSha256: hash(await readFile(path.join(directory, lineage === 'cloud' ? 'cloud.sqlite' : 'app.sqlite'))) }));
}
async function fixture(seed, makeBackup = false) {
  const directory = path.join(runRoot, randomUUID()); await mkdir(path.join(directory, 'files'), { recursive: true });
  const database = await schemaDatabase('local', { through: '0015_ai_provider_history.sql' });
  try {
    if (seed) await seed(database, directory);
    if (makeBackup) {
      const blobs = database.prepare('SELECT DISTINCT b.storage_key,b.sha256,b.byte_size FROM file_versions v JOIN file_blobs b ON b.id=v.blob_id ORDER BY b.storage_key').all();
      const migrations = database.prepare('SELECT version,checksum FROM schema_migrations ORDER BY version').all();
      await writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ formatVersion: 2, database: 'app.sqlite', blobs, migrations }));
      await writeFile(path.join(directory, 'complete'), 'ok\n');
    }
    await backup(database, path.join(directory, 'app.sqlite'));
  } finally { database.close(); }
  await seal(directory); return directory;
}
async function addFile(database, directory) {
  const bytes = Buffer.from('Synthetic import retained bytes.\n'), sha = hash(bytes), stamp = '2026-11-07T00:00:00.000Z';
  database.exec('PRAGMA foreign_keys=ON; BEGIN; PRAGMA defer_foreign_keys=ON');
  try {
    database.prepare('INSERT INTO file_blobs(id,sha256,storage_key,byte_size,created_at) VALUES(?,?,?,?,?)').run('blob-fixture', sha, sha, bytes.length, stamp);
    database.prepare('INSERT INTO file_assets(id,current_version_id,created_at,updated_at) VALUES(?,?,?,?)').run('asset-fixture', 'version-fixture', stamp, stamp);
    database.prepare("INSERT INTO file_versions(id,asset_id,version_number,blob_id,original_name,declared_mime_type,detected_mime_type,viewer_kind,change_source,created_at) VALUES(?,?,1,?,'fixture.txt','text/plain','text/plain','text','upload',?)").run('version-fixture', 'asset-fixture', 'blob-fixture', stamp);
    database.prepare("INSERT INTO content_items(id,kind,title,file_asset_id,created_at,updated_at) VALUES('content-fixture','file','Synthetic file','asset-fixture',?,?)").run(stamp, stamp);
    database.exec('COMMIT');
  } catch (error) { database.exec('ROLLBACK'); throw error; }
  await writeFile(path.join(directory, 'files', sha), bytes);
}

async function cloudFixture(change) {
  const directory = path.join(runRoot, randomUUID()); await mkdir(path.join(directory, 'files', 'workspaces'), { recursive: true });
  const database = await schemaDatabase('cloud', { through: '0013_restore_access.sql' });
  const stamp = '2026-11-07T00:00:00.000Z', contentId = '12345678-1234-1234-1234-123456789001', assetId = '12345678-1234-1234-1234-123456789002';
  const versions = ['12345678-1234-1234-1234-123456789003', '12345678-1234-1234-1234-123456789004'];
  const blobsByWorkspace = {};
  try {
    database.prepare("INSERT INTO cloud_dataset_identity VALUES(1,'cloud',?,'eremite-cloud-v1',?)").run(datasetId, stamp);
    for (const workspace of [workspaceId, secondWorkspaceId]) {
      const userId = randomUUID();
      database.exec('PRAGMA foreign_keys=ON; BEGIN; PRAGMA defer_foreign_keys=ON');
      database.prepare('INSERT INTO identity_private_spaces(user_id,workspace_id) VALUES(?,?)').run(userId, workspace);
      database.prepare("INSERT INTO accounts(id,login,password_record,status,mfa_cipher,created_at) VALUES(?,?,?,'active',?,?)").run(userId, `synthetic-${workspace}`, 'CLOUD_PASSWORD_MUST_NOT_APPEAR', 'CLOUD_MFA_MUST_NOT_APPEAR', Date.parse(stamp));
      database.prepare('INSERT INTO workspaces(id,name,created_at) VALUES(?,?,?)').run(workspace, 'Synthetic private Workspace', Date.parse(stamp));
      database.prepare("INSERT INTO memberships(id,user_id,workspace_id,active,role) VALUES(?,?,?,1,'owner')").run(randomUUID(), userId, workspace);
      database.exec('COMMIT');
      const blobRoot = path.join(directory, 'files', 'workspaces', workspace, 'blobs'); await mkdir(blobRoot, { recursive: true });
      await mkdir(path.join(directory, 'files', 'workspaces', workspace, 'staging'));
      const rows = [];
      for (let number = 0; number < 2; number++) {
        const bytes = Buffer.from(`Synthetic ${workspace} historical version ${number + 1}.\n`), sha = hash(bytes), id = randomUUID();
        rows.push({ id, sha, byteSize: bytes.length }); await writeFile(path.join(blobRoot, sha), bytes);
      }
      blobsByWorkspace[workspace] = rows;
      database.exec('BEGIN; PRAGMA defer_foreign_keys=ON');
      for (const row of rows) database.prepare('INSERT INTO file_blobs(workspace_id,id,storage_key,sha256,byte_size,created_at) VALUES(?,?,?,?,?,?)').run(workspace, row.id, row.sha, row.sha, row.byteSize, Date.parse(stamp));
      database.prepare("INSERT INTO content_items(workspace_id,id,kind,title,file_asset_id,created_at,updated_at) VALUES(?,?,'file','Synthetic',?,?,?)").run(workspace, contentId, assetId, stamp, stamp);
      database.prepare('INSERT INTO file_assets(workspace_id,id,content_item_id,current_version_id,created_at) VALUES(?,?,?,?,?)').run(workspace, assetId, contentId, versions[1], stamp);
      for (let number = 0; number < 2; number++) database.prepare("INSERT INTO file_versions(workspace_id,id,asset_id,blob_id,version_number,source_version_id,file_name,mime_type,created_at) VALUES(?,?,?,?,?,?,?,'text/plain',?)").run(workspace, versions[number], assetId, rows[number].id, number + 1, number ? versions[0] : null, 'synthetic.txt', stamp);
      database.exec('COMMIT');
    }
    if (change) await change(database, directory, { blobsByWorkspace, assetId });
    await backup(database, path.join(directory, 'cloud.sqlite'));
  } finally { database.close(); }
  await seal(directory, 'cloud'); return directory;
}
try {
  const valid = await fixture(async (database, directory) => {
    await addFile(database, directory);
    database.prepare('INSERT INTO app_settings VALUES(?,?,?)').run('auth.password', 'SYNTHETIC_SECRET_MUST_NOT_APPEAR', '2026-11-07T00:00:00.000Z');
  });
  const original = hash(await readFile(path.join(valid, 'app.sqlite'))), beforeFiles = await readdir(valid);
  const plan = await planUnifiedImport({ source: valid, workspaceId });
  check(plan.dryRun && !plan.canImport && plan.sourceVerified && !plan.targetWorkspaceVerified, 'dry run never claims import readiness');
  check(plan.blobs.verified === 1 && plan.blobs.historicalVersions === 1, 'real synthetic blob verified');
  check(!JSON.stringify(plan).includes('SYNTHETIC_SECRET_MUST_NOT_APPEAR'), 'settings/session contents never printed');
  check(plan.mapping.find(table => table.table === 'ai_messages').fields.some(field => field.source === 'provider_replay_policy'), 'AI privacy field accounted for');
  check(plan.mapping.find(table => table.table === 'file_versions').fields.find(field => field.source === 'original_name').destination === 'file_name', 'filename rename explicit');
  const provenance = plan.mapping.find(table => table.table === 'file_versions').fields.find(field => field.source === 'change_source');
  check(provenance.action === 'preserve' && provenance.destination === 'change_source', 'typed target preserves historical provenance explicitly');
  check(plan.execution.historicalRuns === 'never-execute' && plan.blockers.some(item => item.code === 'target_binding_and_conflicts_not_checked'), 'history and target checks truthfully bounded');
  assert.equal(hash(await readFile(path.join(valid, 'app.sqlite'))), original); assertions++;
  assert.deepEqual(await readdir(valid), beforeFiles); assertions++;
  const goodBackup = await fixture(addFile, true);
  check((await planUnifiedImport({ source: goodBackup, workspaceId })).sourceVerified, 'complete format-v2 backup accepted for assessment');
  const incomplete = await fixture(addFile, true); await writeFile(path.join(incomplete, 'complete'), 'unfinished'); await reject(incomplete, /unsupported_backup_manifest/u);
  const omitted = await fixture(addFile, true); const manifest = JSON.parse(await readFile(path.join(omitted, 'manifest.json'), 'utf8')); manifest.blobs = []; await writeFile(path.join(omitted, 'manifest.json'), JSON.stringify(manifest)); await reject(omitted, /backup_blob_manifest_mismatch/u);
  const corrupt = await fixture(addFile); const [blob] = await readdir(path.join(corrupt, 'files')); await writeFile(path.join(corrupt, 'files', blob), 'corrupt'); await reject(corrupt, /blob_integrity_failure/u);
  const extra = await fixture(); await writeFile(path.join(extra, 'files', 'unexpected'), 'unexpected'); await reject(extra, /blob_inventory_mismatch/u);
  const wal = await fixture(); await writeFile(path.join(wal, 'app.sqlite-wal'), ''); await reject(wal, /non_standalone_database/u);
  const changed = await fixture(); await writeFile(path.join(changed, 'app.sqlite'), 'not a database'); await reject(changed, /source_digest_mismatch/u);
  const falseMarker = await fixture(); const marker = JSON.parse(await readFile(path.join(falseMarker, fixtureMarker), 'utf8')); marker.synthetic = false; await writeFile(path.join(falseMarker, fixtureMarker), JSON.stringify(marker)); await reject(falseMarker, /invalid_synthetic_marker/u);
  const alias = path.join(runRoot, 'source-junction');
  try { await symlink(valid, alias, process.platform === 'win32' ? 'junction' : 'dir'); await reject(alias, /unsafe_source_directory/u); }
  catch (error) { if (!['EPERM', 'EACCES'].includes(error.code)) throw error; unverified.push(`junction fixture: ${error.code}`); }
  const unknown = await fixture(database => database.exec('CREATE TABLE future_table(id TEXT)')); await reject(unknown, /unsupported_source_tables/u);
  const unknownColumn = await fixture(database => database.exec('ALTER TABLE actions ADD COLUMN future_value TEXT')); await reject(unknownColumn, /unsupported_source_columns/u);
  const badLedger = await fixture(database => database.prepare('UPDATE schema_migrations SET checksum=? WHERE version=?').run('0'.repeat(64), '0015_ai_provider_history.sql')); await reject(badLedger, /unsupported_source_migration_ledger/u);
  const active = await fixture(database => {
    const stamp = '2026-11-07T00:00:00.000Z';
    database.prepare("INSERT INTO ai_threads(id,title,created_at,updated_at) VALUES('t','Synthetic',?,?)").run(stamp, stamp);
    database.prepare("INSERT INTO ai_messages(id,thread_id,ordinal,role,created_at,provider_replay_policy) VALUES('m','t',1,'assistant',?,'local_only')").run(stamp);
    database.prepare("INSERT INTO ai_runs(id,thread_id,message_id,request_id,task_id,provider,model,status,created_at,deadline_at) VALUES('r','t','m','q','ask-eremite.v1','openai-compatible','fake','running',?,?)").run(stamp, stamp);
  });
  check((await planUnifiedImport({ source: active, workspaceId })).blockers.some(item => item.code === 'ai_runs_active' && item.count === 1), 'active runs block; no reconciliation/execution');
  const tooLong = await fixture(database => database.prepare("INSERT INTO actions(id,title,created_at,updated_at) VALUES('long',?,'x','x')").run('a'.repeat(501)));
  check((await planUnifiedImport({ source: tooLong, workspaceId })).blockers.some(item => item.code === 'action_title_outside_target_bounds'), 'Cloud tighter title limit reported without truncation');
  const invalidDate = await fixture(async (database, directory) => { await addFile(database, directory); database.exec("UPDATE file_blobs SET created_at='invalid-date'"); });
  check((await planUnifiedImport({ source: invalidDate, workspaceId })).blockers.some(item => item.code === 'blob_timestamp_not_losslessly_convertible'), 'invalid timestamp conversion blocked');
  await reject(path.resolve(runRoot, '..', '..', 'forbidden-do-not-open'), /synthetic_source_required/u);
  await assert.rejects(() => planUnifiedImport({ source: valid, workspaceId: '' }), /explicit_workspace_required/u); assertions++;
  const cloud = await cloudFixture();
  const cloudBefore = hash(await readFile(path.join(cloud, 'cloud.sqlite'))), cloudFilesBefore = await readdir(cloud);
  const cloudPlan = await planUnifiedImport({ source: cloud, workspaceId, sourceWorkspaceId: workspaceId });
  check(plan.sourceLineage === 'local' && cloudPlan.sourceLineage === 'cloud', 'two lineages explicitly distinguished');
  check(plan.sourceMigrations.at(-1).version === '0015_ai_provider_history.sql' && cloudPlan.sourceMigrations.at(-1).version === '0013_restore_access.sql', 'Local and 11/06 Cloud migration boundaries pinned independently');
  check(cloudPlan.sourceWorkspaceVerified && !cloudPlan.targetWorkspaceVerified && !cloudPlan.canImport, 'source private Workspace verified without claiming target authorization');
  check(cloudPlan.blobs.allWorkspacesVerified && cloudPlan.blobs.verified === 4 && cloudPlan.blobs.historicalVersions === 4 && cloudPlan.blobs.workspaces.length === 2, 'all historical versions in both private Workspaces verified');
  check(cloudPlan.blobs.workspaces.every(item => item.versions.length === 2 && item.versions.every(version => item.blobs.some(blob => blob.sha256 === version.sha256 && blob.byteSize === version.byteSize))), 'each scoped historical version resolves to a verified blob');
  const cloudContent = cloudPlan.mapping.find(item => item.table === 'content_items');
  check(cloudContent.rowCount === 2 && cloudContent.selectedWorkspaceRowCount === 1, 'same Content IDs remain scoped to their own Workspace');
  check(!JSON.stringify(cloudPlan).includes('CLOUD_PASSWORD_MUST_NOT_APPEAR') && !JSON.stringify(cloudPlan).includes('CLOUD_MFA_MUST_NOT_APPEAR'), 'Cloud Identity secrets not printed');
  assert.equal(hash(await readFile(path.join(cloud, 'cloud.sqlite'))), cloudBefore); assertions++;
  assert.deepEqual(await readdir(cloud), cloudFilesBefore); assertions++;
  await reject(cloud, /explicit_source_workspace_required/u);
  await reject(cloud, /cloud_source_workspace_mismatch/u, { sourceWorkspaceId: secondWorkspaceId });
  await reject(cloud, /cloud_workspace_rebinding_not_supported/u, { sourceWorkspaceId: workspaceId, workspaceId: secondWorkspaceId });
  const otherCorrupt = await cloudFixture(async (_database, directory, { blobsByWorkspace }) => { await writeFile(path.join(directory, 'files', 'workspaces', secondWorkspaceId, 'blobs', blobsByWorkspace[secondWorkspaceId][0].sha), 'corrupt other Workspace history'); });
  await reject(otherCorrupt, /cloud_blob_integrity_failure/u, { sourceWorkspaceId: workspaceId });
  const crossReference = await cloudFixture(database => {
    const wrongBlob = database.prepare('SELECT id FROM file_blobs WHERE workspace_id=? LIMIT 1').get(secondWorkspaceId).id;
    const asset = database.prepare('SELECT id FROM file_assets WHERE workspace_id=? LIMIT 1').get(workspaceId).id;
    database.exec('PRAGMA foreign_keys=OFF');
    database.prepare("INSERT INTO file_versions(workspace_id,id,asset_id,blob_id,version_number,file_name,mime_type,created_at) VALUES(?,?,?,?,3,'cross.txt','text/plain',?)").run(workspaceId, randomUUID(), asset, wrongBlob, '2026-11-07T00:00:00.000Z');
  });
  await reject(crossReference, /cloud_source_database_integrity_failure/u, { sourceWorkspaceId: workspaceId });
  const unknownWorkspace = await cloudFixture(async (_database, directory) => { await mkdir(path.join(directory, 'files', 'workspaces', randomUUID())); });
  await reject(unknownWorkspace, /cloud_cross_workspace_blob_directory/u, { sourceWorkspaceId: workspaceId });
  const badCloudLedger = await cloudFixture(database => database.prepare('UPDATE cloud_schema_migrations SET checksum=? WHERE version=?').run('0'.repeat(64), '0013_restore_access.sql'));
  await reject(badCloudLedger, /unsupported_cloud_source_migration_ledger/u, { sourceWorkspaceId: workspaceId });
  const badDataset = await cloudFixture(database => database.prepare('UPDATE cloud_dataset_identity SET dataset_id=?').run(randomUUID()));
  await reject(badDataset, /cloud_dataset_identity_mismatch/u, { sourceWorkspaceId: workspaceId });
  const wrapper = await cloudFixture(async (_database, directory) => { await writeFile(path.join(directory, 'manifest.json'), '{}'); });
  await reject(wrapper, /cloud_backup_wrapper_not_supported/u, { sourceWorkspaceId: workspaceId });
  const absentWorkspace = await cloudFixture(); const absentId = randomUUID(), absentMarker = JSON.parse(await readFile(path.join(absentWorkspace, fixtureMarker), 'utf8')); absentMarker.sourceWorkspaceId = absentId; await writeFile(path.join(absentWorkspace, fixtureMarker), JSON.stringify(absentMarker));
  await reject(absentWorkspace, /cloud_source_workspace_not_private/u, { sourceWorkspaceId: absentId, workspaceId: absentId });
  const mixed = await cloudFixture(async (_database, directory) => { await writeFile(path.join(directory, 'app.sqlite'), 'not a Local database'); });
  await reject(mixed, /ambiguous_source_lineage/u, { sourceWorkspaceId: workspaceId });
  console.log(`Unified import dry-run: ${assertions} assertions passed; synthetic snapshots only; no import or historical execution.${unverified.length ? ` NOT VERIFIED: ${unverified.join(', ')}.` : ''}`);
} finally {
  const relative = path.relative(syntheticImportRoot, runRoot);
  assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
  await rm(runRoot, { recursive: true, force: true });
}
