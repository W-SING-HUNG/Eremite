import {
  constants, closeSync, copyFileSync, existsSync, fstatSync, fsyncSync, lstatSync,
  linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readSync, realpathSync,
  renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync, backup } from "node:sqlite";
import { createCloudCoordination } from "./coordination.mjs";
import { validateCloudConfiguration, runtimeError } from "../../src/platform/runtime/target.mjs";

const LINEAGE = "eremite-cloud-v1";
const MARKER = ".eremite-root.json";
const DATABASE = "cloud.sqlite";
const LEASE = ".eremite-cloud-lease.json";
const GATE = ".eremite-cloud-gate.json";
const EVIDENCE = ".eremite-cloud-recovery";
const TEMPORARY = ".eremite-cloud-tmp";
const FILE_GROUP = [MARKER, DATABASE, DATABASE + "-wal", DATABASE + "-shm", DATABASE + "-journal"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const defaultMigrations = fileURLToPath(new URL("../migrations/", import.meta.url));
const sqliteVersion = process.versions.sqlite;
const runtimeHandles = new WeakSet();
const controlledDatabases = new WeakSet();
const fail = (code) => { throw runtimeError(code); };
const digest = (value) => createHash("sha256").update(value).digest("hex");
const equalPath = (a, b) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
const present = (filename) => { try { return lstatSync(filename); } catch (error) { if (error.code === "ENOENT") return null; throw error; } };
const json = (filename) => { const info = assertFile(filename); if (info.size > 1024 * 1024) fail("cloud_metadata_too_large"); try { return JSON.parse(readFileSync(filename, "utf8")); } catch { fail("cloud_metadata_invalid"); } };
function fileDigest(filename) {
  const handle = openSync(filename, "r");
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try { for (;;) { const count = readSync(handle, buffer, 0, buffer.length, null); if (count === 0) break; hash.update(buffer.subarray(0, count)); } }
  finally { closeSync(handle); }
  return hash.digest("hex");
}
function configureConnection(database) {
  database.exec("PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 0;");
  if (database.prepare("PRAGMA foreign_keys").get().foreign_keys !== 1) fail("cloud_foreign_keys_unavailable");
}

function assertFile(filename) {
  const info = lstatSync(filename);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) fail("cloud_unsafe_file");
  return info;
}

function assertDirectory(filename) {
  const info = lstatSync(filename);
  if (!info.isDirectory() || info.isSymbolicLink()) fail("cloud_unsafe_directory");
  return info;
}

function checkedDirectory(filename) {
  if (!path.isAbsolute(filename) || filename.includes("\0") || /^(?:\\\\|\/\/)/u.test(filename)) fail("cloud_root_path_invalid");
  if (filename.split(/[\\/]/u).some((part) => part === "." || part === "..")) fail("cloud_root_path_invalid");
  if (process.platform === "win32" && (!/^[a-z]:[\\/]/iu.test(filename) || filename.slice(2).includes(":") || filename.split(/[\\/]/u).some((part) => /[ .]$/u.test(part)))) fail("cloud_root_path_invalid");
  const absolute = path.resolve(filename);
  if (equalPath(absolute, path.parse(absolute).root)) fail("cloud_root_path_invalid");
  for (let current = absolute;; current = path.dirname(current)) {
    assertDirectory(current);
    if (path.dirname(current) === current) break;
  }
  for (let ancestor = path.dirname(absolute);; ancestor = path.dirname(ancestor)) {
    if (["app.sqlite", "cloud.sqlite", ".eremite-root.json", ".eremite-cloud-recovery"].some(name => present(path.join(ancestor, name)))) fail("cloud_local_path_overlap");
    if (path.dirname(ancestor) === ancestor) break;
  }
  const real = realpathSync(absolute);
  if (!equalPath(real, absolute)) fail("cloud_unsafe_directory");
  return real;
}

function overlaps(first, second) {
  const a = process.platform === "win32" ? first.toLowerCase() : first;
  const b = process.platform === "win32" ? second.toLowerCase() : second;
  const relation = path.relative(a, b);
  return relation === "" || (!relation.startsWith(".." + path.sep) && relation !== ".." && !path.isAbsolute(relation));
}

function configuration() {
  const config = validateCloudConfiguration();
  const dataDirectory = checkedDirectory(config.dataDirectory);
  for (const protectedRoot of config.protectedLocalRoots) {
    const absolute = path.resolve(protectedRoot);
    const real = existsSync(absolute) ? realpathSync(absolute) : absolute;
    if (overlaps(dataDirectory, real) || overlaps(real, dataDirectory)) fail("cloud_local_path_overlap");
  }
  if (!UUID.test(config.datasetId)) fail("cloud_dataset_id_invalid");
  return Object.freeze({ ...config, dataDirectory });
}

function syncDirectory(directory) {
  let handle;
  try { handle = openSync(directory, "r"); fsyncSync(handle); return true; }
  catch (error) {
    if (process.platform === "win32" && ["EPERM", "EISDIR", "EACCES", "EINVAL"].includes(error.code)) return false;
    throw error;
  } finally { if (handle !== undefined) closeSync(handle); }
}

function writeNewJson(filename, value) {
  const handle = openSync(filename, "wx", 0o600);
  try { writeFileSync(handle, JSON.stringify(value, null, 2) + "\n", "utf8"); fsyncSync(handle); } finally { closeSync(handle); }
}

function readMarker(config) {
  const filename = path.join(config.dataDirectory, MARKER);
  if (!present(filename)) fail("cloud_marker_missing");
  const marker = json(filename);
  if (!marker || Object.keys(marker).sort().join(",") !== "datasetId,formatVersion,schemaLineage,target"
      || marker.formatVersion !== 1 || marker.target !== "cloud" || marker.datasetId !== config.datasetId || marker.schemaLineage !== LINEAGE) fail("cloud_marker_mismatch");
  return marker;
}

