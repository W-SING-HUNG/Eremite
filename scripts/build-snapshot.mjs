import * as fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

// Enumerate only these roots. Never enumerate the checkout to discover inputs.
export const buildInputs = Object.freeze([
  'package.json', 'package-lock.json', 'next.config.ts', 'next-env.d.ts', 'tsconfig.json',
  'src', 'public', 'db/migrations', 'node_modules',
  'scripts/run-next.mjs', 'scripts/next-listen-policy.mjs', 'scripts/build-snapshot.mjs', 'scripts/windows-credential-store.ps1',
]);
const stampName = '.eremite-build-snapshot.json';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const normalized = p => path.resolve(p).replace(/^\\\\\?\\/, '').toLowerCase();
const inside = (root, p) => normalized(p).startsWith(normalized(root) + path.sep);
const forbidden = p => {
  const parts = p.split(/[\\/]/u).map(part => part.toLowerCase());
  // Package-owned data/ resources are legitimate dependencies. Only the
  // checkout's top-level data/ is private; local configuration is never input.
  return parts[0] === 'data' || parts.some(part => ['.qa', '.git'].includes(part) || part.startsWith('.env'));
};
function fail(message) { throw new Error(`Build isolation: ${message}`); }

// Node identifies symlinks/junctions, but not every Windows reparse tag. Check
// all tags using the built-in Windows API before opening any input contents.
function verifyReparsePoints(root, inputs, outputAliases = false) {
  if (process.platform !== 'win32') return;
  const script = `
$ErrorActionPreference = 'Stop'
try {
  $spec = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $links = [System.Collections.Generic.List[string]]::new()
  function CheckEntry([string]$p) {
    $attributes = [System.IO.File]::GetAttributes($p)
    if (($attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { $links.Add($p); return }
    if (($attributes -band [System.IO.FileAttributes]::Directory) -ne 0) {
      foreach ($child in [System.IO.Directory]::EnumerateFileSystemEntries($p)) {
        $name = [System.IO.Path]::GetFileName($child)
        if ($name -in @('.qa', '.git') -or $name.StartsWith('.env', [System.StringComparison]::OrdinalIgnoreCase)) { throw 'local configuration' }
        CheckEntry $child
      }
    }
  }
  foreach ($relative in $spec.inputs) {
    $p = [string]$spec.root
    foreach ($part in ($relative -split '[\\\\/]')) {
      if (([System.IO.File]::GetAttributes($p) -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'linked ancestor' }
      $p = [System.IO.Path]::Combine($p, $part)
    }
    try { CheckEntry $p } catch [System.IO.FileNotFoundException] { if ($relative -ne 'public') { throw } } catch [System.IO.DirectoryNotFoundException] { if ($relative -ne 'public') { throw } }
  }
  [Console]::Out.Write((ConvertTo-Json -InputObject @($links.ToArray()) -Compress))
} catch { [Console]::Error.Write('Unverifiable build input'); exit 1 }
`;
  const system = process.env.SystemRoot ?? 'C:\\Windows';
  const profile = fs.mkdtempSync(path.join(tmpdir(), 'eremite-input-check-'));
  try {
    const result = spawnSync(path.join(system, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], {
      input: JSON.stringify({ root, inputs }), encoding: 'utf8', windowsHide: true,
      env: { SystemRoot: system, WINDIR: system, PATH: path.join(system, 'System32'), USERPROFILE: profile, HOME: profile, APPDATA: profile, LOCALAPPDATA: profile, TEMP: profile, TMP: profile },
      maxBuffer: 1024 * 1024,
    });
    if (result.error || result.status !== 0) fail('Windows reparse verification failed');
    for (const link of JSON.parse(result.stdout)) {
      if (!outputAliases || !inside(path.join(root, '.next/node_modules'), link) || !fs.lstatSync(link).isSymbolicLink()) fail('Windows reparse input rejected');
    }
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
}

function plain(p) {
  const info = fs.lstatSync(p);
  if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile()) || (info.isFile() && info.nlink !== 1)) fail('linked or unverifiable input');
  return info;
}

function canonicalRoot(root) {
  plain(root);
  if (normalized(fs.realpathSync(root)) !== normalized(root)) fail('input root resolves outside its lexical path');
}

