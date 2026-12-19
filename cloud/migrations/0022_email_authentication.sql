-- Only explicitly enrolled accounts use email sign-in. Existing accounts keep
-- their authenticator requirement. Neither role changes nor account changes
-- may leave an administrator on the email-only path.
CREATE TABLE identity_email_signin (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES accounts(id)
) STRICT;
CREATE TRIGGER email_signin_reject_admin_insert BEFORE INSERT ON identity_email_signin
  WHEN EXISTS (SELECT 1 FROM identity_platform_roles WHERE user_id = NEW.user_id)
  BEGIN SELECT RAISE(ABORT,'identity_admin_mfa_required'); END;
CREATE TRIGGER email_signin_reject_admin_update BEFORE UPDATE OF user_id ON identity_email_signin
  WHEN EXISTS (SELECT 1 FROM identity_platform_roles WHERE user_id = NEW.user_id)
  BEGIN SELECT RAISE(ABORT,'identity_admin_mfa_required'); END;
CREATE TRIGGER admin_require_mfa_insert BEFORE INSERT ON identity_platform_roles
  WHEN EXISTS (SELECT 1 FROM identity_email_signin WHERE user_id = NEW.user_id)
  BEGIN SELECT RAISE(ABORT,'identity_admin_mfa_required'); END;
CREATE TRIGGER admin_require_mfa_update BEFORE UPDATE OF user_id ON identity_platform_roles
  WHEN EXISTS (SELECT 1 FROM identity_email_signin WHERE user_id = NEW.user_id)
  BEGIN SELECT RAISE(ABORT,'identity_admin_mfa_required'); END;

-- Rebuild parent and child in the caller's migration transaction. Preserve
-- the encrypted payload, dispatch target, lease and provider receipt verbatim.
-- The old feedback table must be copied before dropping its cascading parent.
ALTER TABLE identity_mail_provider_feedback RENAME TO identity_mail_feedback_previous;
ALTER TABLE identity_mail_outbox RENAME TO identity_mail_outbox_previous;
CREATE TABLE identity_mail_outbox (
  id TEXT PRIMARY KEY NOT NULL,
  to_email TEXT NOT NULL,
  locale TEXT NOT NULL CHECK(locale IN('zh','en')),
  template TEXT NOT NULL CHECK(template IN(
    'application_verify','invitation','pending_resume','password_recovery','security_notice',
    'registration_code','welcome','login_security','email_change','email_change_notice',
    'data_export','account_closure','login_code','security_code')),
  capability_kind TEXT NOT NULL CHECK(capability_kind IN(
    'application_email','invitation','pending_resume','password_recovery','security_notice',
    'registration_email','welcome','login_security','email_change','email_change_notice',
    'data_export','account_closure','login_code','security_code')),
  capability_digest TEXT NOT NULL,
  payload_cipher TEXT,
  state TEXT NOT NULL CHECK(state IN('pending','retry','sending','sent','failed','cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),
  next_attempt_at INTEGER NOT NULL,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  last_code TEXT,
  delivery_target TEXT NOT NULL DEFAULT 'synthetic' CHECK(delivery_target IN('synthetic','provider')),
  first_attempt_at INTEGER,
  provider_message_id TEXT UNIQUE,
  CHECK(provider_message_id IS NULL OR delivery_target='provider'),
  CHECK(template = capability_kind OR
    (template NOT IN('login_code','security_code') AND capability_kind NOT IN('login_code','security_code')))
) STRICT;
CREATE TABLE identity_mail_provider_feedback (
  event_id TEXT PRIMARY KEY NOT NULL,
  message_id TEXT NOT NULL REFERENCES identity_mail_outbox(id) ON DELETE CASCADE,
  event_kind TEXT NOT NULL CHECK(event_kind IN('delivered','delayed','hard_bounce','soft_bounce','complaint','provider_suppressed')),
  received_at INTEGER NOT NULL
) STRICT;

INSERT INTO identity_mail_outbox (
  id,to_email,locale,template,capability_kind,capability_digest,payload_cipher,state,attempts,
  next_attempt_at,lease_owner,lease_expires_at,created_at,sent_at,last_code,
  delivery_target,first_attempt_at,provider_message_id)
SELECT id,to_email,locale,template,capability_kind,capability_digest,payload_cipher,state,attempts,
       next_attempt_at,lease_owner,lease_expires_at,created_at,sent_at,last_code,
       delivery_target,first_attempt_at,provider_message_id
  FROM identity_mail_outbox_previous;
INSERT INTO identity_mail_provider_feedback (event_id,message_id,event_kind,received_at)
SELECT event_id,message_id,event_kind,received_at FROM identity_mail_feedback_previous;
DROP TABLE identity_mail_feedback_previous;
DROP TABLE identity_mail_outbox_previous;

CREATE INDEX identity_mail_due ON identity_mail_outbox(delivery_target,state,next_attempt_at);
CREATE INDEX identity_mail_due_recipient ON identity_mail_outbox(delivery_target,to_email,state);
CREATE INDEX identity_mail_feedback_message ON identity_mail_provider_feedback(message_id);
