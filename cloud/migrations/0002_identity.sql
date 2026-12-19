-- Cloud identity roots; deliberately independent of every released Local migration.
CREATE TABLE accounts (
 id TEXT PRIMARY KEY NOT NULL, login TEXT NOT NULL UNIQUE,
 password_record TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','active','recovery')),
 mfa_cipher TEXT NOT NULL, last_totp_step INTEGER NOT NULL DEFAULT -1,
 created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE workspaces (
 id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE memberships (
 id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL REFERENCES accounts(id),
 workspace_id TEXT NOT NULL REFERENCES workspaces(id), active INTEGER NOT NULL CHECK(active IN(0,1)),
 role TEXT NOT NULL CHECK(role='owner'), UNIQUE(user_id,workspace_id), UNIQUE(workspace_id,id), UNIQUE(id,user_id)
) STRICT;
CREATE INDEX memberships_workspace ON memberships(workspace_id,user_id);
CREATE TRIGGER membership_identity_immutable BEFORE UPDATE OF user_id,workspace_id,id ON memberships
 WHEN NEW.user_id<>OLD.user_id OR NEW.workspace_id<>OLD.workspace_id OR NEW.id<>OLD.id
 BEGIN SELECT RAISE(ABORT,'identity_immutable'); END;
CREATE TABLE identity_sessions (
 id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL REFERENCES accounts(id),
 membership_id TEXT NOT NULL REFERENCES memberships(id), token_digest TEXT NOT NULL UNIQUE,
 csrf_salt TEXT NOT NULL, key_version TEXT NOT NULL,
 created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL, absolute_expires INTEGER NOT NULL,
 verified_at INTEGER NOT NULL, revoked_at INTEGER, FOREIGN KEY(membership_id,user_id) REFERENCES memberships(id,user_id)
) STRICT;
CREATE INDEX identity_sessions_user ON identity_sessions(user_id,revoked_at);
CREATE TABLE identity_challenges (
 token_digest TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL REFERENCES accounts(id),
 ip_digest TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER
) STRICT;
CREATE INDEX identity_challenges_user ON identity_challenges(user_id,expires_at);
CREATE TABLE identity_recovery_codes (
 user_id TEXT NOT NULL REFERENCES accounts(id), code_digest TEXT NOT NULL,
 used_at INTEGER, PRIMARY KEY(user_id,code_digest)
) STRICT;
CREATE TABLE identity_enrollments (
 token_digest TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL REFERENCES accounts(id),
 kind TEXT NOT NULL CHECK(kind IN('offline','recovery')), expires_at INTEGER NOT NULL,
 mfa_cipher TEXT, recovery_digests TEXT, displayed INTEGER NOT NULL DEFAULT 0 CHECK(displayed IN(0,1)), attempts INTEGER NOT NULL DEFAULT 0, used_at INTEGER
) STRICT;
CREATE TABLE identity_failures (
 id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN('account','ip')),
 subject_digest TEXT NOT NULL, occurred_at INTEGER NOT NULL
) STRICT;
CREATE INDEX identity_failures_bucket ON identity_failures(kind,subject_digest,occurred_at);
CREATE TABLE identity_security_events (
 id INTEGER PRIMARY KEY, event TEXT NOT NULL, user_id TEXT REFERENCES accounts(id), occurred_at INTEGER NOT NULL
) STRICT;


CREATE TABLE identity_password_attempts (
 id TEXT PRIMARY KEY NOT NULL, account_digest TEXT NOT NULL, ip_digest TEXT NOT NULL, expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX identity_password_attempt_account ON identity_password_attempts(account_digest,expires_at);
CREATE INDEX identity_password_attempt_ip ON identity_password_attempts(ip_digest,expires_at);
