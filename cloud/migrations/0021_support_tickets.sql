CREATE TABLE support_tickets (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  subject TEXT NOT NULL CHECK(length(subject) BETWEEN 1 AND 120),
  body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 4000),
  status TEXT NOT NULL CHECK(status IN ('open','resolved')),
  reply TEXT CHECK(reply IS NULL OR length(reply) BETWEEN 1 AND 2000),
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  FOREIGN KEY(owner_id,workspace_id) REFERENCES memberships(user_id,workspace_id),
  CHECK((status = 'open' AND reply IS NULL AND resolved_at IS NULL) OR
        (status = 'resolved' AND reply IS NOT NULL AND resolved_at IS NOT NULL))
) STRICT;
CREATE INDEX support_tickets_owner ON support_tickets(owner_id,workspace_id,created_at,id);
CREATE INDEX support_tickets_status ON support_tickets(status,created_at,id);

CREATE TABLE support_audit (
  id TEXT PRIMARY KEY NOT NULL,
  ticket_id TEXT NOT NULL REFERENCES support_tickets(id),
  actor_id TEXT NOT NULL REFERENCES accounts(id),
  action TEXT NOT NULL CHECK(action IN ('submitted','opened','resolved')),
  occurred_at INTEGER NOT NULL
) STRICT;
CREATE INDEX support_audit_ticket ON support_audit(ticket_id,occurred_at,id);
