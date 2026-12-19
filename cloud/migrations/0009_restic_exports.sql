CREATE UNIQUE INDEX cloud_backup_catalog_export_identity ON cloud_backup_catalog(id,dataset_id,manifest_sha256,database_sha256,data_as_of_ms);
CREATE TABLE cloud_backup_exports (
 id TEXT PRIMARY KEY NOT NULL,
 backup_id TEXT NOT NULL REFERENCES cloud_backup_catalog(id),
 dataset_id TEXT NOT NULL,
 repository_id TEXT NOT NULL CHECK(length(repository_id)=64 AND repository_id NOT GLOB '*[^0-9a-f]*'),
 location_sha256 TEXT NOT NULL CHECK(length(location_sha256)=64 AND location_sha256 NOT GLOB '*[^0-9a-f]*'),
 restic_snapshot_id TEXT NOT NULL CHECK(length(restic_snapshot_id)=64 AND restic_snapshot_id NOT GLOB '*[^0-9a-f]*'),
 manifest_sha256 TEXT NOT NULL CHECK(length(manifest_sha256)=64 AND manifest_sha256 NOT GLOB '*[^0-9a-f]*'),
 database_sha256 TEXT NOT NULL CHECK(length(database_sha256)=64 AND database_sha256 NOT GLOB '*[^0-9a-f]*'),
 data_as_of_ms INTEGER NOT NULL,
 confirmed_at_ms INTEGER NOT NULL,
 read_data_verified_ms INTEGER,
 restored_ms INTEGER,
 restore_manifest_sha256 TEXT CHECK(restore_manifest_sha256 IS NULL OR (length(restore_manifest_sha256)=64 AND restore_manifest_sha256 NOT GLOB '*[^0-9a-f]*')),
 restore_instance_id TEXT CHECK(restore_instance_id IS NULL OR (length(restore_instance_id)=36 AND restore_instance_id NOT GLOB '*[^0-9a-f-]*')),
 restore_import_id TEXT,
 restore_evidence_sha256 TEXT CHECK(restore_evidence_sha256 IS NULL OR (length(restore_evidence_sha256)=64 AND restore_evidence_sha256 NOT GLOB '*[^0-9a-f]*')),
 trusted INTEGER NOT NULL DEFAULT 0 CHECK(trusted IN (0,1)),
 state TEXT NOT NULL DEFAULT 'complete' CHECK(state IN ('complete','deleting','deleted','invalid')),
 deleted_at_ms INTEGER,
 UNIQUE(repository_id,location_sha256,restic_snapshot_id),
 FOREIGN KEY(restore_import_id,id) REFERENCES cloud_backup_repository_imports(id,export_id),
 FOREIGN KEY(backup_id,dataset_id,manifest_sha256,database_sha256,data_as_of_ms) REFERENCES cloud_backup_catalog(id,dataset_id,manifest_sha256,database_sha256,data_as_of_ms),
 CHECK(trusted=0 OR (read_data_verified_ms IS NOT NULL AND restored_ms IS NOT NULL AND restore_manifest_sha256 IS NOT NULL AND restore_manifest_sha256=manifest_sha256 AND restore_evidence_sha256 IS NOT NULL AND restore_instance_id IS NOT NULL AND restore_import_id IS NOT NULL))
) STRICT;
-- A copied repository ID at a different local location cannot inherit health.
CREATE TABLE cloud_backup_repository_status (
 repository_id TEXT NOT NULL CHECK(length(repository_id)=64 AND repository_id NOT GLOB '*[^0-9a-f]*'),
 location_sha256 TEXT NOT NULL CHECK(length(location_sha256)=64 AND location_sha256 NOT GLOB '*[^0-9a-f]*'),
 attempted_at_ms INTEGER NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('running','verified','failed')),
 full_read_verified_ms INTEGER,
 error_code TEXT,
 PRIMARY KEY(repository_id,location_sha256),
 CHECK(state<>'verified' OR full_read_verified_ms IS NOT NULL)
) STRICT;
ALTER TABLE cloud_backup_readers ADD COLUMN repository_id TEXT;
ALTER TABLE cloud_backup_readers ADD COLUMN location_sha256 TEXT;
ALTER TABLE cloud_backup_readers ADD COLUMN reader_kind TEXT NOT NULL DEFAULT 'file-copy' CHECK(reader_kind IN ('file-copy','restic','retention'));

CREATE UNIQUE INDEX cloud_backup_exports_dataset_identity ON cloud_backup_exports(id,dataset_id);
CREATE TABLE cloud_backup_repository_imports (
 id TEXT PRIMARY KEY NOT NULL,
 export_id TEXT NOT NULL,
 dataset_id TEXT NOT NULL,
 snapshot_store_id TEXT NOT NULL,
 snapshot_store_location_sha256 TEXT NOT NULL CHECK(length(snapshot_store_location_sha256)=64 AND snapshot_store_location_sha256 NOT GLOB '*[^0-9a-f]*'),
 command_id TEXT NOT NULL,
 command_log_sha256 TEXT NOT NULL CHECK(length(command_log_sha256)=64 AND command_log_sha256 NOT GLOB '*[^0-9a-f]*'),
 completed_at_ms INTEGER NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('complete','invalid')),
 UNIQUE(id,export_id),
 FOREIGN KEY(export_id,dataset_id) REFERENCES cloud_backup_exports(id,dataset_id)
) STRICT;
CREATE TRIGGER cloud_backup_export_identity_immutable BEFORE UPDATE OF id,backup_id,dataset_id,repository_id,location_sha256,restic_snapshot_id,manifest_sha256,database_sha256,data_as_of_ms ON cloud_backup_exports
 WHEN NEW.id IS NOT OLD.id OR NEW.backup_id IS NOT OLD.backup_id OR NEW.dataset_id IS NOT OLD.dataset_id OR NEW.repository_id IS NOT OLD.repository_id OR NEW.location_sha256 IS NOT OLD.location_sha256 OR NEW.restic_snapshot_id IS NOT OLD.restic_snapshot_id OR NEW.manifest_sha256 IS NOT OLD.manifest_sha256 OR NEW.database_sha256 IS NOT OLD.database_sha256 OR NEW.data_as_of_ms IS NOT OLD.data_as_of_ms
 BEGIN SELECT RAISE(ABORT,'backup_export_identity_immutable'); END;
