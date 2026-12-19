-- Independent Cloud business lineage. Identity owns workspaces and memberships.
CREATE TABLE projects (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  id TEXT NOT NULL,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
  name_key TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '' CHECK(length(description) <= 2000),
  color TEXT,
  pinned_at TEXT,
  archived_at TEXT,
  trashed_at TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id,id),
  UNIQUE(workspace_id,name_key)
) STRICT;
CREATE TABLE folders (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  parent_id TEXT,
  restore_parent_id TEXT,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 255),
  name_key TEXT NOT NULL,
  trashed_at TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id,id),
  UNIQUE(workspace_id,project_id,id),
  CHECK(parent_id IS NULL OR parent_id <> id),
  FOREIGN KEY(workspace_id,project_id) REFERENCES projects(workspace_id,id),
  FOREIGN KEY(workspace_id,project_id,parent_id) REFERENCES folders(workspace_id,project_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY(workspace_id,restore_parent_id) REFERENCES folders(workspace_id,id)
) STRICT;
CREATE UNIQUE INDEX folders_live_root_name_uq ON folders(workspace_id,project_id,name_key) WHERE parent_id IS NULL AND trashed_at IS NULL;
CREATE UNIQUE INDEX folders_live_child_name_uq ON folders(workspace_id,project_id,parent_id,name_key) WHERE parent_id IS NOT NULL AND trashed_at IS NULL;
CREATE INDEX folders_children_idx ON folders(workspace_id,project_id,parent_id,trashed_at,name_key,id);
CREATE INDEX folders_restore_parent_idx ON folders(workspace_id,restore_parent_id);
CREATE TABLE content_items (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind = 'link'),
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 500),
  source_url TEXT NOT NULL CHECK(length(source_url) BETWEEN 1 AND 12000),
  status TEXT NOT NULL DEFAULT 'inbox' CHECK(status IN ('inbox','processed','archived')),
  project_id TEXT,
  folder_id TEXT,
  restore_folder_id TEXT,
  trashed_at TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id,id),
  CHECK(folder_id IS NULL OR project_id IS NOT NULL),
  FOREIGN KEY(workspace_id,project_id) REFERENCES projects(workspace_id,id),
  FOREIGN KEY(workspace_id,project_id,folder_id) REFERENCES folders(workspace_id,project_id,id) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY(workspace_id,restore_folder_id) REFERENCES folders(workspace_id,id)
) STRICT;
CREATE TABLE actions (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  id TEXT NOT NULL,
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 500),
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','active','done','cancelled','archived')),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high')),
  due_date TEXT,
  project_id TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  completed_at TEXT,
  trashed_at TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id,id),
  FOREIGN KEY(workspace_id,project_id) REFERENCES projects(workspace_id,id)
) STRICT;
CREATE TABLE tags (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  id TEXT NOT NULL,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 64),
  name_key TEXT NOT NULL,
  color TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id,id),
  UNIQUE(workspace_id,name_key)
) STRICT;
CREATE TABLE action_content_items (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  action_id TEXT NOT NULL,
  content_item_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id,action_id,content_item_id),
  FOREIGN KEY(workspace_id,action_id) REFERENCES actions(workspace_id,id) ON DELETE CASCADE,
  FOREIGN KEY(workspace_id,content_item_id) REFERENCES content_items(workspace_id,id) ON DELETE CASCADE
) STRICT;
CREATE TABLE content_item_tags (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  content_item_id TEXT NOT NULL,
  tag_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id,content_item_id,tag_id),
  FOREIGN KEY(workspace_id,content_item_id) REFERENCES content_items(workspace_id,id) ON DELETE CASCADE,
  FOREIGN KEY(workspace_id,tag_id) REFERENCES tags(workspace_id,id) ON DELETE CASCADE
) STRICT;
CREATE TABLE action_tags (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  action_id TEXT NOT NULL,
  tag_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id,action_id,tag_id),
  FOREIGN KEY(workspace_id,action_id) REFERENCES actions(workspace_id,id) ON DELETE CASCADE,
  FOREIGN KEY(workspace_id,tag_id) REFERENCES tags(workspace_id,id) ON DELETE CASCADE
) STRICT;
CREATE INDEX projects_lifecycle_idx ON projects(workspace_id,trashed_at,archived_at,pinned_at DESC,updated_at DESC,id DESC);
CREATE INDEX content_items_status_idx ON content_items(workspace_id,status,trashed_at,updated_at DESC,id DESC);
CREATE INDEX content_items_folder_idx ON content_items(workspace_id,project_id,folder_id,trashed_at,updated_at DESC,id DESC);
CREATE INDEX content_items_restore_folder_idx ON content_items(workspace_id,restore_folder_id);
CREATE INDEX actions_project_idx ON actions(workspace_id,project_id,trashed_at,updated_at DESC,id DESC);
CREATE INDEX action_content_items_content_idx ON action_content_items(workspace_id,content_item_id,action_id);
CREATE INDEX content_item_tags_tag_idx ON content_item_tags(workspace_id,tag_id,content_item_id);
CREATE INDEX action_tags_tag_idx ON action_tags(workspace_id,tag_id,action_id);
CREATE TRIGGER folders_reject_insert_cycle BEFORE INSERT ON folders WHEN NEW.parent_id IS NOT NULL BEGIN
  SELECT CASE WHEN EXISTS (WITH RECURSIVE ancestors(id) AS (
    SELECT NEW.parent_id UNION SELECT f.parent_id FROM folders f JOIN ancestors a ON f.id=a.id WHERE f.workspace_id=NEW.workspace_id AND f.parent_id IS NOT NULL
  ) SELECT 1 FROM ancestors WHERE id=NEW.id) THEN RAISE(ABORT,'folder_cycle') END;
END;
CREATE TRIGGER folders_reject_update_cycle BEFORE UPDATE OF parent_id ON folders WHEN NEW.parent_id IS NOT NULL AND NEW.parent_id IS NOT OLD.parent_id BEGIN
  SELECT CASE WHEN EXISTS (WITH RECURSIVE ancestors(id) AS (
    SELECT NEW.parent_id UNION SELECT f.parent_id FROM folders f JOIN ancestors a ON f.id=a.id WHERE f.workspace_id=NEW.workspace_id AND f.parent_id IS NOT NULL
  ) SELECT 1 FROM ancestors WHERE id=OLD.id) THEN RAISE(ABORT,'folder_cycle') END;
END;
CREATE TRIGGER projects_workspace_immutable BEFORE UPDATE OF workspace_id ON projects WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;
CREATE TRIGGER folders_workspace_immutable BEFORE UPDATE OF workspace_id ON folders WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;
CREATE TRIGGER content_items_workspace_immutable BEFORE UPDATE OF workspace_id ON content_items WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;
CREATE TRIGGER actions_workspace_immutable BEFORE UPDATE OF workspace_id ON actions WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;
CREATE TRIGGER tags_workspace_immutable BEFORE UPDATE OF workspace_id ON tags WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;
CREATE TRIGGER action_content_items_workspace_immutable BEFORE UPDATE OF workspace_id ON action_content_items WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;
CREATE TRIGGER content_item_tags_workspace_immutable BEFORE UPDATE OF workspace_id ON content_item_tags WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;
CREATE TRIGGER action_tags_workspace_immutable BEFORE UPDATE OF workspace_id ON action_tags WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;
