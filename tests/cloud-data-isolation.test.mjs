import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const workspace = process.cwd();
// Exact approved Cloud lineage: additions are explicit, never inferred from an
// arbitrary directory so an unexpected migration cannot silently pass this gate.
const migrationNames = ['0001_foundation.sql','0002_identity.sql','0003_workspace.sql','0004_files.sql','0005_coordination.sql','0006_database_tool.sql','0007_search_pagination.sql','0008_backup_recovery.sql','0009_restic_exports.sql','0010_private_identity.sql','0011_admission_delivery.sql','0012_account_lifecycle.sql','0013_restore_access.sql','0014_workspace_sync.sql','0015_unified_history.sql','0016_sync_history.sql','0017_ai_execution_binding.sql','0018_registration_mail.sql','0019_account_security.sql','0020_mail_delivery.sql','0021_support_tickets.sql','0022_email_authentication.sql'];
const nextMigration = String(migrationNames.length + 1).padStart(4, '0');
const apiUrl = pathToFileURL(path.join(workspace, "cloud", "runtime", "data.mjs")).href;
const directory = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), "eremite-cloud-data-test-"));
const local = path.join(directory, "local-canary");
fs.mkdirSync(local);
fs.mkdirSync(path.join(local, "files"));
fs.writeFileSync(path.join(local, "files", "synthetic-original.txt"), "Synthetic Local bytes must never change.\n");
const localDb = new DatabaseSync(path.join(local, "app.sqlite"));
localDb.exec("CREATE TABLE local_canary(value TEXT); INSERT INTO local_canary VALUES('Local migration boundary');");
localDb.close();
const datasetId = randomUUID();
const marker = { formatVersion: 1, target: "cloud", datasetId, schemaLineage: "eremite-cloud-v1" };
const loader = path.join(directory, "observe-io.mjs");
fs.writeFileSync(loader, String.raw`import fs from "node:fs";
import sqlite from "node:sqlite";
import path from "node:path";
import { registerHooks, syncBuiltinESMExports } from "node:module";
const events = [];
const historicalReads = [];
for (const name of ["mkdirSync", "writeFileSync", "renameSync", "unlinkSync", "linkSync", "copyFileSync"]) {
  const original = fs[name];
  fs[name] = function(...args) {
    events.push({ operation: name, filename: String(args[0]) });
    const fault = process.env.EREMITE_TEST_CLOUD_FAULT;
    if (fault === "before-publish" && name === "linkSync") throw Object.assign(new Error("synthetic_publish_failure"), { code: "synthetic_publish_failure" });
    if (fault === "after-publish" && name === "unlinkSync" && String(args[0]).endsWith("cloud.sqlite")) throw Object.assign(new Error("synthetic_publish_failure"), { code: "synthetic_publish_failure" });
    const result = original.apply(this, args);
    if (fault === "recovery-copy" && name === "copyFileSync" && String(args[1]).includes(".eremite-cloud-recovery")) throw Object.assign(new Error("synthetic_copy_failure"), { code: "synthetic_copy_failure" });

    if (fault === "history-change-during-copy" && name === "copyFileSync" && String(args[1]).includes("eremite-cloud-validation-") && String(args[0]) === path.join(process.env.EREMITE_DATA_DIR,"cloud.sqlite")) {
      const filename=process.env.EREMITE_TEST_CLOUD_HISTORY_FILE;
      const before=fs.statSync(filename);
      let bytes=fs.readFileSync(filename);
      if(process.env.EREMITE_TEST_CLOUD_HISTORY_KIND==="metadata") {
        const operation=JSON.parse(bytes.toString("utf8"));
        operation.datasetId=(operation.datasetId[0]==="0"?"1":"0")+operation.datasetId.slice(1);
        bytes=Buffer.from(JSON.stringify(operation,null,2)+"\n");
      } else bytes[bytes.length-1]^=1;
      fs.writeFileSync(filename,bytes);
      fs.utimesSync(filename,before.atime,before.mtime);
    }

    return result;
  };
}
const openFiles = new Map();
const originalOpen = fs.openSync;
fs.openSync = function(filename, flags, ...args) {
  if (flags !== "r" && flags !== fs.constants.O_RDONLY) events.push({ operation: "open-write", filename: String(filename) });
  const handle=originalOpen.call(this, filename, flags, ...args); openFiles.set(handle,String(filename));
  if(flags === "r" && String(filename).includes(path.sep+".eremite-cloud-recovery"+path.sep) && [".eremite-root.json","cloud.sqlite","cloud.sqlite-wal","cloud.sqlite-shm","cloud.sqlite-journal","retired-lease.json"].includes(path.basename(String(filename)))) historicalReads.push({filename:String(filename)});
  return handle;
};
const originalFsync = fs.fsyncSync;
fs.fsyncSync = function(handle) { const filename=openFiles.get(handle) ?? ''; if(process.env.EREMITE_TEST_CLOUD_FAULT==='recovery-sync' && filename.includes('.eremite-cloud-recovery') && filename.endsWith('cloud.sqlite')) throw Object.assign(new Error('synthetic_sync_failure'),{code:'synthetic_sync_failure'}); return originalFsync.call(this,handle); };
const OriginalDatabase = sqlite.DatabaseSync;
globalThis.__cloudOriginalDatabase = OriginalDatabase;
globalThis.__cloudOriginalBackup = sqlite.backup;
globalThis.__cloudRecordSqlite = (filename) => {
  if (filename !== ":memory:") events.push({ operation: "sqlite-open", filename: String(filename) });
  if (process.env.EREMITE_TEST_CLOUD_FAULT === "source-open" && filename === path.join(process.env.EREMITE_DATA_DIR, "cloud.sqlite")) throw Object.assign(new Error("synthetic_source_open_failure"), { code: "synthetic_source_open_failure" });
};
globalThis.__cloudSqliteExec = (source) => {
  const fault = process.env.EREMITE_TEST_CLOUD_FAULT;
  if ((fault === "migration-before-commit" && source.includes("CREATE TABLE cloud_migration_crash_probe")) || (fault === "migration-after-commit" && source === "COMMIT;")) process.kill(process.pid, "SIGKILL");
};
globalThis.__cloudCheckpoint = (filename,phase) => { if(filename===path.join(process.env.EREMITE_DATA_DIR,"cloud.sqlite") && process.env.EREMITE_TEST_CLOUD_FAULT==="recover-"+phase+"-checkpoint") process.kill(process.pid,"SIGKILL"); };
registerHooks({
  resolve(specifier, context, next) { return specifier === "node:sqlite" ? { url: "cloud-observed:sqlite", shortCircuit: true } : next(specifier, context); },
  load(url, context, next) { return url === "cloud-observed:sqlite" ? { format: "module", shortCircuit: true, source: "export const backup = globalThis.__cloudOriginalBackup;\nexport class DatabaseSync extends globalThis.__cloudOriginalDatabase {\n  constructor(filename, options) { globalThis.__cloudRecordSqlite(filename); super(filename, options ?? {}); this.observedFilename = filename; }\n  exec(source) { const result = super.exec(source); globalThis.__cloudSqliteExec(source); return result; }\n  prepare(source) {\n    const statement = super.prepare(source);\n    if (process.env.EREMITE_TEST_CLOUD_FAULT === 'foreign-keys' && this.observedFilename !== ':memory:' && source === 'PRAGMA foreign_keys') return {get(){return {foreign_keys:0};}};\n    if (source === 'PRAGMA wal_checkpoint(FULL)') {\n      const filename=this.observedFilename;\n      return {get(...args){globalThis.__cloudCheckpoint(filename,'before');const result=statement.get(...args);globalThis.__cloudCheckpoint(filename,'after');return result;}};\n    }\n    return statement;\n  }\n}" } : next(url, context); }
});
syncBuiltinESMExports();
process.on("exit", () => {console.log("__CLOUD_IO__" + JSON.stringify(events));console.log("__CLOUD_READS__" + JSON.stringify(historicalReads));});
`);

