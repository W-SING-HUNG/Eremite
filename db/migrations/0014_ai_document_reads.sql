CREATE TABLE ai_document_reads (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES ai_threads(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES ai_messages(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE,
  content_id TEXT NOT NULL,
  file_version_id TEXT NOT NULL,
  sha256 TEXT NOT NULL CHECK(length(sha256) = 64),
  byte_size INTEGER NOT NULL CHECK(byte_size > 0),
  evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json) AND length(evidence_json) <= 16000),
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX ai_document_reads_message ON ai_document_reads(message_id, created_at, id);
CREATE TRIGGER ai_document_reads_require_run BEFORE INSERT ON ai_document_reads
WHEN NOT EXISTS (SELECT 1 FROM ai_runs WHERE id = NEW.run_id AND thread_id = NEW.thread_id AND message_id = NEW.message_id AND status = 'running')
BEGIN SELECT RAISE(ABORT, 'ai_document_read_run_mismatch'); END;
CREATE TRIGGER ai_document_reads_immutable BEFORE UPDATE ON ai_document_reads
BEGIN SELECT RAISE(ABORT, 'ai_document_reads_immutable'); END;

ALTER TABLE ai_message_sources ADD COLUMN file_version_id TEXT;
ALTER TABLE ai_message_sources ADD COLUMN document_read_id TEXT REFERENCES ai_document_reads(id);
