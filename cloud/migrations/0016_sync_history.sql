-- Add sync projections for typed history and newly preserved file metadata.
-- Projection excludes Identity, credentials, operation journals and host paths.
-- Keep the browser-visible projection aligned with cloud/sync/service.mjs.

CREATE TRIGGER sync_database_tool_runs_insert AFTER INSERT ON database_tool_runs
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'tool_id', NEW.tool_id, 'tool_version', NEW.tool_version, 'status', NEW.status, 'input_snapshot_json', NEW.input_snapshot_json, 'output_snapshot_json', NEW.output_snapshot_json, 'created_at', NEW.created_at, 'completed_at', NEW.completed_at) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'database_tool_runs',NEW.id,
      json_object('id', NEW.id, 'tool_id', NEW.tool_id, 'tool_version', NEW.tool_version, 'status', NEW.status, 'input_snapshot_json', NEW.input_snapshot_json, 'output_snapshot_json', NEW.output_snapshot_json, 'created_at', NEW.created_at, 'completed_at', NEW.completed_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_database_tool_runs_update AFTER UPDATE ON database_tool_runs
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'tool_id', NEW.tool_id, 'tool_version', NEW.tool_version, 'status', NEW.status, 'input_snapshot_json', NEW.input_snapshot_json, 'output_snapshot_json', NEW.output_snapshot_json, 'created_at', NEW.created_at, 'completed_at', NEW.completed_at) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'database_tool_runs',NEW.id,
      json_object('id', NEW.id, 'tool_id', NEW.tool_id, 'tool_version', NEW.tool_version, 'status', NEW.status, 'input_snapshot_json', NEW.input_snapshot_json, 'output_snapshot_json', NEW.output_snapshot_json, 'created_at', NEW.created_at, 'completed_at', NEW.completed_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_database_tool_runs_delete AFTER DELETE ON database_tool_runs
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='database_tool_runs' AND row_key=OLD.id;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'database_tool_runs',OLD.id,
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

CREATE TRIGGER sync_automation_runs_insert AFTER INSERT ON automation_runs
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'automation_key', NEW.automation_key, 'status', NEW.status, 'input_summary', NEW.input_summary, 'output_summary', NEW.output_summary, 'error_message', NEW.error_message, 'created_at', NEW.created_at, 'completed_at', NEW.completed_at, 'project_id', NEW.project_id, 'project_name_snapshot', NEW.project_name_snapshot, 'output_action_id', NEW.output_action_id, 'trashed_at', NEW.trashed_at, 'revision', NEW.revision, 'target_id', NEW.target_id, 'target_version', NEW.target_version, 'target_name_snapshot', NEW.target_name_snapshot, 'operation_id', NEW.operation_id, 'input_payload_json', NEW.input_payload_json, 'output_payload_json', NEW.output_payload_json, 'error_code', NEW.error_code, 'retry_of_run_id', NEW.retry_of_run_id) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'automation_runs',NEW.id,
      json_object('id', NEW.id, 'automation_key', NEW.automation_key, 'status', NEW.status, 'input_summary', NEW.input_summary, 'output_summary', NEW.output_summary, 'error_message', NEW.error_message, 'created_at', NEW.created_at, 'completed_at', NEW.completed_at, 'project_id', NEW.project_id, 'project_name_snapshot', NEW.project_name_snapshot, 'output_action_id', NEW.output_action_id, 'trashed_at', NEW.trashed_at, 'revision', NEW.revision, 'target_id', NEW.target_id, 'target_version', NEW.target_version, 'target_name_snapshot', NEW.target_name_snapshot, 'operation_id', NEW.operation_id, 'input_payload_json', NEW.input_payload_json, 'output_payload_json', NEW.output_payload_json, 'error_code', NEW.error_code, 'retry_of_run_id', NEW.retry_of_run_id)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_automation_runs_update AFTER UPDATE ON automation_runs
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'automation_key', NEW.automation_key, 'status', NEW.status, 'input_summary', NEW.input_summary, 'output_summary', NEW.output_summary, 'error_message', NEW.error_message, 'created_at', NEW.created_at, 'completed_at', NEW.completed_at, 'project_id', NEW.project_id, 'project_name_snapshot', NEW.project_name_snapshot, 'output_action_id', NEW.output_action_id, 'trashed_at', NEW.trashed_at, 'revision', NEW.revision, 'target_id', NEW.target_id, 'target_version', NEW.target_version, 'target_name_snapshot', NEW.target_name_snapshot, 'operation_id', NEW.operation_id, 'input_payload_json', NEW.input_payload_json, 'output_payload_json', NEW.output_payload_json, 'error_code', NEW.error_code, 'retry_of_run_id', NEW.retry_of_run_id) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'automation_runs',NEW.id,
      json_object('id', NEW.id, 'automation_key', NEW.automation_key, 'status', NEW.status, 'input_summary', NEW.input_summary, 'output_summary', NEW.output_summary, 'error_message', NEW.error_message, 'created_at', NEW.created_at, 'completed_at', NEW.completed_at, 'project_id', NEW.project_id, 'project_name_snapshot', NEW.project_name_snapshot, 'output_action_id', NEW.output_action_id, 'trashed_at', NEW.trashed_at, 'revision', NEW.revision, 'target_id', NEW.target_id, 'target_version', NEW.target_version, 'target_name_snapshot', NEW.target_name_snapshot, 'operation_id', NEW.operation_id, 'input_payload_json', NEW.input_payload_json, 'output_payload_json', NEW.output_payload_json, 'error_code', NEW.error_code, 'retry_of_run_id', NEW.retry_of_run_id)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_automation_runs_delete AFTER DELETE ON automation_runs
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='automation_runs' AND row_key=OLD.id;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'automation_runs',OLD.id,
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