// The cache lives only for one API call. Every cold invocation still hashes all
// retained evidence; unchanged groups are not rehashed at each source recheck.
function inspectEvidence(config, verified = new Map(), onlyName) {
  const directory = path.join(config.dataDirectory, EVIDENCE);
  if (!present(directory)) { if (onlyName !== undefined) fail("cloud_recovery_evidence_incomplete"); return []; }
  assertDirectory(directory);
  const operations = [];
  for (const name of onlyName === undefined ? readdirSync(directory) : [onlyName]) {
    if (!UUID.test(name)) fail("cloud_unknown_recovery_entry");
    const operationDirectory = path.join(directory, name);
    assertDirectory(operationDirectory);
    const entries = readdirSync(operationDirectory);
    if (!entries.includes("operation.json")) fail("cloud_recovery_evidence_incomplete");
    const fingerprint = JSON.stringify(entries.slice().sort().map((entry) => {
      if (![...FILE_GROUP, "operation.json", "manifest.json", "complete.json", "settled.json", "retired-lease.json"].includes(entry)) fail("cloud_unknown_recovery_entry");
      const info = assertFile(path.join(operationDirectory, entry));
      return [entry, String(info.dev), String(info.ino), info.size, info.mtimeMs, info.ctimeMs, info.nlink, info.mode];
    }));
    const prior = verified.get(operationDirectory);
    if (prior?.fingerprint === fingerprint) { operations.push(prior.operation); continue; }
    const operation = json(path.join(operationDirectory, "operation.json"));
    if (operation.formatVersion !== 1 || operation.datasetId !== config.datasetId || !["recovery", "initialization", "lease-retirement"].includes(operation.kind)) fail("cloud_recovery_identity_mismatch");
    const completePath = path.join(operationDirectory, "complete.json");
    if (present(completePath)) {
      const manifestPath = path.join(operationDirectory, "manifest.json");
      const complete = json(completePath);
      if (!present(manifestPath) || complete.manifestSha256 !== fileDigest(manifestPath)) fail("cloud_recovery_evidence_changed");
      const manifest = json(manifestPath);
      if (manifest.datasetId !== config.datasetId || !Array.isArray(manifest.files)) fail("cloud_recovery_identity_mismatch");
      const actualFiles = entries.filter((entry) => [...FILE_GROUP, "retired-lease.json"].includes(entry)).sort();
      const declaredFiles = manifest.files.map((file) => file.name).sort();
      if (new Set(declaredFiles).size !== declaredFiles.length || JSON.stringify(actualFiles) !== JSON.stringify(declaredFiles)) fail("cloud_recovery_evidence_changed");
      if (operation.kind === "recovery" && (!declaredFiles.includes(MARKER) || !declaredFiles.includes(DATABASE))) fail("cloud_recovery_evidence_incomplete");
      for (const file of manifest.files) {
        if (![...FILE_GROUP, "retired-lease.json"].includes(file.name) || file.byteSize !== assertFile(path.join(operationDirectory, file.name)).size
            || file.sha256 !== fileDigest(path.join(operationDirectory, file.name))) fail("cloud_recovery_evidence_changed");
      }
    }
    if (entries.includes("settled.json")) {
      const settled = json(path.join(operationDirectory, "settled.json"));
      if (operation.kind !== "initialization" || settled.formatVersion !== 1 || settled.datasetId !== config.datasetId || settled.state !== "published" || !/^[0-9a-f]{64}$/u.test(settled.databaseSha256 ?? "")) fail("cloud_recovery_identity_mismatch");
    }
    const validated = { directory: operationDirectory, ...operation, settled: entries.includes("settled.json") };
    verified.set(operationDirectory, { fingerprint, operation: validated });
    operations.push(validated);
  }
  return operations;
}

function inspectRoot(config, { requireDatabase = true, evidenceCache } = {}) {
  if (!equalPath(checkedDirectory(config.dataDirectory), config.dataDirectory)) fail("cloud_root_changed");
  readMarker(config);
  for (const name of readdirSync(config.dataDirectory)) {
    if (![...FILE_GROUP, LEASE, GATE, EVIDENCE, TEMPORARY, "files"].includes(name)) fail("cloud_unknown_root_entry");
    if (name === "files" || name === TEMPORARY) { const info=assertDirectory(path.join(config.dataDirectory, name)); if(name===TEMPORARY && process.platform!=="win32" && (info.mode&0o077)!==0)fail("cloud_temporary_permissions_required"); }
    else if (name !== EVIDENCE) assertFile(path.join(config.dataDirectory, name));
  }
  const operations = inspectEvidence(config, evidenceCache);
  const databaseInfo = present(path.join(config.dataDirectory, DATABASE));
  if (requireDatabase && !databaseInfo) fail("cloud_not_initialized");
  if (!databaseInfo && FILE_GROUP.slice(2).some((name) => present(path.join(config.dataDirectory, name)))) fail("cloud_orphan_sqlite_state");
  return operations;
}

function processIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { state: "unknown" };
  if (process.platform === "linux") {
    try {
      const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      const source = readFileSync("/proc/" + pid + "/stat", "utf8");
      const tail = source.slice(source.lastIndexOf(")") + 2).split(" ");
      return { state: "live", identity: boot + ":" + tail[19] };
    } catch (error) {
      if(error.code!=='ENOENT')return{state:'unknown'};
      // hidepid can hide a living cross-UID process. Only ESRCH proves death.
      try{process.kill(pid,0);return{state:'unknown'};}catch(probe){return{state:probe.code==='ESRCH'?'dead':'unknown'};}
    }
  }
  if (process.platform === "win32") {
    try {
      const executable = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const output = execFileSync(executable, ["-NoProfile", "-NonInteractive", "-Command",
        "try { $p=[System.Diagnostics.Process]::GetProcessById(" + pid + "); $p.StartTime.ToUniversalTime().Ticks.ToString() } catch [System.ArgumentException] { 'missing' } catch { 'unknown' }"],
        { encoding: "utf8", windowsHide: true, timeout: 10000, stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (output === "missing") return { state: "dead" };
      return /^\d+$/u.test(output) ? { state: "live", identity: output } : { state: "unknown" };
    } catch { return { state: "unknown" }; }
  }
  return { state: "unknown" };
}

function applicationDescriptor(value){
  if(value===undefined||value===null)return null;
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!['artifactSha256','sourceSha256','cloudLockSha256','node','openssl','sqlite'].includes(key)))fail('cloud_application_identity_invalid');
  if(['artifactSha256','sourceSha256','cloudLockSha256'].some(key=>!/^[0-9a-f]{64}$/u.test(value[key]??''))||['node','openssl','sqlite'].some(key=>typeof value[key]!=='string'||!/^\d+\.\d+\.\d+/u.test(value[key])))fail('cloud_application_identity_invalid');
  return Object.freeze({...value});
}
function newOwner(config, role = "operational", applicationIdentity=null) {
  const identity = processIdentity(process.pid);
  if (identity.state !== "live") fail("cloud_owner_identity_unavailable");
  return { formatVersion: 1, datasetId: config.datasetId, token: randomUUID(), pid: process.pid, processIdentity: identity.identity, role, ...(applicationIdentity?{applicationIdentity}:{}), createdAt: new Date().toISOString() };
}

