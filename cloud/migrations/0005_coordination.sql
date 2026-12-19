-- Dataset operational metadata, not a Workspace business-data exemption.
CREATE TABLE cloud_writer_lease (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  dataset_id TEXT NOT NULL,
  owner_json TEXT NOT NULL CHECK(json_valid(owner_json)),
  acquired_at_ms INTEGER NOT NULL
) STRICT;
CREATE TABLE cloud_writer_retirements (
  id TEXT PRIMARY KEY NOT NULL,
  dataset_id TEXT NOT NULL,
  owner_json TEXT NOT NULL CHECK(json_valid(owner_json)),
  retired_by_json TEXT NOT NULL CHECK(json_valid(retired_by_json)),
  retired_at_ms INTEGER NOT NULL
) STRICT;
CREATE TABLE cloud_backup_operations (
  id TEXT PRIMARY KEY NOT NULL,
  dataset_id TEXT NOT NULL,
  owner_json TEXT NOT NULL CHECK(json_valid(owner_json)),
  state TEXT NOT NULL CHECK(state IN ('holding','snapshotting','copying','verifying','complete','failed','abandoned')),
  hold_active INTEGER NOT NULL CHECK(hold_active IN (0,1)),
  reserved_bytes INTEGER NOT NULL DEFAULT 0 CHECK(reserved_bytes>=0),
  volume_id TEXT NOT NULL,
  snapshot_path TEXT,
  started_at_ms INTEGER NOT NULL,
  data_as_of_ms INTEGER,
  completed_at_ms INTEGER,
  manifest_sha256 TEXT,
  database_sha256 TEXT,
  error_code TEXT,
  CHECK(hold_active=1 OR reserved_bytes=0)
) STRICT;
CREATE UNIQUE INDEX cloud_backup_one_hold ON cloud_backup_operations(hold_active) WHERE hold_active=1;
CREATE TABLE cloud_backup_catalog (
  id TEXT PRIMARY KEY NOT NULL,
  dataset_id TEXT NOT NULL,
  snapshot_path TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL DEFAULT 'complete' CHECK(state IN ('complete','deleting','deleted','invalid')),
  manifest_sha256 TEXT NOT NULL CHECK(length(manifest_sha256)=64),
  database_sha256 TEXT NOT NULL CHECK(length(database_sha256)=64),
  data_as_of_ms INTEGER NOT NULL,
  snapshot_completed_ms INTEGER NOT NULL,
  transfer_completed_ms INTEGER,
  repository_id TEXT,
  restic_snapshot_id TEXT,
  integrity_verified_ms INTEGER,
  restored_ms INTEGER,
  restore_manifest_sha256 TEXT,
  trusted INTEGER NOT NULL DEFAULT 0 CHECK(trusted IN (0,1)),
  deleted_at_ms INTEGER,
  CHECK(trusted=0 OR (restored_ms IS NOT NULL AND restore_manifest_sha256 IS NOT NULL AND restore_manifest_sha256=manifest_sha256))
) STRICT;
CREATE TABLE cloud_backup_readers (
  id TEXT PRIMARY KEY NOT NULL,
  backup_id TEXT NOT NULL REFERENCES cloud_backup_catalog(id),
  owner_json TEXT NOT NULL CHECK(json_valid(owner_json)),
  child_owner_json TEXT CHECK(child_owner_json IS NULL OR json_valid(child_owner_json)),
  state TEXT NOT NULL CHECK(state IN ('active','complete','failed','abandoned','uncertain')),
  started_at_ms INTEGER NOT NULL,
  finished_at_ms INTEGER
) STRICT;
CREATE INDEX cloud_backup_readers_active ON cloud_backup_readers(backup_id,state);
CREATE TABLE cloud_runtime_control (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  maintenance INTEGER NOT NULL DEFAULT 0 CHECK(maintenance IN (0,1)),
  reason TEXT NOT NULL DEFAULT '',
  changed_at_ms INTEGER NOT NULL DEFAULT 0
) STRICT;
INSERT INTO cloud_runtime_control(singleton) VALUES(1);

-- Operational connections can outlive an application root lease. Exclusive
-- startup/migration must see every live/unknown owner and cannot use TTL expiry.
CREATE TABLE cloud_operational_connections (
 id TEXT PRIMARY KEY NOT NULL,
 dataset_id TEXT NOT NULL,
 owner_json TEXT NOT NULL CHECK(json_valid(owner_json)),
 application_owner_token TEXT NOT NULL,
 purpose TEXT NOT NULL CHECK(purpose IN ('snapshot','gc','inspect','backup-recover','backup-export','restore-inspect')),
 state TEXT NOT NULL CHECK(state IN ('active','closed','retired')),
 started_at_ms INTEGER NOT NULL,
 finished_at_ms INTEGER,
 retired_by_json TEXT CHECK(retired_by_json IS NULL OR json_valid(retired_by_json)),
 CHECK((state='active' AND finished_at_ms IS NULL AND retired_by_json IS NULL) OR (state='closed' AND finished_at_ms IS NOT NULL AND retired_by_json IS NULL) OR (state='retired' AND finished_at_ms IS NOT NULL AND retired_by_json IS NOT NULL))
) STRICT;
CREATE INDEX cloud_operational_connections_active ON cloud_operational_connections(state,id);
