-- Projected Workspace data only. Never capture Identity, sessions, secrets or raw blobs.
CREATE TABLE workspace_sync_cursor (
  workspace_id TEXT PRIMARY KEY NOT NULL REFERENCES workspaces(id),
  seq INTEGER NOT NULL CHECK(seq >= 1)
) STRICT;

-- Inserted and deleted inside a Workspace transaction. Never committed.
CREATE TABLE workspace_sync_batch (
  workspace_id TEXT PRIMARY KEY NOT NULL REFERENCES workspaces(id),
  first_seq INTEGER NOT NULL CHECK(first_seq >= 1)
) STRICT;

CREATE TABLE workspace_sync_changes (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  seq INTEGER NOT NULL CHECK(seq >= 1),
  first_seq INTEGER NOT NULL CHECK(first_seq BETWEEN 1 AND seq),
  table_name TEXT NOT NULL,
  row_key TEXT NOT NULL,
  row_json TEXT CHECK(row_json IS NULL OR json_valid(row_json)),
  PRIMARY KEY(workspace_id, seq)
) STRICT;

CREATE INDEX workspace_sync_object ON workspace_sync_changes(workspace_id,table_name,row_key);

CREATE TABLE workspace_sync_devices (
  device_id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  label TEXT,
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  FOREIGN KEY(user_id,workspace_id) REFERENCES memberships(user_id,workspace_id)
) STRICT;

CREATE TABLE workspace_sync_receipts (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  operation_id TEXT NOT NULL,
  request_digest TEXT NOT NULL CHECK(length(request_digest)=64),
  cursor INTEGER NOT NULL CHECK(cursor>=0),
  result_json TEXT NOT NULL CHECK(json_valid(result_json)),
  PRIMARY KEY(workspace_id,operation_id)
) STRICT;