let count = 0;
const children = new Set();
function snapshot(root) {
  const result = [];
  function visit(current, relative) {
    const info = fs.lstatSync(current);
    if (info.isSymbolicLink()) { result.push([relative, "link", fs.readlinkSync(current)]); return; }
    if (info.isDirectory()) {
      result.push([relative, "directory"]);
      for (const name of fs.readdirSync(current).sort()) visit(path.join(current, name), path.join(relative, name));
    } else result.push([relative, "file", info.size, createHash("sha256").update(fs.readFileSync(current)).digest("hex")]);
  }
  visit(root, ".");
  return JSON.stringify(result);
}
const localBefore = snapshot(local);
// Keep SQLite paths short while retaining readable scenario names.
function root(name) { const target = path.join(directory, "r-" + createHash("sha256").update(name).digest("hex").slice(0,12)); fs.mkdirSync(target); return target; }
function env(dataRoot, extra = {}) {
  const result = { ...process.env, EREMITE_RUNTIME_TARGET: "cloud", EREMITE_DATA_DIR: dataRoot, EREMITE_DATASET_ID: datasetId,
    EREMITE_PROTECTED_LOCAL_ROOTS: JSON.stringify([local]), TEMP: directory, TMP: directory, ...extra };
  for (const [name, value] of Object.entries(result)) if (value === undefined) delete result[name];
  return result;
}
function run(dataRoot, expression, extraEnv = {}, expectedError) {
  const code = "import * as api from " + JSON.stringify(apiUrl) + "; try { const value = " + expression + "; console.log('__RESULT__' + JSON.stringify(value)); } catch(error) { console.error(error.stack); console.log('__ERROR__' + (error.code || error.message)); process.exitCode = 7; }";
  const result = spawnSync(process.execPath, ["--import", pathToFileURL(loader).href, "--input-type=module", "-e", code], { cwd: workspace, env: env(dataRoot, extraEnv), encoding: "utf8", timeout: 30000, windowsHide: true });
  assert.ifError(result.error);
  const error = result.stdout.match(/__ERROR__(.+)/u)?.[1];
  const io = JSON.parse(result.stdout.match(/__CLOUD_IO__(.*)/u)?.[1] ?? "[]");
  const reads = JSON.parse(result.stdout.match(/__CLOUD_READS__(.*)/u)?.[1] ?? "[]");
  if (expectedError) { assert.equal(result.status, 7, result.stdout + result.stderr); assert.match(error ?? "", expectedError); }
  else assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(snapshot(local), localBefore, "every scenario preserves the complete synthetic Local file tree");
  count += 1;
  return { result, error, io, reads, value: JSON.parse(result.stdout.match(/__RESULT__(.*)/u)?.[1] ?? "null") };
}
function refuseUntouched(dataRoot, expression, pattern, extra = {}) {
  const before = fs.existsSync(dataRoot) ? snapshot(dataRoot) : null;
  const result = run(dataRoot, expression, extra, pattern);
  if (before !== null) assert.equal(snapshot(dataRoot), before, "rejected root has no persistent mutation");
  assert.equal(result.io.some((event) => event.operation === "sqlite-open"), false, "root rejection precedes every on-disk SQLite open");
  assert.equal(result.io.length, 0, "root rejection precedes directory allocation and write attempts");
}
function terminateDuring(dataRoot, expression, fault) {
  const code = "import * as api from " + JSON.stringify(apiUrl) + "; " + expression + "; throw new Error('injection did not terminate the child');";
  const result = spawnSync(process.execPath, ["--import", pathToFileURL(loader).href, "--input-type=module", "-e", code], { cwd: workspace, env: env(dataRoot, { EREMITE_TEST_CLOUD_FAULT: fault }), encoding: "utf8", timeout: 30000, windowsHide: true });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.equal(result.stderr.includes("injection did not terminate"), false, result.stderr);
  assert.equal(snapshot(local), localBefore);
  count += 1;
}
function init(name) {
  const target = root(name);
  run(target, "api.provisionCloudRoot()");
  const result = run(target, "api.initializeCloudRoot()");
  assert.match(result.value.sqliteVersion, /^\d+\.\d+\.\d+$/u);
  return target;
}

