-- Pending registration codes are represented as revocable Identity capabilities.
CREATE UNIQUE INDEX identity_one_live_registration_code
 ON identity_capabilities(email)
 WHERE purpose='registration_email' AND used_at IS NULL AND revoked_at IS NULL;
CREATE INDEX identity_capability_subject ON identity_capabilities(subject_id,purpose) WHERE subject_id IS NOT NULL;

ALTER TABLE identity_mail_outbox RENAME TO identity_mail_outbox_legacy;
CREATE TABLE identity_mail_outbox (
 id TEXT PRIMARY KEY NOT NULL,to_email TEXT NOT NULL,locale TEXT NOT NULL CHECK(locale IN('zh','en')),
 template TEXT NOT NULL CHECK(template IN('application_verify','invitation','pending_resume','password_recovery','security_notice','registration_code','welcome')),
 capability_kind TEXT NOT NULL CHECK(capability_kind IN('application_email','invitation','pending_resume','password_recovery','security_notice','registration_email','welcome')),
 capability_digest TEXT NOT NULL,payload_cipher TEXT,
 state TEXT NOT NULL CHECK(state IN('pending','sending','retry','sent','failed','cancelled')),
 attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),next_attempt_at INTEGER NOT NULL,lease_owner TEXT,lease_expires_at INTEGER,
 created_at INTEGER NOT NULL,sent_at INTEGER,last_code TEXT
) STRICT;
INSERT INTO identity_mail_outbox SELECT * FROM identity_mail_outbox_legacy;
DROP TABLE identity_mail_outbox_legacy;
CREATE INDEX identity_mail_due ON identity_mail_outbox(state,next_attempt_at);
