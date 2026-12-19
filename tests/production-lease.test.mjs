import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { acquireProductionLease, publishOutput } from '../scripts/build-snapshot.mjs';

// Execute the actual embedded PowerShell policy with deterministic CIM results.
// No production switch/export bypasses inspection; only the query tool and clock
// are replaced inside the test-owned subprocess. No machine command lines log.
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-behavior-'));
const root = path.join(work, 'checkout');
fs.mkdirSync(root);
fs.mkdirSync(path.join(root, '.next'));
const oldArtifact = path.join(root, '.next/old-version');
fs.writeFileSync(oldArtifact, 'SYNTHETIC_OLD_ARTIFACT');
const output = path.join(work, 'build/.next');
fs.mkdirSync(output, { recursive: true });
fs.writeFileSync(path.join(output, 'BUILD_ID'), 'SYNTHETIC_NEW_ARTIFACT');
const validated = { output, files: [{ path: 'BUILD_ID', sha256: createHash('sha256').update('SYNTHETIC_NEW_ARTIFACT').digest('hex') }] };
const original = childProcess.spawnSync;
const entry = path.join(root, 'node_modules/next/dist/bin/next');
const birth = '2026-10-18T00:00:00.000Z';
const row = (pid, command = null, created = birth) => ({ ProcessId: pid, CommandLine: command, CreationDate: created });
const old = pid => row(pid, `"C:\\Synthetic\\node.exe" "${entry}" start -p 12345`);
let groups = 0;
try {
  function scenario(label, responses, expected, { input, result, queryCheck, toolTimeoutMs, toolFile, secondCheck } = {}) {
    let observed;
    let inspections = 0;
    childProcess.spawnSync = (file, args, options) => {
      assert.match(args[3], /function Finish/u);
      assert.equal(options.timeout, 10000);
      if (result) return result;
      const encoded = Buffer.from(JSON.stringify({ cases: inspections++ > 0 && secondCheck ? secondCheck : responses })).toString('base64');
      const prefix = `
$script:responses = ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')) | ConvertFrom-Json).cases
$script:queryIndex = 0
function Get-CimInstance([string]$Query) {
  if ($Query -notmatch "^SELECT ProcessId,CreationDate,CommandLine FROM Win32_Process WHERE Name='node.exe'(?: AND \\(ProcessId=\\d+(?: OR ProcessId=\\d+)*\\))?$") { throw 'unsafe-query' }
  ${queryCheck ?? ''}
  $slot = $script:responses[[Math]::Min($script:queryIndex, $script:responses.Count - 1)]
  $script:queryIndex++
  if ($slot.PSObject.Properties['error'] -and $slot.error -eq $true) { throw 'SYNTHETIC_PRIVATE_QUERY_ERROR' }
  if ($Query -match ' AND \\(') {
    $requested = @([regex]::Matches($Query, 'ProcessId=(\\d+)') | ForEach-Object { $_.Groups[1].Value })
    @($slot.rows) | Where-Object { $requested -contains [string]$_.ProcessId }
  } else { @($slot.rows) }
}
function Start-Sleep([int]$Milliseconds) { if ($Milliseconds -ne 100) { throw 'unexpected-delay' } }
`;
      // Preserve the real helper's module bootstrap before fixture JSON is
      // decoded; the fixture must not trigger unrelated cold module discovery.
      const policyStart = args[3].indexOf('function Finish(');
      assert.ok(policyStart > 0);
      const script = args[3].slice(0, policyStart) + prefix + args[3].slice(policyStart);
      observed = original(toolFile ?? file, [...args.slice(0, 3), script], { ...options, ...(input === undefined ? {} : { input }), ...(toolTimeoutMs === undefined ? {} : { timeout: toolTimeoutMs }) });
      assert.doesNotMatch((observed.stdout ?? '') + (observed.stderr ?? ''), /SYNTHETIC_PRIVATE_QUERY_ERROR/u);
      return observed;
    };
    syncBuiltinESMExports();
    try {
      if (expected) assert.throws(() => publishOutput(root, validated, () => assert.fail('failed inspection must never rename output')), expected, label);
      else { const lease = acquireProductionLease(root, 'start'); lease.release(); }
      assert.equal(fs.existsSync(path.join(root, '.next-production-lock')), false, `${label}: failed checks must release their own lease`);
      assert.equal(fs.readFileSync(oldArtifact, 'utf8'), 'SYNTHETIC_OLD_ARTIFACT');
      assert.deepEqual(fs.readdirSync(root), ['.next'], `${label}: failed checks must not allocate a candidate or backup`);
      groups++;
      console.log(`PASS lease behavior: ${label}`);
      return observed?.stdout?.trim() && JSON.parse(observed.stdout);
    } finally { childProcess.spawnSync = original; syncBuiltinESMExports(); }
  }
  const rows = (...items) => ({ rows: items });
  scenario('quiet complete sweeps', [rows(), rows()], undefined, {
    queryCheck: `if ($script:queryIndex -eq 1 -and $Query -match 'ProcessId=') { throw 'final-query-must-be-global' }`,
  });
  const immediate = scenario('known legacy blocks immediately', [rows(old(101))], /legacy production is in use/u);
  assert.equal(immediate.retries, 0);
  scenario('namespace-prefixed entry retains old production coverage', [rows(row(101, `"C:\\Synthetic\\node.exe" "\\\\?\\${entry}" start`))], /legacy production is in use/u);
  scenario('transient unrelated identity becomes readable', [rows(row(101)), rows(row(101, 'node unrelated.mjs')), rows()]);
  scenario('transient process exits', [rows(row(101)), rows(), rows()]);
  const unresolved = scenario('same identity remains unknown', [rows(row(101))], /identity-unresolved/u);
  assert.equal(unresolved.retries, 4);
  scenario('new different PID has its own identity', [rows(row(101)), rows(), rows(row(202)), rows(), rows()]);
  scenario('new legacy appears during resolution', [rows(row(101)), rows(row(101)), rows(row(101), old(202))], /legacy production is in use/u);
  scenario('final global sweep catches a new legacy', [rows(row(101)), rows(), rows(old(202))], /legacy production is in use/u);
  scenario('PID reuse with confirmed new unrelated identity', [rows(row(101)), rows(row(101, 'node unrelated.mjs', '2026-10-18T00:00:01.000Z')), rows()]);
  scenario('PID reuse with new legacy', [rows(row(101)), rows({ ...old(101), CreationDate: '2026-10-18T00:00:01.000Z' })], /legacy production is in use/u);
  scenario('PID reuse with persistent unknown replacement', [rows(row(101)), rows(row(101, null, '2026-10-18T00:00:01.000Z'))], /identity-unresolved/u);
  scenario('missing original identity cannot prove continuity', [rows(row(101, null, null)), rows(row(101, 'node unrelated.mjs'))], /identity-unresolved/u);
  scenario('missing replacement identity remains unknown', [rows(row(101)), rows(row(101, 'node unrelated.mjs', null))], /identity-unresolved/u);
  scenario('missing identity can be resolved by confirmed exit', [rows(row(101, null, null)), rows(), rows()]);
  scenario('CIM exception', [{ error: true }], /query-failed/u);
  scenario('CIM exception during retry', [rows(row(101)), { error: true }], /query-failed/u);
  scenario('publication final check rejects query failure without replacing output', [rows(), rows()], /query-failed/u, { secondCheck: [{ error: true }] });
  scenario('publication final check rejects newly started legacy without replacing output', [rows(), rows()], /legacy production is in use/u, { secondCheck: [rows(old(202))] });
  scenario('publication final check rejects persistent unknown without replacing output', [rows(), rows()], /identity-unresolved/u, { secondCheck: [rows(row(202))] });
  scenario('invalid process query result', [rows(row(0))], /query-failed/u);
  scenario('duplicate process identity', [rows(row(101), row(101))], /query-failed/u);
  for (const value of ['', ' ', 'relative/path', 'C:\\', `${entry}\n`, `C:\\bad\u0000\\node_modules\\next\\dist\\bin\\next`]) {
    scenario('invalid stdin rejected before CIM', [{ error: true }], /invalid-input/u, { input: value });
  }
  for (const code of ['ENOENT', 'EACCES', 'ETIMEDOUT']) {
    scenario(`safe ${code}`, [], code === 'ETIMEDOUT' ? /timeout/u : /spawn-failed/u, { result: { error: { code, message: 'SYNTHETIC_PRIVATE_SPAWN_ERROR' } } });
  }
  scenario('real spawn failure', [], /spawn-failed/u, { toolFile: path.join(work, 'nonexistent-powershell.exe') });
  scenario('real subprocess timeout', [], /timeout/u, { toolTimeoutMs: 1 });
  for (const result of [
    { status: null, signal: 'SIGTERM', stdout: '' },
    { status: 0, stdout: 'not JSON' },
    { status: 0, stdout: '{"version":1,"state":"legacy-production","retries":0}' },
    { status: 9, stdout: '{"version":1,"state":"clear","retries":0}' },
    { status: 0, stdout: '{"version":1,"state":"clear","retries":5}' },
    { status: 0, stdout: '{"version":1,"state":"clear","retries":0}', stderr: 'SYNTHETIC_PRIVATE_STDERR' },
  ]) scenario('invalid tool result', [], /invalid-result/u, { result });
  console.log(`Production lease behavior PASS: ${groups} groups.`);
} finally {
  childProcess.spawnSync = original; syncBuiltinESMExports();
  assert.equal(path.dirname(path.resolve(work)), path.resolve(os.tmpdir()));
  fs.rmSync(work, { recursive: true, force: true });
}