CREATE TRIGGER sync_projects_insert AFTER INSERT ON projects
BEGIN
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'projects',NEW.id,
      json_object('id', NEW.id, 'name', NEW.name, 'description', NEW.description, 'color', NEW.color, 'pinned_at', NEW.pinned_at, 'archived_at', NEW.archived_at, 'trashed_at', NEW.trashed_at, 'revision', NEW.revision, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_projects_update AFTER UPDATE ON projects
BEGIN
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'projects',NEW.id,
      json_object('id', NEW.id, 'name', NEW.name, 'description', NEW.description, 'color', NEW.color, 'pinned_at', NEW.pinned_at, 'archived_at', NEW.archived_at, 'trashed_at', NEW.trashed_at, 'revision', NEW.revision, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_projects_delete AFTER DELETE ON projects
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='projects' AND row_key=OLD.id;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'projects',OLD.id,
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

CREATE TRIGGER sync_folders_insert AFTER INSERT ON folders
BEGIN
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'folders',NEW.id,
      json_object('id', NEW.id, 'project_id', NEW.project_id, 'parent_id', NEW.parent_id, 'restore_parent_id', NEW.restore_parent_id, 'name', NEW.name, 'trashed_at', NEW.trashed_at, 'revision', NEW.revision, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_folders_update AFTER UPDATE ON folders
BEGIN
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'folders',NEW.id,
      json_object('id', NEW.id, 'project_id', NEW.project_id, 'parent_id', NEW.parent_id, 'restore_parent_id', NEW.restore_parent_id, 'name', NEW.name, 'trashed_at', NEW.trashed_at, 'revision', NEW.revision, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_folders_delete AFTER DELETE ON folders
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='folders' AND row_key=OLD.id;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'folders',OLD.id,
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

CREATE TRIGGER sync_content_items_insert AFTER INSERT ON content_items
BEGIN
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'content_items',NEW.id,
      json_object('id', NEW.id, 'kind', NEW.kind, 'title', NEW.title, 'source_url', NEW.source_url, 'file_asset_id', NEW.file_asset_id, 'status', NEW.status, 'project_id', NEW.project_id, 'folder_id', NEW.folder_id, 'restore_folder_id', NEW.restore_folder_id, 'trashed_at', NEW.trashed_at, 'revision', NEW.revision, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_content_items_update AFTER UPDATE ON content_items
BEGIN
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'content_items',NEW.id,
      json_object('id', NEW.id, 'kind', NEW.kind, 'title', NEW.title, 'source_url', NEW.source_url, 'file_asset_id', NEW.file_asset_id, 'status', NEW.status, 'project_id', NEW.project_id, 'folder_id', NEW.folder_id, 'restore_folder_id', NEW.restore_folder_id, 'trashed_at', NEW.trashed_at, 'revision', NEW.revision, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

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

CREATE TRIGGER sync_actions_insert AFTER INSERT ON actions
BEGIN
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'actions',NEW.id,
      json_object('id', NEW.id, 'title', NEW.title, 'status', NEW.status, 'priority', NEW.priority, 'due_date', NEW.due_date, 'project_id', NEW.project_id, 'sort_order', NEW.sort_order, 'completed_at', NEW.completed_at, 'trashed_at', NEW.trashed_at, 'revision', NEW.revision, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_actions_update AFTER UPDATE ON actions
BEGIN
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'actions',NEW.id,
      json_object('id', NEW.id, 'title', NEW.title, 'status', NEW.status, 'priority', NEW.priority, 'due_date', NEW.due_date, 'project_id', NEW.project_id, 'sort_order', NEW.sort_order, 'completed_at', NEW.completed_at, 'trashed_at', NEW.trashed_at, 'revision', NEW.revision, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_actions_delete AFTER DELETE ON actions
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='actions' AND row_key=OLD.id;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'actions',OLD.id,
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

CREATE TRIGGER sync_tags_insert AFTER INSERT ON tags
BEGIN
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'tags',NEW.id,
      json_object('id', NEW.id, 'name', NEW.name, 'color', NEW.color, 'revision', NEW.revision, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_tags_update AFTER UPDATE ON tags
BEGIN
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'tags',NEW.id,
      json_object('id', NEW.id, 'name', NEW.name, 'color', NEW.color, 'revision', NEW.revision, 'created_at', NEW.created_at, 'updated_at', NEW.updated_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_tags_delete AFTER DELETE ON tags
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='tags' AND row_key=OLD.id;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'tags',OLD.id,
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

CREATE TRIGGER sync_action_content_items_insert AFTER INSERT ON action_content_items
BEGIN
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'action_content_items',json_array(NEW.action_id, NEW.content_item_id),
      json_object('action_id', NEW.action_id, 'content_item_id', NEW.content_item_id, 'created_at', NEW.created_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_action_content_items_update AFTER UPDATE ON action_content_items
BEGIN
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'action_content_items',json_array(NEW.action_id, NEW.content_item_id),
      json_object('action_id', NEW.action_id, 'content_item_id', NEW.content_item_id, 'created_at', NEW.created_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_action_content_items_delete AFTER DELETE ON action_content_items
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='action_content_items' AND row_key=json_array(OLD.action_id, OLD.content_item_id);
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'action_content_items',json_array(OLD.action_id, OLD.content_item_id),
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

CREATE TRIGGER sync_content_item_tags_insert AFTER INSERT ON content_item_tags
BEGIN
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'content_item_tags',json_array(NEW.content_item_id, NEW.tag_id),
      json_object('content_item_id', NEW.content_item_id, 'tag_id', NEW.tag_id, 'created_at', NEW.created_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_content_item_tags_update AFTER UPDATE ON content_item_tags
BEGIN
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'content_item_tags',json_array(NEW.content_item_id, NEW.tag_id),
      json_object('content_item_id', NEW.content_item_id, 'tag_id', NEW.tag_id, 'created_at', NEW.created_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_content_item_tags_delete AFTER DELETE ON content_item_tags
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='content_item_tags' AND row_key=json_array(OLD.content_item_id, OLD.tag_id);
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'content_item_tags',json_array(OLD.content_item_id, OLD.tag_id),
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

CREATE TRIGGER sync_action_tags_insert AFTER INSERT ON action_tags
BEGIN
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'action_tags',json_array(NEW.action_id, NEW.tag_id),
      json_object('action_id', NEW.action_id, 'tag_id', NEW.tag_id, 'created_at', NEW.created_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_action_tags_update AFTER UPDATE ON action_tags
BEGIN
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'action_tags',json_array(NEW.action_id, NEW.tag_id),
      json_object('action_id', NEW.action_id, 'tag_id', NEW.tag_id, 'created_at', NEW.created_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_action_tags_delete AFTER DELETE ON action_tags
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='action_tags' AND row_key=json_array(OLD.action_id, OLD.tag_id);
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'action_tags',json_array(OLD.action_id, OLD.tag_id),
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;

CREATE TRIGGER sync_file_assets_insert AFTER INSERT ON file_assets
BEGIN
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'file_assets',NEW.id,
      json_object('id', NEW.id, 'content_item_id', NEW.content_item_id, 'current_version_id', NEW.current_version_id, 'revision', NEW.revision, 'created_at', NEW.created_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_file_assets_update AFTER UPDATE ON file_assets
BEGIN
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'file_assets',NEW.id,
      json_object('id', NEW.id, 'content_item_id', NEW.content_item_id, 'current_version_id', NEW.current_version_id, 'revision', NEW.revision, 'created_at', NEW.created_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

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

CREATE TRIGGER sync_file_versions_insert AFTER INSERT ON file_versions
BEGIN
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'file_versions',NEW.id,
      json_object('id', NEW.id, 'asset_id', NEW.asset_id, 'blob_id', NEW.blob_id, 'version_number', NEW.version_number, 'source_version_id', NEW.source_version_id, 'file_name', NEW.file_name, 'mime_type', NEW.mime_type, 'created_at', NEW.created_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_file_versions_update AFTER UPDATE ON file_versions
BEGIN
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'file_versions',NEW.id,
      json_object('id', NEW.id, 'asset_id', NEW.asset_id, 'blob_id', NEW.blob_id, 'version_number', NEW.version_number, 'source_version_id', NEW.source_version_id, 'file_name', NEW.file_name, 'mime_type', NEW.mime_type, 'created_at', NEW.created_at)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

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

CREATE TRIGGER sync_file_blobs_insert AFTER INSERT ON file_blobs
BEGIN
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'file_blobs',NEW.id,
      json_object('id', NEW.id, 'sha256', NEW.sha256, 'byte_size', NEW.byte_size)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_file_blobs_update AFTER UPDATE ON file_blobs
BEGIN
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(NEW.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=NEW.workspace_id),seq),
      'file_blobs',NEW.id,
      json_object('id', NEW.id, 'sha256', NEW.sha256, 'byte_size', NEW.byte_size)
    FROM workspace_sync_cursor WHERE workspace_id=NEW.workspace_id;
END;

CREATE TRIGGER sync_file_blobs_delete AFTER DELETE ON file_blobs
BEGIN
  UPDATE workspace_sync_changes SET row_json=NULL WHERE workspace_id=OLD.workspace_id AND table_name='file_blobs' AND row_key=OLD.id;
  INSERT INTO workspace_sync_cursor(workspace_id,seq) VALUES(OLD.workspace_id,1)
    ON CONFLICT(workspace_id) DO UPDATE SET seq=seq+1;
  INSERT INTO workspace_sync_changes(workspace_id,seq,first_seq,table_name,row_key,row_json)
    SELECT workspace_id,seq,COALESCE((SELECT first_seq FROM workspace_sync_batch WHERE workspace_id=OLD.workspace_id),seq),
      'file_blobs',OLD.id,
      NULL
    FROM workspace_sync_cursor WHERE workspace_id=OLD.workspace_id;
END;
