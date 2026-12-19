-- Additive Cloud-only file lineage. Foreign keys remain enabled throughout.
-- Copy dependent associations before replacing the restrictive link-only table.
CREATE TABLE content_items_v4 (
 workspace_id TEXT NOT NULL REFERENCES workspaces(id), id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN('link','file')),
 title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 500), source_url TEXT, file_asset_id TEXT,
 status TEXT NOT NULL DEFAULT 'inbox' CHECK(status IN('inbox','processed','archived')),
 project_id TEXT, folder_id TEXT, restore_folder_id TEXT, trashed_at TEXT,
 revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>=1), created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 PRIMARY KEY(workspace_id,id), CHECK(folder_id IS NULL OR project_id IS NOT NULL),
 CHECK((kind='link' AND source_url IS NOT NULL AND length(source_url) BETWEEN 1 AND 12000 AND file_asset_id IS NULL) OR (kind='file' AND source_url IS NULL AND file_asset_id IS NOT NULL)),
 FOREIGN KEY(workspace_id,project_id) REFERENCES projects(workspace_id,id),
 FOREIGN KEY(workspace_id,project_id,folder_id) REFERENCES folders(workspace_id,project_id,id) DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(workspace_id,restore_folder_id) REFERENCES folders(workspace_id,id),
 FOREIGN KEY(workspace_id,id,file_asset_id) REFERENCES file_assets(workspace_id,content_item_id,id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TABLE file_blobs (
 workspace_id TEXT NOT NULL REFERENCES workspaces(id), id TEXT NOT NULL,
 storage_key TEXT NOT NULL CHECK(length(storage_key)=64 AND storage_key NOT GLOB '*[^0-9a-f]*'),
 sha256 TEXT NOT NULL CHECK(sha256=storage_key), byte_size INTEGER NOT NULL CHECK(byte_size>=0 AND byte_size<=536870912),
 created_at INTEGER NOT NULL, unreferenced_since INTEGER,
 PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,storage_key)
) STRICT;
CREATE TABLE file_assets (
 workspace_id TEXT NOT NULL REFERENCES workspaces(id), id TEXT NOT NULL, content_item_id TEXT NOT NULL,
 current_version_id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>=1), created_at TEXT NOT NULL,
 PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,content_item_id), UNIQUE(workspace_id,content_item_id,id),
 FOREIGN KEY(workspace_id,content_item_id) REFERENCES content_items_v4(workspace_id,id) ON DELETE CASCADE,
 FOREIGN KEY(workspace_id,id,current_version_id) REFERENCES file_versions(workspace_id,asset_id,id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TABLE file_versions (
 workspace_id TEXT NOT NULL REFERENCES workspaces(id), id TEXT NOT NULL, asset_id TEXT NOT NULL, blob_id TEXT NOT NULL,
 version_number INTEGER NOT NULL CHECK(version_number>=1), source_version_id TEXT,
 file_name TEXT NOT NULL CHECK(length(file_name) BETWEEN 1 AND 255), mime_type TEXT NOT NULL,
 text_metadata TEXT, created_at TEXT NOT NULL,
 PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,asset_id,id), UNIQUE(workspace_id,asset_id,version_number),
 FOREIGN KEY(workspace_id,asset_id) REFERENCES file_assets(workspace_id,id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(workspace_id,blob_id) REFERENCES file_blobs(workspace_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(workspace_id,asset_id,source_version_id) REFERENCES file_versions(workspace_id,asset_id,id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE INDEX file_versions_asset ON file_versions(workspace_id,asset_id,version_number DESC,id);
CREATE INDEX file_versions_blob ON file_versions(workspace_id,blob_id);
CREATE INDEX file_versions_source ON file_versions(workspace_id,asset_id,source_version_id);
CREATE INDEX file_assets_current ON file_assets(workspace_id,id,current_version_id);

INSERT INTO content_items_v4(workspace_id,id,kind,title,source_url,status,project_id,folder_id,restore_folder_id,trashed_at,revision,created_at,updated_at) SELECT * FROM content_items;
CREATE TABLE action_content_items_v4 (
 workspace_id TEXT NOT NULL REFERENCES workspaces(id), action_id TEXT NOT NULL, content_item_id TEXT NOT NULL, created_at TEXT NOT NULL,
 PRIMARY KEY(workspace_id,action_id,content_item_id),
 FOREIGN KEY(workspace_id,action_id) REFERENCES actions(workspace_id,id) ON DELETE CASCADE,
 FOREIGN KEY(workspace_id,content_item_id) REFERENCES content_items_v4(workspace_id,id) ON DELETE CASCADE
) STRICT;
INSERT INTO action_content_items_v4 SELECT * FROM action_content_items;
CREATE TABLE content_item_tags_v4 (
 workspace_id TEXT NOT NULL REFERENCES workspaces(id), content_item_id TEXT NOT NULL, tag_id TEXT NOT NULL, created_at TEXT NOT NULL,
 PRIMARY KEY(workspace_id,content_item_id,tag_id),
 FOREIGN KEY(workspace_id,content_item_id) REFERENCES content_items_v4(workspace_id,id) ON DELETE CASCADE,
 FOREIGN KEY(workspace_id,tag_id) REFERENCES tags(workspace_id,id) ON DELETE CASCADE
) STRICT;
INSERT INTO content_item_tags_v4 SELECT * FROM content_item_tags;
DROP TABLE action_content_items;
DROP TABLE content_item_tags;
DROP TABLE content_items;
ALTER TABLE content_items_v4 RENAME TO content_items;
ALTER TABLE action_content_items_v4 RENAME TO action_content_items;
ALTER TABLE content_item_tags_v4 RENAME TO content_item_tags;
CREATE INDEX content_items_status_idx ON content_items(workspace_id,status,trashed_at,updated_at DESC,id DESC);
CREATE INDEX content_items_folder_idx ON content_items(workspace_id,project_id,folder_id,trashed_at,updated_at DESC,id DESC);
CREATE INDEX content_items_restore_folder_idx ON content_items(workspace_id,restore_folder_id);
CREATE INDEX action_content_items_content_idx ON action_content_items(workspace_id,content_item_id,action_id);
CREATE INDEX content_item_tags_tag_idx ON content_item_tags(workspace_id,tag_id,content_item_id);
CREATE TRIGGER content_items_workspace_immutable BEFORE UPDATE OF workspace_id ON content_items WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;
CREATE TRIGGER action_content_items_workspace_immutable BEFORE UPDATE OF workspace_id ON action_content_items WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;
CREATE TRIGGER content_item_tags_workspace_immutable BEFORE UPDATE OF workspace_id ON content_item_tags WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;
CREATE TRIGGER content_items_file_identity_immutable BEFORE UPDATE OF kind,file_asset_id ON content_items WHEN NEW.kind IS NOT OLD.kind OR NEW.file_asset_id IS NOT OLD.file_asset_id BEGIN SELECT RAISE(ABORT,'file_content_identity_immutable'); END;

CREATE TRIGGER file_assets_file_content BEFORE INSERT ON file_assets BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM content_items WHERE workspace_id=NEW.workspace_id AND id=NEW.content_item_id AND kind='file') THEN RAISE(ABORT,'file_content_required') END;
END;
CREATE TRIGGER file_assets_identity_immutable BEFORE UPDATE OF workspace_id,id,content_item_id ON file_assets WHEN NEW.workspace_id IS NOT OLD.workspace_id OR NEW.id IS NOT OLD.id OR NEW.content_item_id IS NOT OLD.content_item_id BEGIN SELECT RAISE(ABORT,'file_asset_identity_immutable'); END;
CREATE TRIGGER file_versions_immutable BEFORE UPDATE ON file_versions BEGIN SELECT RAISE(ABORT,'file_version_immutable'); END;
CREATE TRIGGER file_blobs_identity_immutable BEFORE UPDATE OF workspace_id,id,storage_key,sha256,byte_size ON file_blobs WHEN NEW.workspace_id IS NOT OLD.workspace_id OR NEW.id IS NOT OLD.id OR NEW.storage_key IS NOT OLD.storage_key OR NEW.sha256 IS NOT OLD.sha256 OR NEW.byte_size IS NOT OLD.byte_size BEGIN SELECT RAISE(ABORT,'file_blob_identity_immutable'); END;
CREATE TABLE file_operations (
 workspace_id TEXT NOT NULL REFERENCES workspaces(id), id TEXT NOT NULL,
 idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 1 AND 128), binding_sha256 TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN('upload','replace','text','restore')),
 state TEXT NOT NULL CHECK(state IN('receiving','staged','publishing','committed','failed','cancelled','reconciled')),
 content_id TEXT NOT NULL, asset_id TEXT NOT NULL, expected_version_id TEXT,
 file_name TEXT NOT NULL, title TEXT NOT NULL, project_id TEXT, folder_id TEXT,
 declared_size INTEGER, expected_sha256 TEXT, reserved_bytes INTEGER NOT NULL CHECK(reserved_bytes>=0),
 received_bytes INTEGER NOT NULL DEFAULT 0 CHECK(received_bytes>=0), staged_sha256 TEXT, published_sha256 TEXT,
 owner_token TEXT NOT NULL, owner_pid INTEGER NOT NULL, owner_identity TEXT NOT NULL,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, result_json TEXT, error_code TEXT,
 PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,idempotency_key),
 CHECK(declared_size IS NULL OR declared_size BETWEEN 0 AND 536870912),
 -- Operation targets are historical snapshots, not live authorization/FK
 -- pointers: every admission/publication resolves them through owner services.
 -- Otherwise completed upload history would prohibit legal Folder moves.
 CHECK(folder_id IS NULL OR project_id IS NOT NULL)
) STRICT;
CREATE INDEX file_operations_state ON file_operations(state,workspace_id,created_at);
CREATE INDEX file_operations_publication ON file_operations(workspace_id,published_sha256,state);
CREATE TRIGGER file_operations_workspace_immutable BEFORE UPDATE OF workspace_id ON file_operations WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;
CREATE TABLE file_workspace_quotas (
 workspace_id TEXT PRIMARY KEY NOT NULL REFERENCES workspaces(id), byte_limit INTEGER NOT NULL DEFAULT 10737418240 CHECK(byte_limit>=0), updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE file_gc_orphans (
 workspace_id TEXT NOT NULL REFERENCES workspaces(id), storage_key TEXT NOT NULL CHECK(length(storage_key)=64 AND storage_key NOT GLOB '*[^0-9a-f]*'),
 byte_size INTEGER NOT NULL CHECK(byte_size>=0), first_observed_at INTEGER NOT NULL,
 PRIMARY KEY(workspace_id,storage_key)
) STRICT;
CREATE TRIGGER file_workspace_quotas_workspace_immutable BEFORE UPDATE OF workspace_id ON file_workspace_quotas WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;
CREATE TRIGGER file_gc_orphans_workspace_immutable BEFORE UPDATE OF workspace_id ON file_gc_orphans WHEN NEW.workspace_id IS NOT OLD.workspace_id BEGIN SELECT RAISE(ABORT,'workspace_immutable'); END;
