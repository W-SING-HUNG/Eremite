-- Operational recovery health. No Workspace business ownership exceptions.
CREATE TABLE cloud_backup_repository_health (
 repository_id TEXT PRIMARY KEY NOT NULL CHECK(length(repository_id)=64),
 attempted_at_ms INTEGER NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('running','verified','failed')),
 full_read_verified_ms INTEGER,
 error_code TEXT,
 CHECK(state<>'verified' OR full_read_verified_ms IS NOT NULL)
) STRICT;
CREATE TABLE cloud_restoration_identity (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 instance_id TEXT NOT NULL,
 source_backup_id TEXT NOT NULL,
 source_manifest_sha256 TEXT NOT NULL CHECK(length(source_manifest_sha256)=64),
 restored_at_ms INTEGER NOT NULL,
 application_artifact_sha256 TEXT NOT NULL CHECK(length(application_artifact_sha256)=64)
) STRICT;
ALTER TABLE cloud_backup_catalog ADD COLUMN restore_instance_id TEXT;
ALTER TABLE cloud_backup_catalog ADD COLUMN restore_duration_ms INTEGER CHECK(restore_duration_ms IS NULL OR restore_duration_ms>=0);
ALTER TABLE cloud_backup_catalog ADD COLUMN restore_evidence_sha256 TEXT;
ALTER TABLE cloud_backup_readers ADD COLUMN reserved_bytes INTEGER NOT NULL DEFAULT 0 CHECK(reserved_bytes>=0);
ALTER TABLE cloud_backup_readers ADD COLUMN volume_id TEXT;
