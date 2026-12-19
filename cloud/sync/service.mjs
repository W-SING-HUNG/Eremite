import { createHash } from 'node:crypto';
import { assertCloudContext } from '../identity/identity.mjs';
import { createCoreServices } from '../modules/core.mjs';
import { withWorkspaceTransaction } from '../runtime/workspace.mjs';
import { coreEntries, parseCoreInput } from '../http/core-entries.mjs';
import { changesPage, cursorFor, snapshotPage } from './pages.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const EPOCH = /^[a-f0-9]{64}$/u;
const devicePageSize = 50;
const writes = new Map(coreEntries.filter(entry => entry.method === 'POST').map(entry => [entry.path, entry]));

// Deliberately explicit device projection. Keep in lockstep with migration 0014.
// The replica has no Identity rows, credential fields, filesystem paths or raw bytes.
const projections = Object.freeze({
  projects: ['id', 'id name description color pinned_at archived_at trashed_at revision created_at updated_at'],
  folders: ['id', 'id project_id parent_id restore_parent_id name trashed_at revision created_at updated_at'],
  content_items: ['id', 'id kind title source_url file_asset_id status project_id folder_id restore_folder_id trashed_at revision created_at updated_at legacy_tags_text'],
  actions: ['id', 'id title status priority due_date project_id sort_order completed_at trashed_at revision created_at updated_at'],
  tags: ['id', 'id name color revision created_at updated_at'],
  action_content_items: ['action_id content_item_id', 'action_id content_item_id created_at'],
  content_item_tags: ['content_item_id tag_id', 'content_item_id tag_id created_at'],
  action_tags: ['action_id tag_id', 'action_id tag_id created_at'],
  file_assets: ['id', 'id content_item_id current_version_id revision created_at updated_at'],
  file_versions: ['id', 'id asset_id blob_id version_number source_version_id file_name mime_type created_at detected_mime_type viewer_kind change_source text_encoding text_bom text_newline text_trailing_newline'],
  file_blobs: ['id', 'id sha256 byte_size'],
  database_tool_runs: ['id', 'id tool_id tool_version status input_snapshot_json output_snapshot_json created_at completed_at'],
  automation_runs: ['id', 'id automation_key status input_summary output_summary error_message created_at completed_at project_id project_name_snapshot output_action_id trashed_at revision target_id target_version target_name_snapshot operation_id input_payload_json output_payload_json error_code retry_of_run_id'],
  automation_run_inputs: ['run_id ordinal', 'run_id ordinal content_id content_title_snapshot file_version_id file_name_snapshot file_sha256_snapshot file_byte_size_snapshot'],
  automation_run_outputs: ['run_id ordinal', 'run_id ordinal action_id action_title_snapshot'],
  automation_run_tags: ['automation_run_id tag_id', 'automation_run_id tag_id created_at'],
  ai_threads: ['id', 'id title revision created_at updated_at'],
  ai_messages: ['id', 'id thread_id ordinal role content created_at provider_replay_policy'],
  ai_runs: ['id', 'id thread_id message_id request_id task_id provider model status error_code input_tokens output_tokens created_at completed_at deadline_at'],
  ai_document_reads: ['id', 'id thread_id message_id run_id content_id file_version_id sha256 byte_size evidence_json created_at'],
  ai_message_sources: ['message_id source_key', 'message_id source_key module entity entity_id revision label href file_version_id document_read_id'],
  ai_message_action_drafts: ['message_id action_id', 'message_id run_id action_id action_revision_at_creation created_at'],
  ai_action_update_proposals: ['id', 'id thread_id message_id run_id action_id action_revision before_title before_priority before_due_date before_status patch_title patch_priority patch_due_date_set patch_due_date transition lifecycle created_at resolved_at applied_revision'],
  ai_action_disambiguations: ['id', 'id thread_id message_id run_id reference_key patch_title patch_priority patch_due_date_set patch_due_date transition lifecycle selected_action_id created_at resolved_at'],
  ai_action_disambiguation_candidates: ['disambiguation_id action_id', 'disambiguation_id action_id action_revision title_snapshot project_id project_name_snapshot due_date_snapshot priority_snapshot created_at_snapshot'],
  ai_tool_run_proposals: ['id', 'id thread_id message_id ai_run_id operation_id tool_id tool_version input_json lifecycle automation_run_id created_at resolved_at'],
  ai_message_activities: ['id', 'id message_id run_id ordinal kind state code created_at'],
});

