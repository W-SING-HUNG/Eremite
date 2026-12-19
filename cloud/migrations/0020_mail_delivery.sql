-- Preserve all previous outbox rows as synthetic. A provider can select only
-- messages deliberately enqueued for external delivery after this migration.
ALTER TABLE identity_mail_outbox RENAME TO identity_mail_outbox_legacy;
CREATE TABLE identity_mail_outbox (
 id TEXT PRIMARY KEY NOT NULL,to_email TEXT NOT NULL,locale TEXT NOT NULL CHECK(locale IN('zh','en')),
 template TEXT NOT NULL CHECK(template IN('application_verify','invitation','pending_resume','password_recovery','security_notice','registration_code','welcome','login_security','email_change','email_change_notice','data_export','account_closure')),
 capability_kind TEXT NOT NULL CHECK(capability_kind IN('application_email','invitation','pending_resume','password_recovery','security_notice','registration_email','welcome','login_security','email_change','email_change_notice','data_export','account_closure')),
 capability_digest TEXT NOT NULL,payload_cipher TEXT,
 state TEXT NOT NULL CHECK(state IN('pending','retry','sending','sent','failed','cancelled')),
 attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),next_attempt_at INTEGER NOT NULL,lease_owner TEXT,lease_expires_at INTEGER,
 created_at INTEGER NOT NULL,sent_at INTEGER,last_code TEXT,
 delivery_target TEXT NOT NULL DEFAULT 'synthetic' CHECK(delivery_target IN('synthetic','provider')),
 first_attempt_at INTEGER,provider_message_id TEXT UNIQUE,
 CHECK(provider_message_id IS NULL OR delivery_target='provider')
) STRICT;
INSERT INTO identity_mail_outbox(id,to_email,locale,template,capability_kind,capability_digest,payload_cipher,state,attempts,next_attempt_at,lease_owner,lease_expires_at,created_at,sent_at,last_code)
 SELECT id,to_email,locale,template,capability_kind,capability_digest,payload_cipher,state,attempts,next_attempt_at,lease_owner,lease_expires_at,created_at,sent_at,last_code FROM identity_mail_outbox_legacy;
DROP TABLE identity_mail_outbox_legacy;
CREATE INDEX identity_mail_due ON identity_mail_outbox(delivery_target,state,next_attempt_at);
CREATE INDEX identity_mail_due_recipient ON identity_mail_outbox(delivery_target,to_email,state);

CREATE TABLE identity_mail_provider_feedback (
 event_id TEXT PRIMARY KEY NOT NULL,
 message_id TEXT NOT NULL REFERENCES identity_mail_outbox(id) ON DELETE CASCADE,
 event_kind TEXT NOT NULL CHECK(event_kind IN('delivered','delayed','hard_bounce','soft_bounce','complaint','provider_suppressed')),
 received_at INTEGER NOT NULL
) STRICT;
CREATE INDEX identity_mail_feedback_message ON identity_mail_provider_feedback(message_id);

CREATE TABLE identity_mail_suppressions (
 recipient_digest TEXT PRIMARY KEY NOT NULL CHECK(length(recipient_digest)=64),
 reason TEXT NOT NULL CHECK(reason IN('hard_bounce','complaint','provider_suppressed')),
 updated_at INTEGER NOT NULL
) STRICT;