function ownerState(owner, config) {
  if (!owner || owner.formatVersion !== 1 || owner.datasetId !== config.datasetId || !UUID.test(owner.token ?? "") || typeof owner.processIdentity !== "string") return "unknown";
  if (process.platform === "win32" && !/^[0-9]{16,20}$/u.test(owner.processIdentity)) return "unknown";
  if (process.platform === "linux" && !/^[0-9a-f-]{36}:[0-9]+$/u.test(owner.processIdentity)) return "unknown";
  const actual = processIdentity(owner.pid);
  if (actual.state === "dead") return "dead";
  if (actual.state !== "live") return "unknown";
  return actual.identity === owner.processIdentity ? "live" : "dead";
}

function operationDirectory(config, kind) {
  const parent = path.join(config.dataDirectory, EVIDENCE);
  if (!present(parent)) mkdirSync(parent, { mode: 0o700 });
  assertDirectory(parent);
  const directory = path.join(parent, randomUUID());
  mkdirSync(directory, { mode: 0o700 });
  writeNewJson(path.join(directory, "operation.json"), { formatVersion: 1, kind, datasetId: config.datasetId, createdAt: new Date().toISOString() });
  syncDirectory(directory); syncDirectory(parent); syncDirectory(config.dataDirectory);
  return directory;
}

function acquireLease(config, role = "maintenance", applicationIdentity=null) {
  const gatePath = path.join(config.dataDirectory, GATE);
  const owner = newOwner(config, role, applicationIdentity);
  try { writeNewJson(gatePath, owner); } catch (error) { if (error.code === "EEXIST") fail("cloud_recovery_gate_busy"); throw error; }
  const leasePath = path.join(config.dataDirectory, LEASE);
  try {
    if (present(leasePath)) {
      const previous = json(leasePath);
      const state = ownerState(previous, config);
      if (state !== "dead") fail(state === "live" ? "cloud_root_busy" : "cloud_owner_unknown");
      const directory = operationDirectory(config, "lease-retirement");
      if (json(leasePath).token !== previous.token) fail("cloud_lease_changed");
      // Preserve the dead owner's entire record; a time-out never permits retirement.
      renameSync(leasePath, path.join(directory, "retired-lease.json"));
      const manifest = { formatVersion: 1, datasetId: config.datasetId, files: [{ name: "retired-lease.json", byteSize: statSync(path.join(directory, "retired-lease.json")).size, sha256: fileDigest(path.join(directory, "retired-lease.json")) }] };
      writeNewJson(path.join(directory, "manifest.json"), manifest);
      writeNewJson(path.join(directory, "complete.json"), { manifestSha256: fileDigest(path.join(directory, "manifest.json")) });
      syncDirectory(directory); syncDirectory(config.dataDirectory);
    }
    writeNewJson(leasePath, owner);
    syncDirectory(config.dataDirectory);
    let released = false;
    return { owner, close() {
      if (released) return;
      if (json(leasePath).token !== owner.token) fail("cloud_lease_changed");
      unlinkSync(leasePath);
      syncDirectory(config.dataDirectory);
      released = true;
    } };
  } finally {
    if (present(gatePath) && json(gatePath).token === owner.token) unlinkSync(gatePath);
  }
}

function migrations(options = {}) {
  if (Object.keys(options).some((key) => key !== "migrationDirectory")) fail("cloud_option_invalid");
  const directory = checkedDirectory(options.migrationDirectory ?? defaultMigrations);
  const names = readdirSync(directory).sort();
  if (names.length === 0 || names[0] !== "0001_foundation.sql" || names.some((name) => !/^\d{4}_[a-z0-9_]+\.sql$/u.test(name))) fail("cloud_migration_set_invalid");
  return names.map((name, index) => {
    if (Number(name.slice(0, 4)) !== index + 1) fail("cloud_migration_set_invalid");
    const filename = path.join(directory, name);
    assertFile(filename);
    const source = readFileSync(filename, "utf8");
    return { name, source, checksum: digest(source) };
  });
}

function sourceGroup(config) {
  return FILE_GROUP.filter((name) => present(path.join(config.dataDirectory, name))).map((name) => {
    const filename = path.join(config.dataDirectory, name);
    const info = assertFile(filename);
    return { name, byteSize: info.size, sha256: fileDigest(filename), ino: String(info.ino), dev: String(info.dev) };
  });
}

function sameGroup(config, group, evidenceCache) {
  inspectRoot(config, { evidenceCache });
  if (JSON.stringify(sourceGroup(config)) !== JSON.stringify(group)) fail("cloud_source_changed");
}

function copyGroup(config, group, directory, { includeShm = true } = {}) {
  for (const item of group) {
    if (!includeShm && item.name === DATABASE + "-shm") continue;
    const target = path.join(directory, item.name);
    copyFileSync(path.join(config.dataDirectory, item.name), target, constants.COPYFILE_EXCL);
    if (statSync(target).size !== item.byteSize || fileDigest(target) !== item.sha256) fail("cloud_copy_changed");
    const handle = openSync(target, "r+");
    try { fsyncSync(handle); } finally { closeSync(handle); }
  }
}

