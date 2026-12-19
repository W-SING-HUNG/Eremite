import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const PAGE_ROWS = 128;
const PAGE_BYTES = 8 * 1024 * 1024;
// The rest of the response is just sequence numbers and one bounded cursor.
const PAYLOAD_BYTES = PAGE_BYTES - 8192;
const CURSOR_BYTES = 4096;
const secret = randomBytes(32);

export const failSync = (code, status = 400) => { throw Object.assign(new Error(code), { code, status }); };
const signature = value => createHmac('sha256', secret).update(value).digest();

function token(binding, position) {
  const payload = Buffer.from(JSON.stringify([binding, position])).toString('base64url');
  const encoded = payload + '.' + signature(payload).toString('base64url');
  if (encoded.length > CURSOR_BYTES) failSync('sync_cursor_key_too_large', 413);
  return encoded;
}

function positionOf(binding, continuation) {
  if (typeof continuation !== 'string' || continuation.length > CURSOR_BYTES ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/u.test(continuation)) failSync('invalid_sync_continuation');
  const [payload, mac] = continuation.split('.');
  const bytes = Buffer.from(mac, 'base64url');
  if (bytes.length !== 32 || !timingSafeEqual(bytes, signature(payload))) failSync('sync_continuation_expired', 409);
  let decoded;
  try { decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); }
  catch { failSync('invalid_sync_continuation'); }
  if (!Array.isArray(decoded) || JSON.stringify(decoded[0]) !== JSON.stringify(binding)) failSync('sync_continuation_expired', 409);
  return decoded[1];
}

function boundedPage(changes, change, bytes) {
  const size = Buffer.byteLength(JSON.stringify(change)) + 1;
  if (size > PAYLOAD_BYTES) failSync('sync_record_too_large', 413);
  return changes.length >= PAGE_ROWS || bytes + size > PAYLOAD_BYTES ? null : bytes + size;
}

export function cursorFor(db, workspaceId) {
  return db.prepare('SELECT seq FROM workspace_sync_cursor WHERE workspace_id=?').get(workspaceId)?.seq ?? 0;
}

/** Keyset pages observe live rows. The client replays all commits after the
 * original fence into private staging before publishing the complete baseline. */
export function snapshotPage(db, { workspaceId, userId, deviceId, epoch, projections, continuation }) {
  const head = cursorFor(db, workspaceId);
  const binding = ['snapshot', workspaceId, userId, deviceId, epoch];
  const resumed = continuation === undefined ? null : positionOf(binding, continuation);
  const start = resumed?.table ?? 0;
  const fence = resumed?.fence ?? head;
  const tables = Object.entries(projections);
  if (!Number.isSafeInteger(start) || start < 0 || start >= tables.length ||
      !Number.isSafeInteger(fence) || fence < 0 || fence > head) failSync('invalid_sync_cursor', 409);
  const changes = [];
  let bytes = 0;
  let last = resumed;
  for (let index = start; index < tables.length; index++) {
    const [table, [keys, columns]] = tables[index];
    const fields = keys.split(' ');
    const order = fields.join(',');
    const after = index === start ? resumed?.key ?? null : null;
    const comparison = after ? (fields.length === 1 ? fields[0] + '>?' : '(' + order + ')>(' + fields.map(() => '?').join(',') + ')') : null;
    const rows = db.prepare(`SELECT ${columns.split(' ').join(',')} FROM ${table} WHERE workspace_id=?${comparison ? ' AND ' + comparison : ''} ORDER BY ${order} LIMIT ?`)
      .iterate(workspaceId, ...(after ?? []), PAGE_ROWS - changes.length + 1);
    for (const row of rows) {
      const key = fields.map(field => row[field]);
      const change = { seq: 0, table, key: key.length === 1 ? key[0] : JSON.stringify(key), row };
      const next = boundedPage(changes, change, bytes);
      if (next === null) return { epoch, cursor: fence, hasMore: true, continuation: token(binding, last), changes };
      bytes = next;
      changes.push(change);
      last = { table: index, key, fence };
    }
  }
  // A one-page snapshot is already consistent with its own read transaction.
  return resumed ? { epoch, cursor: fence, through: head, hasMore: false, changes } : { epoch, cursor: head, hasMore: false, changes };
}

const findNext = (db, workspaceId, after) =>
  db.prepare('SELECT first_seq FROM workspace_sync_changes WHERE workspace_id=? AND seq>? ORDER BY seq LIMIT 1').get(workspaceId, after);

export function changesPage(db, { workspaceId, userId, deviceId, epoch, after, through, continuation }) {
  const head = cursorFor(db, workspaceId);
  const binding = ['changes', workspaceId, userId, deviceId, epoch, after];
  const resumed = continuation === undefined ? null : positionOf(binding, continuation);
  const target = resumed?.through ?? through ?? head;
  if (after > target || target > head || (resumed && through !== undefined && through !== target)) failSync('invalid_sync_cursor', 409);
  if (findNext(db, workspaceId, after)?.first_seq <= after || findNext(db, workspaceId, target)?.first_seq <= target) failSync('invalid_sync_cursor', 409);

  const changes = [];
  let bytes = 0;
  let first = resumed?.first ?? null;
  let completeRows = 0;
  let completeCursor = after;
  const rows = db.prepare('SELECT seq,first_seq,table_name,row_key,row_json FROM workspace_sync_changes WHERE workspace_id=? AND seq>? AND seq<=? ORDER BY seq LIMIT ?')
    .iterate(workspaceId, resumed?.last ?? after, target, PAGE_ROWS + 1);
  for (const row of rows) {
    if (first !== row.first_seq) {
      completeRows = changes.length;
      completeCursor = row.seq - 1;
      if (resumed) return { epoch, cursor: completeCursor, through: target, hasMore: completeCursor < target, changes };
      first = row.first_seq;
    }
    const change = {
      seq: row.seq, table: row.table_name, key: row.row_key, row: row.row_json === null ? null : JSON.parse(row.row_json),
    };
    const next = boundedPage(changes, change, bytes);
    if (next === null) {
      if (completeRows) return { epoch, cursor: completeCursor, through: target, hasMore: true, changes: changes.slice(0, completeRows) };
      return {
        epoch, cursor: after, through: target, hasMore: true, changes,
        continuation: token(binding, { first, through: target, last: changes.at(-1).seq }),
      };
    }
    bytes = next;
    changes.push(change);
  }
  const cursor = changes.at(-1)?.seq ?? after;
  return { epoch, cursor, through: target, hasMore: cursor < target, changes };
}