const fail = (code, status = 400) => { throw Object.assign(new Error(code), { code, status }); };
const digest = value => createHash('sha256').update(value).digest('hex');

function id(value) {
  if (typeof value !== 'string' || !UUID.test(value)) fail('invalid_sync_id');
  return value;
}

export function currentEpoch(db) {
  const dataset = db.prepare('SELECT dataset_id FROM cloud_dataset_identity WHERE singleton=1').get()?.dataset_id;
  if (!dataset || !UUID.test(dataset)) fail('sync_dataset_unavailable', 503);
  const restore = db.prepare('SELECT instance_id FROM cloud_restoration_identity WHERE singleton=1').get()?.instance_id;
  return digest(JSON.stringify([dataset, restore ?? null]));
}

export function checkEpoch(db, supplied) {
  if (typeof supplied !== 'string' || !EPOCH.test(supplied)) fail('invalid_sync_epoch');
  const epoch = currentEpoch(db);
  if (supplied !== epoch) fail('sync_epoch_changed', 409);
  return epoch;
}

// The archive uses the same private data projection as the device replica, but
// has its own continuation binding and rejects a changed fence instead of
// replaying edits into a download that may already have emitted earlier bytes.
export function readWorkspaceExportPage(db, context, fence, continuation) {
  return readTransaction(db, context, () => {
    const current = assertWorkspaceExportFence(db, context, fence);
    const page = snapshotPage(db, { ...context, deviceId: 'export:' + context.sessionId, epoch: current.epoch, projections, continuation });
    return { ...page, fence: current };
  });
}

export function assertWorkspaceExportFence(db, context, fence) {
  assertCloudContext(context, db);
  const current = { epoch: currentEpoch(db), cursor: cursorFor(db, context.workspaceId) };
  if (fence && (fence.epoch !== current.epoch || fence.cursor !== current.cursor)) fail('workspace_export_changed', 409);
  return current;
}

export function assertSyncDevice(db, context, deviceId) {
  const row = db.prepare('SELECT revoked_at FROM workspace_sync_devices WHERE device_id=? AND workspace_id=? AND user_id=?')
    .get(id(deviceId), context.workspaceId, context.userId);
  if (!row || row.revoked_at !== null) fail('not_found', 404);
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

function query(request, required, optional = []) {
  const params = new URL(request.url).searchParams;
  const fields = new Set([...required, ...optional]);
  if (required.some(field => !params.has(field))) fail('invalid_request');
  for (const field of params.keys()) {
    if (!fields.has(field) || params.getAll(field).length !== 1) fail('invalid_request');
  }
  return Object.fromEntries(params);
}

function checkedAfter(value) {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,15})$/u.test(value)) fail('invalid_sync_cursor');
  const after = Number(value);
  if (!Number.isSafeInteger(after)) fail('invalid_sync_cursor');
  return after;
}