function evidenceState(dataRoot) {
  const directory=path.join(dataRoot,".eremite-cloud-recovery");
  if(!fs.existsSync(directory))return {groups:0,bytes:0,sha:"absent"};
  const names=fs.readdirSync(directory);
  let bytes=0;
  for(const name of names)for(const entry of fs.readdirSync(path.join(directory,name)))bytes+=fs.statSync(path.join(directory,name,entry)).size;
  return {groups:names.filter(name=>JSON.parse(fs.readFileSync(path.join(directory,name,"operation.json"),"utf8")).kind==="recovery").length,bytes,sha:createHash("sha256").update(snapshot(directory)).digest("hex")};
}
function assertCleanRestarts(dataRoot,repetitions) {
  const before=evidenceState(dataRoot);
  const mainBefore=fs.readFileSync(path.join(dataRoot,"cloud.sqlite"));
  for(let index=0;index<repetitions;index++) {
    const restarted=run(dataRoot,"(() => { const handle=api.openCloudRuntime();handle.close();return true;})()");
    assert.deepEqual(evidenceState(dataRoot),before,"every clean cold restart preserves group count, total bytes and all evidence SHA");
    assert.deepEqual(fs.readFileSync(path.join(dataRoot,"cloud.sqlite")),mainBefore,"clean restart leaves database bytes unchanged");
    assert.equal(restarted.io.some(event=>["mkdirSync","copyFileSync","writeFileSync","open-write"].includes(event.operation)&&String(event.filename).includes(".eremite-cloud-recovery")),false,"clean restart allocates no persistent recovery copy");
    const counts=new Map();
    for(const read of restarted.reads)counts.set(read.filename,(counts.get(read.filename)??0)+1);
    assert.ok([...counts.values()].every(value=>value===1),"each historical payload is SHA-read at most once within one API call");
    if(before.groups===0)assert.equal(restarted.reads.length,0);
    else assert.ok(restarted.reads.length>=before.groups*2,"existing marker/database payloads remain fully verified");
  }
  return before;
}

async function writer(dataRoot, source) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], { cwd: workspace, env: env(dataRoot), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  children.add(child);
  let output = "", errors = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { errors += chunk; });
  await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error("fixture readiness timeout: " + output + errors)), 30000);
    child.stdout.on("data", () => { if (output.includes("READY")) { clearTimeout(deadline); resolve(); } });
    child.once("exit", (code) => { clearTimeout(deadline); reject(new Error("fixture exited " + code + ": " + output + errors)); });
  });
  return child;
}
async function kill(child) { const exited = new Promise((resolve) => child.once("exit", resolve)); child.kill("SIGKILL"); await exited; children.delete(child); }

