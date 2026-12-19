-- Host-generated execution intent binding. Existing imported history cannot reserve a new execution.
ALTER TABLE ai_runs ADD COLUMN intent_sha256 TEXT
  CHECK(intent_sha256 IS NULL OR (length(intent_sha256)=64 AND intent_sha256 NOT GLOB '*[^0-9a-f]*'));
CREATE INDEX ai_thread_active_workspace ON ai_runs(workspace_id,thread_id,deadline_at) WHERE status='running';
