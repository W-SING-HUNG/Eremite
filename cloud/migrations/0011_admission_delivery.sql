-- Invitation admission and synthetic-only delivery. No business table ownership changes.
CREATE TABLE access_applications (
 id TEXT PRIMARY KEY NOT NULL, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
 purpose TEXT NOT NULL, locale TEXT NOT NULL CHECK(locale IN('zh','en')),
 policy_version TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN('unverified','pending','approved','rejected')),
 revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0), created_at INTEGER NOT NULL, verified_at INTEGER
) STRICT;
CREATE TABLE access_invitations (
 id TEXT PRIMARY KEY NOT NULL, application_id TEXT REFERENCES access_applications(id),
 email TEXT NOT NULL, locale TEXT NOT NULL CHECK(locale IN('zh','en')),
 status TEXT NOT NULL CHECK(status IN('issued','accepted','revoked')),
 revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0), created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE access_invitation_capabilities (
 token_digest TEXT PRIMARY KEY NOT NULL, invitation_id TEXT NOT NULL REFERENCES access_invitations(id),
 email TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, revoked_at INTEGER
) STRICT;
CREATE UNIQUE INDEX access_one_live_invitation ON access_invitation_capabilities(email) WHERE used_at IS NULL AND revoked_at IS NULL;
CREATE INDEX access_invitation_token_owner ON access_invitation_capabilities(invitation_id);
CREATE TABLE access_audit (
 id INTEGER PRIMARY KEY, actor_id TEXT REFERENCES accounts(id), event TEXT NOT NULL,
 subject_id TEXT, reason TEXT NOT NULL, occurred_at INTEGER NOT NULL
) STRICT;
CREATE TABLE identity_mail_outbox (
 id TEXT PRIMARY KEY NOT NULL, to_email TEXT NOT NULL, locale TEXT NOT NULL CHECK(locale IN('zh','en')),
 template TEXT NOT NULL CHECK(template IN('application_verify','invitation')),
 capability_kind TEXT NOT NULL CHECK(capability_kind IN('application_email','invitation')),
 capability_digest TEXT NOT NULL, payload_cipher TEXT,
 state TEXT NOT NULL CHECK(state IN('pending','sending','retry','sent','failed','cancelled')),
 attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0), next_attempt_at INTEGER NOT NULL,
 lease_owner TEXT, lease_expires_at INTEGER, created_at INTEGER NOT NULL, sent_at INTEGER, last_code TEXT
) STRICT;
CREATE INDEX identity_mail_due ON identity_mail_outbox(state,next_attempt_at);
CREATE TABLE identity_mail_sender (
 id INTEGER PRIMARY KEY CHECK(id=1), lease_owner TEXT, lease_expires_at INTEGER NOT NULL DEFAULT 0
) STRICT;
INSERT INTO identity_mail_sender(id,lease_expires_at) VALUES(1,0);
CREATE TABLE admission_mail_attempts (
 id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN('request','delivery')),
 purpose TEXT NOT NULL, email_digest TEXT NOT NULL, ip_digest TEXT NOT NULL,
 occurred_at INTEGER NOT NULL, message_id TEXT
) STRICT;
CREATE INDEX admission_mail_attempt_bucket ON admission_mail_attempts(kind,purpose,email_digest,occurred_at);
CREATE INDEX admission_mail_attempt_ip ON admission_mail_attempts(kind,ip_digest,occurred_at);
-- Presence of a quarantined restoration always denies admission/delivery. P3 owns restoration settlement.
CREATE TABLE identity_restore_quarantine (
 restore_id TEXT PRIMARY KEY NOT NULL, source_backup_id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state='quarantined'), reason TEXT NOT NULL, created_at INTEGER NOT NULL
) STRICT;
