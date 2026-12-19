import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Deliberately not configurable by env/CLI. This first layer cannot inspect live data.
export const syntheticImportRoot = path.resolve(root, '..', 'synthetic-import');
export const fixtureMarker = '.eremite-synthetic-import.json';
const quote = value => `"${value.replaceAll('"', '""')}"`;
const digest = value => createHash('sha256').update(value).digest('hex');
const isDerived = name => /^(content|action|automation|project|folder)_search_fts(?:_|$)/u.test(name);
const knownHistories = new Set(['automation_runs', 'automation_run_inputs', 'automation_run_outputs', 'automation_run_tags', 'file_write_operations', 'blob_gc_queue']);
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(value);
const sourceBoundary = { local: '0015_ai_provider_history.sql', cloud: '0013_restore_access.sql' };

function fail(code) { throw new Error(code); }
async function info(filename) { try { return await lstat(filename); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }
async function regular(filename) { const entry = await info(filename); if (!entry?.isFile() || entry.isSymbolicLink()) fail('unsafe_or_missing_file'); return entry; }
async function hashFile(filename) { await regular(filename); const hash = createHash('sha256'); for await (const chunk of createReadStream(filename)) hash.update(chunk); return hash.digest('hex'); }
function within(parent, child) { const relative = path.relative(parent, child); return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative); }
async function safeSource(source) {
  if (typeof source !== 'string' || !path.isAbsolute(source) || !within(syntheticImportRoot, path.resolve(source))) fail('synthetic_source_required');
  // Walk every ancestor, including the allowlisted root: junctions cannot escape it.
  let current = path.parse(path.resolve(source)).root;
  for (const part of path.resolve(source).slice(current.length).split(path.sep)) {
    current = path.join(current, part);
    const entry = await info(current);
    if (!entry?.isDirectory() || entry.isSymbolicLink()) fail('unsafe_source_directory');
  }
  if ((await realpath(source)).toLowerCase() !== path.resolve(source).toLowerCase()) fail('source_path_alias');
  await regular(path.join(source, fixtureMarker));
  const marker = JSON.parse(await readFile(path.join(source, fixtureMarker), 'utf8'));
  if (marker.format !== 'eremite-unified-synthetic-import-v1' || marker.synthetic !== true || !['local', 'cloud'].includes(marker.lineage) || !/^[a-f0-9]{64}$/u.test(marker.databaseSha256 ?? '')) fail('invalid_synthetic_marker');
  if (marker.lineage === 'cloud' && (!uuid(marker.datasetId) || !uuid(marker.sourceWorkspaceId))) fail('invalid_cloud_synthetic_marker');
  const filename = path.join(source, marker.lineage === 'cloud' ? 'cloud.sqlite' : 'app.sqlite');
  if (await info(path.join(source, marker.lineage === 'cloud' ? 'app.sqlite' : 'cloud.sqlite'))) fail('ambiguous_source_lineage');
  for (const suffix of ['-wal', '-shm', '-journal']) if (await info(`${filename}${suffix}`)) fail('non_standalone_database');
  if (await hashFile(filename) !== marker.databaseSha256) fail('source_digest_mismatch');
  return { filename, marker };
}

export async function migrationSources(lineage) {
  if (!['local', 'cloud'].includes(lineage)) fail('invalid_lineage');
  const directory = path.join(root, lineage === 'local' ? 'db' : 'cloud', 'migrations');
  const result = [];
  for (const name of (await readdir(directory)).filter(name => /^\d{4}_[\w-]+\.sql$/u.test(name)).sort()) {
    const sql = await readFile(path.join(directory, name), 'utf8');
    result.push({ name, sql, checksum: digest(sql) });
  }
  return result;
}