CREATE TRIGGER sync_automation_run_inputs_insert AFTER INSERT ON automation_run_inputs
BEGIN
  SELECT CASE WHEN length(CAST(json_object('run_id', NEW.run_id, 'ordinal', NEW.ordinal, 'content_id', NEW.content_id, 'content_title_snapshot', NEW.content_title_snapshot, 'file_version_id', NEW.file_version_id, 'file_name_snapshot', NEW.file_name_snapshot, 'file_sha256_snapshot', NEW.file_sha256_snapshot, 'file_byte_size_snapshot', NEW.file_byte_size_snapshot) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'automation_run_inputs',json_array(NEW.run_id, NEW.ordinal),
      json_object('run_id', NEW.run_id, 'ordinal', NEW.ordinal, 'content_id', NEW.content_id, 'content_title_snapshot', NEW.content_title_snapshot, 'file_version_id', NEW.file_version_id, 'file_name_snapshot', NEW.file_name_snapshot, 'file_sha256_snapshot', NEW.file_sha256_snapshot, 'file_byte_size_snapshot', NEW.file_byte_size_snapshot)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_automation_run_inputs_update AFTER UPDATE ON automation_run_inputs
BEGIN
  SELECT CASE WHEN length(CAST(json_object('run_id', NEW.run_id, 'ordinal', NEW.ordinal, 'content_id', NEW.content_id, 'content_title_snapshot', NEW.content_title_snapshot, 'file_version_id', NEW.file_version_id, 'file_name_snapshot', NEW.file_name_snapshot, 'file_sha256_snapshot', NEW.file_sha256_snapshot, 'file_byte_size_snapshot', NEW.file_byte_size_snapshot) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'automation_run_inputs',json_array(NEW.run_id, NEW.ordinal),
      json_object('run_id', NEW.run_id, 'ordinal', NEW.ordinal, 'content_id', NEW.content_id, 'content_title_snapshot', NEW.content_title_snapshot, 'file_version_id', NEW.file_version_id, 'file_name_snapshot', NEW.file_name_snapshot, 'file_sha256_snapshot', NEW.file_sha256_snapshot, 'file_byte_size_snapshot', NEW.file_byte_size_snapshot)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_automation_run_inputs_delete AFTER DELETE ON automation_run_inputs
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='automation_run_inputs' AND row_key=json_array(OLD.run_id, OLD.ordinal);
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'automation_run_inputs',json_array(OLD.run_id, OLD.ordinal),
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

CREATE TRIGGER sync_automation_run_outputs_insert AFTER INSERT ON automation_run_outputs
BEGIN
  SELECT CASE WHEN length(CAST(json_object('run_id', NEW.run_id, 'ordinal', NEW.ordinal, 'action_id', NEW.action_id, 'action_title_snapshot', NEW.action_title_snapshot) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'automation_run_outputs',json_array(NEW.run_id, NEW.ordinal),
      json_object('run_id', NEW.run_id, 'ordinal', NEW.ordinal, 'action_id', NEW.action_id, 'action_title_snapshot', NEW.action_title_snapshot)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_automation_run_outputs_update AFTER UPDATE ON automation_run_outputs
BEGIN
  SELECT CASE WHEN length(CAST(json_object('run_id', NEW.run_id, 'ordinal', NEW.ordinal, 'action_id', NEW.action_id, 'action_title_snapshot', NEW.action_title_snapshot) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'automation_run_outputs',json_array(NEW.run_id, NEW.ordinal),
      json_object('run_id', NEW.run_id, 'ordinal', NEW.ordinal, 'action_id', NEW.action_id, 'action_title_snapshot', NEW.action_title_snapshot)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_automation_run_outputs_delete AFTER DELETE ON automation_run_outputs
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='automation_run_outputs' AND row_key=json_array(OLD.run_id, OLD.ordinal);
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'automation_run_outputs',json_array(OLD.run_id, OLD.ordinal),
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

CREATE TRIGGER sync_automation_run_tags_insert AFTER INSERT ON automation_run_tags
BEGIN
  SELECT CASE WHEN length(CAST(json_object('automation_run_id', NEW.automation_run_id, 'tag_id', NEW.tag_id, 'created_at', NEW.created_at) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'automation_run_tags',json_array(NEW.automation_run_id, NEW.tag_id),
      json_object('automation_run_id', NEW.automation_run_id, 'tag_id', NEW.tag_id, 'created_at', NEW.created_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_automation_run_tags_update AFTER UPDATE ON automation_run_tags
BEGIN
  SELECT CASE WHEN length(CAST(json_object('automation_run_id', NEW.automation_run_id, 'tag_id', NEW.tag_id, 'created_at', NEW.created_at) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'automation_run_tags',json_array(NEW.automation_run_id, NEW.tag_id),
      json_object('automation_run_id', NEW.automation_run_id, 'tag_id', NEW.tag_id, 'created_at', NEW.created_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_automation_run_tags_delete AFTER DELETE ON automation_run_tags
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='automation_run_tags' AND row_key=json_array(OLD.automation_run_id, OLD.tag_id);
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'automation_run_tags',json_array(OLD.automation_run_id, OLD.tag_id),
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

CREATE TRIGGER sync_ai_threads_insert AFTER INSERT ON ai_threads
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'title', NEW.title, 'revision', NEW.revision, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'ai_threads',NEW.id,
      json_object('id', NEW.id, 'title', NEW.title, 'revision', NEW.revision, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_ai_threads_update AFTER UPDATE ON ai_threads
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'title', NEW.title, 'revision', NEW.revision, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'ai_threads',NEW.id,
      json_object('id', NEW.id, 'title', NEW.title, 'revision', NEW.revision, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_ai_threads_delete AFTER DELETE ON ai_threads
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='ai_threads' AND row_key=OLD.id;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'ai_threads',OLD.id,
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

CREATE TRIGGER sync_ai_messages_insert AFTER INSERT ON ai_messages
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'thread_id', NEW.thread_id, 'ordinal', NEW.ordinal, 'role', NEW.role, 'content', NEW.content, 'created_at', NEW.created_at, 'provider_replay_policy', NEW.provider_replay_policy) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'ai_messages',NEW.id,
      json_object('id', NEW.id, 'thread_id', NEW.thread_id, 'ordinal', NEW.ordinal, 'role', NEW.role, 'content', NEW.content, 'created_at', NEW.created_at, 'provider_replay_policy', NEW.provider_replay_policy)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_ai_messages_update AFTER UPDATE ON ai_messages
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'thread_id', NEW.thread_id, 'ordinal', NEW.ordinal, 'role', NEW.role, 'content', NEW.content, 'created_at', NEW.created_at, 'provider_replay_policy', NEW.provider_replay_policy) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'ai_messages',NEW.id,
      json_object('id', NEW.id, 'thread_id', NEW.thread_id, 'ordinal', NEW.ordinal, 'role', NEW.role, 'content', NEW.content, 'created_at', NEW.created_at, 'provider_replay_policy', NEW.provider_replay_policy)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_ai_messages_delete AFTER DELETE ON ai_messages
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='ai_messages' AND row_key=OLD.id;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'ai_messages',OLD.id,
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

CREATE TRIGGER sync_ai_runs_insert AFTER INSERT ON ai_runs
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'thread_id', NEW.thread_id, 'message_id', NEW.message_id, 'request_id', NEW.request_id, 'task_id', NEW.task_id, 'provider', NEW.provider, 'model', NEW.model, 'status', NEW.status, 'error_code', NEW.error_code, 'input_tokens', NEW.input_tokens, 'output_tokens', NEW.output_tokens, 'created_at', NEW.created_at, 'completed_at', NEW.completed_at, 'deadline_at', NEW.deadline_at) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'ai_runs',NEW.id,
      json_object('id', NEW.id, 'thread_id', NEW.thread_id, 'message_id', NEW.message_id, 'request_id', NEW.request_id, 'task_id', NEW.task_id, 'provider', NEW.provider, 'model', NEW.model, 'status', NEW.status, 'error_code', NEW.error_code, 'input_tokens', NEW.input_tokens, 'output_tokens', NEW.output_tokens, 'created_at', NEW.created_at, 'completed_at', NEW.completed_at, 'deadline_at', NEW.deadline_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_ai_runs_update AFTER UPDATE ON ai_runs
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'thread_id', NEW.thread_id, 'message_id', NEW.message_id, 'request_id', NEW.request_id, 'task_id', NEW.task_id, 'provider', NEW.provider, 'model', NEW.model, 'status', NEW.status, 'error_code', NEW.error_code, 'input_tokens', NEW.input_tokens, 'output_tokens', NEW.output_tokens, 'created_at', NEW.created_at, 'completed_at', NEW.completed_at, 'deadline_at', NEW.deadline_at) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'ai_runs',NEW.id,
      json_object('id', NEW.id, 'thread_id', NEW.thread_id, 'message_id', NEW.message_id, 'request_id', NEW.request_id, 'task_id', NEW.task_id, 'provider', NEW.provider, 'model', NEW.model, 'status', NEW.status, 'error_code', NEW.error_code, 'input_tokens', NEW.input_tokens, 'output_tokens', NEW.output_tokens, 'created_at', NEW.created_at, 'completed_at', NEW.completed_at, 'deadline_at', NEW.deadline_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_ai_runs_delete AFTER DELETE ON ai_runs
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='ai_runs' AND row_key=OLD.id;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'ai_runs',OLD.id,
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

CREATE TRIGGER sync_ai_document_reads_insert AFTER INSERT ON ai_document_reads
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'thread_id', NEW.thread_id, 'message_id', NEW.message_id, 'run_id', NEW.run_id, 'content_id', NEW.content_id, 'file_version_id', NEW.file_version_id, 'sha256', NEW.sha256, 'byte_size', NEW.byte_size, 'evidence_json', NEW.evidence_json, 'created_at', NEW.created_at) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'ai_document_reads',NEW.id,
      json_object('id', NEW.id, 'thread_id', NEW.thread_id, 'message_id', NEW.message_id, 'run_id', NEW.run_id, 'content_id', NEW.content_id, 'file_version_id', NEW.file_version_id, 'sha256', NEW.sha256, 'byte_size', NEW.byte_size, 'evidence_json', NEW.evidence_json, 'created_at', NEW.created_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_ai_document_reads_update AFTER UPDATE ON ai_document_reads
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'thread_id', NEW.thread_id, 'message_id', NEW.message_id, 'run_id', NEW.run_id, 'content_id', NEW.content_id, 'file_version_id', NEW.file_version_id, 'sha256', NEW.sha256, 'byte_size', NEW.byte_size, 'evidence_json', NEW.evidence_json, 'created_at', NEW.created_at) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'ai_document_reads',NEW.id,
      json_object('id', NEW.id, 'thread_id', NEW.thread_id, 'message_id', NEW.message_id, 'run_id', NEW.run_id, 'content_id', NEW.content_id, 'file_version_id', NEW.file_version_id, 'sha256', NEW.sha256, 'byte_size', NEW.byte_size, 'evidence_json', NEW.evidence_json, 'created_at', NEW.created_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_ai_document_reads_delete AFTER DELETE ON ai_document_reads
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='ai_document_reads' AND row_key=OLD.id;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'ai_document_reads',OLD.id,
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

CREATE TRIGGER sync_ai_message_sources_insert AFTER INSERT ON ai_message_sources
BEGIN
  SELECT CASE WHEN length(CAST(json_object('message_id', NEW.message_id, 'source_key', NEW.source_key, 'module', NEW.module, 'entity', NEW.entity, 'entity_id', NEW.entity_id, 'revision', NEW.revision, 'label', NEW.label, 'href', NEW.href, 'file_version_id', NEW.file_version_id, 'document_read_id', NEW.document_read_id) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'ai_message_sources',json_array(NEW.message_id, NEW.source_key),
      json_object('message_id', NEW.message_id, 'source_key', NEW.source_key, 'module', NEW.module, 'entity', NEW.entity, 'entity_id', NEW.entity_id, 'revision', NEW.revision, 'label', NEW.label, 'href', NEW.href, 'file_version_id', NEW.file_version_id, 'document_read_id', NEW.document_read_id)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_ai_message_sources_update AFTER UPDATE ON ai_message_sources
BEGIN
  SELECT CASE WHEN length(CAST(json_object('message_id', NEW.message_id, 'source_key', NEW.source_key, 'module', NEW.module, 'entity', NEW.entity, 'entity_id', NEW.entity_id, 'revision', NEW.revision, 'label', NEW.label, 'href', NEW.href, 'file_version_id', NEW.file_version_id, 'document_read_id', NEW.document_read_id) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'ai_message_sources',json_array(NEW.message_id, NEW.source_key),
      json_object('message_id', NEW.message_id, 'source_key', NEW.source_key, 'module', NEW.module, 'entity', NEW.entity, 'entity_id', NEW.entity_id, 'revision', NEW.revision, 'label', NEW.label, 'href', NEW.href, 'file_version_id', NEW.file_version_id, 'document_read_id', NEW.document_read_id)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_ai_message_sources_delete AFTER DELETE ON ai_message_sources
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='ai_message_sources' AND row_key=json_array(OLD.message_id, OLD.source_key);
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'ai_message_sources',json_array(OLD.message_id, OLD.source_key),
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

CREATE TRIGGER sync_ai_message_action_drafts_insert AFTER INSERT ON ai_message_action_drafts
BEGIN
  SELECT CASE WHEN length(CAST(json_object('message_id', NEW.message_id, 'run_id', NEW.run_id, 'action_id', NEW.action_id, 'action_revision_at_creation', NEW.action_revision_at_creation, 'created_at', NEW.created_at) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'ai_message_action_drafts',json_array(NEW.message_id, NEW.action_id),
      json_object('message_id', NEW.message_id, 'run_id', NEW.run_id, 'action_id', NEW.action_id, 'action_revision_at_creation', NEW.action_revision_at_creation, 'created_at', NEW.created_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_ai_message_action_drafts_update AFTER UPDATE ON ai_message_action_drafts
BEGIN
  SELECT CASE WHEN length(CAST(json_object('message_id', NEW.message_id, 'run_id', NEW.run_id, 'action_id', NEW.action_id, 'action_revision_at_creation', NEW.action_revision_at_creation, 'created_at', NEW.created_at) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'ai_message_action_drafts',json_array(NEW.message_id, NEW.action_id),
      json_object('message_id', NEW.message_id, 'run_id', NEW.run_id, 'action_id', NEW.action_id, 'action_revision_at_creation', NEW.action_revision_at_creation, 'created_at', NEW.created_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_ai_message_action_drafts_delete AFTER DELETE ON ai_message_action_drafts
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='ai_message_action_drafts' AND row_key=json_array(OLD.message_id, OLD.action_id);
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'ai_message_action_drafts',json_array(OLD.message_id, OLD.action_id),
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

CREATE TRIGGER sync_ai_action_update_proposals_insert AFTER INSERT ON ai_action_update_proposals
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'thread_id', NEW.thread_id, 'message_id', NEW.message_id, 'run_id', NEW.run_id, 'action_id', NEW.action_id, 'action_revision', NEW.action_revision, 'before_title', NEW.before_title, 'before_priority', NEW.before_priority, 'before_due_date', NEW.before_due_date, 'before_status', NEW.before_status, 'patch_title', NEW.patch_title, 'patch_priority', NEW.patch_priority, 'patch_due_date_set', NEW.patch_due_date_set, 'patch_due_date', NEW.patch_due_date, 'transition', NEW.transition, 'lifecycle', NEW.lifecycle, 'created_at', NEW.created_at, 'resolved_at', NEW.resolved_at, 'applied_revision', NEW.applied_revision) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'ai_action_update_proposals',NEW.id,
      json_object('id', NEW.id, 'thread_id', NEW.thread_id, 'message_id', NEW.message_id, 'run_id', NEW.run_id, 'action_id', NEW.action_id, 'action_revision', NEW.action_revision, 'before_title', NEW.before_title, 'before_priority', NEW.before_priority, 'before_due_date', NEW.before_due_date, 'before_status', NEW.before_status, 'patch_title', NEW.patch_title, 'patch_priority', NEW.patch_priority, 'patch_due_date_set', NEW.patch_due_date_set, 'patch_due_date', NEW.patch_due_date, 'transition', NEW.transition, 'lifecycle', NEW.lifecycle, 'created_at', NEW.created_at, 'resolved_at', NEW.resolved_at, 'applied_revision', NEW.applied_revision)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_ai_action_update_proposals_update AFTER UPDATE ON ai_action_update_proposals
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'thread_id', NEW.thread_id, 'message_id', NEW.message_id, 'run_id', NEW.run_id, 'action_id', NEW.action_id, 'action_revision', NEW.action_revision, 'before_title', NEW.before_title, 'before_priority', NEW.before_priority, 'before_due_date', NEW.before_due_date, 'before_status', NEW.before_status, 'patch_title', NEW.patch_title, 'patch_priority', NEW.patch_priority, 'patch_due_date_set', NEW.patch_due_date_set, 'patch_due_date', NEW.patch_due_date, 'transition', NEW.transition, 'lifecycle', NEW.lifecycle, 'created_at', NEW.created_at, 'resolved_at', NEW.resolved_at, 'applied_revision', NEW.applied_revision) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'ai_action_update_proposals',NEW.id,
      json_object('id', NEW.id, 'thread_id', NEW.thread_id, 'message_id', NEW.message_id, 'run_id', NEW.run_id, 'action_id', NEW.action_id, 'action_revision', NEW.action_revision, 'before_title', NEW.before_title, 'before_priority', NEW.before_priority, 'before_due_date', NEW.before_due_date, 'before_status', NEW.before_status, 'patch_title', NEW.patch_title, 'patch_priority', NEW.patch_priority, 'patch_due_date_set', NEW.patch_due_date_set, 'patch_due_date', NEW.patch_due_date, 'transition', NEW.transition, 'lifecycle', NEW.lifecycle, 'created_at', NEW.created_at, 'resolved_at', NEW.resolved_at, 'applied_revision', NEW.applied_revision)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_ai_action_update_proposals_delete AFTER DELETE ON ai_action_update_proposals
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='ai_action_update_proposals' AND row_key=OLD.id;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'ai_action_update_proposals',OLD.id,
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

CREATE TRIGGER sync_ai_action_disambiguations_insert AFTER INSERT ON ai_action_disambiguations
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'thread_id', NEW.thread_id, 'message_id', NEW.message_id, 'run_id', NEW.run_id, 'reference_key', NEW.reference_key, 'patch_title', NEW.patch_title, 'patch_priority', NEW.patch_priority, 'patch_due_date_set', NEW.patch_due_date_set, 'patch_due_date', NEW.patch_due_date, 'transition', NEW.transition, 'lifecycle', NEW.lifecycle, 'selected_action_id', NEW.selected_action_id, 'created_at', NEW.created_at, 'resolved_at', NEW.resolved_at) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'ai_action_disambiguations',NEW.id,
      json_object('id', NEW.id, 'thread_id', NEW.thread_id, 'message_id', NEW.message_id, 'run_id', NEW.run_id, 'reference_key', NEW.reference_key, 'patch_title', NEW.patch_title, 'patch_priority', NEW.patch_priority, 'patch_due_date_set', NEW.patch_due_date_set, 'patch_due_date', NEW.patch_due_date, 'transition', NEW.transition, 'lifecycle', NEW.lifecycle, 'selected_action_id', NEW.selected_action_id, 'created_at', NEW.created_at, 'resolved_at', NEW.resolved_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_ai_action_disambiguations_update AFTER UPDATE ON ai_action_disambiguations
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'thread_id', NEW.thread_id, 'message_id', NEW.message_id, 'run_id', NEW.run_id, 'reference_key', NEW.reference_key, 'patch_title', NEW.patch_title, 'patch_priority', NEW.patch_priority, 'patch_due_date_set', NEW.patch_due_date_set, 'patch_due_date', NEW.patch_due_date, 'transition', NEW.transition, 'lifecycle', NEW.lifecycle, 'selected_action_id', NEW.selected_action_id, 'created_at', NEW.created_at, 'resolved_at', NEW.resolved_at) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'ai_action_disambiguations',NEW.id,
      json_object('id', NEW.id, 'thread_id', NEW.thread_id, 'message_id', NEW.message_id, 'run_id', NEW.run_id, 'reference_key', NEW.reference_key, 'patch_title', NEW.patch_title, 'patch_priority', NEW.patch_priority, 'patch_due_date_set', NEW.patch_due_date_set, 'patch_due_date', NEW.patch_due_date, 'transition', NEW.transition, 'lifecycle', NEW.lifecycle, 'selected_action_id', NEW.selected_action_id, 'created_at', NEW.created_at, 'resolved_at', NEW.resolved_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_ai_action_disambiguations_delete AFTER DELETE ON ai_action_disambiguations
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='ai_action_disambiguations' AND row_key=OLD.id;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'ai_action_disambiguations',OLD.id,
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

CREATE TRIGGER sync_ai_action_disambiguation_candidates_insert AFTER INSERT ON ai_action_disambiguation_candidates
BEGIN
  SELECT CASE WHEN length(CAST(json_object('disambiguation_id', NEW.disambiguation_id, 'action_id', NEW.action_id, 'action_revision', NEW.action_revision, 'title_snapshot', NEW.title_snapshot, 'project_id', NEW.project_id, 'project_name_snapshot', NEW.project_name_snapshot, 'due_date_snapshot', NEW.due_date_snapshot, 'priority_snapshot', NEW.priority_snapshot, 'created_at_snapshot', NEW.created_at_snapshot) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'ai_action_disambiguation_candidates',json_array(NEW.disambiguation_id, NEW.action_id),
      json_object('disambiguation_id', NEW.disambiguation_id, 'action_id', NEW.action_id, 'action_revision', NEW.action_revision, 'title_snapshot', NEW.title_snapshot, 'project_id', NEW.project_id, 'project_name_snapshot', NEW.project_name_snapshot, 'due_date_snapshot', NEW.due_date_snapshot, 'priority_snapshot', NEW.priority_snapshot, 'created_at_snapshot', NEW.created_at_snapshot)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_ai_action_disambiguation_candidates_update AFTER UPDATE ON ai_action_disambiguation_candidates
BEGIN
  SELECT CASE WHEN length(CAST(json_object('disambiguation_id', NEW.disambiguation_id, 'action_id', NEW.action_id, 'action_revision', NEW.action_revision, 'title_snapshot', NEW.title_snapshot, 'project_id', NEW.project_id, 'project_name_snapshot', NEW.project_name_snapshot, 'due_date_snapshot', NEW.due_date_snapshot, 'priority_snapshot', NEW.priority_snapshot, 'created_at_snapshot', NEW.created_at_snapshot) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'ai_action_disambiguation_candidates',json_array(NEW.disambiguation_id, NEW.action_id),
      json_object('disambiguation_id', NEW.disambiguation_id, 'action_id', NEW.action_id, 'action_revision', NEW.action_revision, 'title_snapshot', NEW.title_snapshot, 'project_id', NEW.project_id, 'project_name_snapshot', NEW.project_name_snapshot, 'due_date_snapshot', NEW.due_date_snapshot, 'priority_snapshot', NEW.priority_snapshot, 'created_at_snapshot', NEW.created_at_snapshot)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_ai_action_disambiguation_candidates_delete AFTER DELETE ON ai_action_disambiguation_candidates
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='ai_action_disambiguation_candidates' AND row_key=json_array(OLD.disambiguation_id, OLD.action_id);
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'ai_action_disambiguation_candidates',json_array(OLD.disambiguation_id, OLD.action_id),
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

CREATE TRIGGER sync_ai_tool_run_proposals_insert AFTER INSERT ON ai_tool_run_proposals
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'thread_id', NEW.thread_id, 'message_id', NEW.message_id, 'ai_run_id', NEW.ai_run_id, 'operation_id', NEW.operation_id, 'tool_id', NEW.tool_id, 'tool_version', NEW.tool_version, 'input_json', NEW.input_json, 'lifecycle', NEW.lifecycle, 'automation_run_id', NEW.automation_run_id, 'created_at', NEW.created_at, 'resolved_at', NEW.resolved_at) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'ai_tool_run_proposals',NEW.id,
      json_object('id', NEW.id, 'thread_id', NEW.thread_id, 'message_id', NEW.message_id, 'ai_run_id', NEW.ai_run_id, 'operation_id', NEW.operation_id, 'tool_id', NEW.tool_id, 'tool_version', NEW.tool_version, 'input_json', NEW.input_json, 'lifecycle', NEW.lifecycle, 'automation_run_id', NEW.automation_run_id, 'created_at', NEW.created_at, 'resolved_at', NEW.resolved_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_ai_tool_run_proposals_update AFTER UPDATE ON ai_tool_run_proposals
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'thread_id', NEW.thread_id, 'message_id', NEW.message_id, 'ai_run_id', NEW.ai_run_id, 'operation_id', NEW.operation_id, 'tool_id', NEW.tool_id, 'tool_version', NEW.tool_version, 'input_json', NEW.input_json, 'lifecycle', NEW.lifecycle, 'automation_run_id', NEW.automation_run_id, 'created_at', NEW.created_at, 'resolved_at', NEW.resolved_at) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'ai_tool_run_proposals',NEW.id,
      json_object('id', NEW.id, 'thread_id', NEW.thread_id, 'message_id', NEW.message_id, 'ai_run_id', NEW.ai_run_id, 'operation_id', NEW.operation_id, 'tool_id', NEW.tool_id, 'tool_version', NEW.tool_version, 'input_json', NEW.input_json, 'lifecycle', NEW.lifecycle, 'automation_run_id', NEW.automation_run_id, 'created_at', NEW.created_at, 'resolved_at', NEW.resolved_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_ai_tool_run_proposals_delete AFTER DELETE ON ai_tool_run_proposals
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='ai_tool_run_proposals' AND row_key=OLD.id;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'ai_tool_run_proposals',OLD.id,
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

CREATE TRIGGER sync_ai_message_activities_insert AFTER INSERT ON ai_message_activities
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'message_id', NEW.message_id, 'run_id', NEW.run_id, 'ordinal', NEW.ordinal, 'kind', NEW.kind, 'state', NEW.state, 'code', NEW.code, 'created_at', NEW.created_at) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'ai_message_activities',NEW.id,
      json_object('id', NEW.id, 'message_id', NEW.message_id, 'run_id', NEW.run_id, 'ordinal', NEW.ordinal, 'kind', NEW.kind, 'state', NEW.state, 'code', NEW.code, 'created_at', NEW.created_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_ai_message_activities_update AFTER UPDATE ON ai_message_activities
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'message_id', NEW.message_id, 'run_id', NEW.run_id, 'ordinal', NEW.ordinal, 'kind', NEW.kind, 'state', NEW.state, 'code', NEW.code, 'created_at', NEW.created_at) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'ai_message_activities',NEW.id,
      json_object('id', NEW.id, 'message_id', NEW.message_id, 'run_id', NEW.run_id, 'ordinal', NEW.ordinal, 'kind', NEW.kind, 'state', NEW.state, 'code', NEW.code, 'created_at', NEW.created_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_ai_message_activities_delete AFTER DELETE ON ai_message_activities
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='ai_message_activities' AND row_key=OLD.id;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'ai_message_activities',OLD.id,
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

DROP TRIGGER sync_content_items_insert;
CREATE TRIGGER sync_content_items_insert AFTER INSERT ON content_items
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'kind', NEW.kind, 'title', NEW.title, 'source_url', NEW.source_url, 'file_asset_id', NEW.file_asset_id, 'status', NEW.status, 'project_id', NEW.project_id, 'folder_id', NEW.folder_id, 'restore_folder_id', NEW.restore_folder_id, 'trashed_at', NEW.trashed_at, 'revision', NEW.revision, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at, 'legacy_tags_text', NEW.legacy_tags_text) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'content_items',NEW.id,
      json_object('id', NEW.id, 'kind', NEW.kind, 'title', NEW.title, 'source_url', NEW.source_url, 'file_asset_id', NEW.file_asset_id, 'status', NEW.status, 'project_id', NEW.project_id, 'folder_id', NEW.folder_id, 'restore_folder_id', NEW.restore_folder_id, 'trashed_at', NEW.trashed_at, 'revision', NEW.revision, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at, 'legacy_tags_text', NEW.legacy_tags_text)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

DROP TRIGGER sync_content_items_update;
CREATE TRIGGER sync_content_items_update AFTER UPDATE ON content_items
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'kind', NEW.kind, 'title', NEW.title, 'source_url', NEW.source_url, 'file_asset_id', NEW.file_asset_id, 'status', NEW.status, 'project_id', NEW.project_id, 'folder_id', NEW.folder_id, 'restore_folder_id', NEW.restore_folder_id, 'trashed_at', NEW.trashed_at, 'revision', NEW.revision, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at, 'legacy_tags_text', NEW.legacy_tags_text) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'content_items',NEW.id,
      json_object('id', NEW.id, 'kind', NEW.kind, 'title', NEW.title, 'source_url', NEW.source_url, 'file_asset_id', NEW.file_asset_id, 'status', NEW.status, 'project_id', NEW.project_id, 'folder_id', NEW.folder_id, 'restore_folder_id', NEW.restore_folder_id, 'trashed_at', NEW.trashed_at, 'revision', NEW.revision, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at, 'legacy_tags_text', NEW.legacy_tags_text)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

DROP TRIGGER sync_content_items_delete;
CREATE TRIGGER sync_content_items_delete AFTER DELETE ON content_items
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='content_items' AND row_key=OLD.id;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'content_items',OLD.id,
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

DROP TRIGGER sync_file_assets_insert;
CREATE TRIGGER sync_file_assets_insert AFTER INSERT ON file_assets
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'content_item_id', NEW.content_item_id, 'current_version_id', NEW.current_version_id, 'revision', NEW.revision, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'file_assets',NEW.id,
      json_object('id', NEW.id, 'content_item_id', NEW.content_item_id, 'current_version_id', NEW.current_version_id, 'revision', NEW.revision, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

DROP TRIGGER sync_file_assets_update;
CREATE TRIGGER sync_file_assets_update AFTER UPDATE ON file_assets
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'content_item_id', NEW.content_item_id, 'current_version_id', NEW.current_version_id, 'revision', NEW.revision, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'file_assets',NEW.id,
      json_object('id', NEW.id, 'content_item_id', NEW.content_item_id, 'current_version_id', NEW.current_version_id, 'revision', NEW.revision, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

DROP TRIGGER sync_file_assets_delete;
CREATE TRIGGER sync_file_assets_delete AFTER DELETE ON file_assets
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='file_assets' AND row_key=OLD.id;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'file_assets',OLD.id,
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

DROP TRIGGER sync_file_versions_insert;
CREATE TRIGGER sync_file_versions_insert AFTER INSERT ON file_versions
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'asset_id', NEW.asset_id, 'blob_id', NEW.blob_id, 'version_number', NEW.version_number, 'source_version_id', NEW.source_version_id, 'file_name', NEW.file_name, 'mime_type', NEW.mime_type, 'created_at', NEW.created_at, 'detected_mime_type', NEW.detected_mime_type, 'viewer_kind', NEW.viewer_kind, 'change_source', NEW.change_source, 'text_encoding', NEW.text_encoding, 'text_bom', NEW.text_bom, 'text_newline', NEW.text_newline, 'text_trailing_newline', NEW.text_trailing_newline) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'file_versions',NEW.id,
      json_object('id', NEW.id, 'asset_id', NEW.asset_id, 'blob_id', NEW.blob_id, 'version_number', NEW.version_number, 'source_version_id', NEW.source_version_id, 'file_name', NEW.file_name, 'mime_type', NEW.mime_type, 'created_at', NEW.created_at, 'detected_mime_type', NEW.detected_mime_type, 'viewer_kind', NEW.viewer_kind, 'change_source', NEW.change_source, 'text_encoding', NEW.text_encoding, 'text_bom', NEW.text_bom, 'text_newline', NEW.text_newline, 'text_trailing_newline', NEW.text_trailing_newline)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

DROP TRIGGER sync_file_versions_update;
CREATE TRIGGER sync_file_versions_update AFTER UPDATE ON file_versions
BEGIN
  SELECT CASE WHEN length(CAST(json_object('id', NEW.id, 'asset_id', NEW.asset_id, 'blob_id', NEW.blob_id, 'version_number', NEW.version_number, 'source_version_id', NEW.source_version_id, 'file_name', NEW.file_name, 'mime_type', NEW.mime_type, 'created_at', NEW.created_at, 'detected_mime_type', NEW.detected_mime_type, 'viewer_kind', NEW.viewer_kind, 'change_source', NEW.change_source, 'text_encoding', NEW.text_encoding, 'text_bom', NEW.text_bom, 'text_newline', NEW.text_newline, 'text_trailing_newline', NEW.text_trailing_newline) AS BLOB))>1048576 THEN RAISE(ABORT,'sync_history_row_too_large') END;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'file_versions',NEW.id,
      json_object('id', NEW.id, 'asset_id', NEW.asset_id, 'blob_id', NEW.blob_id, 'version_number', NEW.version_number, 'source_version_id', NEW.source_version_id, 'file_name', NEW.file_name, 'mime_type', NEW.mime_type, 'created_at', NEW.created_at, 'detected_mime_type', NEW.detected_mime_type, 'viewer_kind', NEW.viewer_kind, 'change_source', NEW.change_source, 'text_encoding', NEW.text_encoding, 'text_bom', NEW.text_bom, 'text_newline', NEW.text_newline, 'text_trailing_newline', NEW.text_trailing_newline)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

DROP TRIGGER sync_file_versions_delete;
CREATE TRIGGER sync_file_versions_delete AFTER DELETE ON file_versions
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='file_versions' AND row_key=OLD.id;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'file_versions',OLD.id,
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

-- Existing immutable database tool results must reach already bootstrapped replicas.
INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
SELECT workspace_id, seq, seq, 'database_tool_runs', id, row_json
FROM (SELECT r.workspace_id, r.id, coalesce(c.seq,0) + row_number() OVER(PARTITION BY r.workspace_id ORDER BY r.id) AS seq,
      json_object('id', r.id, 'tool_id', r.tool_id, 'tool_version', r.tool_version, 'status', r.status, 'input_snapshot_json', r.input_snapshot_json, 'output_snapshot_json', r.output_snapshot_json, 'created_at', r.created_at, 'completed_at', r.completed_at) AS row_json
      FROM database_tool_runs r LEFT JOIN workspace_sync_cursor c ON c.workspace_id=r.workspace_id);
INSERT INTO workspace_sync_cursor(workspace_id,seq)
  SELECT workspace_id,max(seq) FROM workspace_sync_changes WHERE table_name='database_tool_runs' GROUP BY workspace_id
  ON CONFLICT(workspace_id) DO UPDATE SET seq=excluded.seq;