function validateDatabase(db, config, expected, allowPending = false) {
  const integrity = db.prepare("PRAGMA integrity_check").all();
  if (integrity.length !== 1 || integrity[0].integrity_check !== "ok" || db.prepare("PRAGMA foreign_key_check").all().length !== 0) fail("cloud_database_integrity_failed");
  let identity;
  let ledger;
  try {
    identity = db.prepare("SELECT * FROM cloud_dataset_identity WHERE singleton = 1").get();
    if (db.prepare("SELECT COUNT(*) AS count FROM cloud_dataset_identity").get().count !== 1) fail("cloud_database_identity_mismatch");
    ledger = db.prepare("SELECT version, checksum FROM cloud_schema_migrations ORDER BY version").all();
  } catch (error) {
    if (error.code?.startsWith("cloud_")) throw error;
    fail("cloud_database_identity_mismatch");
  }
  if (!identity || identity.target !== "cloud" || identity.dataset_id !== config.datasetId || identity.schema_lineage !== LINEAGE) fail("cloud_database_identity_mismatch");
  if (db.prepare("PRAGMA journal_mode").get().journal_mode !== "wal") fail("cloud_journal_mode_incompatible");
  if (ledger.length > expected.length || ledger.some((row, index) => row.version !== expected[index]?.name || row.checksum !== expected[index]?.checksum)) fail("cloud_migration_identity_mismatch");
  if (ledger.length < 1) fail("cloud_migration_identity_mismatch");
  if (!allowPending && ledger.length !== expected.length) fail("cloud_migration_pending");
  return { applied: ledger.length, pending: expected.length - ledger.length };
}

function validateCopy(config, group, expected, allowPending = false, evidenceCache) {
  const directory = mkdtempSync(path.join(tmpdir(), "eremite-cloud-validation-"));
  let db;
  try {
    copyGroup(config, group, directory, { includeShm: false });
    sameGroup(config, group, evidenceCache);
    // The writable connection is only to our disposable full file-group copy.
    // SQLite, rather than application WAL parsing, owns crash recovery.
    db = new DatabaseSync(path.join(directory, DATABASE));
    configureConnection(db);
    const result = validateDatabase(db, config, expected, allowPending);
    sameGroup(config, group, evidenceCache);
    return result;
  } catch (error) {
    if (error.code?.startsWith("cloud_") || error.message?.startsWith("cloud_")) throw error;
    fail("cloud_sqlite_recovery_failed");
  } finally {
    db?.close();
    // This is exclusively the temporary directory created in this function.
    rmSync(directory, { recursive: true, force: true });
  }
}

function preserveRecoveryGroup(config, group, lease, evidenceCache) {
  const directory = operationDirectory(config, "recovery");
  copyGroup(config, group, directory);
  sameGroup(config, group, evidenceCache);
  const directorySyncSupported = syncDirectory(directory);
  const manifest = { formatVersion: 1, target: "cloud", datasetId: config.datasetId, schemaLineage: LINEAGE,
    directorySyncSupported, sqliteVersion, owner: lease.owner, createdAt: new Date().toISOString(), files: group.map(({ name, byteSize, sha256 }) => ({ name, byteSize, sha256 })) };
  writeNewJson(path.join(directory, "manifest.json"), manifest);
  writeNewJson(path.join(directory, "complete.json"), { manifestSha256: fileDigest(path.join(directory, "manifest.json")) });
  syncDirectory(directory); syncDirectory(path.dirname(directory)); syncDirectory(config.dataDirectory);
  // Verify the durable, complete evidence before ever opening the source writable.
  inspectEvidence(config, evidenceCache, path.basename(directory));
  sameGroup(config, group, evidenceCache);
  return directory;
}

function withLease(work, { requireDatabase = true } = {}) {
  const config = configuration();
  const evidenceCache = new Map();
  inspectRoot(config, { requireDatabase, evidenceCache });
  const lease = acquireLease(config);
  try {
    inspectRoot(config, { requireDatabase, evidenceCache });
    return work(config, lease, evidenceCache);
  } finally { lease.close(); }
}

/** Root-exclusive startup/maintenance must not race an old operational
 * connection. The application role is replaced before this check, so a new
 * registration cannot pass its in-transaction root-token/role check. */
