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