// Only supplied repository SQL, only :memory:, never an application DB initializer.
export async function schemaDatabase(lineage, { through } = {}) {
  const database = new DatabaseSync(':memory:');
  database.function('eremite_uuidv7', () => randomUUID());
  database.function('eremite_normalize_key', { deterministic: true }, value => String(value ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase());
  try {
    if (lineage === 'local') database.exec('CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT');
    for (const migration of await migrationSources(lineage)) {
      if (through && migration.name > through) continue;
      database.exec(migration.sql);
      database.prepare(`INSERT INTO ${lineage === 'local' ? 'schema_migrations' : 'cloud_schema_migrations'}(version,checksum,applied_at) VALUES(?,?,?)`).run(migration.name, migration.checksum, '2000-01-01T00:00:00.000Z');
    }
    return database;
  } catch (error) { database.close(); throw error; }
}

function tables(database) { return database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name); }
function columns(database, table) { return database.prepare(`PRAGMA table_info(${quote(table)})`).all(); }
function fieldRule(table, field, destination) {
  if (isDerived(table)) return { action: 'rebuild', destination: null, reason: 'Rebuild indexes from preserved source entities; never import FTS internals.' };
  if (table === 'schema_migrations') return { action: 'retain-source-ledger', destination: null, reason: 'Record source checksums in an import receipt; never replace the Cloud migration ledger.' };
  if (table === 'sessions' || table === 'app_settings') return { action: 'retain-source-only', destination: null, reason: 'Local login/session/credential references cannot become Cloud Identity or synced secrets; review non-secret preferences separately.' };
  if (destination) {
    if (table === 'file_blobs' && field.name === 'created_at') return { action: 'convert', destination: field.name, reason: 'Strict ISO timestamp to exact epoch milliseconds; reject invalid/non-round-trippable values.' };
    return { action: 'preserve', destination: field.name, reason: field.name === 'id' ? 'Preserve identity within the explicitly bound private Workspace; reject collision, never overwrite.' : 'Preserve value, revision, timestamp, null and lifecycle without invoking business commands.' };
  }
  const rename = table === 'file_versions' ? { original_name: 'file_name', declared_mime_type: 'mime_type' }[field.name] : undefined;
  if (rename) return { action: 'rename', destination: rename, reason: 'Explicit field rename; byte-for-byte value retention, subject to target constraints.' };
  if (table === 'file_versions' && field.name.startsWith('text_')) return { action: 'blocked', destination: 'text_metadata', reason: 'Lossless encoding/BOM/newline/trailing-newline contract must be approved; current Cloud JSON is not proof of equivalent semantics.' };
  return { action: 'blocked', destination: null, reason: table.startsWith('ai_') || knownHistories.has(table) ? 'Workspace-scoped history/evidence schema and inert import path required; never discard or replay.' : 'Target lacks this source field; add a lossless owner-owned mapping before import.' };
}

async function verifyBlobs(source, database, manifest) {
  const rows = database.prepare('SELECT storage_key,sha256,byte_size,verification_status FROM file_blobs ORDER BY storage_key').all();
  const files = path.join(source, 'files');
  const entry = await info(files);
  if (!entry?.isDirectory() || entry.isSymbolicLink()) fail('unsafe_blob_directory');
  const referenced = database.prepare('SELECT DISTINCT fb.storage_key,fb.sha256,fb.byte_size FROM file_versions fv JOIN file_blobs fb ON fb.id=fv.blob_id ORDER BY fb.storage_key').all();
  const expected = manifest ? referenced : rows.map(({ storage_key, sha256, byte_size }) => ({ storage_key, sha256, byte_size }));
  if (manifest && JSON.stringify(manifest.blobs) !== JSON.stringify(referenced)) fail('backup_blob_manifest_mismatch');
  const disk = (await readdir(files)).sort();
  if (JSON.stringify(disk) !== JSON.stringify(expected.map(row => row.storage_key).sort())) fail('blob_inventory_mismatch');
  for (const blob of expected) {
    if (!/^[a-f0-9]{64}$/u.test(blob.storage_key) || blob.storage_key !== blob.sha256 || !Number.isSafeInteger(blob.byte_size) || blob.byte_size < 0 || blob.byte_size > 536870912) fail('invalid_blob_descriptor');
    const filename = path.join(files, blob.storage_key);
    if ((await regular(filename)).size !== blob.byte_size || await hashFile(filename) !== blob.sha256) fail('blob_integrity_failure');
  }
  return { verified: expected.length, historicalVersions: database.prepare('SELECT count(*) AS n FROM file_versions').get().n, nonReady: rows.filter(row => row.verification_status !== 'ready').length, unreferenced: rows.length - referenced.length };
}

