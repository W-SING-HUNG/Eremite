-- Independent Cloud foundation lineage. This file is never a Local migration.
CREATE TABLE cloud_dataset_identity (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  target TEXT NOT NULL CHECK(target = 'cloud'),
  dataset_id TEXT NOT NULL,
  schema_lineage TEXT NOT NULL CHECK(schema_lineage = 'eremite-cloud-v1'),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE cloud_schema_migrations (
  version TEXT PRIMARY KEY NOT NULL,
  checksum TEXT NOT NULL CHECK(length(checksum) = 64),
  applied_at TEXT NOT NULL
) STRICT;
