-- Closure changes account access without deleting the private Workspace.
CREATE TABLE identity_account_closures (
 user_id TEXT PRIMARY KEY NOT NULL REFERENCES accounts(id),
 closed_at INTEGER NOT NULL,
 reopened_at INTEGER CHECK(reopened_at IS NULL OR reopened_at>=closed_at)
) STRICT;
CREATE TABLE identity_login_sources (
 user_id TEXT NOT NULL REFERENCES accounts(id),
 source_digest TEXT NOT NULL CHECK(length(source_digest)=64),
 last_seen_at INTEGER NOT NULL,
 PRIMARY KEY(user_id,source_digest)
) STRICT;
CREATE INDEX identity_login_source_expiry ON identity_login_sources(last_seen_at);
CREATE INDEX identity_security_events_account ON identity_security_events(user_id,occurred_at DESC,id DESC);
CREATE UNIQUE INDEX identity_one_live_email_change ON identity_capabilities(subject_id)
 WHERE purpose='email_change' AND used_at IS NULL AND revoked_at IS NULL;
