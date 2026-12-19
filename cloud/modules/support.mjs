import { randomUUID } from 'node:crypto';
import { assertCloudContext } from '../identity/identity.mjs';
import { assertPlatformAdmin } from '../identity/access.mjs';

const fail = (code, status = 400) => { throw Object.assign(new Error(code), { code, status }); };
const identifier = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const audit = (db, ticket, actor, action, time) => db.prepare('INSERT INTO support_audit VALUES(?,?,?,?,?)').run(randomUUID(), ticket, actor, action, time);

function text(value, limit, multiline = false) {
  if (typeof value !== 'string') fail('invalid_request');
  const result = value.trim();
  const prohibited = multiline ? /[\u0000-\u0008\u000b-\u000c\u000e-\u001f\u007f]/u : /[\u0000-\u001f\u007f]/u;
  if (!result || result.length > limit || prohibited.test(result)) fail('invalid_request');
  return result;
}

function transact(db, action) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function listOwnTickets(db, context, after) {
  assertCloudContext(context, db);
  if (after !== undefined && !identifier.test(after)) fail('invalid_request');
  const rows = db.prepare(`SELECT id,subject,body,status,reply,created_at AS createdAt,resolved_at AS resolvedAt
    FROM support_tickets WHERE owner_id=? AND workspace_id=? AND id>? ORDER BY id LIMIT 21`).all(context.userId, context.workspaceId, after ?? '');
  return { tickets: rows.slice(0, 20), next: rows.length > 20 ? rows[19].id : null };
}

export function ownTicketExportFence(db, context) {
  assertCloudContext(context, db);
  // Tickets are only submitted and resolved once. Either change advances this fence.
  const row = db.prepare('SELECT COUNT(*) AS total,COUNT(resolved_at) AS resolved FROM support_tickets WHERE owner_id=? AND workspace_id=?')
    .get(context.userId, context.workspaceId);
  return row.total + ':' + row.resolved;
}

export function submitTicket(db, context, { subject, body }, now = Date.now()) {
  subject = text(subject, 120);
  body = text(body, 4000, true);
  return transact(db, () => {
    assertCloudContext(context, db);
    const recent = db.prepare('SELECT COUNT(*) AS count FROM support_tickets WHERE owner_id=? AND workspace_id=? AND created_at>?')
      .get(context.userId, context.workspaceId, now - 86_400_000).count;
    if (recent >= 8) fail('support_rate_limited', 429);
    const id = randomUUID();
    db.prepare(`INSERT INTO support_tickets(id,workspace_id,owner_id,subject,body,status,created_at) VALUES(?,?,?,?,?,'open',?)`)
      .run(id, context.workspaceId, context.userId, subject, body, now);
    audit(db, id, context.userId, 'submitted', now);
    return { id, status: 'open', createdAt: now };
  });
}

export function supportOverview(db, context, after) {
  assertPlatformAdmin(db, context);
  if (after !== undefined && !identifier.test(after)) fail('invalid_request');
  const rows = db.prepare(`SELECT id,status,created_at AS createdAt,resolved_at AS resolvedAt
    FROM support_tickets WHERE id>? ORDER BY id LIMIT 51`).all(after ?? '');
  const counts = query => Object.fromEntries(db.prepare(query).all().map(row => [row.status, row.count]));
  return {
    tickets: rows.slice(0, 50), next: rows.length > 50 ? rows[49].id : null,
    counts: counts('SELECT status,COUNT(*) AS count FROM support_tickets GROUP BY status'),
    mail: counts('SELECT state AS status,COUNT(*) AS count FROM identity_mail_outbox GROUP BY state'),
    latestBackupMs: db.prepare("SELECT MAX(snapshot_completed_ms) AS latest FROM cloud_backup_catalog WHERE state='complete'").get().latest,
  };
}

export function handleOperatorTicket(db, context, action, { id, reply }, now = Date.now()) {
  if (!identifier.test(id ?? '') || !['opened', 'resolved'].includes(action)) fail('invalid_request');
  const note = action === 'resolved' ? text(reply, 2000, true) : null;
  return transact(db, () => {
    assertPlatformAdmin(db, context, { recent: true });
    const ticket = db.prepare('SELECT id,subject,body,status,reply FROM support_tickets WHERE id=?').get(id);
    if (!ticket) fail('support_not_found', 404);
    if (action === 'resolved') {
      const changes = db.prepare("UPDATE support_tickets SET status='resolved',reply=?,resolved_at=? WHERE id=? AND status='open'")
        .run(note, now, id).changes;
      if (!changes) fail('support_already_resolved', 409);
      ticket.status = 'resolved';
      ticket.reply = note;
    }
    audit(db, id, context.userId, action, now);
    ticket.events = db.prepare('SELECT action,occurred_at AS occurredAt FROM support_audit WHERE ticket_id=? ORDER BY occurred_at DESC,id DESC LIMIT 20').all(id);
    return ticket;
  });
}