function readTransaction(db, context, callback) {
  db.exec('BEGIN');
  try {
    assertCloudContext(context, db);
    const result = callback();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function command(host, context, body) {
  const { database: db, identity } = host;
  const { deviceId, operationId, path, input } = body;
  id(operationId);
  id(deviceId);
  const entry = writes.get(path);
  if (!entry || !input || typeof input !== 'object' || Array.isArray(input)) fail('invalid_sync_command');
  const parsed = parseCoreInput(entry, input);
  const requestDigest = digest(JSON.stringify(canonical([deviceId, path, parsed])));
  const services = createCoreServices(db, context);
  return services.transaction(unit => {
    host.state.runtime.assertWritesAllowed();
    assertSyncDevice(db, context, deviceId);
    const epoch = checkEpoch(db, body.epoch);
    if (entry.recent) identity.requireRecent(context);
    const prior = db.prepare('SELECT request_digest,cursor,result_json FROM workspace_sync_receipts WHERE workspace_id=? AND operation_id=?')
      .get(context.workspaceId, operationId);
    if (prior) {
      if (prior.request_digest !== requestDigest) fail('sync_operation_conflict', 409);
      return { result: JSON.parse(prior.result_json), cursor: prior.cursor, epoch };
    }
    const result = entry.run(services, unit, parsed);
    if (result === null || result === undefined) fail('not_found', 404);
    const seq = cursorFor(db, context.workspaceId);
    db.prepare('INSERT INTO workspace_sync_receipts VALUES(?,?,?,?,?)')
      .run(context.workspaceId, operationId, requestDigest, seq, JSON.stringify(result));
    return { result, cursor: seq, epoch };
  });
}

export function runSyncRequest(host, context, request, entry, body) {
  const { database: db } = host;
  const { workspaceId, userId } = context;
  if (entry.operation === 'command') return command(host, context, body);

  if (request.method === 'POST') {
    const deviceId = id(body.deviceId);
    return withWorkspaceTransaction(db, context, () => {
      host.state.runtime.assertWritesAllowed();
      host.identity.requireRecent(context);
      if (entry.operation === 'revoke') {
        assertSyncDevice(db, context, deviceId);
        db.prepare('UPDATE workspace_sync_devices SET revoked_at=? WHERE device_id=? AND workspace_id=? AND user_id=?')
          .run(new Date().toISOString(), deviceId, workspaceId, userId);
        return { deviceId, revoked: true };
      }
      const label = body.label ?? null;
      if (label !== null && (typeof label !== 'string' || label.length > 120 || /[\u0000-\u001f\u007f]/u.test(label))) fail('invalid_device_label');
      db.prepare('INSERT INTO workspace_sync_devices(device_id,user_id,workspace_id,label,created_at) VALUES(?,?,?,?,?) ON CONFLICT(device_id) DO NOTHING')
        .run(deviceId, userId, workspaceId, label, new Date().toISOString());
      assertSyncDevice(db, context, deviceId);
      return { deviceId };
    });
  }

  if (entry.operation === 'devices') {
    const { after } = query(request, [], ['after']);
    const cursor = after === undefined ? '' : id(after);
    return readTransaction(db, context, () => {
      const devices = db.prepare(`
        SELECT device_id AS deviceId, label, created_at AS createdAt, revoked_at AS revokedAt
        FROM workspace_sync_devices
        WHERE workspace_id=? AND user_id=? AND device_id>?
        ORDER BY device_id LIMIT ?
      `).all(workspaceId, userId, cursor, devicePageSize + 1);
      const page = devices.slice(0, devicePageSize);
      return { devices: page, nextCursor: devices.length > devicePageSize ? page.at(-1).deviceId : null };
    });
  }

  const fields = entry.operation === 'snapshot' ? ['deviceId'] :
    entry.operation === 'receipt' ? ['deviceId', 'epoch', 'operationId'] : ['deviceId', 'epoch', 'after'];
  const optional = entry.operation === 'snapshot' ? ['continuation'] :
    entry.operation === 'changes' ? ['continuation', 'through'] : [];
  const params = query(request, fields, optional);
  return readTransaction(db, context, () => {
    assertSyncDevice(db, context, params.deviceId);
    const scope = { workspaceId, userId, deviceId: params.deviceId, continuation: params.continuation };
    if (entry.operation === 'snapshot') return snapshotPage(db, { ...scope, epoch: currentEpoch(db), projections });
    const epoch = checkEpoch(db, params.epoch);
    if (entry.operation === 'receipt') {
      const receipt = db.prepare('SELECT cursor,result_json FROM workspace_sync_receipts WHERE workspace_id=? AND operation_id=?')
        .get(workspaceId, id(params.operationId));
      if (!receipt) fail('not_found', 404);
      return { result: JSON.parse(receipt.result_json), cursor: receipt.cursor, epoch };
    }
    return changesPage(db, { ...scope, epoch, after: checkedAfter(params.after),
      through: params.through === undefined ? undefined : checkedAfter(params.through) });
  });
}
