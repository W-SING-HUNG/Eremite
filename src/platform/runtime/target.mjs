import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Freeze deployment identity. Local paths retain their original database-import timing.
const settings = Object.freeze({
  target: process.env.EREMITE_RUNTIME_TARGET ?? "local",
  data: process.env.EREMITE_DATA_DIR,
  dataset: process.env.EREMITE_DATASET_ID,
  protected: process.env.EREMITE_PROTECTED_LOCAL_ROOTS,
  cwd: process.cwd(),
});
const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export function runtimeError(code) { return Object.assign(new Error(code), { code }); }
export function getRuntimeTarget() {
  if (settings.target !== "local" && settings.target !== "cloud") throw runtimeError("runtime_target_invalid");
  return settings.target;
}
function exists(filename) {
  try { fs.lstatSync(filename); return true; }
  catch (error) { if (error.code === "ENOENT" || error.code === "ENOTDIR") return false; throw error; }
}
export function localDataDirectory() {
  const configured = process.env.EREMITE_DATA_DIR;
  return configured ? path.resolve(configured) : path.join(process.cwd(), "data");
}
/** @param {string} [selectedDirectory] */
export function assertLocalRuntime(selectedDirectory) {
  if (getRuntimeTarget() !== "local") throw runtimeError("capability_disabled");
  if (settings.dataset !== undefined || settings.protected !== undefined || process.env.EREMITE_DATASET_ID !== undefined || process.env.EREMITE_PROTECTED_LOCAL_ROOTS !== undefined) throw runtimeError("local_cloud_configuration_conflict");
  const root = selectedDirectory ?? localDataDirectory();
  const names = [".eremite-root.json", "cloud.sqlite", "cloud.sqlite-wal", "cloud.sqlite-shm", "cloud.sqlite-journal",
    ".eremite-cloud-lease.json", ".eremite-cloud-gate.json", ".eremite-cloud-recovery"];
  if (names.some((name) => exists(path.join(root, name))) || exists(path.join(root, "files", "workspaces"))) {
    throw runtimeError("local_cloud_root_rejected");
  }
}
function protectedRoots() {
  const roots = new Set([sourceRoot, path.join(settings.cwd, "data")]);
  // Discover checkout paths only. Never enumerate or open their data directories.
  try {
    const dotGit = path.join(sourceRoot, ".git");
    const detail = fs.lstatSync(dotGit);
    let gitDir = dotGit;
    if (detail.isFile()) {
      const match = /^gitdir: (.+)\s*$/u.exec(fs.readFileSync(dotGit, "utf8").trim());
      if (!match) throw runtimeError("repository_identity_invalid");
      gitDir = path.resolve(sourceRoot, match[1]);
    }
    const commonFile = path.join(gitDir, "commondir");
    const common = exists(commonFile) ? path.resolve(gitDir, fs.readFileSync(commonFile, "utf8").trim()) : gitDir;
    roots.add(path.dirname(common));
    const worktrees = path.join(common, "worktrees");
    if (exists(worktrees)) for (const name of fs.readdirSync(worktrees)) {
      const entry = fs.readFileSync(path.join(worktrees, name, "gitdir"), "utf8").trim();
      roots.add(path.dirname(entry));
    }
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw runtimeError("protected_roots_unavailable");
  }
  if (settings.protected !== undefined) {
    let entries;
    try { entries = JSON.parse(settings.protected); } catch { throw runtimeError("protected_roots_invalid"); }
    if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== "string" || !path.isAbsolute(entry) || !entry.trim())) {
      throw runtimeError("protected_roots_invalid");
    }
    entries.forEach((entry) => roots.add(path.resolve(entry)));
  }
  return Object.freeze([...roots]);
}
export function validateCloudConfiguration() {
  if (getRuntimeTarget() !== "cloud") throw runtimeError("runtime_target_mismatch");
  if (!settings.data || !path.isAbsolute(settings.data) || settings.data !== settings.data.trim() || settings.data.split(/[\\/]/u).some(part => part === "." || part === "..")
      || /^[\\/]{2}/u.test(settings.data) || /[\u0000-\u001f]/u.test(settings.data)) throw runtimeError("cloud_data_root_required");
  if (!settings.dataset || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(settings.dataset)) {
    throw runtimeError("cloud_dataset_id_required");
  }
  return Object.freeze({ target: "cloud", dataDirectory: path.resolve(settings.data), datasetId: settings.dataset, protectedLocalRoots: protectedRoots() });
}
