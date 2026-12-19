-- Unified typed history. Additive Cloud lineage; never replay imported work.
CREATE TABLE unified_import_receipts (
 id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id),
 cloud_source_sha256 TEXT NOT NULL, local_source_sha256 TEXT, created_at TEXT NOT NULL,
 verification_json TEXT NOT NULL CHECK(json_valid(verification_json))
) STRICT;

CREATE TABLE automation_runs (
 workspace_id TEXT NOT NULL REFERENCES workspaces(id),
 import_receipt_id TEXT REFERENCES unified_import_receipts(id),
 id TEXT NOT NULL,
 automation_key TEXT NOT NULL,
 status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
 input_summary TEXT NOT NULL,
 output_summary TEXT,
 error_message TEXT,
 created_at TEXT NOT NULL,
 completed_at TEXT,
 project_id TEXT ,
 project_name_snapshot TEXT,
 output_action_id TEXT ,
 trashed_at TEXT,
 revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
 target_id TEXT
  CHECK (target_id IS NULL OR length(trim(target_id)) > 0),
 target_version INTEGER
  CHECK (target_version IS NULL OR target_version >= 1),
 target_name_snapshot TEXT
  CHECK (target_name_snapshot IS NULL OR length(trim(target_name_snapshot)) > 0),
 operation_id TEXT
  CHECK (operation_id IS NULL OR length(trim(operation_id)) > 0),
 input_payload_json TEXT
  CHECK (input_payload_json IS NULL OR (json_valid(input_payload_json) AND length(input_payload_json) <= 65536)),
 output_payload_json TEXT
  CHECK (output_payload_json IS NULL OR (json_valid(output_payload_json) AND length(output_payload_json) <= 65536)),
 error_code TEXT
  CHECK (error_code IS NULL OR length(trim(error_code)) BETWEEN 1 AND 120),
 retry_of_run_id TEXT
  
  CHECK (retry_of_run_id IS NULL OR retry_of_run_id <> id),
 PRIMARY KEY(workspace_id,id),
 FOREIGN KEY(workspace_id,project_id) REFERENCES projects(workspace_id,id) DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(workspace_id,output_action_id) REFERENCES actions(workspace_id,id) DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(workspace_id,retry_of_run_id) REFERENCES automation_runs(workspace_id,id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TRIGGER automation_runs_workspace_immutable BEFORE UPDATE OF workspace_id ON automation_runs WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;

CREATE TABLE automation_run_inputs (
 workspace_id TEXT NOT NULL REFERENCES workspaces(id),
 import_receipt_id TEXT REFERENCES unified_import_receipts(id),
 run_id TEXT NOT NULL ,
 ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
 content_id TEXT ,
 content_title_snapshot TEXT NOT NULL,
 file_version_id TEXT ,
 file_name_snapshot TEXT,
 file_sha256_snapshot TEXT,
 file_byte_size_snapshot INTEGER CHECK (file_byte_size_snapshot IS NULL OR file_byte_size_snapshot >= 0),
 PRIMARY KEY (workspace_id,run_id, ordinal),
 FOREIGN KEY(workspace_id,run_id) REFERENCES automation_runs(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(workspace_id,content_id) REFERENCES content_items(workspace_id,id) DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(workspace_id,file_version_id) REFERENCES file_versions(workspace_id,id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TRIGGER automation_run_inputs_workspace_immutable BEFORE UPDATE OF workspace_id ON automation_run_inputs WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;

CREATE TABLE automation_run_outputs (
 workspace_id TEXT NOT NULL REFERENCES workspaces(id),
 import_receipt_id TEXT REFERENCES unified_import_receipts(id),
 run_id TEXT NOT NULL ,
 ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
 action_id TEXT ,
 action_title_snapshot TEXT NOT NULL,
 PRIMARY KEY (workspace_id,run_id, ordinal),
 FOREIGN KEY(workspace_id,run_id) REFERENCES automation_runs(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(workspace_id,action_id) REFERENCES actions(workspace_id,id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TRIGGER automation_run_outputs_workspace_immutable BEFORE UPDATE OF workspace_id ON automation_run_outputs WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;

CREATE TABLE automation_run_tags (
 workspace_id TEXT NOT NULL REFERENCES workspaces(id),
 import_receipt_id TEXT REFERENCES unified_import_receipts(id),
 automation_run_id TEXT NOT NULL ,
 tag_id TEXT NOT NULL ,
 created_at TEXT NOT NULL,
 PRIMARY KEY (workspace_id,automation_run_id, tag_id),
 FOREIGN KEY(workspace_id,automation_run_id) REFERENCES automation_runs(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(workspace_id,tag_id) REFERENCES tags(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TRIGGER automation_run_tags_workspace_immutable BEFORE UPDATE OF workspace_id ON automation_run_tags WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;

CREATE TABLE ai_threads (
 workspace_id TEXT NOT NULL REFERENCES workspaces(id),
 import_receipt_id TEXT REFERENCES unified_import_receipts(id),
 id TEXT NOT NULL,
 title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 120),
 revision INTEGER NOT NULL DEFAULT 1 CHECK(revision > 0),
 created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL,
 PRIMARY KEY(workspace_id,id)
) STRICT;
CREATE TRIGGER ai_threads_workspace_immutable BEFORE UPDATE OF workspace_id ON ai_threads WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;

CREATE TABLE ai_messages (
 workspace_id TEXT NOT NULL REFERENCES workspaces(id),
 import_receipt_id TEXT REFERENCES unified_import_receipts(id),
 id TEXT NOT NULL,
 thread_id TEXT NOT NULL ,
 ordinal INTEGER NOT NULL CHECK(ordinal > 0),
 role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
 content TEXT NOT NULL DEFAULT '',
 created_at TEXT NOT NULL,
 provider_replay_policy TEXT NOT NULL DEFAULT 'allow'
  CHECK(provider_replay_policy IN ('allow', 'local_only')),
 UNIQUE(workspace_id,thread_id, ordinal),
 PRIMARY KEY(workspace_id,id),
 FOREIGN KEY(workspace_id,thread_id) REFERENCES ai_threads(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TRIGGER ai_messages_workspace_immutable BEFORE UPDATE OF workspace_id ON ai_messages WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;

CREATE TABLE ai_runs (
 workspace_id TEXT NOT NULL REFERENCES workspaces(id),
 import_receipt_id TEXT REFERENCES unified_import_receipts(id),
 id TEXT NOT NULL,
 thread_id TEXT NOT NULL ,
 message_id TEXT NOT NULL  ,
 request_id TEXT NOT NULL ,
 task_id TEXT NOT NULL CHECK(task_id = 'ask-eremite.v1'),
 provider TEXT NOT NULL CHECK(provider = 'openai-compatible'),
 model TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'cancelled', 'failed')),
 error_code TEXT CHECK(error_code IS NULL OR error_code IN ('ai_generation_failed', 'ai_cancelled', 'ai_timeout', 'ai_interrupted', 'ai_tool_call_invalid', 'ai_step_limit')),
 input_tokens INTEGER CHECK(input_tokens IS NULL OR input_tokens >= 0),
 output_tokens INTEGER CHECK(output_tokens IS NULL OR output_tokens >= 0),
 created_at TEXT NOT NULL,
 completed_at TEXT,
 deadline_at TEXT NOT NULL,
 PRIMARY KEY(workspace_id,id),
 FOREIGN KEY(workspace_id,thread_id) REFERENCES ai_threads(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
 UNIQUE(workspace_id,message_id),
 FOREIGN KEY(workspace_id,message_id) REFERENCES ai_messages(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
 UNIQUE(workspace_id,request_id)
) STRICT;
CREATE TRIGGER ai_runs_workspace_immutable BEFORE UPDATE OF workspace_id ON ai_runs WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;

CREATE TABLE ai_document_reads (
 workspace_id TEXT NOT NULL REFERENCES workspaces(id),
 import_receipt_id TEXT REFERENCES unified_import_receipts(id),
 id TEXT NOT NULL,
 thread_id TEXT NOT NULL ,
 message_id TEXT NOT NULL ,
 run_id TEXT NOT NULL ,
 content_id TEXT NOT NULL,
 file_version_id TEXT NOT NULL,
 sha256 TEXT NOT NULL CHECK(length(sha256) = 64),
 byte_size INTEGER NOT NULL CHECK(byte_size > 0),
 evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json) AND length(evidence_json) <= 16000),
 created_at TEXT NOT NULL,
 PRIMARY KEY(workspace_id,id),
 FOREIGN KEY(workspace_id,thread_id) REFERENCES ai_threads(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(workspace_id,message_id) REFERENCES ai_messages(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(workspace_id,run_id) REFERENCES ai_runs(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TRIGGER ai_document_reads_workspace_immutable BEFORE UPDATE OF workspace_id ON ai_document_reads WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;

CREATE TABLE ai_message_sources (
 workspace_id TEXT NOT NULL REFERENCES workspaces(id),
 import_receipt_id TEXT REFERENCES unified_import_receipts(id),
 message_id TEXT NOT NULL ,
 source_key TEXT NOT NULL,
 module TEXT NOT NULL CHECK(module IN ('inbox', 'projects', 'actions')),
 entity TEXT NOT NULL CHECK(entity IN ('content', 'project', 'action')),
 entity_id TEXT NOT NULL,
 revision INTEGER CHECK(revision IS NULL OR revision >= 0),
 label TEXT NOT NULL CHECK(length(label) BETWEEN 1 AND 240),
 href TEXT NOT NULL CHECK(substr(href, 1, 1) = '/' AND length(href) <= 1000),
 file_version_id TEXT,
 document_read_id TEXT ,
 PRIMARY KEY(workspace_id,message_id, source_key),
 FOREIGN KEY(workspace_id,message_id) REFERENCES ai_messages(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(workspace_id,document_read_id) REFERENCES ai_document_reads(workspace_id,id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TRIGGER ai_message_sources_workspace_immutable BEFORE UPDATE OF workspace_id ON ai_message_sources WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;

CREATE TABLE ai_message_action_drafts (
 workspace_id TEXT NOT NULL REFERENCES workspaces(id),
 import_receipt_id TEXT REFERENCES unified_import_receipts(id),
 message_id TEXT NOT NULL ,
 run_id TEXT NOT NULL ,
 action_id TEXT NOT NULL ,
 action_revision_at_creation INTEGER NOT NULL CHECK(action_revision_at_creation > 0),
 created_at TEXT NOT NULL,
 PRIMARY KEY(workspace_id,message_id, action_id),
 UNIQUE(workspace_id,run_id, action_id),
 FOREIGN KEY(workspace_id,message_id) REFERENCES ai_messages(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(workspace_id,run_id) REFERENCES ai_runs(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(workspace_id,action_id) REFERENCES actions(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TRIGGER ai_message_action_drafts_workspace_immutable BEFORE UPDATE OF workspace_id ON ai_message_action_drafts WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;

CREATE TABLE ai_action_update_proposals (
 workspace_id TEXT NOT NULL REFERENCES workspaces(id),
 import_receipt_id TEXT REFERENCES unified_import_receipts(id),
 id TEXT NOT NULL,
 thread_id TEXT NOT NULL ,
 message_id TEXT NOT NULL ,
 run_id TEXT NOT NULL ,
 action_id TEXT NOT NULL,
 action_revision INTEGER NOT NULL CHECK(action_revision > 0),
 before_title TEXT NOT NULL,
 before_priority TEXT NOT NULL CHECK(before_priority IN ('low', 'normal', 'high')),
 before_due_date TEXT,
 before_status TEXT NOT NULL CHECK(before_status = 'active'),
 patch_title TEXT,
 patch_priority TEXT CHECK(patch_priority IN ('low', 'normal', 'high')),
 patch_due_date_set INTEGER NOT NULL DEFAULT 0 CHECK(patch_due_date_set IN (0, 1)),
 patch_due_date TEXT,
 transition TEXT CHECK(transition IN ('done', 'cancelled')),
 lifecycle TEXT NOT NULL DEFAULT 'pending' CHECK(lifecycle IN ('pending', 'applying', 'applied', 'rejected', 'stale', 'unavailable', 'error')),
 created_at TEXT NOT NULL,
 resolved_at TEXT,
 applied_revision INTEGER,
 CHECK(patch_title IS NOT NULL OR patch_priority IS NOT NULL OR patch_due_date_set = 1 OR transition IS NOT NULL),
 PRIMARY KEY(workspace_id,id),
 FOREIGN KEY(workspace_id,thread_id) REFERENCES ai_threads(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(workspace_id,message_id) REFERENCES ai_messages(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(workspace_id,run_id) REFERENCES ai_runs(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TRIGGER ai_action_update_proposals_workspace_immutable BEFORE UPDATE OF workspace_id ON ai_action_update_proposals WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;

CREATE TABLE ai_action_disambiguations (
 workspace_id TEXT NOT NULL REFERENCES workspaces(id),
 import_receipt_id TEXT REFERENCES unified_import_receipts(id),
 id TEXT NOT NULL,
 thread_id TEXT NOT NULL ,
 message_id TEXT NOT NULL  ,
 run_id TEXT NOT NULL  ,
 reference_key TEXT NOT NULL CHECK(length(reference_key) BETWEEN 1 AND 240),
 patch_title TEXT,
 patch_priority TEXT CHECK(patch_priority IN ('low', 'normal', 'high')),
 patch_due_date_set INTEGER NOT NULL DEFAULT 0 CHECK(patch_due_date_set IN (0, 1)),
 patch_due_date TEXT,
 transition TEXT CHECK(transition IN ('done', 'cancelled')),
 lifecycle TEXT NOT NULL DEFAULT 'pending' CHECK(lifecycle IN ('pending', 'resolved', 'stale')),
 selected_action_id TEXT,
 created_at TEXT NOT NULL,
 resolved_at TEXT,
 CHECK(patch_title IS NOT NULL OR patch_priority IS NOT NULL OR patch_due_date_set = 1 OR transition IS NOT NULL),
 PRIMARY KEY(workspace_id,id),
 FOREIGN KEY(workspace_id,thread_id) REFERENCES ai_threads(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
 UNIQUE(workspace_id,message_id),
 FOREIGN KEY(workspace_id,message_id) REFERENCES ai_messages(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
 UNIQUE(workspace_id,run_id),
 FOREIGN KEY(workspace_id,run_id) REFERENCES ai_runs(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TRIGGER ai_action_disambiguations_workspace_immutable BEFORE UPDATE OF workspace_id ON ai_action_disambiguations WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;

CREATE TABLE ai_action_disambiguation_candidates (
 workspace_id TEXT NOT NULL REFERENCES workspaces(id),
 import_receipt_id TEXT REFERENCES unified_import_receipts(id),
 disambiguation_id TEXT NOT NULL ,
 action_id TEXT NOT NULL,
 action_revision INTEGER NOT NULL CHECK(action_revision > 0),
 title_snapshot TEXT NOT NULL,
 project_id TEXT,
 project_name_snapshot TEXT,
 due_date_snapshot TEXT,
 priority_snapshot TEXT NOT NULL CHECK(priority_snapshot IN ('low', 'normal', 'high')),
 created_at_snapshot TEXT NOT NULL,
 PRIMARY KEY(workspace_id,disambiguation_id, action_id),
 FOREIGN KEY(workspace_id,disambiguation_id) REFERENCES ai_action_disambiguations(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TRIGGER ai_action_disambiguation_candidates_workspace_immutable BEFORE UPDATE OF workspace_id ON ai_action_disambiguation_candidates WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;

CREATE TABLE ai_tool_run_proposals (
 workspace_id TEXT NOT NULL REFERENCES workspaces(id),
 import_receipt_id TEXT REFERENCES unified_import_receipts(id),
 id TEXT NOT NULL,
 thread_id TEXT NOT NULL ,
 message_id TEXT NOT NULL ,
 ai_run_id TEXT NOT NULL  ,
 operation_id TEXT NOT NULL ,
 tool_id TEXT NOT NULL CHECK(tool_id IN ('core.file-converter', 'core.pdf-tools')),
 tool_version INTEGER NOT NULL CHECK(tool_version > 0),
 input_json TEXT NOT NULL CHECK(json_valid(input_json) AND length(input_json) BETWEEN 2 AND 32768),
 lifecycle TEXT NOT NULL DEFAULT 'pending' CHECK(lifecycle IN ('pending', 'rejected', 'stale', 'accepted')),
 automation_run_id TEXT  ,
 created_at TEXT NOT NULL,
 resolved_at TEXT,
 CHECK (automation_run_id IS NULL OR lifecycle = 'accepted'),
 CHECK ((lifecycle = 'pending') = (resolved_at IS NULL)),
 PRIMARY KEY(workspace_id,id),
 FOREIGN KEY(workspace_id,thread_id) REFERENCES ai_threads(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(workspace_id,message_id) REFERENCES ai_messages(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
 UNIQUE(workspace_id,ai_run_id),
 FOREIGN KEY(workspace_id,ai_run_id) REFERENCES ai_runs(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
 UNIQUE(workspace_id,operation_id),
 UNIQUE(workspace_id,automation_run_id),
 FOREIGN KEY(workspace_id,automation_run_id) REFERENCES automation_runs(workspace_id,id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TRIGGER ai_tool_run_proposals_workspace_immutable BEFORE UPDATE OF workspace_id ON ai_tool_run_proposals WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;

CREATE TABLE ai_message_activities (
 workspace_id TEXT NOT NULL REFERENCES workspaces(id),
 import_receipt_id TEXT REFERENCES unified_import_receipts(id),
 id TEXT NOT NULL,
 message_id TEXT NOT NULL ,
 run_id TEXT NOT NULL ,
 ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND 32),
 kind TEXT NOT NULL CHECK(kind IN ('search', 'content', 'project', 'actions', 'draft', 'update', 'tool-run')),
 state TEXT NOT NULL CHECK(state IN ('succeeded', 'failed', 'needs_input')),
 code TEXT CHECK(code IS NULL OR code IN ('ai_tool_invalid_arguments', 'ai_tool_unobserved_content', 'ai_tool_unobserved_project', 'ai_tool_host_rejected', 'ai_tool_ambiguous_target', 'ai_tool_execution_failed', 'ai_tool_run_unobserved_source', 'ai_tool_run_source_unavailable', 'ai_tool_run_unsupported_capability', 'ai_tool_run_invalid_parameters', 'ai_tool_run_unavailable')),
 created_at TEXT NOT NULL,
 UNIQUE(workspace_id,run_id, ordinal),
 CHECK((state = 'failed') = (code IS NOT NULL)),
 PRIMARY KEY(workspace_id,id),
 FOREIGN KEY(workspace_id,message_id) REFERENCES ai_messages(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(workspace_id,run_id) REFERENCES ai_runs(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TRIGGER ai_message_activities_workspace_immutable BEFORE UPDATE OF workspace_id ON ai_message_activities WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;

CREATE UNIQUE INDEX unified_ai_run_request ON ai_runs(workspace_id,request_id);
CREATE UNIQUE INDEX unified_ai_run_active ON ai_runs(workspace_id,thread_id) WHERE status='running';
CREATE UNIQUE INDEX unified_automation_operation ON automation_runs(workspace_id,operation_id);
CREATE UNIQUE INDEX unified_automation_retry ON automation_runs(workspace_id,retry_of_run_id) WHERE retry_of_run_id IS NOT NULL;
CREATE TRIGGER unified_ai_policy_monotonic BEFORE UPDATE OF provider_replay_policy ON ai_messages WHEN OLD.provider_replay_policy='local_only' AND NEW.provider_replay_policy<>'local_only' BEGIN SELECT RAISE(ABORT,'ai_provider_policy_immutable'); END;

CREATE TABLE local_file_write_history(workspace_id TEXT NOT NULL REFERENCES workspaces(id),import_receipt_id TEXT NOT NULL REFERENCES unified_import_receipts(id),id TEXT NOT NULL,idempotency_key TEXT ,operation_type TEXT NOT NULL CHECK (operation_type IN ('upload', 'replace', 'text_edit', 'restore')),state TEXT NOT NULL CHECK (state IN ('created', 'staged', 'published', 'committed', 'failed', 'reconciled')),content_id TEXT ,asset_id TEXT ,expected_version_id TEXT ,staged_path TEXT,blob_id TEXT ,version_id TEXT ,error_code TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,committed_at TEXT,PRIMARY KEY(workspace_id,id)) STRICT;

CREATE TABLE local_blob_gc_history(workspace_id TEXT NOT NULL REFERENCES workspaces(id),import_receipt_id TEXT NOT NULL REFERENCES unified_import_receipts(id),blob_id TEXT NOT NULL ,not_before TEXT NOT NULL,attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),next_attempt_at TEXT NOT NULL,last_error TEXT,created_at TEXT NOT NULL,PRIMARY KEY(workspace_id,blob_id)) STRICT;
ALTER TABLE content_items ADD COLUMN legacy_tags_text TEXT;
ALTER TABLE file_assets ADD COLUMN updated_at TEXT;
ALTER TABLE file_blobs ADD COLUMN local_created_at TEXT;
ALTER TABLE file_blobs ADD COLUMN verification_status TEXT;
ALTER TABLE file_blobs ADD COLUMN verified_at TEXT;
ALTER TABLE file_blobs ADD COLUMN fingerprint_size INTEGER;
ALTER TABLE file_blobs ADD COLUMN fingerprint_mtime_ms REAL;
ALTER TABLE file_versions ADD COLUMN detected_mime_type TEXT;
ALTER TABLE file_versions ADD COLUMN viewer_kind TEXT;
ALTER TABLE file_versions ADD COLUMN change_source TEXT;
ALTER TABLE file_versions ADD COLUMN text_encoding TEXT;
ALTER TABLE file_versions ADD COLUMN text_bom TEXT;
ALTER TABLE file_versions ADD COLUMN text_newline TEXT;
ALTER TABLE file_versions ADD COLUMN text_trailing_newline INTEGER;
