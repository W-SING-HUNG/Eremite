import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { acquireProductionLease, assertBuildSnapshot, buildEnvironment, buildInputs, captureInputs, createBuildSnapshot, publishOutput, validateBuildOutput, verifySnapshotInputs } from '../scripts/build-snapshot.mjs';

const work = fs.mkdtempSync(path.join(tmpdir(), 'eremite-build-policy-test-'));
const root = path.join(work, 'checkout');
const put = (p, text = 'synthetic') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
for (const input of buildInputs) {
  if (['src', 'public', 'db/migrations', 'node_modules'].includes(input)) fs.mkdirSync(path.join(root, input), { recursive: true });
  else put(path.join(root, input));
}
put(path.join(root, 'src/entry.ts'), 'export const value = 1;');
put(path.join(root, 'src/platform/files/document-reader.process.mjs'), '// synthetic dynamic entry');
put(path.join(root, 'node_modules/example/package.json'), '{}');
put(path.join(root, 'data/deep/private.txt'), 'SYNTHETIC_PRIVATE_DATA');
put(path.join(root, '.env'), 'SYNTHETIC_PRIVATE_ENV');
put(path.join(root, '.qa/private.txt'), 'SYNTHETIC_PRIVATE_QA');
const snapshots = [];
let groups = 0;
try {
  // The observer throws before even metadata access or enumeration of a private
  // root, and before root-wide discovery. It is restored before assertion IO.
  const originals = new Map();
  const blocked = new Set([path.join(root, 'data'), path.join(root, '.env'), path.join(root, '.qa')]);
  for (const name of ['readdirSync', 'lstatSync', 'realpathSync', 'openSync', 'readFileSync']) {
    const original = fs[name]; originals.set(name, original);
    fs[name] = function(p, ...args) {
      if (typeof p === 'string') {
        const absolute = path.resolve(p);
        assert.ok(![...blocked].some(b => absolute === b || absolute.startsWith(b + path.sep)), `private input touched by ${name}`);
        if (name === 'readdirSync') assert.notEqual(absolute, root, 'checkout must not be enumerated');
      }
      return original(p, ...args);
    };
    if (original.native) fs[name].native = function(p, ...args) {
      const absolute = path.resolve(p);
      assert.ok(![...blocked].some(b => absolute === b || absolute.startsWith(b + path.sep)), `private input touched by ${name}.native`);
      return original.native(p, ...args);
    };
  }
  syncBuiltinESMExports();
  let snapshot;
  try { snapshot = createBuildSnapshot(root); snapshots.push(snapshot); }
  finally { for (const [name, original] of originals) fs[name] = original; syncBuiltinESMExports(); }
  assert.ok(snapshot.files.some(f => f.path === 'node_modules/example/package.json'));
  assert.equal(snapshot.source, fs.realpathSync.native(snapshot.source), 'snapshot must use native long-path spelling before compilation');
  for (const name of ['data', '.env', '.qa']) assert.equal(fs.existsSync(path.join(snapshot.source, name)), false);
  assert.equal(fs.statSync(path.join(snapshot.source, 'src/entry.ts')).nlink, 1);
  console.log('PASS fixed whitelist: zero private-root or checkout-wide discovery; physical inputs'); groups++;

  for (const [name, target, type] of [['linked-directory', path.join(root, 'data'), 'junction'], ['linked-file', path.join(root, 'data/deep/private.txt'), 'file']]) {
    const link = path.join(root, 'src', name);
    try { fs.symlinkSync(target, link, type); }
    catch (e) { if (type === 'file' && e.code === 'EPERM') { console.log('File symlink privilege unavailable; junction and hardlink gates remain mandatory.'); continue; } throw e; }
    try { assert.throws(() => captureInputs(root), /linked|unverifiable|reparse/u); } finally { fs.unlinkSync(link); }
  }
  const hard = path.join(root, 'src/hardlink'); fs.linkSync(path.join(root, 'data/deep/private.txt'), hard);
  try { assert.throws(() => captureInputs(root), /linked|unverifiable/u); } finally { fs.unlinkSync(hard); }
  const tempEntries = () => fs.readdirSync(tmpdir()).filter(n => n.startsWith('eremite-build-')).sort();
  const beforeFailure = tempEntries();
  put(path.join(root, 'src/.env.poison'));
  try { assert.throws(() => createBuildSnapshot(root), /sensitive|verification/u); } finally { fs.unlinkSync(path.join(root, 'src/.env.poison')); }
  assert.deepEqual(tempEntries(), beforeFailure, 'failed snapshots must be cleaned');
  const savedTemp = process.env.TEMP, savedTmp = process.env.TMP, savedData = process.env.EREMITE_DATA_DIR;
  try {
    process.env.TEMP = process.env.TMP = path.join(root, 'data');
    assert.throws(() => createBuildSnapshot(root), /temporary base must be outside/u);
    process.env.EREMITE_DATA_DIR = path.join(work, 'custom-data'); process.env.TEMP = process.env.TMP = path.join(work, 'custom-data/temp');
    assert.throws(() => createBuildSnapshot(root), /temporary base must be outside/u);
  } finally {
    for (const [key, value] of [['TEMP', savedTemp], ['TMP', savedTmp], ['EREMITE_DATA_DIR', savedData]]) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
  console.log('PASS junction/file-link/hardlink rejection and failed-copy cleanup'); groups++;

  const env = buildEnvironment(snapshot);
  assert.equal(env.NODE_OPTIONS, undefined); assert.equal(env.EREMITE_AI_API_KEY, undefined);
  assert.equal(env.EREMITE_PLAYWRIGHT_MODULE, undefined); assert.equal(env.NEXT_PUBLIC_SECRET, undefined);
  assert.equal(env.EREMITE_BUILD_SNAPSHOT_ROOT, snapshot.source);
  assert.equal(env.NEXT_PRIVATE_OUTPUT_TRACE_ROOT, snapshot.source);
  assert.notEqual(env.EREMITE_DATA_DIR, path.join(snapshot.source, 'data'));
  const oldCwd = process.cwd(), savedEnv = {};
  for (const key of ['EREMITE_BUILD_SNAPSHOT_ROOT', 'EREMITE_BUILD_SNAPSHOT_TOKEN', 'EREMITE_BUILD_SNAPSHOT_HASH']) { savedEnv[key] = process.env[key]; process.env[key] = env[key]; }
  try {
    process.chdir(snapshot.source); verifySnapshotInputs(snapshot); assertBuildSnapshot();
    put(path.join(snapshot.source, 'src/entry.ts'), 'changed'); assert.throws(() => verifySnapshotInputs(snapshot), /manifest mismatch/u);
    put(path.join(snapshot.source, 'src/entry.ts'), 'export const value = 1;');
    const stampPath = path.join(snapshot.source, '.eremite-build-snapshot.json'), stampBytes = fs.readFileSync(stampPath);
    put(stampPath, stampBytes.toString() + ' '); assert.throws(assertBuildSnapshot, /manifest digest mismatch/u); fs.writeFileSync(stampPath, stampBytes);
    delete process.env.EREMITE_BUILD_SNAPSHOT_TOKEN; assert.throws(assertBuildSnapshot, /unverified/u);
    delete process.env.EREMITE_BUILD_SNAPSHOT_ROOT; assert.throws(assertBuildSnapshot, /use npm run build/u);
  } finally { process.chdir(oldCwd); for (const [key, value] of Object.entries(savedEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
  console.log('PASS minimal environment, guarded production context, input tamper rejection'); groups++;

  const output = path.join(snapshot.source, '.next');
  const runtime = { appDir: snapshot.source, relativeAppDir: '', config: { repoRoot: snapshot.source, outputFileTracingRoot: snapshot.source, turbopack: { root: snapshot.source } } };
  const prepareOutput = () => {
    fs.rmSync(output, { recursive: true, force: true });
    put(path.join(output, 'BUILD_ID'), 'synthetic-build');
    put(path.join(output, 'required-server-files.json'), JSON.stringify(runtime));
    put(path.join(output, 'required-server-files.js'), 'self.__SERVER_FILES_MANIFEST=' + JSON.stringify(runtime));
    put(path.join(output, 'server/entry.js.nft.json'), JSON.stringify({ version: 1, files: ['../../src/entry.ts', '../../src/platform/files/document-reader.process.mjs'], fileHashes: ['synthetic-hash', 'synthetic-entry-hash'] }));
  };
  prepareOutput();
  const nft = fs.readFileSync(path.join(output, 'server/entry.js.nft.json'));
  const validated = validateBuildOutput(snapshot);
  assert.deepEqual(fs.readFileSync(path.join(output, 'server/entry.js.nft.json')), nft, 'traces must never be rewritten');
  assert.equal(JSON.parse(fs.readFileSync(path.join(output, 'required-server-files.json'))).appDir, '.');
  assert.equal(JSON.parse(fs.readFileSync(path.join(output, 'required-server-files.json'))).config.repoRoot, '.');
  assert.equal(validated.traces.length, 1);
  const traceFile = path.join(output, 'server/entry.js.nft.json');
  const emptyCompilerLinks = { ...JSON.parse(nft), entryHash: 'recorded-compiler-entry', symlinks: [] };
  prepareOutput();
  put(traceFile, JSON.stringify(emptyCompilerLinks));
  assert.equal(validateBuildOutput(snapshot).traces.length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(traceFile)), emptyCompilerLinks, 'the Next 16.5 trace also remains unmodified');
  for (const unsupported of [
    { symlinks: ['../../src/entry.ts'] }, { symlinks: {} }, { additionalRoots: [] },
    { additionalRoots: ['../outside'] }, { version: 2 }, { fileHashes: 'synthetic-hash' },
  ]) {
    prepareOutput();
    put(traceFile, JSON.stringify({ ...emptyCompilerLinks, ...unsupported }));
    assert.throws(() => validateBuildOutput(snapshot), /trace schema or external roots|trace hashes are not aligned|unsupported trace link/u);
  }
  for (const ref of ['../../../outside.txt', '../../data/private.txt', path.join(root, 'src/entry.ts')]) {
    prepareOutput(); put(path.join(output, 'server/entry.js.nft.json'), JSON.stringify({ version: 1, files: [ref] }));
    assert.throws(() => validateBuildOutput(snapshot), /trace|unapproved/u);
  }
  prepareOutput(); put(path.join(output, 'server/entry.js.nft.json'), JSON.stringify({ version: 1, files: ['../../src/entry.ts'] }));
  assert.throws(() => validateBuildOutput(snapshot), /required dynamic entry/u);
  prepareOutput(); put(path.join(output, 'cache/runtime.txt'));
  put(path.join(output, 'server/entry.js.nft.json'), JSON.stringify({ version: 1, files: ['../../src/entry.ts', '../../src/platform/files/document-reader.process.mjs', '../cache/runtime.txt'] }));
  assert.throws(() => validateBuildOutput(snapshot), /resource missing after output preparation/u);
  prepareOutput(); put(path.join(output, 'server/leak.js'), JSON.stringify(snapshot.work));
  assert.throws(() => validateBuildOutput(snapshot), /absolute build/u);
  prepareOutput(); put(path.join(output, 'server/leak.js'), JSON.stringify(snapshot.work.toUpperCase()));
  assert.throws(() => validateBuildOutput(snapshot), /absolute build/u);
  prepareOutput(); fs.symlinkSync(path.join(root, 'data'), path.join(output, 'bad-link'), 'junction');
  assert.throws(() => validateBuildOutput(snapshot), /output link|reparse/u);
  console.log('PASS complete trace boundaries, no NFT rewriting, path-leak and output-link rejection'); groups++;

  const aliasFile = '../node_modules/example-alias', targetsExample = '../../node_modules/example';
  function prepareCompilerAlias(links) {
    prepareOutput(); fs.mkdirSync(path.join(output, 'node_modules'));
    fs.symlinkSync(fs.realpathSync.native(path.join(snapshot.source, 'node_modules/example')), path.join(output, 'node_modules/example-alias'), 'junction');
    put(traceFile, JSON.stringify({ ...emptyCompilerLinks,
      files: [...emptyCompilerLinks.files, aliasFile], fileHashes: [...emptyCompilerLinks.fileHashes, 'compiler-link'], symlinks: links }));
  }
  for (const links of [
    [[0, targetsExample]], [[2, '../../src/entry.ts']], [[2, targetsExample, 0]],
    [[2, targetsExample], [2, targetsExample]], [[2, path.join(snapshot.source, 'node_modules/example')]],
  ]) {
    prepareCompilerAlias(links);
    assert.throws(() => validateBuildOutput(snapshot), /unsupported trace link/u);
  }
  prepareCompilerAlias([[2, targetsExample]]);
  const compilerTrace = fs.readFileSync(traceFile);
  const portable = validateBuildOutput(snapshot);
  assert.deepEqual(fs.readFileSync(traceFile), compilerTrace, 'validated link metadata remains unmodified');
  assert.equal(fs.lstatSync(path.join(output, 'node_modules/example-alias')).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(path.join(output, 'node_modules/example-alias/package.json'), 'utf8'), '{}');
  console.log('PASS generated dependency aliases are verified and physically materialized'); groups++;

  const current = path.join(root, '.next'); put(path.join(current, 'old-version'), 'old');
  const legacyEntry = path.join(root, 'node_modules/next/dist/bin/next');
  put(legacyEntry, 'console.log("READY");setInterval(()=>{},1000);');
  const legacy = spawn(process.execPath, [legacyEntry, 'start'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const legacyClosed = new Promise(resolve => legacy.once('close', resolve));
  try {
    await new Promise((resolve, reject) => { legacy.stdout.once('data', resolve); legacy.once('error', reject); });
    assert.throws(() => publishOutput(root, portable), /legacy production is in use/u);
    assert.equal(fs.readFileSync(path.join(current, 'old-version'), 'utf8'), 'old');
  } finally { legacy.kill(); await legacyClosed; }
  const lease = acquireProductionLease(root, 'start'); lease.child(process.pid);
  try { assert.throws(() => publishOutput(root, portable), /in use/u); assert.equal(fs.readFileSync(path.join(current, 'old-version'), 'utf8'), 'old'); }
  finally { lease.release(); }
  put(path.join(output, 'BUILD_ID'), 'tampered-build');
  assert.throws(() => publishOutput(root, portable), /validated output changed/u);
  assert.equal(fs.readFileSync(path.join(current, 'old-version'), 'utf8'), 'old');
  put(path.join(output, 'BUILD_ID'), 'synthetic-build');
  assert.throws(() => publishOutput(root, portable, fs.renameSync, () => { throw new Error('injected pre-swap cleanup failure'); }), /pre-swap cleanup/u);
  assert.equal(fs.readFileSync(path.join(current, 'old-version'), 'utf8'), 'old');
  assert.throws(() => publishOutput(root, portable, (from, to) => { if (path.basename(from).startsWith('.next-candidate-')) throw new Error('injected publication failure'); fs.renameSync(from, to); }), /injected/u);
  assert.equal(fs.readFileSync(path.join(current, 'old-version'), 'utf8'), 'old');
  assert.equal(fs.readdirSync(root).some(n => n.startsWith('.next-candidate-') || n.startsWith('.next-previous-') || n === '.next-production-lock'), false);
  console.log('PASS active-version exclusion, failed-publication rollback and cleanup'); groups++;

  const dead = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }); assert.equal(dead.status, 0);
  const abandoned = acquireProductionLease(root, 'start'); abandoned.child(dead.pid);
  const ownerPath = path.join(root, '.next-production-lock/owner.json');
  const record = JSON.parse(fs.readFileSync(ownerPath)); record.owner = dead.pid; fs.writeFileSync(ownerPath, JSON.stringify(record));
  const recovered = acquireProductionLease(root, 'start'); recovered.release();
  publishOutput(root, portable);
  assert.equal(fs.readFileSync(path.join(current, 'BUILD_ID'), 'utf8'), 'synthetic-build');
  assert.equal(fs.existsSync(path.join(current, 'old-version')), false);
  assert.throws(() => publishOutput(root, portable, (from, to) => {
    if (path.basename(from).startsWith('.next-candidate-') || path.basename(from).startsWith('.next-previous-')) throw new Error('injected swap/rollback failure');
    fs.renameSync(from, to);
  }), /rollback failure/u);
  const retained = fs.readdirSync(root).filter(n => n.startsWith('.next-previous-'));
  assert.equal(retained.length, 1);
  assert.equal(fs.readFileSync(path.join(root, retained[0], 'BUILD_ID'), 'utf8'), 'synthetic-build');
  assert.throws(() => acquireProductionLease(root, 'start'), /needs recovery/u);
  // Explicit recovery is safe here because this entire tree is synthetic and
  // the fault injection has ended. Production never guesses at this state.
  fs.renameSync(path.join(root, retained[0]), current);
  fs.unlinkSync(path.join(root, '.next-production-lock/owner.json')); fs.rmdirSync(path.join(root, '.next-production-lock'));
  console.log('PASS dead-owner/dead-child lease recovery and successful physical publication'); groups++;
  console.log(`Build data isolation policy PASS: ${groups} groups.`);
} finally {
  for (const snapshot of snapshots) fs.rmSync(snapshot.work, { recursive: true, force: true });
  if (path.dirname(path.resolve(work)) !== path.resolve(tmpdir())) throw Error('unsafe test cleanup');
  fs.rmSync(work, { recursive: true, force: true });
}

await import('./production-lease.test.mjs');