export async function planUnifiedImport({ source, workspaceId, sourceWorkspaceId }) {
  if (!uuid(workspaceId)) fail('explicit_workspace_required');
  const { filename, marker } = await safeSource(source);
  if (marker.lineage === 'cloud') return planCloudSource({ source, workspaceId, sourceWorkspaceId, filename, marker });
  if (sourceWorkspaceId !== undefined) fail('local_source_has_no_workspace');
  const database = new DatabaseSync(filename, { readOnly: true, allowExtension: false });
  let baseline, target;
  try {
    database.exec('PRAGMA query_only=ON');
    database.function('eremite_normalize_key', { deterministic: true }, value => String(value ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase());
    baseline = await schemaDatabase('local', { through: sourceBoundary.local }); target = await schemaDatabase('cloud');
    const sourceTables = tables(database), expectedTables = tables(baseline);
    if (JSON.stringify(sourceTables) !== JSON.stringify(expectedTables)) fail('unsupported_source_tables');
    for (const table of expectedTables) if (JSON.stringify(columns(database, table)) !== JSON.stringify(columns(baseline, table))) fail('unsupported_source_columns');
    const ledger = database.prepare('SELECT version,checksum FROM schema_migrations ORDER BY version').all();
    const expectedLedger = (await migrationSources('local')).filter(item => item.name <= sourceBoundary.local).map(({ name, checksum }) => ({ version: name, checksum }));
    if (JSON.stringify(ledger) !== JSON.stringify(expectedLedger)) fail('unsupported_source_migration_ledger');
    if (database.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' || database.prepare('PRAGMA foreign_key_check').all().length) fail('source_database_integrity_failure');
    let manifest, manifestText, completionText;
    if (await info(path.join(source, 'manifest.json'))) {
      await regular(path.join(source, 'manifest.json')); await regular(path.join(source, 'complete'));
      manifestText = await readFile(path.join(source, 'manifest.json'), 'utf8');
      completionText = await readFile(path.join(source, 'complete'), 'utf8');
      manifest = JSON.parse(manifestText);
      if (manifest.formatVersion !== 2 || manifest.database !== 'app.sqlite' || completionText.trim() !== 'ok' || JSON.stringify(manifest.migrations) !== JSON.stringify(ledger)) fail('unsupported_backup_manifest');
    }
    const blobs = await verifyBlobs(source, database, manifest);
    const targetTables = new Set(tables(target));
    const mapping = sourceTables.map(table => {
      const targetFields = targetTables.has(table) ? columns(target, table) : [];
      const fields = columns(database, table).map(field => ({ source: field.name, sourceType: field.type, ...fieldRule(table, field, targetFields.find(candidate => candidate.name === field.name)) }));
      const targetAdditions = targetFields.filter(field => !columns(database, table).some(candidate => candidate.name === field.name)).map(field => ({ field: field.name, rule: field.name === 'workspace_id' ? 'Bind from verified account/private Workspace; never infer from Local password.' : table === 'file_assets' && field.name === 'content_item_id' ? 'Derive the unique owning file Content; reject zero/multiple owners.' : 'Explicit mapping/default needed; do not silently invent historical values.' }));
      return { table, rowCount: database.prepare(`SELECT count(*) AS n FROM ${quote(table)}`).get().n, targetExists: targetTables.has(table), fields, targetAdditions };
    });
    const blockers = [{ code: 'dry_run_only', count: 1 }, { code: 'target_binding_and_conflicts_not_checked', count: 1 }];
    for (const item of mapping) {
      const unsupported = item.fields.filter(field => field.action === 'blocked');
      if (unsupported.length) blockers.push({ code: 'lossless_mapping_required', table: item.table, fields: unsupported.map(field => field.source), count: item.rowCount });
    }
    const constraints = [
      ['content_title_outside_target_bounds', "SELECT count(*) n FROM content_items WHERE length(title) NOT BETWEEN 1 AND 500"],
      ['action_title_outside_target_bounds', "SELECT count(*) n FROM actions WHERE length(title) NOT BETWEEN 1 AND 500"],
      ['link_outside_target_bounds', "SELECT count(*) n FROM content_items WHERE kind='link' AND length(source_url) NOT BETWEEN 1 AND 12000"],
      ['file_name_outside_target_bounds', 'SELECT count(*) n FROM file_versions WHERE length(original_name) NOT BETWEEN 1 AND 255'],
      ['file_source_version_cross_asset', 'SELECT count(*) n FROM file_versions v JOIN file_versions s ON s.id=v.source_version_id WHERE s.asset_id<>v.asset_id'],
      ['file_asset_without_one_owner', 'SELECT count(*) n FROM file_assets a WHERE (SELECT count(*) FROM content_items c WHERE c.file_asset_id=a.id)<>1'],
      ['file_operations_not_terminal', "SELECT count(*) n FROM file_write_operations WHERE state NOT IN ('committed','failed','reconciled')"],
      ['automation_runs_active', "SELECT count(*) n FROM automation_runs WHERE status='running'"],
      ['ai_runs_active', "SELECT count(*) n FROM ai_runs WHERE status='running'"],
      ['ai_updates_applying', "SELECT count(*) n FROM ai_action_update_proposals WHERE lifecycle='applying'"],
    ];
    for (const [code, sql] of constraints) { const count = database.prepare(sql).get().n; if (count) blockers.push({ code, count }); }
    const invalidBlobDates = database.prepare('SELECT created_at FROM file_blobs').all().filter(row => {
      const milliseconds = Date.parse(row.created_at);
      return !Number.isSafeInteger(milliseconds) || new Date(milliseconds).toISOString() !== row.created_at;
    }).length;
    if (invalidBlobDates) blockers.push({ code: 'blob_timestamp_not_losslessly_convertible', count: invalidBlobDates });
    if (blobs.nonReady) blockers.push({ code: 'non_ready_blob_metadata', count: blobs.nonReady });
    if (blobs.unreferenced) blockers.push({ code: 'unreferenced_blobs_require_preservation_policy', count: blobs.unreferenced });
    if (await hashFile(filename) !== marker.databaseSha256) fail('source_changed_during_plan');
    await safeSource(source);
    await verifyBlobs(source, database, manifest);
    if (manifest && (await readFile(path.join(source, 'manifest.json'), 'utf8') !== manifestText || await readFile(path.join(source, 'complete'), 'utf8') !== completionText)) fail('source_changed_during_plan');
    return { format: 'eremite-unified-import-plan-v1', dryRun: true, canImport: false, sourceLineage: 'local', sourceVerified: true, sourceDatabaseSha256: marker.databaseSha256, workspaceId, targetWorkspaceVerified: false, sourceMigrations: ledger, targetMigrations: (await migrationSources('cloud')).map(({ name, checksum }) => ({ version: name, checksum })), blobs, mapping, blockers, execution: { writes: false, historicalRuns: 'never-execute', pendingAIProposals: 'preserve-pending-and-revalidate-on-explicit-confirmation', providerReplayPolicy: 'preserve-local_only-monotonically', collisionPolicy: 'reject-until-reviewed-stable-id-map', sourceRetention: 'unchanged' } };
  } finally { database.close(); baseline?.close(); target?.close(); }
}

async function ordinaryDirectory(directory) {
  const entry = await info(directory);
  if (!entry?.isDirectory() || entry.isSymbolicLink()) fail('unsafe_cloud_blob_directory');
}

async function verifyCloudBlobs(source, database) {
  const workspaces = database.prepare('SELECT id FROM workspaces ORDER BY id').all().map(row => row.id);
  if (workspaces.some(id => !uuid(id))) fail('invalid_cloud_workspace_identity');
  const files = path.join(source, 'files'), namespace = path.join(files, 'workspaces');
  await ordinaryDirectory(files); await ordinaryDirectory(namespace);
  if (JSON.stringify((await readdir(files)).sort()) !== JSON.stringify(['workspaces'])) fail('cloud_blob_inventory_mismatch');
  const diskWorkspaces = await readdir(namespace);
  if (diskWorkspaces.some(id => !workspaces.includes(id))) fail('cloud_cross_workspace_blob_directory');
  const inventory = [];
  for (const workspace of workspaces) {
    const blobs = database.prepare('SELECT id,storage_key,sha256,byte_size FROM file_blobs WHERE workspace_id=? ORDER BY storage_key').all(workspace);
    const versionCount = database.prepare('SELECT count(*) n FROM file_versions WHERE workspace_id=?').get(workspace).n;
    const versions = database.prepare('SELECT v.id AS versionId,v.asset_id AS assetId,v.version_number AS versionNumber,v.source_version_id AS sourceVersionId,b.sha256,b.byte_size AS byteSize FROM file_versions v JOIN file_blobs b ON b.workspace_id=v.workspace_id AND b.id=v.blob_id WHERE v.workspace_id=? ORDER BY v.asset_id,v.version_number,v.id').all(workspace);
    if (versions.length !== versionCount) fail('cloud_file_version_blob_mismatch');
    const workspaceRoot = path.join(namespace, workspace);
    if (!diskWorkspaces.includes(workspace)) { if (blobs.length) fail('cloud_blob_inventory_mismatch'); }
    else {
      await ordinaryDirectory(workspaceRoot);
      const children = await readdir(workspaceRoot);
      if (children.some(child => !['blobs', 'staging'].includes(child)) || !children.includes('blobs')) fail('cloud_blob_inventory_mismatch');
      const blobRoot = path.join(workspaceRoot, 'blobs'); await ordinaryDirectory(blobRoot);
      if (JSON.stringify((await readdir(blobRoot)).sort()) !== JSON.stringify(blobs.map(blob => blob.storage_key).sort())) fail('cloud_blob_inventory_mismatch');
      if (children.includes('staging')) { await ordinaryDirectory(path.join(workspaceRoot, 'staging')); if ((await readdir(path.join(workspaceRoot, 'staging'))).length) fail('cloud_staging_not_empty'); }
      for (const blob of blobs) {
        if (!uuid(blob.id) || !/^[a-f0-9]{64}$/u.test(blob.storage_key) || blob.sha256 !== blob.storage_key || !Number.isSafeInteger(blob.byte_size) || blob.byte_size < 0 || blob.byte_size > 536870912) fail('invalid_cloud_blob_descriptor');
        const file = path.join(blobRoot, blob.storage_key);
        if ((await regular(file)).size !== blob.byte_size || await hashFile(file) !== blob.sha256) fail('cloud_blob_integrity_failure');
      }
    }
    inventory.push({ workspaceId: workspace, verifiedBlobs: blobs.length, historicalVersions: versionCount, blobs: blobs.map(blob => ({ blobId: blob.id, sha256: blob.sha256, byteSize: blob.byte_size })), versions });
  }
  return { allWorkspacesVerified: true, verified: inventory.reduce((sum, item) => sum + item.verifiedBlobs, 0), historicalVersions: inventory.reduce((sum, item) => sum + item.historicalVersions, 0), workspaces: inventory };
}

async function planCloudSource({ source, workspaceId, sourceWorkspaceId, filename, marker }) {
  if (!uuid(sourceWorkspaceId)) fail('explicit_source_workspace_required');
  if (sourceWorkspaceId !== marker.sourceWorkspaceId) fail('cloud_source_workspace_mismatch');
  if (workspaceId !== sourceWorkspaceId) fail('cloud_workspace_rebinding_not_supported');
  if (await info(path.join(source, 'manifest.json')) || await info(path.join(source, 'complete.json'))) fail('cloud_backup_wrapper_not_supported');
  const database = new DatabaseSync(filename, { readOnly: true, allowExtension: false });
  let baseline, target;
  try {
    database.exec('PRAGMA query_only=ON');
    baseline = await schemaDatabase('cloud', { through: sourceBoundary.cloud }); target = await schemaDatabase('cloud');
    const sourceTables = tables(database), baselineTables = tables(baseline);
    if (JSON.stringify(sourceTables) !== JSON.stringify(baselineTables)) fail('unsupported_cloud_source_tables');
    for (const table of sourceTables) if (JSON.stringify(columns(database, table)) !== JSON.stringify(columns(baseline, table))) fail('unsupported_cloud_source_columns');
    const ledger = database.prepare('SELECT version,checksum FROM cloud_schema_migrations ORDER BY version').all();
    const expected = (await migrationSources('cloud')).filter(item => item.name <= sourceBoundary.cloud).map(({ name, checksum }) => ({ version: name, checksum }));
    if (ledger.at(-1)?.version !== sourceBoundary.cloud || JSON.stringify(ledger) !== JSON.stringify(expected)) fail('unsupported_cloud_source_migration_ledger');
    const identity = database.prepare('SELECT singleton,target,dataset_id,schema_lineage FROM cloud_dataset_identity').all();
    if (identity.length !== 1 || identity[0].singleton !== 1 || identity[0].target !== 'cloud' || identity[0].dataset_id !== marker.datasetId || identity[0].schema_lineage !== 'eremite-cloud-v1') fail('cloud_dataset_identity_mismatch');
    if (database.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' || database.prepare('PRAGMA foreign_key_check').all().length) fail('cloud_source_database_integrity_failure');
    const selected = database.prepare("SELECT p.workspace_id,p.user_id FROM identity_private_spaces p JOIN workspaces w ON w.id=p.workspace_id JOIN accounts a ON a.id=p.user_id JOIN memberships m ON m.user_id=p.user_id AND m.workspace_id=p.workspace_id WHERE p.workspace_id=? AND m.role='owner'").all(sourceWorkspaceId);
    if (selected.length !== 1 || database.prepare('SELECT count(*) n FROM memberships WHERE workspace_id=?').get(sourceWorkspaceId).n !== 1) fail('cloud_source_workspace_not_private');
    const blobs = await verifyCloudBlobs(source, database);
    const blockers = [{ code: 'dry_run_only', count: 1 }, { code: 'target_binding_and_conflicts_not_checked', count: 1 }, { code: 'cloud_identity_secrets_and_operational_history_require_explicit_preservation', count: 1 }];
    const targetTables = new Set(tables(target));
    const mapping = sourceTables.map(table => {
      const sourceColumns = columns(database, table), scoped = sourceColumns.some(field => field.name === 'workspace_id');
      const rowCount = database.prepare(`SELECT count(*) n FROM ${quote(table)}`).get().n;
      const selectedWorkspaceRowCount = scoped ? database.prepare(`SELECT count(*) n FROM ${quote(table)} WHERE workspace_id=?`).get(sourceWorkspaceId).n : null;
      const operational = table.startsWith('cloud_') || table.startsWith('identity_') || ['accounts', 'memberships', 'workspaces', 'file_operations', 'file_gc_orphans', 'database_tool_runs'].includes(table);
      const destination = targetTables.has(table) ? columns(target, table) : [];
      const fields = sourceColumns.map(field => ({ source: field.name, sourceType: field.type, action: operational ? 'retain-source-inert' : destination.some(item => item.name === field.name) ? 'preserve' : 'blocked', destination: destination.some(item => item.name === field.name) ? field.name : null, reason: operational ? 'Preserve source identity/audit/history separately; never replay sessions, capabilities, jobs, leases, backup operations or credential changes.' : field.name === 'workspace_id' ? 'Preserve the selected source Workspace exactly; no implicit rebinding or cross-Workspace row selection.' : 'Preserve original value and historical identity without running business commands.' }));
      if (fields.some(field => field.action === 'blocked')) blockers.push({ code: 'cloud_lossless_mapping_required', table, count: rowCount });
      return { table, rowCount, selectedWorkspaceRowCount, targetExists: targetTables.has(table), fields, targetAdditions: destination.filter(field => !sourceColumns.some(item => item.name === field.name)).map(field => ({ field: field.name, rule: 'New target field requires a separately verified additive migration; never rename the source lineage.' })) };
    });
    const active = database.prepare("SELECT count(*) n FROM file_operations WHERE state IN ('receiving','staged','publishing')").get().n;
    if (active) blockers.push({ code: 'cloud_file_operations_not_terminal', count: active });
    if (await hashFile(filename) !== marker.databaseSha256) fail('source_changed_during_plan');
    const after = await safeSource(source);
    if (JSON.stringify(after.marker) !== JSON.stringify(marker)) fail('source_changed_during_plan');
    await verifyCloudBlobs(source, database);
    return { format: 'eremite-unified-import-plan-v1', dryRun: true, canImport: false, sourceLineage: 'cloud', sourceVerified: true, sourceDatabaseSha256: marker.databaseSha256, sourceDatasetId: marker.datasetId, sourceWorkspaceId, sourceWorkspaceVerified: true, workspaceId, targetWorkspaceVerified: false, sourceMigrations: ledger, targetMigrations: (await migrationSources('cloud')).map(({ name, checksum }) => ({ version: name, checksum })), blobs, mapping, blockers, execution: { writes: false, historicalRuns: 'never-execute', workspaceRebinding: 'rejected', identitySecrets: 'never-print-or-replay', sourceRetention: 'unchanged' } };
  } finally { database.close(); baseline?.close(); target?.close(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2), options = {};
    for (let index = 0; index < args.length; index += 2) {
      if (!['--source', '--workspace', '--source-workspace'].includes(args[index]) || !args[index + 1] || Object.hasOwn(options, args[index])) fail('usage_source_and_workspace_required');
      options[args[index]] = args[index + 1];
    }
    const plan = await planUnifiedImport({ source: options['--source'], workspaceId: options['--workspace'], sourceWorkspaceId: options['--source-workspace'] });
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    process.exitCode = 2; // A valid assessment is still NOT an import authorization/readiness claim.
  } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
