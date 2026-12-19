import { assertLocalRuntime } from "../src/platform/runtime/target.mjs";
import { realpathSync } from "node:fs";

assertLocalRuntime();
import { createRequire } from "node:module";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { acquireProductionLease, buildProduction } from './build-snapshot.mjs';
import { listenOptions } from './next-listen-policy.mjs';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.dirname(scriptDirectory);
const requestedCommand = process.argv[2];
const forwardedArguments = process.argv.slice(3);

if (!["dev", "build", "start"].includes(requestedCommand)) {
  throw new Error(`Unsupported Next command: ${requestedCommand ?? "missing"}`);
}

if (realpathSync(process.cwd()) !== realpathSync(projectRoot)) {
  throw new Error(`Eremite must be started from ${projectRoot}. Current directory: ${process.cwd()}`);
}

// Enter the physical-copy policy before resolving ANY installed packages.
if (requestedCommand === 'build') {
  buildProduction(projectRoot, forwardedArguments);
} else {
  const listener = listenOptions(requestedCommand, forwardedArguments);
  const requireFromProject = createRequire(path.join(projectRoot, "package.json"));
  const projectNodeModulesRoot = realpathSync(path.join(projectRoot, "node_modules"));
  for (const packageName of ["next", "react", "react-dom"]) {
    const packageJsonPath = realpathSync(requireFromProject.resolve(`${packageName}/package.json`));
    const expectedPackageRoot = realpathSync(path.join(projectRoot, "node_modules", packageName));
    if (!expectedPackageRoot.startsWith(`${projectNodeModulesRoot}${path.sep}`)) {
      throw new Error(`${packageName} is linked outside Eremite: ${expectedPackageRoot}`);
    }
    if (packageJsonPath !== path.join(expectedPackageRoot, "package.json")) {
      throw new Error(`${packageName} resolves outside Eremite: ${packageJsonPath}`);
    }
  }
  const nextBinary = requireFromProject.resolve("next/dist/bin/next");
  const nextOutputDirectory = requestedCommand === "dev" ? ".next-dev" : ".next";
  const lease = requestedCommand === 'start' ? acquireProductionLease(projectRoot, 'start') : undefined;
  let child;
  try {
    child = spawn(process.execPath, [nextBinary, ...listener.args], {
      cwd: projectRoot,
      env: { ...process.env, EREMITE_NEXT_DIST_DIR: nextOutputDirectory, EREMITE_HTTP_PORT: listener.port },
      stdio: "inherit",
      windowsHide: true,
    });
    if (child.pid) lease?.child(child.pid);
    const stop = () => child.kill();
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
    try {
      process.exitCode = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', code => resolve(code ?? 1));
      });
    } finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await new Promise(resolve => child.once('close', resolve));
    }
    lease?.release();
  }
}
