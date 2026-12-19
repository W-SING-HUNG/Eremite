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

-- Private identity cardinality. Explicit offline migration transaction required.
CREATE TABLE identity_pairing_preflight (violations INTEGER NOT NULL CHECK(violations=0)) STRICT;
INSERT INTO identity_pairing_preflight SELECT COUNT(*) FROM accounts a WHERE (SELECT COUNT(*) FROM memberships m WHERE m.user_id=a.id)<>1;
INSERT INTO identity_pairing_preflight SELECT COUNT(*) FROM workspaces w WHERE (SELECT COUNT(*) FROM memberships m WHERE m.workspace_id=w.id)<>1;
INSERT INTO identity_pairing_preflight SELECT COUNT(*) FROM memberships m LEFT JOIN accounts a ON a.id=m.user_id LEFT JOIN workspaces w ON w.id=m.workspace_id WHERE a.id IS NULL OR w.id IS NULL;
DROP TABLE identity_pairing_preflight;
CREATE UNIQUE INDEX memberships_one_account ON memberships(user_id);
CREATE UNIQUE INDEX memberships_one_private_workspace ON memberships(workspace_id);
CREATE TABLE identity_private_spaces (
 user_id TEXT PRIMARY KEY NOT NULL, workspace_id TEXT NOT NULL UNIQUE,
 FOREIGN KEY(user_id) REFERENCES accounts(id) DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(workspace_id) REFERENCES workspaces(id) DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(user_id,workspace_id) REFERENCES memberships(user_id,workspace_id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
INSERT INTO identity_private_spaces SELECT user_id,workspace_id FROM memberships;
CREATE TRIGGER private_pair_insert BEFORE INSERT ON identity_private_spaces WHEN EXISTS(SELECT 1 FROM identity_private_spaces WHERE user_id=NEW.user_id OR workspace_id=NEW.workspace_id) BEGIN SELECT RAISE(ABORT,'identity_pair_immutable'); END;
CREATE TRIGGER private_pair_update BEFORE UPDATE ON identity_private_spaces BEGIN SELECT RAISE(ABORT,'identity_pair_immutable'); END;
CREATE TRIGGER private_pair_delete BEFORE DELETE ON identity_private_spaces BEGIN SELECT RAISE(ABORT,'identity_pair_immutable'); END;
CREATE TRIGGER account_pair_required BEFORE INSERT ON accounts WHEN NOT EXISTS(SELECT 1 FROM identity_private_spaces WHERE user_id=NEW.id) OR EXISTS(SELECT 1 FROM accounts WHERE id=NEW.id OR login=NEW.login) BEGIN SELECT RAISE(ABORT,'identity_pair_required'); END;
CREATE TRIGGER workspace_pair_required BEFORE INSERT ON workspaces WHEN NOT EXISTS(SELECT 1 FROM identity_private_spaces WHERE workspace_id=NEW.id) OR EXISTS(SELECT 1 FROM workspaces WHERE id=NEW.id) BEGIN SELECT RAISE(ABORT,'identity_pair_required'); END;
CREATE TRIGGER membership_pair_unique BEFORE INSERT ON memberships WHEN EXISTS(SELECT 1 FROM memberships WHERE id=NEW.id OR user_id=NEW.user_id OR workspace_id=NEW.workspace_id) BEGIN SELECT RAISE(ABORT,'identity_pair_immutable'); END;
CREATE TRIGGER account_id_immutable BEFORE UPDATE OF id ON accounts WHEN NEW.id<>OLD.id BEGIN SELECT RAISE(ABORT,'identity_immutable'); END;
CREATE TRIGGER workspace_id_immutable BEFORE UPDATE OF id ON workspaces WHEN NEW.id<>OLD.id BEGIN SELECT RAISE(ABORT,'identity_immutable'); END;
CREATE TABLE identity_account_contacts (user_id TEXT PRIMARY KEY NOT NULL REFERENCES accounts(id),email TEXT NOT NULL UNIQUE,verified_at INTEGER NOT NULL) STRICT;
CREATE TABLE identity_account_access (user_id TEXT PRIMARY KEY NOT NULL REFERENCES accounts(id),suspended_at INTEGER,revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0)) STRICT;
INSERT INTO identity_account_access(user_id) SELECT id FROM accounts;
CREATE TABLE identity_platform_roles (user_id TEXT PRIMARY KEY NOT NULL REFERENCES accounts(id),role TEXT NOT NULL CHECK(role='admin'),revision INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE TABLE identity_platform_audit (id INTEGER PRIMARY KEY,event TEXT NOT NULL,user_id TEXT REFERENCES accounts(id),actor_id TEXT REFERENCES accounts(id),reason TEXT NOT NULL,occurred_at INTEGER NOT NULL) STRICT;
CREATE TABLE identity_capabilities (token_digest TEXT PRIMARY KEY NOT NULL,purpose TEXT NOT NULL,subject_id TEXT REFERENCES accounts(id),email TEXT,expires_at INTEGER NOT NULL,used_at INTEGER,revoked_at INTEGER,attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0 AND attempts<=5)) STRICT;
ALTER TABLE identity_enrollments RENAME TO identity_enrollments_legacy;
CREATE TABLE identity_enrollments (
 token_digest TEXT PRIMARY KEY NOT NULL,user_id TEXT NOT NULL REFERENCES accounts(id),kind TEXT NOT NULL CHECK(kind IN('offline','recovery','invited')),expires_at INTEGER NOT NULL,
 mfa_cipher TEXT,recovery_digests TEXT,displayed INTEGER NOT NULL DEFAULT 0 CHECK(displayed IN(0,1)),attempts INTEGER NOT NULL DEFAULT 0,used_at INTEGER
) STRICT;
INSERT INTO identity_enrollments SELECT * FROM identity_enrollments_legacy;
DROP TABLE identity_enrollments_legacy;

-- Account lifecycle; no business ownership or released migration changes.
ALTER TABLE identity_capabilities ADD COLUMN binding_digest TEXT;
ALTER TABLE identity_capabilities ADD COLUMN proof_kind TEXT CHECK(proof_kind IN('totp','recovery'));
CREATE TABLE identity_account_preferences (
 user_id TEXT PRIMARY KEY NOT NULL REFERENCES accounts(id),locale TEXT NOT NULL DEFAULT 'zh' CHECK(locale IN('zh','en')),
 display_name TEXT NOT NULL DEFAULT '',organizing_preference TEXT NOT NULL DEFAULT 'projects',revision INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE identity_onboarding (
 user_id TEXT PRIMARY KEY NOT NULL REFERENCES accounts(id),version INTEGER NOT NULL DEFAULT 1,
 step INTEGER NOT NULL DEFAULT 0 CHECK(step BETWEEN 0 AND 2),completed INTEGER NOT NULL DEFAULT 0 CHECK(completed IN(0,1)),
 skipped INTEGER NOT NULL DEFAULT 0 CHECK(skipped IN(0,1)),revision INTEGER NOT NULL DEFAULT 0
) STRICT;
