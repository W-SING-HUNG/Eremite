-- Restoration access is an explicit stopped-Host operational ceremony.
CREATE TABLE identity_restore_settlements (
 restore_id TEXT PRIMARY KEY NOT NULL REFERENCES identity_restore_quarantine(restore_id),
 version INTEGER NOT NULL CHECK(version=1), details_json TEXT NOT NULL,
 settled_at INTEGER NOT NULL
) STRICT;
CREATE TABLE identity_restore_releases (
 restore_id TEXT PRIMARY KEY NOT NULL REFERENCES identity_restore_quarantine(restore_id),
 certificate_json TEXT NOT NULL, key_id TEXT NOT NULL,
 mac TEXT NOT NULL CHECK(length(mac)=64), released_at INTEGER NOT NULL
) STRICT;
CREATE TABLE identity_restore_release_audit (
 id INTEGER PRIMARY KEY, restore_id TEXT NOT NULL, event TEXT NOT NULL,
 reason TEXT NOT NULL, occurred_at INTEGER NOT NULL
) STRICT;
CREATE TABLE identity_primary_retirements (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),restore_id TEXT NOT NULL,
 target_root_sha256 TEXT NOT NULL,retired_at INTEGER NOT NULL
) STRICT;
