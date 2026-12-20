import { checkBaseline } from './repository-policy.mjs';
import { readFileSync, lstatSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { inspect, isGitHubPrivacyEmail } from "./check-source.mjs";

const scanPublicBytes = (name, bytes) => inspect(name, bytes);
const scanPublicText = (name, text) => inspect(name, Buffer.from(text, "utf8"));
export function checkPublicExposure({ cwd = process.cwd(), staged = false, textFiles = [], extraFiles = [], includeUntracked = false, checkIdentity = false, base, head = "HEAD" } = {}) {
  const findings = [];
  function git(...args) {
    const result = spawnSync("git", args, { cwd, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
    if (result.status !== 0) throw new Error("Cannot inspect public Git snapshot");
    return result.stdout;
  }
  const filenames = git("ls-files", "--cached", ...(includeUntracked && !staged ? ["--others", "--exclude-standard"] : []), "-z").toString("utf8").split("\0").filter(Boolean);
  for (const filename of new Set([...filenames, ...extraFiles])) {
    if (!staged && lstatSync(path.isAbsolute(filename) ? filename : path.join(cwd, filename)).isSymbolicLink()) { findings.push({ location: "source entry", line: 1, rule: "symbolic-file" }); continue; }
    const bytes = staged && filenames.includes(filename) ? git("show", ":" + filename) : readFileSync(path.isAbsolute(filename) ? filename : path.join(cwd, filename));
    findings.push(...scanPublicBytes(filenames.includes(filename) ? filename : "prepared file " + path.basename(filename), bytes));
  }
  for (const file of textFiles) findings.push(...scanPublicBytes("submitted metadata", readFileSync(file)));
  if (checkIdentity) {
    for (const role of ["AUTHOR", "COMMITTER"]) {
      const identity = git("var", "GIT_" + role + "_IDENT").toString("utf8");
      findings.push(...scanPublicText("proposed " + role.toLowerCase() + " identity", identity));
      const email = /<([^>]+)>/u.exec(identity)?.[1];
      if (!email || !isGitHubPrivacyEmail(email)) findings.push({ location: "proposed identity", line: 1, rule: "commit-identity", role: role.toLowerCase() });
    }
  }
  if (base) {
    // Only new commits are checked; historical objects are never silently rewritten.
    const commits = git("rev-list", /^0+$/u.test(base) ? head : `${base}..${head}`).toString("utf8").trim().split("\n").filter(Boolean);
    for (const sha of commits) {
      const message = git("show", "-s", "--format=%B", sha).toString("utf8");
      const changed = git("diff-tree", "--root", "--no-commit-id", "-r", "--name-only", "--diff-filter=AM", "-z", sha).toString("utf8").split("\0").filter(Boolean);
      for (const filename of changed) findings.push(...scanPublicBytes(filename, git("show", sha + ":" + filename)));
      findings.push(...scanPublicText("new commit " + sha.slice(0, 12), message));
      const identity = git("show", "-s", "--format=%an%x00%ae%x00%cn%x00%ce", sha).toString("utf8").trimEnd().split("\0");
      const location = "new commit identity " + sha.slice(0, 12);
      findings.push(...scanPublicText(location, `${identity[0]} <${identity[1]}>\n${identity[2]} <${identity[3]}>`));
      for (const [role, email] of [["author", identity[1]], ["committer", identity[3]]]) {
        if (!email || !isGitHubPrivacyEmail(email)) findings.push({ location, line: 1, rule: "commit-identity", role });
      }
    }
  }
  return { files: filenames.length + extraFiles.length, findings };
}

function main(args) {
  const root = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", windowsHide: true });
  if (root.status !== 0 || path.resolve(root.stdout.trim()) !== process.cwd()) {
    console.error("Run the delivery check from the root of a complete Git clone. For a source ZIP, run npm run check:source.");
    process.exitCode = 1;
    return;
  }
  checkBaseline(args);
  const options = { textFiles: [], extraFiles: [] };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--staged") options.staged = true;
    else if (arg === "--include-untracked") options.includeUntracked = true;
    else if (arg === "--check-identity") options.checkIdentity = true;
    else if (["--base", "--head", "--text-file", "--extra-file"].includes(arg)) {
      const value = args[++index];
      if (!value || value.startsWith("--")) throw new Error("Missing check option value");
      if (arg === "--text-file") options.textFiles.push(value);
      else if (arg === "--extra-file") options.extraFiles.push(value);
      else options[arg.slice(2)] = value;
    } else throw new Error("Unknown public exposure check option");
  }
  if (!options.base && process.env.GITHUB_ACTIONS === "true" && process.env.GITHUB_EVENT_PATH) {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    if (process.env.GITHUB_EVENT_NAME === "pull_request") {
      options.base = event.pull_request.base.sha;
      options.head = event.pull_request.head.sha;
      options.textFiles = [...options.textFiles];
      const metadata = event.pull_request.title + "\n" + (event.pull_request.body ?? "");
      const findings = scanPublicText("pull request metadata", metadata);
      if (findings.length) { console.error(JSON.stringify({ findings })); process.exitCode = 1; return; }
    } else if (process.env.GITHUB_EVENT_NAME === "push") options.base = event.before;
    else if (process.env.GITHUB_EVENT_NAME === "release") {
      const findings = scanPublicText("release metadata", (event.release.name ?? "") + "\n" + (event.release.body ?? ""));
      if (findings.length) { console.error(JSON.stringify({ findings })); process.exitCode = 1; return; }
    }
  }
  const result = checkPublicExposure(options);
  if (result.findings.length) { console.error(JSON.stringify(result)); process.exitCode = 1; }
  else console.log(`Public exposure check passed: ${result.files} tracked files, fixed archives and submitted metadata; matched values are never printed.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch { console.error("Public exposure check failed: snapshot or metadata could not be inspected."); process.exitCode = 1; }
}