let isolationPassed=false;
try {
  const empty = root("unmarked");
  refuseUntouched(empty, "api.checkCloudRoot()", /cloud_marker_missing/u);
  refuseUntouched(empty, "api.openCloudRuntime()", /cloud_marker_missing/u);
  refuseUntouched(empty, "api.provisionCloudRoot()", /data.*required|data.*missing|cloud_data_dir/u, { EREMITE_DATA_DIR: undefined });
  refuseUntouched(empty, "api.provisionCloudRoot()", /runtime_target_invalid/u, { EREMITE_RUNTIME_TARGET: "Cloud" });
  refuseUntouched(empty, "api.provisionCloudRoot()", /absolute|path_invalid|cloud_data_root_required/u, { EREMITE_DATA_DIR: "relative-cloud" });
  refuseUntouched(empty, "api.provisionCloudRoot()", /dataset/u, { EREMITE_DATASET_ID: randomUUID().replaceAll("-", "") });
  refuseUntouched(local, "api.openCloudRuntime()", /overlap|protected/u);
  refuseUntouched(local, "api.provisionCloudRoot()", /overlap|protected/u);

  const customLocalChild = path.join(local, "empty-cloud-child");
  fs.mkdirSync(customLocalChild);
  const customBefore = snapshot(local);
  const overlapAttempt = spawnSync(process.execPath, ["--input-type=module","-e", "import * as api from "+JSON.stringify(apiUrl)+"; api.provisionCloudRoot();"], {cwd:workspace,env:env(customLocalChild,{EREMITE_PROTECTED_LOCAL_ROOTS:"[]"}),encoding:"utf8",timeout:30000});
  assert.notEqual(overlapAttempt.status,0); assert.match(overlapAttempt.stderr,/cloud_local_path_overlap/u); assert.equal(snapshot(local),customBefore);
  fs.rmdirSync(customLocalChild); count += 1;
  const unknown = root("unknown-data");
  fs.writeFileSync(path.join(unknown, "user.txt"), "unknown bytes");
  refuseUntouched(unknown, "api.provisionCloudRoot()", /cloud_provision_requires_empty_root/u);
  refuseUntouched(unknown, "api.checkCloudRoot()", /cloud_marker_missing/u);
  const wrong = root("wrong-marker");
  fs.writeFileSync(path.join(wrong, ".eremite-root.json"), JSON.stringify({ ...marker, datasetId: randomUUID() }));
  refuseUntouched(wrong, "api.checkCloudRoot()", /cloud_marker_mismatch/u);
  const malformed = root("malformed-marker");
  fs.writeFileSync(path.join(malformed, ".eremite-root.json"), "{");
  refuseUntouched(malformed, "api.checkCloudRoot()", /cloud_metadata_invalid/u);

  const provisioned = root("provisioned");
  run(provisioned, "api.provisionCloudRoot()");
  refuseUntouched(provisioned, "api.checkCloudRoot()", /cloud_not_initialized/u);
  refuseUntouched(provisioned, "api.provisionCloudRoot()", /cloud_provision_requires_empty_root/u);
  const localCopy = root("local-copy");
  fs.writeFileSync(path.join(localCopy, ".eremite-root.json"), JSON.stringify(marker));
  fs.copyFileSync(path.join(local, "app.sqlite"), path.join(localCopy, "app.sqlite"));
  refuseUntouched(localCopy, "api.checkCloudRoot()", /cloud_unknown_root_entry/u);
  const unsafeMarker = root("hardlinked-marker");
  fs.linkSync(path.join(wrong, ".eremite-root.json"), path.join(unsafeMarker, ".eremite-root.json"));
  refuseUntouched(unsafeMarker, "api.checkCloudRoot()", /cloud_unsafe_file/u);

  const cloud = init("healthy");
  const check = run(cloud, "api.checkCloudRoot()");
  assert.equal(check.value.appliedMigrations, migrationNames.length);
  const sourceOpens = check.io.filter((event) => event.operation === "sqlite-open" && event.filename === path.join(cloud, "cloud.sqlite"));
  assert.equal(sourceOpens.length, 0, "check never opens source database through SQLite");
  run(cloud, "(() => { const runtime = api.openCloudRuntime(); const result = { datasetId: runtime.datasetId, sqliteVersion: runtime.sqliteVersion }; runtime.close(); runtime.close(); return result; })()");
  assert.equal(fs.existsSync(path.join(cloud, ".eremite-cloud-lease.json")), false);
  const db = new DatabaseSync(path.join(cloud, "cloud.sqlite"), { readOnly: true });
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map((item) => item.name), ["access_applications","access_audit","access_invitation_capabilities","access_invitations","accounts","action_content_items","action_tags","actions","admission_mail_attempts","ai_action_disambiguation_candidates","ai_action_disambiguations","ai_action_update_proposals","ai_document_reads","ai_message_action_drafts","ai_message_activities","ai_message_sources","ai_messages","ai_runs","ai_threads","ai_tool_run_proposals","automation_run_inputs","automation_run_outputs","automation_run_tags","automation_runs","cloud_backup_catalog","cloud_backup_exports","cloud_backup_operations","cloud_backup_readers","cloud_backup_repository_health","cloud_backup_repository_imports","cloud_backup_repository_status","cloud_dataset_identity","cloud_operational_connections","cloud_restoration_identity","cloud_runtime_control","cloud_schema_migrations","cloud_writer_lease","cloud_writer_retirements","content_item_tags","content_items","database_tool_runs","file_assets","file_blobs","file_gc_orphans","file_operations","file_versions","file_workspace_quotas","folders","identity_account_access","identity_account_closures","identity_account_contacts","identity_account_preferences","identity_capabilities","identity_challenges","identity_email_signin","identity_enrollments","identity_failures","identity_login_sources","identity_mail_outbox","identity_mail_provider_feedback","identity_mail_sender","identity_mail_suppressions","identity_onboarding","identity_password_attempts","identity_platform_audit","identity_platform_roles","identity_primary_retirements","identity_private_spaces","identity_recovery_codes","identity_restore_quarantine","identity_restore_release_audit","identity_restore_releases","identity_restore_settlements","identity_security_events","identity_sessions","local_blob_gc_history","local_file_write_history","memberships","projects","support_audit","support_tickets","tags","unified_import_receipts","workspace_sync_batch","workspace_sync_changes","workspace_sync_cursor","workspace_sync_devices","workspace_sync_receipts","workspaces"]);
  assert.deepEqual(db.prepare("PRAGMA table_info(identity_email_signin)").all().map(({name, type, pk}) => [name, type, pk]), [["user_id", "TEXT", 1]]);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM cloud_schema_migrations").get().count, migrationNames.length);
  assert.deepEqual(db.prepare("SELECT version,checksum FROM cloud_schema_migrations ORDER BY version").all().map(row=>({...row})), migrationNames.map(version=>({version,checksum:createHash("sha256").update(fs.readFileSync(path.join(workspace,"cloud/migrations",version))).digest("hex")})));
  db.close();
  assert.equal(fs.existsSync(path.join(cloud, "app.sqlite")), false);


  const cleanRestarts=init("clean-cold-restarts");
  const emptyHistory=assertCleanRestarts(cleanRestarts,20);
  assert.equal(emptyHistory.groups,0);
  for(let index=0;index<3;index++)run(cleanRestarts,"api.recoverCloudRoot()");
  const explicitHistory=assertCleanRestarts(cleanRestarts,3);
  assert.equal(explicitHistory.groups,3,"explicit recovery still preserves complete clean source groups");
  assert.ok(explicitHistory.bytes>emptyHistory.bytes);

  const localDisguised = root("renamed-local-database");
  fs.writeFileSync(path.join(localDisguised, ".eremite-root.json"), JSON.stringify(marker));
  fs.copyFileSync(path.join(local, "app.sqlite"), path.join(localDisguised, "cloud.sqlite"));
  const disguisedBefore = snapshot(localDisguised);
  const disguised = run(localDisguised, "api.openCloudRuntime()", {}, /cloud_database_identity_mismatch/u);
  assert.equal(snapshot(localDisguised), disguisedBefore);
  assert.equal(disguised.io.some((event) => event.operation === "sqlite-open" && event.filename === path.join(localDisguised, "cloud.sqlite")), false);

  const unsafeDb = root("hardlinked-database");
  fs.writeFileSync(path.join(unsafeDb, ".eremite-root.json"), JSON.stringify(marker));
  fs.linkSync(path.join(local, "app.sqlite"), path.join(unsafeDb, "cloud.sqlite"));
  // Hard-link creation itself changes only link count, not Local bytes or its file tree.
  refuseUntouched(unsafeDb, "api.checkCloudRoot()", /cloud_unsafe_file/u);

  if (process.platform === "win32") {
    const junction = path.join(directory, "root-junction");
    fs.symlinkSync(cloud, junction, "junction");
    refuseUntouched(junction, "api.checkCloudRoot()", /unsafe|path|overlap/u);
  }

  const pendingDir = root("pending-migrations");
  for (const name of migrationNames) fs.copyFileSync(path.join(workspace,"cloud","migrations",name),path.join(pendingDir,name));
  const operationalProbe = path.join(pendingDir, `${nextMigration}_operational_probe.sql`);
  fs.writeFileSync(operationalProbe, "CREATE TABLE cloud_operational_probe(value TEXT) STRICT;\n");
  const pendingOptions = "{migrationDirectory:" + JSON.stringify(pendingDir) + "}";
  const pendingBefore = fs.readFileSync(path.join(cloud, "cloud.sqlite"));
  run(cloud, "api.checkCloudRoot(" + pendingOptions + ")", {}, /cloud_migration_pending/u);
  assert.deepEqual(fs.readFileSync(path.join(cloud, "cloud.sqlite")), pendingBefore);
  run(cloud, "api.migrateCloudRoot(" + pendingOptions + ")");
  run(cloud, "api.checkCloudRoot(" + pendingOptions + ")");
  run(cloud, "api.checkCloudRoot()", {}, /cloud_migration_identity_mismatch/u);
  fs.appendFileSync(operationalProbe, "-- changed\n");
  run(cloud, "api.checkCloudRoot(" + pendingOptions + ")", {}, /cloud_migration_identity_mismatch/u);

  const crashRoot = init("crash-recovery");
  const crashWriter = await writer(crashRoot, "import * as api from " + JSON.stringify(apiUrl) + "; import {DatabaseSync} from 'node:sqlite'; const runtime=api.openCloudRuntime(); const db=new DatabaseSync(process.env.EREMITE_DATA_DIR + '/cloud.sqlite'); db.exec(\"PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0; CREATE TABLE cloud_crash_probe(value TEXT); INSERT INTO cloud_crash_probe VALUES('committed'); BEGIN IMMEDIATE; INSERT INTO cloud_crash_probe VALUES('uncommitted');\"); console.log('READY'); setInterval(()=>{},1000);");
  run(crashRoot, "api.openCloudRuntime()", {}, /cloud_root_busy/u);
  await kill(crashWriter);
  assert.equal(fs.existsSync(path.join(crashRoot, "cloud.sqlite-wal")), true);
  const walBefore = fs.readFileSync(path.join(crashRoot, "cloud.sqlite-wal"));
  const mainBefore = fs.readFileSync(path.join(crashRoot, "cloud.sqlite"));
  const restarted = run(crashRoot, "(() => { const runtime=api.openCloudRuntime(); const value={datasetId:runtime.datasetId,sqliteVersion:runtime.sqliteVersion}; runtime.close(); return value; })()");
  assert.equal(restarted.value.datasetId, datasetId);
  const recoveredDb = new DatabaseSync(path.join(crashRoot, "cloud.sqlite"), { readOnly: true });
  assert.deepEqual(recoveredDb.prepare("SELECT value FROM cloud_crash_probe").all().map((row) => row.value), ["committed"]);
  recoveredDb.close();
  const evidence = path.join(crashRoot, ".eremite-cloud-recovery");
  const manifests = fs.readdirSync(evidence).map((name) => path.join(evidence, name)).filter((candidate) => fs.existsSync(path.join(candidate, "manifest.json")));
  const exactGroup = manifests.find((candidate) => fs.existsSync(path.join(candidate, "cloud.sqlite-wal")) && fs.readFileSync(path.join(candidate, "cloud.sqlite-wal")).equals(walBefore));
  assert.ok(exactGroup, "full original WAL is durably retained before automatic source recovery");
  assert.deepEqual(fs.readFileSync(path.join(exactGroup, "cloud.sqlite")), mainBefore);
  const retainedManifest = JSON.parse(fs.readFileSync(path.join(exactGroup, "manifest.json"), "utf8"));
  assert.ok(retainedManifest.files.some((file) => file.name === "cloud.sqlite-shm"));
  const sourceOpenIndex = restarted.io.findIndex((event) => event.operation === "sqlite-open" && event.filename === path.join(crashRoot, "cloud.sqlite"));
  const sealIndex = restarted.io.findIndex((event) => event.operation === "open-write" && event.filename === path.join(exactGroup, "complete.json"));
  assert.ok(sealIndex >= 0 && sourceOpenIndex > sealIndex, "sealed full-group evidence precedes the first source writable SQLite open");
  run(crashRoot, "api.recoverCloudRoot()");

  const withoutShm = init("wal-without-shm");
  const noShmWriter = await writer(withoutShm, "import * as api from "+JSON.stringify(apiUrl)+"; import {DatabaseSync} from 'node:sqlite'; api.openCloudRuntime(); const db=new DatabaseSync(process.env.EREMITE_DATA_DIR+'/cloud.sqlite'); db.exec(\"PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0; CREATE TABLE cloud_wal_only_probe(value TEXT); INSERT INTO cloud_wal_only_probe VALUES('committed-without-shm');\"); console.log('READY'); setInterval(()=>{},1000);");
  await kill(noShmWriter);
  fs.unlinkSync(path.join(withoutShm,"cloud.sqlite-shm"));
  const originalNoShmWal=fs.readFileSync(path.join(withoutShm,"cloud.sqlite-wal"));
  const originalNoShmMain=fs.readFileSync(path.join(withoutShm,"cloud.sqlite"));
  run(withoutShm,"api.openCloudRuntime()",{EREMITE_TEST_CLOUD_FAULT:"source-open"},/synthetic_source_open_failure/u);
  assert.deepEqual(fs.readFileSync(path.join(withoutShm,"cloud.sqlite-wal")),originalNoShmWal);
  assert.deepEqual(fs.readFileSync(path.join(withoutShm,"cloud.sqlite")),originalNoShmMain);
  run(withoutShm,"(() => { const handle=api.openCloudRuntime();handle.close();return true;})()");
  const noShmDb=new DatabaseSync(path.join(withoutShm,"cloud.sqlite"),{readOnly:true});
  assert.equal(noShmDb.prepare("SELECT value FROM cloud_wal_only_probe").get().value,"committed-without-shm"); noShmDb.close();
  assert.ok(fs.readdirSync(path.join(withoutShm,".eremite-cloud-recovery")).some(name=>{const file=path.join(withoutShm,".eremite-cloud-recovery",name,"cloud.sqlite-wal");return fs.existsSync(file)&&fs.readFileSync(file).equals(originalNoShmWal);}));
  const corrupt = init("corrupt-database");
  fs.writeFileSync(path.join(corrupt, "cloud.sqlite"), "Synthetic non-SQLite bytes");
  const corruptBefore = snapshot(corrupt);
  const rejected = run(corrupt, "api.openCloudRuntime()", {}, /cloud_sqlite_recovery_failed/u);
  assert.equal(snapshot(corrupt), corruptBefore);
  assert.equal(rejected.io.some((event) => event.operation === "sqlite-open" && event.filename === path.join(corrupt, "cloud.sqlite")), false);

  const unknownOwner = init("unknown-owner");
  fs.writeFileSync(path.join(unknownOwner, ".eremite-cloud-lease.json"), JSON.stringify({ formatVersion: 1, datasetId, token: randomUUID(), pid: "unknown", processIdentity: "unknown" }));
  const ownerBefore = snapshot(unknownOwner);
  const ownerRejection = run(unknownOwner, "api.openCloudRuntime()", {}, /cloud_owner_unknown/u);
  assert.equal(snapshot(unknownOwner), ownerBefore);
  assert.equal(ownerRejection.io.some((event) => event.operation === "sqlite-open"), false);

  const unavailableIdentity=init("unavailable-start-identity");
  fs.writeFileSync(path.join(unavailableIdentity,".eremite-cloud-lease.json"),JSON.stringify({formatVersion:1,datasetId,token:randomUUID(),pid:process.pid,processIdentity:"unavailable"}));
  const identityBefore=snapshot(unavailableIdentity);
  run(unavailableIdentity,"api.openCloudRuntime()",{},/cloud_owner_unknown/u);
  assert.equal(snapshot(unavailableIdentity),identityBefore);
  for (const alteration of ["duplicate", "omitted", "extra"]) {
    const damagedEvidence = init("evidence-" + alteration);
    run(damagedEvidence, "api.recoverCloudRoot()");
    const evidenceRoot = path.join(damagedEvidence, ".eremite-cloud-recovery");
    const groupDirectory = fs.readdirSync(evidenceRoot).map((name) => path.join(evidenceRoot, name)).find((entry) => JSON.parse(fs.readFileSync(path.join(entry, "operation.json"), "utf8")).kind === "recovery");
    const manifestPath = path.join(groupDirectory, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (alteration === "duplicate") manifest.files.push(manifest.files[0]);
    if (alteration === "omitted") manifest.files = manifest.files.filter((file) => file.name !== "cloud.sqlite");
    if (alteration === "extra") fs.writeFileSync(path.join(groupDirectory, "cloud.sqlite-wal"), "undeclared synthetic WAL");
    const text = JSON.stringify(manifest);
    fs.writeFileSync(manifestPath, text);
    fs.writeFileSync(path.join(groupDirectory, "complete.json"), JSON.stringify({ manifestSha256: createHash("sha256").update(text).digest("hex") }));
    refuseUntouched(damagedEvidence, "api.openCloudRuntime()", /cloud_recovery_evidence_changed|cloud_recovery_evidence_incomplete/u);
  }


  const tamperedPayload=init("same-size-historical-payload");
  run(tamperedPayload,"api.recoverCloudRoot()");
  const tamperedEvidence=path.join(tamperedPayload,".eremite-cloud-recovery");
  const tamperedGroup=fs.readdirSync(tamperedEvidence).find(name=>JSON.parse(fs.readFileSync(path.join(tamperedEvidence,name,"operation.json"),"utf8")).kind==="recovery");
  const tamperedFile=path.join(tamperedEvidence,tamperedGroup,"cloud.sqlite");
  const fixedEvidenceTime=new Date("2026-01-01T00:00:00Z");
  fs.utimesSync(tamperedFile,fixedEvidenceTime,fixedEvidenceTime);
  const originalStats=fs.statSync(tamperedFile),tamperedBytes=fs.readFileSync(tamperedFile);
  tamperedBytes[tamperedBytes.length-1]^=1;
  fs.writeFileSync(tamperedFile,tamperedBytes);
  fs.utimesSync(tamperedFile,originalStats.atime,originalStats.mtime);
  assert.equal(fs.statSync(tamperedFile).size,originalStats.size);
  assert.equal(fs.statSync(tamperedFile).mtimeMs,originalStats.mtimeMs,"tampering preserves mtime");
  refuseUntouched(tamperedPayload,"api.openCloudRuntime()",/cloud_recovery_evidence_changed/u);


  for(const kind of ["payload","metadata"]) {
    const changedDuringCopy=init("history-"+kind+"-changes-during-validation");
    run(changedDuringCopy,"api.recoverCloudRoot()");
    const parent=path.join(changedDuringCopy,".eremite-cloud-recovery");
    const group=fs.readdirSync(parent).find(name=>JSON.parse(fs.readFileSync(path.join(parent,name,"operation.json"),"utf8")).kind==="recovery");
    const target=path.join(parent,group,kind==="payload"?"cloud.sqlite":"operation.json");
    const mainBefore=fs.readFileSync(path.join(changedDuringCopy,"cloud.sqlite"));
    const fixedMutationTime=new Date("2026-01-01T00:00:00Z");
    fs.utimesSync(target,fixedMutationTime,fixedMutationTime);
    const originalStat=fs.statSync(target),originalContent=fs.readFileSync(target);
    const rejected=run(changedDuringCopy,"api.openCloudRuntime()",{
      EREMITE_TEST_CLOUD_FAULT:"history-change-during-copy",
      EREMITE_TEST_CLOUD_HISTORY_FILE:target,EREMITE_TEST_CLOUD_HISTORY_KIND:kind,
    },kind==="payload"?/cloud_recovery_evidence_changed/u:/cloud_recovery_identity_mismatch/u);
    assert.equal(fs.statSync(target).size,originalStat.size,"mutation preserves size");
    assert.equal(fs.statSync(target).mtimeMs,originalStat.mtimeMs,"mutation restores the exact original mtime");
    assert.notEqual(fs.statSync(target).ctimeMs,originalStat.ctimeMs,"ctime exposes in-call modification despite unchanged size and mtime");
    assert.notDeepEqual(fs.readFileSync(target),originalContent,"observer changed old evidence after its first validation");
    assert.deepEqual(fs.readFileSync(path.join(changedDuringCopy,"cloud.sqlite")),mainBefore);
    assert.equal(rejected.io.some(event=>event.operation==="sqlite-open"&&event.filename===path.join(changedDuringCopy,"cloud.sqlite")),false,"cached historical validation cannot authorize source open after mutation");
  }

  const failedInit = root("init-before-publish");
  run(failedInit, "api.provisionCloudRoot()");
  run(failedInit, "api.initializeCloudRoot()", { EREMITE_TEST_CLOUD_FAULT: "before-publish" }, /synthetic_publish_failure/u);
  assert.equal(fs.existsSync(path.join(failedInit, "cloud.sqlite")), false);
  refuseUntouched(failedInit, "api.openCloudRuntime()", /cloud_not_initialized/u);
  run(failedInit, "api.initializeCloudRoot()", {}, /cloud_initialization_incomplete/u);
  const interruptedPublish = root("init-after-publish");
  run(interruptedPublish, "api.provisionCloudRoot()");
  run(interruptedPublish, "api.initializeCloudRoot()", { EREMITE_TEST_CLOUD_FAULT: "after-publish" }, /synthetic_publish_failure/u);
  assert.equal(fs.lstatSync(path.join(interruptedPublish, "cloud.sqlite")).nlink, 2);
  refuseUntouched(interruptedPublish, "api.openCloudRuntime()", /cloud_unsafe_file/u);

  const copyFailure = init("copy-failure");
  const copySourceBefore = fs.readFileSync(path.join(copyFailure, "cloud.sqlite"));
  run(copyFailure, "api.recoverCloudRoot()", { EREMITE_TEST_CLOUD_FAULT: "recovery-copy" }, /synthetic_copy_failure/u);
  assert.deepEqual(fs.readFileSync(path.join(copyFailure, "cloud.sqlite")), copySourceBefore);
  run(copyFailure, "(() => { const handle=api.openCloudRuntime(); handle.close(); return true; })()");
  const syncFailure=init("recovery-sync-failure");
  const preSync=fs.readFileSync(path.join(syncFailure,"cloud.sqlite"));
  const syncResult=run(syncFailure,"api.recoverCloudRoot()",{EREMITE_TEST_CLOUD_FAULT:"recovery-sync"},/synthetic_sync_failure/u);
  assert.deepEqual(fs.readFileSync(path.join(syncFailure,"cloud.sqlite")),preSync);
  assert.equal(syncResult.io.some(event=>event.operation==="sqlite-open"&&event.filename===path.join(syncFailure,"cloud.sqlite")),false);
  run(syncFailure,"api.checkCloudRoot()");
  const sourceFailure = init("source-open-failure");
  const sourceBefore = fs.readFileSync(path.join(sourceFailure, "cloud.sqlite"));
  run(sourceFailure, "api.openCloudRuntime()", { EREMITE_TEST_CLOUD_FAULT: "source-open" }, /synthetic_source_open_failure/u);
  assert.deepEqual(fs.readFileSync(path.join(sourceFailure, "cloud.sqlite")), sourceBefore);
  run(sourceFailure, "api.checkCloudRoot()");
  const fkFailure = init("foreign-key-failure");
  const fkResult = run(fkFailure, "api.checkCloudRoot()", { EREMITE_TEST_CLOUD_FAULT: "foreign-keys" }, /cloud_foreign_keys_unavailable/u);
  assert.equal(fkResult.io.some((event) => event.operation === "sqlite-open" && event.filename === path.join(fkFailure, "cloud.sqlite")), false);

  const crashMigrations = root("crash-migrations");
  for (const name of migrationNames) fs.copyFileSync(path.join(workspace,"cloud","migrations",name),path.join(crashMigrations,name));
  fs.writeFileSync(path.join(crashMigrations, `${nextMigration}_crash_probe.sql`), "CREATE TABLE cloud_migration_crash_probe(value TEXT); INSERT INTO cloud_migration_crash_probe VALUES('exactly-once');\n");
  const crashOptions = "{migrationDirectory:" + JSON.stringify(crashMigrations) + "}";
  for (const fault of ["migration-before-commit", "migration-after-commit"]) {
    const migrationRoot = init(fault);
    terminateDuring(migrationRoot, "api.migrateCloudRoot(" + crashOptions + ")", fault);
    if (fault === "migration-before-commit") {
      run(migrationRoot, "api.openCloudRuntime(" + crashOptions + ")", {}, /cloud_migration_pending/u);
      run(migrationRoot, "api.migrateCloudRoot(" + crashOptions + ")");
    }
    run(migrationRoot, "(() => { const handle=api.openCloudRuntime(" + crashOptions + "); handle.close(); return true; })()");
    const probeDb = new DatabaseSync(path.join(migrationRoot, "cloud.sqlite"), { readOnly: true });
    assert.deepEqual(probeDb.prepare("SELECT value FROM cloud_migration_crash_probe").all().map((row) => row.value), ["exactly-once"]);
    assert.equal(probeDb.prepare("SELECT COUNT(*) AS count FROM cloud_schema_migrations").get().count, migrationNames.length + 1);
    probeDb.close();
  }


  for(const phase of ["before","after"]) {
    const interrupted=init("recover-"+phase+"-checkpoint");
    const interruptedWriter=await writer(interrupted,"import * as api from "+JSON.stringify(apiUrl)+"; import {DatabaseSync} from 'node:sqlite'; api.openCloudRuntime(); const db=new DatabaseSync(process.env.EREMITE_DATA_DIR+'/cloud.sqlite'); db.exec(\"PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0; CREATE TABLE cloud_recover_interrupt_probe(value TEXT); INSERT INTO cloud_recover_interrupt_probe VALUES('committed'); BEGIN IMMEDIATE; INSERT INTO cloud_recover_interrupt_probe VALUES('uncommitted');\"); console.log('READY'); setInterval(()=>{},1000);");
    await kill(interruptedWriter);
    const mainBefore=fs.readFileSync(path.join(interrupted,"cloud.sqlite"));
    const walBefore=fs.readFileSync(path.join(interrupted,"cloud.sqlite-wal"));
    terminateDuring(interrupted,"api.recoverCloudRoot()","recover-"+phase+"-checkpoint");
    const parent=path.join(interrupted,".eremite-cloud-recovery");
    const retained=fs.readdirSync(parent).map(name=>path.join(parent,name)).find(candidate=>fs.existsSync(path.join(candidate,"cloud.sqlite-wal"))&&fs.readFileSync(path.join(candidate,"cloud.sqlite-wal")).equals(walBefore));
    assert.ok(retained,"interrupted recovery retains the exact original complete WAL group");
    assert.deepEqual(fs.readFileSync(path.join(retained,"cloud.sqlite")),mainBefore);
    const complete=JSON.parse(fs.readFileSync(path.join(retained,"complete.json"),"utf8"));
    assert.equal(complete.manifestSha256,createHash("sha256").update(fs.readFileSync(path.join(retained,"manifest.json"))).digest("hex"));
    const retainedBefore=snapshot(retained);
    run(interrupted,"(() => { const handle=api.openCloudRuntime();handle.close();return true;})()");
    assert.equal(snapshot(retained),retainedBefore,"restart never changes the retained recovery-before group");
    const inspected=new DatabaseSync(path.join(interrupted,"cloud.sqlite"),{readOnly:true});
    assert.deepEqual(inspected.prepare("SELECT value FROM cloud_recover_interrupt_probe").all().map(row=>row.value),["committed"]);
    inspected.close();
  }

  const gateRoot = init("uncertain-gate");
  fs.writeFileSync(path.join(gateRoot, ".eremite-cloud-gate.json"), JSON.stringify({ formatVersion: 1, datasetId, token: randomUUID(), pid: "unknown", processIdentity: "unknown" }));
  const gateBefore = snapshot(gateRoot);
  const gateResult = run(gateRoot, "api.openCloudRuntime()", {}, /cloud_recovery_gate_busy/u);
  assert.equal(snapshot(gateRoot), gateBefore);
  assert.equal(gateResult.io.some((event) => event.operation === "sqlite-open"), false);

  const missingRoot = path.join(directory, "never-created");
  run(missingRoot, "api.provisionCloudRoot()", {}, /ENOENT|path|root/u);
  assert.equal(fs.existsSync(missingRoot), false);
  assert.equal(snapshot(local), localBefore);
  isolationPassed=true;
  console.log("Clean restart regression passed: 20 fresh-history cold starts and 3 after 3 explicit recovery groups; group count/bytes/SHA unchanged, historical payloads SHA-read once per API.");
  console.log("Cloud data isolation passed: " + count + " subprocess scenarios; SQLite " + check.value.sqliteVersion + "; committed WAL preserved, uncommitted work rolled back, full recovery group sealed before source open. Actual power loss and real Linux: NOT VERIFIED.");
} finally {
  await Promise.allSettled(Array.from(children).map(async child=>{if(child.exitCode===null&&child.signalCode===null){const closed=new Promise(resolve=>child.once('close',resolve));child.kill('SIGKILL');await closed;}}));
  const target=path.resolve(directory);if(path.dirname(target)!==path.resolve(fs.realpathSync(tmpdir()))||!path.basename(target).startsWith('eremite-cloud-data-test-'))throw Error('unsafe data isolation cleanup');
  if(isolationPassed)fs.rmSync(target,{recursive:true,force:true,maxRetries:10,retryDelay:100});
  else console.log(JSON.stringify({event:'cloud_data_isolation_failure_fixture_retained',directory:target}));
}