// Check each component before descending; realpath is never called on a link.
function components(root, relative) {
  if (path.isAbsolute(relative) || relative.split(/[\\/]/u).some(p => p === '..') || forbidden(relative)) fail('unapproved input path');
  let p = root;
  plain(p);
  for (const part of relative.split(/[\\/]/u)) { p = path.join(p, part); plain(p); }
  return p;
}

function fileBytes(p) {
  const before = plain(p);
  const fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== before.ino || opened.dev !== before.dev) fail('input changed before opening');
    const bytes = fs.readFileSync(fd);
    const after = fs.fstatSync(fd), current = plain(p);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || current.ino !== before.ino || current.dev !== before.dev || current.mtimeMs !== before.mtimeMs) fail('input changed while copying');
    return bytes;
  } finally { fs.closeSync(fd); }
}

function visit(root, relative, onFile, onDirectory = () => {}) {
  const start = components(root, relative);
  function descend(p, rel) {
    const info = plain(p);
    if (info.isFile()) { onFile(p, rel); return; }
    onDirectory(p, rel);
    for (const entry of fs.readdirSync(p)) {
      const child = path.join(rel, entry);
      if (forbidden(child)) fail('sensitive name in approved input root');
      descend(path.join(root, child), child);
    }
    const after = plain(p);
    if (after.ino !== info.ino || after.dev !== info.dev) fail('input directory changed');
  }
  descend(start, relative);
}

