// Modified for Eremite. Check the complete qpdf runtime before executing it.
import { createHash } from "node:crypto";
export const QPDF_DIGESTS: Readonly<Record<string,string>> = {
  "concrt140.dll": "8efda0374a4b4df975feeefbea3d86cafdd36802a0144c3d261295bd268071c7",
  "msvcp140.dll": "59d325227321d52b9a523ea401ce6787a5d59f78229a0ff3a6f124e5d3445685",
  "msvcp140_1.dll": "1c6522f4d005539109aa040f063659704bfda94a224142f50942573cfbcf7ec9",
  "msvcp140_2.dll": "56318c983acc3914f8523be61f6b1f1c91e6c1ae4b6c531169882aa59baaec6b",
  "msvcp140_atomic_wait.dll": "8b10c6bd4c3c427ce7c8be96ef0fef0f8187bc236962be62a03caef834b37dcd",
  "msvcp140_codecvt_ids.dll": "695dbb4921cc1536429d238488cbee73581357a2fa05bb5c87b0f6ae48efcaca",
  "qpdf.exe": "7426cec9dcbbe47d828205c0ef8d2c67596e8dd52cf6295125cf627f94c98766",
  "qpdf30.dll": "cbddc7c6535c196424165a4f33c1a89c104eb90d77911b8cfbb6ab46d36077e4",
  "vcruntime140.dll": "eb1ee979bf02324712346e5bdbfc59c785388bc50d18cc2688aae4b0734915a0",
  "vcruntime140_1.dll": "a14b4a42a2c6df04d6d53a8340816023d953406f7f3d94996c7cab30c414ff63"
};
/** External qpdf prerequisite. Resolve only PATH entries; never use vendor or cwd. */
import { statSync, realpathSync, readFileSync, lstatSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { runProcess, DEFAULT_STDERR_MAX_BYTES, DEFAULT_STDOUT_MAX_BYTES } from "./spawn.js";

export const QPDF_VERSION = "12.4.3";

/** Resolve the first qpdf executable on the caller's PATH to an absolute path. */
export function resolveQpdfExecutable(): string | null {
  const searchPath = process.env["PATH"] ?? process.env["Path"] ?? "";
  const name = process.platform === "win32" ? "qpdf.exe" : "qpdf";
  for (const entry of searchPath.split(delimiter)) {
    const directory = entry.trim().replace(/^"(.*)"$/, "$1");
    // Empty/relative entries would implicitly search cwd instead of an installed prerequisite.
    if (!isAbsolute(directory)) continue;
    const candidate = join(directory, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      if (process.platform !== "win32" || process.arch !== "x64") return null;
      const root = realpathSync(directory);
      if (root.startsWith("\\\\")) return null;
      for (const [file, expected] of Object.entries(QPDF_DIGESTS)) {
        const absolute = join(root,file);
        const entry = lstatSync(absolute);
        if (!entry.isFile() || entry.isSymbolicLink() || realpathSync(absolute) !== absolute ||
            createHash("sha256").update(readFileSync(absolute)).digest("hex") !== expected) return null;
      }
      return join(root,name);
    } catch {
      // Continue to the next explicitly configured PATH directory.
    }
  }
  return null;
}

export function getQpdfExecutable(): string {
  const executable = resolveQpdfExecutable();
  if (executable === null) throw new Error("qpdf 12.4.3 external prerequisite not found on PATH");
  return executable;
}

export function isRuntimePresent(): boolean {
  return resolveQpdfExecutable() !== null;
}

/** Probe before execution; callers keep the same resolved executable for the invocation. */
export async function verifyQpdfVersion(timeoutMs: number, executable?: string): Promise<string | null> {
  const exe = executable ?? resolveQpdfExecutable();
  if (exe === null) return "qpdf external prerequisite missing from PATH";
  try {
    const res = await runProcess(exe, ["--version"], {
      timeoutMs,
      stdoutMaxBytes: DEFAULT_STDOUT_MAX_BYTES,
      stderrMaxBytes: DEFAULT_STDERR_MAX_BYTES
    });
    if (res.timedOut) return "qpdf version probe timed out";
    if (res.exitCode !== 0) return "qpdf version probe failed";
    if (res.stdoutTruncated || res.stderrTruncated) return "qpdf version output truncated";
    const match = /^qpdf\s+version\s+(\S+)\s*$/im.exec(res.stdout + "\n" + res.stderr);
    if (!match) return "qpdf version not reported";
    return match[1] === QPDF_VERSION ? null : "qpdf version mismatch: " + match[1];
  } catch {
    return "qpdf executable not runnable";
  }
}
