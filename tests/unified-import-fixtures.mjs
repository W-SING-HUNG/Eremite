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
      database.prepare('INSERT INTO identity_account_access(user_id) VALUES(?)').run(userId);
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
export {fixture,cloudFixture,addFile,seal,runRoot,workspaceId,secondWorkspaceId,datasetId};