export function captureInputs(root, destination, progress = (_count) => {}) {
  canonicalRoot(root);
  verifyReparsePoints(root, buildInputs);
  const files = [];
  for (const input of buildInputs) {
    // public is the sole optional input. No fallback discovery or root glob.
    if (input === 'public') {
      try { fs.lstatSync(path.join(root, input)); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    }
    visit(root, input, (p, relative) => {
      const bytes = fileBytes(p);
      files.push({ path: relative.replaceAll(path.sep, '/'), sha256: digest(bytes) });
      if (files.length % 5000 === 0) progress(files.length);
      if (destination) {
        const target = path.join(destination, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, bytes, { flag: 'wx' });
      }
    }, (_p, relative) => { if (destination) fs.mkdirSync(path.join(destination, relative), { recursive: true }); });
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

export function createBuildSnapshot(root) {
  const temporaryBase = path.resolve(tmpdir());
  const configuredData = process.env.EREMITE_DATA_DIR ? path.resolve(root, process.env.EREMITE_DATA_DIR) : path.join(root, 'data');
  if ([root, configuredData].some(protectedRoot => normalized(temporaryBase) === normalized(protectedRoot) || inside(protectedRoot, temporaryBase))) fail('temporary base must be outside the project and runtime data');
  // Windows TEMP can use an 8.3 user-directory alias while native Turbopack
  // emits long-path dependency links. Establish one native physical spelling
  // for the newly created, owned root BEFORE copying or launching Next.
  let work = fs.mkdtempSync(path.join(tmpdir(), 'eremite-build-'));
  try {
    work = fs.realpathSync.native(work);
    const source = path.join(work, 'source');
    fs.mkdirSync(source);
    const files = captureInputs(root, source, count => console.log(`Copied and hashed ${count} physical build inputs.`)), nonce = randomUUID();
    const stamp = Buffer.from(JSON.stringify({ version: 1, nonce, files }));
    fs.writeFileSync(path.join(source, stampName), stamp, { flag: 'wx' });
    return { work, source, nonce, files, manifestHash: digest(stamp) };
  } catch (error) { fs.rmSync(work, { recursive: true, force: true }); throw error; }
}

// Prior supported launchers did not own our new artifact lease. A scoped,
// read-only Windows process check protects that first upgrade as well. Do not
// return command lines (which can contain unrelated credentials) to Node/logs.
function assertNoLegacyProduction(root) {
  if (process.platform !== 'win32') fail('production replacement requires the verified Windows process check');
  const script = `
$ErrorActionPreference = 'Stop'
# This dedicated helper needs only Windows-shipped modules. Set this AFTER
# startup, which otherwise rebuilds user/AllUsers search roots even in our
# minimal environment. Keep cold module discovery inside the same 10s bound.
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
function Finish([int]$status, [string]$state) {
  [Console]::Out.WriteLine((@{version=1;state=$state;retries=$script:retries} | ConvertTo-Json -Compress))
  exit $status
}
$script:retries = 0
try {
  $binary = [Console]::In.ReadToEnd()
  if ([string]::IsNullOrWhiteSpace($binary) -or $binary -ne $binary.Trim() -or $binary.Length -gt 32767 -or
      $binary -match '[\\x00-\\x1f]' -or $binary -notmatch '^(?:[A-Za-z]:\\\\|\\\\\\\\[^\\\\]+\\\\[^\\\\]+\\\\)' -or
      -not $binary.EndsWith('\\node_modules\\next\\dist\\bin\\next', [StringComparison]::OrdinalIgnoreCase)) {
    Finish 5 'invalid-input'
  }
  # Literal matching after a fixed query: stdin never becomes WQL syntax.
  # Preserve the previous path-containing / " start" coverage, including NT
  # namespace prefixes. This repair must not narrow legacy-process detection.
  $legacy = '(?i)' + [regex]::Escape($binary)
  $pending = @{}
  function Identity($row) {
    if ($null -eq $row.CreationDate) { return '' }
    return ([datetime]$row.CreationDate).ToUniversalTime().Ticks.ToString()
  }
  function Inspect($rows) {
    $seen = @{}
    foreach ($row in $rows) {
      $number = [long]$row.ProcessId
      if ($number -le 0 -or $number -gt 4294967295 -or $seen.ContainsKey($number)) { throw 'invalid-process-result' }
      $seen[$number] = $true
      if ($row.CommandLine -match $legacy -and $row.CommandLine -match '(?i) start') { Finish 2 'legacy-production' }
      $identity = Identity $row
      if ($pending.ContainsKey($number)) {
        # Creation time identifies a process, not just its reusable PID. An
        # absent creation time cannot establish either continuity or reuse.
        if ($pending[$number] -eq '' -or $identity -eq '') { continue }
        if ($pending[$number] -ne $identity) {
          # A different reliable creation time proves the previous identity
          # exited. The replacement is independently classified below.
          $pending.Remove($number)
          if ([string]::IsNullOrWhiteSpace($row.CommandLine)) { $pending[$number] = $identity }
        } elseif ([string]::IsNullOrWhiteSpace($row.CommandLine)) { $pending[$number] = $identity }
        else { $pending.Remove($number) }
      } elseif ([string]::IsNullOrWhiteSpace($row.CommandLine)) {
        $pending[$number] = $identity
      }
    }
    # Both queries cover every pending PID. Absence proves that identity has
    # exited; a replacement row must itself pass Inspect, even after PID reuse.
    foreach ($number in @($pending.Keys)) {
      if (-not $seen.ContainsKey($number)) { $pending.Remove($number) }
    }
  }
  # Two complete sweeps: new legacy production is checked globally, including
  # while resolving an earlier cohort. Every observed NULL must be resolved;
  # newly appearing NULLs never inherit another process's retry history.
  for ($sweep = 0; $sweep -lt 2; $sweep++) {
    do {
      $rows = @(Get-CimInstance -Query "SELECT ProcessId,CreationDate,CommandLine FROM Win32_Process WHERE Name='node.exe'")
      Inspect $rows
      if ($pending.Count -eq 0) { break }
      if ($script:retries -ge 4) { Finish 4 'identity-unresolved' }
      $script:retries++
      Start-Sleep -Milliseconds 100
      # Only numeric, validated PIDs enter this query. New processes are also
      # checked by the complete sweep before every further retry/final success.
      $filter = (@($pending.Keys) | ForEach-Object { 'ProcessId=' + $_ }) -join ' OR '
      if ([string]::IsNullOrWhiteSpace($filter)) { Finish 5 'invalid-query' }
      $rows = @(Get-CimInstance -Query ("SELECT ProcessId,CreationDate,CommandLine FROM Win32_Process WHERE Name='node.exe' AND (" + $filter + ')'))
      Inspect $rows
    } while ($pending.Count -ne 0)
  }
  Finish 0 'clear'
} catch { Finish 3 'query-failed' }
`;
  const binary = path.join(root, 'node_modules/next/dist/bin/next');
  if (!path.isAbsolute(binary) || /[\x00-\x1f]/u.test(binary) || binary.trim() !== binary) fail('invalid production process query input; no artifact replacement');
  const system = process.env.SystemRoot ?? 'C:\\Windows';
  const profile = fs.mkdtempSync(path.join(root, '.next-production-lock/process-check-'));
  try {
    const result = spawnSync(path.join(system, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], {
      input: binary, encoding: 'utf8', windowsHide: true, timeout: 10000,
      env: { SystemRoot: system, WINDIR: system, PATH: path.join(system, 'System32'), USERPROFILE: profile, HOME: profile, APPDATA: profile, LOCALAPPDATA: profile, TEMP: profile, TMP: profile },
    });
    if (result.error) fail(`process inspection ${result.error.code === 'ETIMEDOUT' ? 'timeout' : 'spawn-failed'}; no artifact replacement`);
    let report;
    try { report = JSON.parse(result.stdout); } catch { fail('process inspection invalid-result; no artifact replacement'); }
    const states = { 0: 'clear', 2: 'legacy-production', 3: 'query-failed', 4: 'identity-unresolved', 5: 'invalid-input' };
    if (report?.version !== 1 || !Object.hasOwn(states, result.status) || report.state !== states[result.status] ||
        !Number.isInteger(report.retries) || report.retries < 0 || report.retries > 4 || result.signal || result.stderr?.trim()) {
      fail('process inspection invalid-result; no artifact replacement');
    }
    if (result.status === 2) fail('legacy production is in use; no artifact replacement');
    if (result.status !== 0) fail(`process inspection ${report.state}; no artifact replacement`);
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
}

// Run exactly once in the wrapper BEFORE starting Next. Next reloads config in
// multiple workers; those workers verify the inherited context/manifest digest.
export function verifySnapshotInputs(snapshot) {
  if (JSON.stringify(captureInputs(snapshot.source, undefined, count => console.log(`Revalidated ${count} snapshot inputs.`))) !== JSON.stringify(snapshot.files)) fail('snapshot input manifest mismatch');
}

/** Called at every production config load, including all Next workers. */
export function assertBuildSnapshot() {
  const root = process.env.EREMITE_BUILD_SNAPSHOT_ROOT;
  if (!root || normalized(root) !== normalized(process.cwd())) fail('use npm run build; production builds require a physical snapshot');
  plain(root);
  const bytes = fileBytes(path.join(root, stampName));
  const stamp = JSON.parse(bytes.toString('utf8'));
  if (stamp.version !== 1 || !stamp.nonce || stamp.nonce !== process.env.EREMITE_BUILD_SNAPSHOT_TOKEN) fail('unverified snapshot context');
  if (digest(bytes) !== process.env.EREMITE_BUILD_SNAPSHOT_HASH) fail('snapshot manifest digest mismatch');
  // No scan of any prohibited directory is needed: only the fixed inputs exist
  // in a wrapper-created, fresh directory with physical dependencies.
}

export function buildEnvironment(snapshot) {
  const env = {};
  for (const key of ['SystemRoot', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const profile = path.join(snapshot.work, 'profile'), temp = path.join(snapshot.work, 'temp');
  for (const p of [profile, temp, path.join(profile, 'AppData/Local'), path.join(profile, 'AppData/Roaming')]) fs.mkdirSync(p, { recursive: true });
  Object.assign(env, {
    PATH: [path.dirname(process.execPath), path.join(env.SystemRoot ?? 'C:\\Windows', 'System32')].join(path.delimiter),
    HOME: profile, USERPROFILE: profile, APPDATA: path.join(profile, 'AppData/Roaming'), LOCALAPPDATA: path.join(profile, 'AppData/Local'),
    TEMP: temp, TMP: temp, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1',
    NEXT_PRIVATE_OUTPUT_TRACE_ROOT: snapshot.source,
    EREMITE_DATA_DIR: path.join(snapshot.work, 'runtime-data'), EREMITE_NEXT_DIST_DIR: '.next',
    EREMITE_BUILD_SNAPSHOT_ROOT: snapshot.source, EREMITE_BUILD_SNAPSHOT_TOKEN: snapshot.nonce,
    ...(snapshot.manifestHash ? { EREMITE_BUILD_SNAPSHOT_HASH: snapshot.manifestHash } : {}),
  });
  return env;
}

// A production start owns this lease for its entire lifetime. An abandoned
// complete start lease is reclaimable only when BOTH owner and server are dead.
export function acquireProductionLease(root, kind) {
  const directory = path.join(root, '.next-production-lock');
  try { fs.mkdirSync(directory); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    plain(directory);
    let previous;
    try { previous = JSON.parse(fileBytes(path.join(directory, 'owner.json')).toString('utf8')); } catch { fail('production lease is incomplete; inspect it before recovery'); }
    const dead = pid => {
      if (!Number.isSafeInteger(pid) || pid <= 0) return false;
      try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; }
    };
    if (previous.kind !== 'start' || !dead(previous.owner) || !dead(previous.child)) fail('production version is in use or publication needs recovery');
    fs.unlinkSync(path.join(directory, 'owner.json')); fs.rmdirSync(directory);
    fs.mkdirSync(directory);
  }
  const token = randomUUID();
  const write = child => fs.writeFileSync(path.join(directory, 'owner.json'), JSON.stringify({ token, owner: process.pid, child, kind }));
  try { write(null); assertNoLegacyProduction(root); }
  catch (e) { fs.rmSync(path.join(directory, 'owner.json'), { force: true }); fs.rmdirSync(directory); throw e; }
  return {
    child: write,
    release() {
      const owner = JSON.parse(fileBytes(path.join(directory, 'owner.json')).toString('utf8'));
      if (owner.token !== token) fail('production lease ownership changed');
      fs.unlinkSync(path.join(directory, 'owner.json')); fs.rmdirSync(directory);
    },
  };
}

export function validateBuildOutput(snapshot) {
  const output = path.join(snapshot.source, '.next'), known = new Map(snapshot.files.map(f => [f.path, f.sha256]));
  verifyReparsePoints(snapshot.source, ['.next'], true);
  const traces = new Map(), resources = new Set(), materializedLinks = new Map();
  const traceFields = new Set(['version', 'files', 'fileHashes', 'entryHash', 'symlinks']);
  function inspect(directory) {
    plain(directory);
    for (const entry of fs.readdirSync(directory)) {
      const p = path.join(directory, entry), relative = path.relative(snapshot.source, p).replaceAll(path.sep, '/');
      if (forbidden(relative)) fail('sensitive output name');
      const info = fs.lstatSync(p);
      if (info.isSymbolicLink()) {
        // The only supported compiler link is an alias to physical dependencies.
        const link = fs.readlinkSync(p), target = path.resolve(path.dirname(p), link);
        if (!inside(path.join(output, 'node_modules'), p) || !inside(path.join(snapshot.source, 'node_modules'), target)) fail('output link escapes approved dependencies');
        const dependency = path.relative(snapshot.source, target);
        const physical = p + '.physical-' + randomUUID();
        visit(snapshot.source, dependency, (source, rel) => {
          const bytes = fileBytes(source);
          if (known.get(rel.replaceAll(path.sep, '/')) !== digest(bytes)) fail('linked dependency changed');
          const dest = path.join(physical, path.relative(target, source));
          fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, bytes, { flag: 'wx' });
        }, (source) => fs.mkdirSync(path.join(physical, path.relative(target, source)), { recursive: true }));
        fs.unlinkSync(p); fs.renameSync(physical, p);
        materializedLinks.set(normalized(p), normalized(target));
        inspect(p);
      } else if (info.isDirectory()) inspect(p);
      else {
        const bytes = fileBytes(p);
        if (entry.endsWith('.nft.json')) traces.set(relative, JSON.parse(bytes.toString('utf8')));
      }
    }
  }
  inspect(output);
  verifyReparsePoints(snapshot.source, ['.next']);
  for (const [relative, trace] of traces) {
    if (!trace || trace.version !== 1 || !Array.isArray(trace.files) ||
      Object.keys(trace).some(key => !traceFields.has(key)) ||
      trace.symlinks !== undefined && !Array.isArray(trace.symlinks)) {
      fail(`unsupported trace schema or external roots: ${relative}`);
    }
    if (trace.fileHashes !== undefined && (!Array.isArray(trace.fileHashes) || trace.fileHashes.length !== trace.files.length)) {
      fail(`trace hashes are not aligned: ${relative}`);
    }
    const directory = path.dirname(path.join(snapshot.source, relative));
    const files = trace.files.map(f => {
      if (typeof f !== 'string' || path.isAbsolute(f)) fail('absolute or malformed trace reference');
      const resolved = path.resolve(directory, f);
      if (!inside(snapshot.source, resolved)) fail('trace escapes snapshot');
      const rel = path.relative(snapshot.source, resolved).replaceAll(path.sep, '/');
      if (forbidden(rel) || (!known.has(rel) && !rel.startsWith('.next/'))) fail(`trace references unapproved input: ${rel}`);
      components(snapshot.source, path.relative(snapshot.source, resolved));
      resources.add(rel);
      return resolved;
    });
    // Next 16.5 records compiler aliases as [file index, relative target].
    // Only accept aliases we actually verified and materialized above.
    let priorIndex = -1;
    for (const entry of trace.symlinks ?? []) {
      if (!Array.isArray(entry) || entry.length !== 2) fail(`unsupported trace link: ${relative}`);
      const [index, target] = entry;
      if (!Number.isSafeInteger(index) || index <= priorIndex || index >= files.length ||
        typeof target !== 'string' || !target || path.isAbsolute(target) ||
        materializedLinks.get(normalized(files[index])) !== normalized(path.resolve(directory, target))) {
        fail(`unsupported trace link: ${relative}`);
      }
      priorIndex = index;
    }
  }
  if (!traces.size || !fs.existsSync(path.join(output, 'BUILD_ID'))) fail('incomplete production output');
  for (const file of snapshot.files.filter(f => /^src\/platform\/files\/document-.*\.mjs$/u.test(f.path) || /^db\/migrations\/.*\.sql$/u.test(f.path))) {
    if (!resources.has(file.path)) fail('required dynamic entry or migration is absent from traces');
  }
  // These compiler diagnostics/caches are not runtime delivery inputs. Never
  // export opaque build caches carrying absolute build-machine paths.
  for (const name of ['cache', 'diagnostics', 'trace', 'trace-build', 'trace.log']) fs.rmSync(path.join(output, name), { recursive: true, force: true });
  for (const resource of resources) {
    try { components(snapshot.source, resource); }
    catch { fail('traced runtime resource missing after output preparation'); }
  }
  const manifestPath = path.join(output, 'required-server-files.json');
  const manifest = JSON.parse(fileBytes(manifestPath).toString('utf8'));
  const runtimeScript = fileBytes(path.join(output, 'required-server-files.js')).toString('utf8');
  if (!runtimeScript.startsWith('self.__SERVER_FILES_MANIFEST=') || JSON.stringify(JSON.parse(runtimeScript.slice('self.__SERVER_FILES_MANIFEST='.length))) !== JSON.stringify(manifest)) fail('runtime manifests disagree');
  if (normalized(manifest.appDir) !== normalized(snapshot.source) || normalized(manifest.config.outputFileTracingRoot) !== normalized(snapshot.source) || normalized(manifest.config.turbopack.root) !== normalized(snapshot.source)) fail('unexpected runtime manifest roots');
  if (manifest.config.repoRoot !== undefined) {
    if (normalized(manifest.config.repoRoot) !== normalized(snapshot.source)) fail('unexpected runtime repository root');
    manifest.config.repoRoot = '.';
  }
  manifest.appDir = '.'; manifest.relativeAppDir = ''; manifest.config.outputFileTracingRoot = '.'; manifest.config.turbopack.root = '.';
  const serialized = JSON.stringify(manifest, null, 2);
  fs.writeFileSync(manifestPath, serialized);
  fs.writeFileSync(path.join(output, 'required-server-files.js'), 'self.__SERVER_FILES_MANIFEST=' + serialized);
  // Only the documented structured root fields above are normalized. All
  // remaining build/source path leaks reject publication; NFT entries stay intact.
  const forbiddenRoots = [snapshot.work, snapshot.originalRoot].filter(Boolean).flatMap(root => {
    const forms = [root, root.replaceAll('\\', '/'), root.replaceAll('/', '\\')];
    return forms.flatMap(f => [f, JSON.stringify(f).slice(1, -1), encodeURI(f)]);
  });
  const emitted = [];
  function validatePortable(dir) {
    plain(dir);
    for (const entry of fs.readdirSync(dir)) {
      const p = path.join(dir, entry), info = plain(p);
      if (info.isDirectory()) validatePortable(p);
      else {
        const bytes = fileBytes(p);
        const utf8 = bytes.toString('utf8').toLowerCase(), utf16 = bytes.toString('utf16le').toLowerCase();
        if (forbiddenRoots.some(root => utf8.includes(root.toLowerCase()) || utf16.includes(root.toLowerCase()))) fail(`absolute build/source path remains in output: ${path.relative(output, p)}`);
        emitted.push({ path: path.relative(output, p).replaceAll(path.sep, '/'), sha256: digest(bytes) });
      }
    }
  }
  validatePortable(output);
  return { output, traces: [...traces.keys()], files: emitted };
}

export function publishOutput(root, validated, rename = fs.renameSync, beforeSwap = () => {}) {
  const { output, files } = validated;
  const expected = new Map(files.map(f => [f.path, f.sha256]));
  const lease = acquireProductionLease(root, 'publish');
  let candidate;
  const backup = path.join(root, '.next-previous-' + randomUUID()), current = path.join(root, '.next');
  let oldMoved = false, published = false;
  try {
    candidate = fs.mkdtempSync(path.join(root, '.next-candidate-'));
    // Copy only the already validated runtime output, with no links/hardlinks.
    const outputParent = path.dirname(output), relative = path.basename(output);
    visit(outputParent, relative, (p) => {
      const rel = path.relative(output, p).replaceAll(path.sep, '/'), bytes = fileBytes(p);
      if (expected.get(rel) !== digest(bytes)) fail('validated output changed before publication');
      expected.delete(rel);
      const target = path.join(candidate, path.relative(output, p)); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, bytes, { flag: 'wx' });
    }, p => fs.mkdirSync(path.join(candidate, path.relative(output, p)), { recursive: true }));
    if (expected.size) fail('validated output is incomplete');
    // The caller can remove the disposable compiler tree before the existing
    // production artifact is touched. Cleanup failure leaves production intact.
    beforeSwap();
    assertNoLegacyProduction(root);
    let exists = true;
    try { fs.lstatSync(current); } catch (e) { if (e.code === 'ENOENT') exists = false; else throw e; }
    if (exists) { plain(current); rename(current, backup); oldMoved = true; }
    try { rename(candidate, current); published = true; }
    catch (error) { if (oldMoved) { rename(backup, current); oldMoved = false; } throw error; }
    if (oldMoved) {
      try { fs.rmSync(backup, { recursive: true, force: true }); oldMoved = false; }
      catch { console.warn('Production output published; the previous generated artifact was retained because cleanup failed.'); }
    }
  } finally {
    if (candidate) fs.rmSync(candidate, { recursive: true, force: true });
    // An interrupted/failed rollback retains its backup and lease for explicit
    // recovery. Never unlock an ambiguous publication or delete its old version.
    if (!oldMoved || published) lease.release();
  }
}

export function buildProduction(root, args = []) {
  if (args.length) fail('production build arguments are not supported; project and output roots are fixed');
  console.log('Preparing fixed-whitelist physical build snapshot.');
  const snapshot = createBuildSnapshot(root);
  snapshot.originalRoot = root;
  try {
    verifySnapshotInputs(snapshot);
    console.log(`Verified ${snapshot.files.length} physical build inputs; starting isolated Next build.`);
    const result = spawnSync(process.execPath, [path.join(snapshot.source, 'node_modules/next/dist/bin/next'), 'build'], { cwd: snapshot.source, env: buildEnvironment(snapshot), stdio: 'inherit', windowsHide: true });
    if (result.error) throw result.error;
    if (result.status !== 0) fail(`Next build failed (${result.status ?? result.signal})`);
    const validated = validateBuildOutput(snapshot);
    if (JSON.stringify(captureInputs(root, undefined, count => console.log(`Revalidated ${count} original build inputs.`))) !== JSON.stringify(snapshot.files)) fail('source or installed dependencies changed during build');
    publishOutput(root, validated, fs.renameSync, () => fs.rmSync(snapshot.work, { recursive: true, force: true }));
    console.log(`Isolated production build published: ${validated.traces.length} traces, ${validated.files.length} physical runtime files.`);
  } finally { fs.rmSync(snapshot.work, { recursive: true, force: true }); }
}
