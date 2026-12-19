-- Request-bound metadata-only Tool. JSON identifiers are immutable historical
-- snapshots, not live object pointers. Action source links retain owner FKs.
CREATE TABLE database_tool_runs (
 workspace_id TEXT NOT NULL REFERENCES workspaces(id),
 id TEXT NOT NULL,
 tool_id TEXT NOT NULL CHECK(tool_id='core.content-to-action-drafts'),
 tool_version INTEGER NOT NULL CHECK(tool_version=1),
 idempotency_key TEXT NOT NULL,
 request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
 status TEXT NOT NULL CHECK(status='completed'),
 input_snapshot_json TEXT NOT NULL CHECK(json_valid(input_snapshot_json)),
 output_snapshot_json TEXT NOT NULL CHECK(json_valid(output_snapshot_json)),
 created_at TEXT NOT NULL,
 completed_at TEXT NOT NULL,
 PRIMARY KEY(workspace_id,id),
 UNIQUE(workspace_id,idempotency_key)
) STRICT;
CREATE INDEX database_tool_runs_page ON database_tool_runs(workspace_id,created_at DESC,id DESC);
CREATE TRIGGER database_tool_runs_immutable BEFORE UPDATE ON database_tool_runs
 BEGIN SELECT RAISE(ABORT,'database_tool_run_immutable'); END;
