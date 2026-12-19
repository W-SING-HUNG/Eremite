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
ALTER TABLE identity_mail_outbox RENAME TO identity_mail_outbox_legacy;
CREATE TABLE identity_mail_outbox (
 id TEXT PRIMARY KEY NOT NULL,to_email TEXT NOT NULL,locale TEXT NOT NULL CHECK(locale IN('zh','en')),
 template TEXT NOT NULL CHECK(template IN('application_verify','invitation','pending_resume','password_recovery','security_notice')),
 capability_kind TEXT NOT NULL CHECK(capability_kind IN('application_email','invitation','pending_resume','password_recovery','security_notice')),
 capability_digest TEXT NOT NULL,payload_cipher TEXT,
 state TEXT NOT NULL CHECK(state IN('pending','sending','retry','sent','failed','cancelled')),
 attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),next_attempt_at INTEGER NOT NULL,lease_owner TEXT,lease_expires_at INTEGER,
 created_at INTEGER NOT NULL,sent_at INTEGER,last_code TEXT
) STRICT;
INSERT INTO identity_mail_outbox SELECT * FROM identity_mail_outbox_legacy;
DROP TABLE identity_mail_outbox_legacy;
CREATE INDEX identity_mail_due ON identity_mail_outbox(state,next_attempt_at);