function settleOperationalConnections(database,config,maintenanceOwner) {
  if(!database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='cloud_operational_connections'").get())return;
  const active=database.prepare("SELECT * FROM cloud_operational_connections WHERE state='active'").all();
  const retired=[];
  for(const row of active){
    let owner;try{owner=JSON.parse(row.owner_json);}catch{fail('cloud_operational_owner_unknown');}
    if(row.dataset_id!==config.datasetId)fail('cloud_operational_identity_mismatch');
    const state=ownerState(owner,config);
    if(state!=='dead')fail(state==='live'?'cloud_operational_connections_active':'cloud_operational_owner_unknown');
    retired.push(row);
  }
  if(!retired.length)return;
  database.exec('BEGIN IMMEDIATE');
  try{
    for(const row of retired){
      // A proven-dead process start identity cannot become live again. Preserve
      // its full registration; never retire on age, TTL or a matching PID alone.
      const current=database.prepare("SELECT owner_json FROM cloud_operational_connections WHERE id=? AND state='active'").get(row.id);
      if(!current)continue;if(current.owner_json!==row.owner_json)fail('cloud_operational_owner_changed');
      database.prepare("UPDATE cloud_operational_connections SET state='retired',finished_at_ms=?,retired_by_json=? WHERE id=? AND state='active' AND owner_json=?").run(Date.now(),JSON.stringify(maintenanceOwner),row.id,row.owner_json);
    }
    database.exec('COMMIT');
  }catch(error){if(database.isTransaction)database.exec('ROLLBACK');throw error;}
}

function openSource(config, group, expected, allowPending = false, evidenceCache, exclusiveOwner) {
  sameGroup(config, group, evidenceCache);
  const database = new DatabaseSync(path.join(config.dataDirectory, DATABASE), { timeout: 5000 });
  try {
    configureConnection(database);
    if(exclusiveOwner)settleOperationalConnections(database,config,exclusiveOwner);
    validateDatabase(database, config, expected, allowPending);
    return database;
  } catch (error) { database.close(); throw error; }
}

export function provisionCloudRoot() {
  const config = configuration();
  if (readdirSync(config.dataDirectory).length !== 0) fail("cloud_provision_requires_empty_root");
  writeNewJson(path.join(config.dataDirectory, MARKER), { formatVersion: 1, target: "cloud", datasetId: config.datasetId, schemaLineage: LINEAGE });
  const directorySyncSupported = syncDirectory(config.dataDirectory);
  inspectRoot(config, { requireDatabase: false });
  return { target: "cloud", datasetId: config.datasetId, initialized: false, sqliteVersion, directorySyncSupported };
}

export function initializeCloudRoot(options = {}) {
  const expected = migrations(options);
  return withLease((config, _lease, evidenceCache) => {
    if (present(path.join(config.dataDirectory, DATABASE))) fail("cloud_already_initialized");
    if (inspectEvidence(config, evidenceCache).some((operation) => operation.kind === "initialization")) fail("cloud_initialization_incomplete");
    const directory = operationDirectory(config, "initialization");
    const filename = path.join(directory, DATABASE);
    const database = new DatabaseSync(filename);
    try {
      configureConnection(database);
      database.exec("PRAGMA synchronous = FULL; PRAGMA journal_mode = WAL; BEGIN IMMEDIATE;");
      try {
        for (const migration of expected) {
          database.exec(migration.source);
          if (migration.name === "0001_foundation.sql") database.prepare("INSERT INTO cloud_dataset_identity(singleton,target,dataset_id,schema_lineage,created_at) VALUES(1,'cloud',?,?,?)").run(config.datasetId, LINEAGE, new Date().toISOString());
          database.prepare("INSERT INTO cloud_schema_migrations(version,checksum,applied_at) VALUES(?,?,?)").run(migration.name, migration.checksum, new Date().toISOString());
        }
        database.exec("COMMIT;");
      } catch (error) { database.exec("ROLLBACK;"); throw error; }
      validateDatabase(database, config, expected);
      const checkpoint = database.prepare("PRAGMA wal_checkpoint(FULL)").get();
      if (checkpoint.busy !== 0 || checkpoint.log !== checkpoint.checkpointed) fail("cloud_checkpoint_incomplete");
    } finally { database.close(); }
    if ([DATABASE + "-wal", DATABASE + "-shm", DATABASE + "-journal"].some((name) => present(path.join(directory, name)))) fail("cloud_initialization_incomplete");
    const handle = openSync(filename, "r+");
    try { fsyncSync(handle); } finally { closeSync(handle); }
    inspectRoot(config, { requireDatabase: false, evidenceCache });
    if (present(path.join(config.dataDirectory, DATABASE))) fail("cloud_already_initialized");
    // Exclusive hard-link publication cannot overwrite a destination, including a racing one.
    // A crash before unlinking our candidate leaves two links and therefore fails closed.
    linkSync(filename, path.join(config.dataDirectory, DATABASE));
    unlinkSync(filename);
    const directorySyncSupported = syncDirectory(config.dataDirectory);
    writeNewJson(path.join(directory, "settled.json"), { formatVersion: 1, datasetId: config.datasetId, state: "published", databaseSha256: fileDigest(path.join(config.dataDirectory, DATABASE)) });
    syncDirectory(directory);
    return { target: "cloud", datasetId: config.datasetId, initialized: true, appliedMigrations: expected.length, sqliteVersion, directorySyncSupported };
  }, { requireDatabase: false });
}

export function checkCloudRoot(options = {}) {
  const expected = migrations(options);
  return withLease((config, _lease, evidenceCache) => {
    const group = sourceGroup(config);
    const result = validateCopy(config, group, expected, false, evidenceCache);
    return { target: "cloud", datasetId: config.datasetId, initialized: true, sqliteVersion, appliedMigrations: result.applied,
      recoverableSqliteState: group.some((item) => item.name !== MARKER && item.name !== DATABASE) };
  });
}

export function recoverCloudRoot(options = {}) {
  const expected = migrations(options);
  return withLease((config, lease, evidenceCache) => {
    const group = sourceGroup(config);
    const result = validateCopy(config, group, expected, false, evidenceCache);
    const recoveryDirectory = preserveRecoveryGroup(config, group, lease, evidenceCache);
    const database = openSource(config, group, expected, false, evidenceCache, lease.owner);
    try {
      const checkpoint = database.prepare("PRAGMA wal_checkpoint(FULL)").get();
      if (checkpoint.busy !== 0 || checkpoint.log !== checkpoint.checkpointed) fail("cloud_checkpoint_incomplete");
      validateDatabase(database, config, expected);
    } finally { database.close(); }
    return { target: "cloud", datasetId: config.datasetId, initialized: true, recovered: true, recoveryDirectory, sqliteVersion, appliedMigrations: result.applied };
  });
}

export function migrateCloudRoot(options = {}) {
  const expected = migrations(options);
  return withLease((config, lease, evidenceCache) => {
    const group = sourceGroup(config);
    const result = validateCopy(config, group, expected, true, evidenceCache);
    const recoveryDirectory = preserveRecoveryGroup(config, group, lease, evidenceCache);
    const database = openSource(config, group, expected, true, evidenceCache, lease.owner);
    try {
      // Operational connections may outlive the application root lease. A
      // backup deletion hold must be explicitly settled before schema changes.
      if(database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='cloud_backup_operations'").get() && database.prepare('SELECT 1 FROM cloud_backup_operations WHERE hold_active=1').get()) fail('cloud_backup_hold_active');
      if(database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='cloud_writer_lease'").get() && database.prepare('SELECT 1 FROM cloud_writer_lease').get()) fail('cloud_writer_owner_unsettled');
      database.exec("PRAGMA synchronous = FULL;");
      for (const migration of expected.slice(result.applied)) {
        database.exec("BEGIN IMMEDIATE;");
        try {
          database.exec(migration.source);
          database.prepare("INSERT INTO cloud_schema_migrations(version,checksum,applied_at) VALUES(?,?,?)").run(migration.name, migration.checksum, new Date().toISOString());
          database.exec("COMMIT;");
        } catch (error) { database.exec("ROLLBACK;"); throw error; }
      }
      validateDatabase(database, config, expected);
    } finally { database.close(); }
    return { target: "cloud", datasetId: config.datasetId, initialized: true, sqliteVersion, appliedMigrations: expected.length, recoveryDirectory };
  });
}

export function openCloudRuntime({applicationIdentity,...options} = {}) { return openRootRuntime(options, "application", applicationDescriptor(applicationIdentity)); }

function openRootRuntime(options, role, applicationIdentity=null, explicitConfiguration=null, beforeOpen=null) {
  const expected = migrations(options);
  const config = explicitConfiguration??configuration();
  const evidenceCache = new Map();
  inspectRoot(config, { evidenceCache });
  const lease = acquireLease(config, role, applicationIdentity);
  let database;
  try {
    inspectRoot(config, { evidenceCache });
    if(beforeOpen)beforeOpen(config);
    const group = sourceGroup(config);
    validateCopy(config, group, expected, false, evidenceCache);
    // A clean database needs validation, not another persistent database copy.
    // Any sidecar (even empty or SHM-only) is handled conservatively: preserve
    // the complete group before SQLite can recover or clean that state.
    if (group.some((item) => item.name !== MARKER && item.name !== DATABASE)) {
      preserveRecoveryGroup(config, group, lease, evidenceCache);
    }
    database = openSource(config, group, expected, false, evidenceCache, lease.owner);
    return runtimeHandle(database, config, lease.owner, () => lease.close());
  } catch (error) { database?.close(); lease.close(); throw error; }
}

/** Offline cutover only; both roots keep existing exclusive leases. Never HTTP. */
export function openStoppedPrimaryRuntime(){return openRootRuntime({},'operational');}
export function openRestoredAccessTarget({targetDirectory,expectedDatabaseSha256}={}){
  const primary=configuration();
  if(typeof targetDirectory!=='string'||!path.isAbsolute(targetDirectory)||targetDirectory.includes('\0')||targetDirectory.split(/[\\/]/u).some(part=>part==='.'||part==='..'))fail('cloud_restore_target_invalid');
  const dataDirectory=checkedDirectory(path.resolve(targetDirectory));
  for(const protectedRoot of [...primary.protectedLocalRoots,primary.dataDirectory])if(overlaps(dataDirectory,protectedRoot)||overlaps(protectedRoot,dataDirectory))fail('cloud_local_path_overlap');
  const target=Object.freeze({...primary,dataDirectory});readMarker(target);
  if(!/^[0-9a-f]{64}$/u.test(expectedDatabaseSha256??''))fail('cloud_restore_proof_required');
  const runtime=openRootRuntime({},'operational',null,target,()=>{if(fileDigest(path.join(dataDirectory,DATABASE))!==expectedDatabaseSha256)fail('cloud_restore_proof_changed');});
  if(!runtime.database.prepare('SELECT 1 FROM cloud_restoration_identity WHERE singleton=1').get()){runtime.close();fail('cloud_restore_target_invalid');}
  return runtime;
}

function runtimeHandle(database,config,leaseOwner,closeLease=()=>{},registration=null,applicationIdentity=leaseOwner.applicationIdentity??null) {
  let closed=false,registrationClosed=false;const instanceId=randomUUID();
  const owner=Object.freeze({...leaseOwner,instanceId,bootId:process.platform==='linux'?leaseOwner.processIdentity.split(':')[0]:null});
  const assertOpen=()=>{if(closed)fail('cloud_runtime_closed');};
  const coordination=createCloudCoordination({database,dataDirectory:config.dataDirectory,datasetId:config.datasetId,owner,ownerState:value=>ownerState(value,config),assertOpen});
  const runtime=Object.freeze({applicationIdentity:applicationDescriptor(applicationIdentity),sqliteVersion,datasetId:config.datasetId,dataDirectory:config.dataDirectory,instanceId,owner,
    get database(){assertOpen();return database;},
    ownerState(value){assertOpen();return ownerState(value,config);},
    prepareTemporaryDirectory(){
      assertOpen();checkedDirectory(config.dataDirectory);readMarker(config);
      const directory=path.join(config.dataDirectory,TEMPORARY);
      if(!present(directory)){mkdirSync(directory,{mode:0o700});syncDirectory(config.dataDirectory);}
      const info=assertDirectory(directory);
      if(process.platform!=='win32'&&(info.mode&0o077)!==0)fail('cloud_temporary_permissions_required');
      return directory;
    },
    captureProcessOwner(pid){assertOpen();const actual=processIdentity(pid);if(actual.state!=='live')fail('cloud_owner_identity_unavailable');return Object.freeze({...owner,token:randomUUID(),pid,processIdentity:actual.identity,bootId:process.platform==='linux'?actual.identity.split(':')[0]:null});},
    ...coordination,
    async closeWhenIdle({maximumWaitMs=250}={}){
      if(!Number.isSafeInteger(maximumWaitMs)||maximumWaitMs<1||maximumWaitMs>1000)fail('cloud_close_wait_invalid');
      const deadline=performance.now()+maximumWaitMs;
      for(;;){try{return runtime.close();}catch(error){
        if(error.code!=='cloud_writer_busy'&&!(Number.isInteger(error.errcode)&&[5,6].includes(error.errcode&255)))throw error;
        const remaining=deadline-performance.now();if(remaining<=0)throw error;
        await new Promise(resolve=>setTimeout(resolve,Math.min(10,remaining)));
      }}
    },
    close(){if(closed)return;
      coordination.prepareClose();
      if(registration&&!registrationClosed){
        if(database.isTransaction)fail("cloud_operational_transaction_open");
        database.exec("BEGIN IMMEDIATE");
        try{const row=database.prepare("SELECT owner_json,state FROM cloud_operational_connections WHERE id=?").get(registration.id);if(!row||row.owner_json!==registration.ownerJson||row.state!=="active")fail("cloud_operational_registration_changed");database.prepare("UPDATE cloud_operational_connections SET state='closed',finished_at_ms=? WHERE id=? AND owner_json=? AND state='active'").run(Date.now(),registration.id,registration.ownerJson);database.exec("COMMIT");registrationClosed=true;}catch(error){if(database.isTransaction)database.exec("ROLLBACK");throw error;}
      }
      database.close();closeLease();closed=true;
    }
  });
  runtimeHandles.add(runtime);controlledDatabases.add(database);return runtime;
}

/** Separate operational authority. Never a second application instance or an
 * unscoped business fallback. Live app identity must survive the open check. */
export function openCloudOperationalConnection({purpose}={}) {
  if(!['snapshot','gc','inspect','backup-recover','backup-export','restore-inspect'].includes(purpose))fail('cloud_operational_purpose_invalid');
  const expected=migrations(),config=configuration(),evidenceCache=new Map();
  inspectRoot(config,{evidenceCache});const leasePath=path.join(config.dataDirectory,LEASE);
  if(!present(leasePath)||ownerState(json(leasePath),config)==='dead')return openRootRuntime({},'operational');
  const appOwner=json(leasePath);if(ownerState(appOwner,config)!=='live')fail('cloud_owner_unknown');
  // Maintenance/standalone operational leases are exclusive; legacy records
  // without an explicit application role never grant concurrent authority.
  if(appOwner.role!=='application')fail('cloud_root_not_application');
  const database=new DatabaseSync(path.join(config.dataDirectory,DATABASE),{timeout:0});
  let registered=false;const id=randomUUID(),connectionOwner=newOwner(config,'operational'),ownerJson=JSON.stringify(connectionOwner);
  try{
    configureConnection(database);validateDatabase(database,config,expected);
    database.exec('BEGIN IMMEDIATE');
    try{
      const current=present(leasePath)?json(leasePath):null;
      if(!current||current.token!==appOwner.token||current.role!=='application')fail('cloud_lease_changed');
      if(database.prepare('SELECT maintenance FROM cloud_runtime_control WHERE singleton=1').get()?.maintenance!==0)fail('cloud_maintenance_active');
      database.prepare("INSERT INTO cloud_operational_connections(id,dataset_id,owner_json,application_owner_token,purpose,state,started_at_ms) VALUES(?,?,?,?,?,'active',?)").run(id,config.datasetId,ownerJson,appOwner.token,purpose,Date.now());
      database.exec('COMMIT');registered=true;
    }catch(error){if(database.isTransaction)database.exec('ROLLBACK');throw error;}
    // OS inspection may spawn a bounded Windows process query. Keep it outside
    // the write transaction while retaining token/role atomicity and the
    // durable registration that prevents maintenance from racing admission.
    const finalOwner=present(leasePath)?json(leasePath):null;
    if(!finalOwner||finalOwner.token!==appOwner.token||finalOwner.role!=='application'||ownerState(finalOwner,config)!=='live')fail('cloud_lease_changed');
    return runtimeHandle(database,config,connectionOwner,()=>{},{id,ownerJson},appOwner.applicationIdentity??null);
  }catch(error){
    if(registered){try{database.prepare("UPDATE cloud_operational_connections SET state='closed',finished_at_ms=? WHERE id=? AND owner_json=? AND state='active'").run(Date.now(),id,ownerJson);}catch{/* Unknown registration remains blocking until proven-dead recovery. */}}
    database.close();throw error;
  }
}

function snapshotTarget(filename,{existing=false}={}) {
  if(typeof filename!=='string'||!path.isAbsolute(filename)||filename.includes('\0')||path.basename(filename)!=='cloud.sqlite')fail('cloud_snapshot_path_invalid');
  const absolute=path.resolve(filename),parent=checkedDirectory(path.dirname(absolute));
  const config=configuration();for(const protectedRoot of [...config.protectedLocalRoots,config.dataDirectory])if(overlaps(protectedRoot,absolute)||overlaps(absolute,protectedRoot))fail('cloud_snapshot_path_overlap');
  if(existing)assertFile(absolute);else if(present(absolute))fail('cloud_snapshot_target_exists');
  return path.join(parent,path.basename(absolute));
}
/** Online backup never owns the global writer lease. Progress exceptions abort
 * node:sqlite's awaited backup operation; callers keep their durable hold until
 * the operation has actually settled, never merely a Promise.race timeout. */
export async function snapshotCloudDatabase(runtime,filename,{progress,rate=100}={}) {
  if(!runtimeHandles.has(runtime))fail('cloud_runtime_authority_required');
  const target=snapshotTarget(filename);if(!Number.isSafeInteger(rate)||rate<1||rate>1000)fail('cloud_snapshot_rate_invalid');
  const database=runtime.database;configureConnection(database);
  const pages=await backup(database,target,{rate,progress});
  const completed=new DatabaseSync(target,{timeout:0});
  try{configureConnection(completed);completed.exec('PRAGMA journal_mode=DELETE;');if(completed.prepare('PRAGMA foreign_key_check').all().length||completed.prepare('PRAGMA integrity_check').get().integrity_check!=='ok')fail('cloud_snapshot_integrity_invalid');}finally{completed.close();}
  const handle=openSync(target,'r+');try{fsyncSync(handle);}finally{closeSync(handle);}syncDirectory(path.dirname(target));
  return pages;
}
export function openCloudSnapshotDatabase(filename,{datasetId,readOnly=true}={}) {
  if(readOnly!==true)fail('cloud_snapshot_read_only_required');const target=snapshotTarget(filename,{existing:true});if(typeof readOnly!=='boolean'||!UUID.test(datasetId??''))fail('cloud_snapshot_identity_invalid');
  const database=new DatabaseSync(target,{readOnly,timeout:0});
  try{configureConnection(database);const identity=database.prepare('SELECT * FROM cloud_dataset_identity WHERE singleton=1').get();if(identity?.target!=='cloud'||identity.dataset_id!==datasetId||identity.schema_lineage!==LINEAGE)fail('cloud_snapshot_identity_invalid');if(database.prepare('PRAGMA foreign_key_check').all().length||database.prepare('PRAGMA integrity_check').get().integrity_check!=='ok')fail('cloud_snapshot_integrity_invalid');controlledDatabases.add(database);return database;}catch(error){database.close();throw error;}
}

/** Technical row comparison for maintenance. Rows never cross this boundary. */
export function fingerprintCloudDatabase(database,{excludeTables=[]}={}){
  if(!controlledDatabases.has(database)||!Array.isArray(excludeTables)||excludeTables.some(name=>!/^[a-z][a-z0-9_]*$/u.test(name)))fail('cloud_snapshot_authority_required');
  const excluded=new Set(excludeTables),hash=createHash('sha256'),counts={};
  for(const row of database.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()){
    if(excluded.has(row.name))continue;if(!/^[a-z][a-z0-9_]*$/u.test(row.name))fail('cloud_snapshot_schema_invalid');
    const columns=database.prepare('PRAGMA table_info("'+row.name+'")').all().map(column=>column.name);if(columns.some(name=>!/^[a-z][a-z0-9_]*$/u.test(name)))fail('cloud_snapshot_schema_invalid');
    hash.update(JSON.stringify([row.name,columns])+'\n');let count=0;
    for(const value of database.prepare('SELECT * FROM "'+row.name+'" ORDER BY '+columns.map(name=>'"'+name+'"').join(',')).iterate()){hash.update(JSON.stringify(value)+'\n');if(++count>1000000)fail('cloud_snapshot_row_limit');}
    counts[row.name]=count;
  }
  return Object.freeze({sha256:hash.digest('hex'),counts});
}
/** Write authority exists only for a fresh Host-derived unpublished replica. */
export function openCloudRestorationDatabase(filename,{datasetId,restoreId,backupId,manifestSha256,expectedDatabaseSha256,artifactIdentity}={}){
  if(!UUID.test(restoreId??'')||!UUID.test(backupId??'')||!UUID.test(datasetId??'')||![manifestSha256,expectedDatabaseSha256].every(value=>/^[0-9a-f]{64}$/u.test(value??'')))fail('cloud_restore_identity_invalid');
  const target=snapshotTarget(filename,{existing:true}),stage=path.dirname(target),application=applicationDescriptor(artifactIdentity);
  if(!application||path.basename(stage)!=='.eremite-cloud-restore-'+restoreId||readdirSync(stage).some(name=>!['cloud.sqlite','files'].includes(name))||fileDigest(target)!==expectedDatabaseSha256)fail('cloud_restore_stage_invalid');
  const config={...configuration(),datasetId,dataDirectory:stage},expected=migrations();
  const database=new DatabaseSync(target,{timeout:0});let closed=false;
  try{
    configureConnection(database);database.exec('PRAGMA journal_mode=WAL');
    const before=validateDatabase(database,config,expected,true),applied=[];
    for(const migration of expected.slice(before.applied)){
      database.exec('BEGIN IMMEDIATE');try{database.exec(migration.source);database.prepare('INSERT INTO cloud_schema_migrations(version,checksum,applied_at) VALUES(?,?,?)').run(migration.name,migration.checksum,new Date().toISOString());database.exec('COMMIT');applied.push(migration.name);}catch(error){if(database.isTransaction)database.exec('ROLLBACK');throw error;}
    }
    validateDatabase(database,config,expected);controlledDatabases.add(database);
    return Object.freeze({database,appliedMigrations:Object.freeze(applied),settleRuntime(){
      if(closed||!database.isTransaction)fail('cloud_restore_transaction_required');
      const now=Date.now(),retirement=JSON.stringify({kind:'isolated-restoration',restoreId,sourceBackupId:backupId});
      for(const row of database.prepare('SELECT * FROM cloud_writer_lease').all())database.prepare('INSERT INTO cloud_writer_retirements(id,dataset_id,owner_json,retired_by_json,retired_at_ms) VALUES(?,?,?,?,?)').run(randomUUID(),datasetId,row.owner_json,retirement,now);
      database.prepare('DELETE FROM cloud_writer_lease').run();
      const operations=database.prepare("UPDATE cloud_backup_operations SET state='abandoned',hold_active=0,reserved_bytes=0,completed_at_ms=?,error_code='backup_restored_abandoned' WHERE hold_active=1").run(now).changes;
      const readers=database.prepare("UPDATE cloud_backup_readers SET state='abandoned',finished_at_ms=? WHERE state IN ('active','uncertain')").run(now).changes;
      const connections=database.prepare("UPDATE cloud_operational_connections SET state='retired',finished_at_ms=?,retired_by_json=? WHERE state='active'").run(now,retirement).changes;
      database.prepare("UPDATE cloud_backup_catalog SET state='invalid',trusted=0").run();
      database.prepare("UPDATE cloud_runtime_control SET maintenance=0,reason='isolated-restoration',changed_at_ms=? WHERE singleton=1").run(now);
      database.prepare('DELETE FROM cloud_backup_repository_health').run();
      database.prepare('DELETE FROM cloud_backup_repository_status').run();
      database.prepare("UPDATE cloud_backup_exports SET state='invalid',trusted=0").run();
      database.prepare("UPDATE cloud_backup_repository_imports SET state='invalid'").run();
      database.prepare('INSERT OR REPLACE INTO cloud_restoration_identity VALUES(1,?,?,?,?,?)').run(restoreId,backupId,manifestSha256,now,application.artifactSha256);
      return{operations,readers,connections,restoreInstanceId:restoreId};
    },abort(){if(closed)return;if(database.isTransaction)database.exec('ROLLBACK');database.close();closed=true;},close(){if(closed)return;if(database.isTransaction)fail('cloud_restore_transaction_open');validateDatabase(database,config,expected);const checkpoint=database.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();if(checkpoint.busy!==0)fail('cloud_checkpoint_incomplete');database.close();closed=true;const handle=openSync(target,'r+');try{fsyncSync(handle);}finally{closeSync(handle);}writeNewJson(path.join(stage,MARKER),{formatVersion:1,target:'cloud',datasetId,schemaLineage:LINEAGE});syncDirectory(stage);}});
  }catch(error){database.close();throw error;}
}

export function inspectRestoredCloudRuntime(database,restoreId){
 if(!controlledDatabases.has(database))fail('cloud_snapshot_authority_required');
 if(database.prepare('SELECT instance_id FROM cloud_restoration_identity WHERE singleton=1').get()?.instance_id!==restoreId||database.prepare('SELECT 1 FROM cloud_writer_lease').get()||database.prepare('SELECT 1 FROM cloud_backup_operations WHERE hold_active=1').get()||database.prepare("SELECT 1 FROM cloud_backup_readers WHERE state IN ('active','uncertain')").get()||database.prepare("SELECT 1 FROM cloud_operational_connections WHERE state='active'").get()||database.prepare('SELECT maintenance FROM cloud_runtime_control WHERE singleton=1').get()?.maintenance!==0)fail('cloud_restored_runtime_unsettled');
 return true;
}
