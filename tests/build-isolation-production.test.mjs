import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { buildEnvironment, publishOutput } from '../scripts/build-snapshot.mjs';

// This gate deliberately creates private-data/config sentinels and starts the
// production app. It is allowed ONLY in an explicitly marked disposable copy.
const root = process.cwd();
assert.ok(process.env.EREMITE_BUILD_ISOLATION_FIXTURE, 'use a marked disposable source/dependency copy');
const fixture = JSON.parse(fs.readFileSync(path.join(root, '.eremite-build-test.json'), 'utf8'));
assert.equal(fixture.token, process.env.EREMITE_BUILD_ISOLATION_FIXTURE);
assert.equal(path.resolve(fixture.root), path.resolve(root));
const temporary = fs.mkdtempSync(path.join(tmpdir(), 'eremite-production-policy-'));
const hash = b => createHash('sha256').update(b).digest('hex');
function inventory() {
  const files = [], dataReferences = [], resources = new Set();
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      assert.equal(entry.isSymbolicLink(), false, 'published output must be physical');
      if (entry.isDirectory()) walk(p);
      else {
        const bytes = fs.readFileSync(p);
        for (const secret of fixture.sentinels) assert.equal(bytes.includes(Buffer.from(secret.marker)), false, 'synthetic private content entered output');
        for (const form of [root, root.replaceAll('\\', '/'), JSON.stringify(root).slice(1, -1)]) assert.equal(bytes.includes(Buffer.from(form)), false, 'source path entered output');
        files.push({ path: path.relative(root, p), sha256: hash(bytes) });
        if (entry.name.endsWith('.nft.json')) {
          const trace = JSON.parse(bytes);
          for (const f of trace.files) {
            const absolute = path.resolve(path.dirname(p), f), relative = path.relative(root, absolute).replaceAll(path.sep, '/');
            assert.ok(!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('../'), 'trace escaped delivery root');
            assert.ok(fs.statSync(absolute));
            if (/^(?:data|\.qa)(?:\/|$)|(?:^|\/)\.env/iu.test(relative)) dataReferences.push(relative);
            resources.add(relative);
          }
        }
      }
    }
  }
  walk(path.join(root, '.next')); assert.deepEqual(dataReferences, []);
  for (const name of ['document-reader.process.mjs', 'document-pdf.mjs', 'document-docx.mjs', 'document-zip.mjs']) assert.ok(resources.has('src/platform/files/' + name));
  assert.equal(resources.has('src/platform/files/document-reader.worker.mjs'), false);
  for (const prefix of ['node_modules/pdfjs-dist/cmaps/', 'node_modules/pdfjs-dist/standard_fonts/', 'node_modules/jszip/', 'node_modules/@rgrove/parse-xml/']) assert.ok([...resources].some(p => p.startsWith(prefix)));
  const manifest = JSON.parse(fs.readFileSync(path.join(root, '.next/required-server-files.json')));
  assert.equal(manifest.appDir, '.'); assert.equal(manifest.config.outputFileTracingRoot, '.'); assert.equal(manifest.config.turbopack.root, '.');
  assert.equal(manifest.config.repoRoot, '.');
  assert.equal(fs.existsSync(path.join(root, '.next/cache')), false);
  return files;
}

try {
  const original = inventory();
  for (const sentinel of fixture.sentinels) assert.equal(fs.readFileSync(path.join(root, sentinel.path), 'utf8'), sentinel.marker);
  const directEnv = buildEnvironment({ work: path.join(temporary, 'direct'), source: root, nonce: 'not-a-build-context' });
  delete directEnv.EREMITE_BUILD_SNAPSHOT_ROOT; delete directEnv.EREMITE_BUILD_SNAPSHOT_TOKEN;
  const direct = spawnSync(process.execPath, ['node_modules/next/dist/bin/next', 'build'], { cwd: root, env: directEnv, encoding: 'utf8', windowsHide: true });
  assert.notEqual(direct.status, 0); assert.match(direct.stdout + direct.stderr, /use npm run build; production builds require a physical snapshot/u);
  assert.deepEqual(inventory(), original, 'direct-build rejection must preserve the published version');
  console.log('PASS real production output: no data/config sentinel or source path, complete traces/resources; direct Next build rejected before tracing');

  for (const mode of ['default', 'relative', 'absolute']) {
    const env = buildEnvironment({ work: path.join(temporary, mode), source: root, nonce: 'runtime-only' });
    delete env.EREMITE_BUILD_SNAPSHOT_ROOT; delete env.EREMITE_BUILD_SNAPSHOT_TOKEN;
    if (mode === 'default') delete env.EREMITE_DATA_DIR;
    else env.EREMITE_DATA_DIR = mode === 'relative' ? 'relative-runtime-data' : path.join(temporary, 'absolute-runtime-data');
    const expected = mode === 'default' ? path.join(root, 'data') : path.resolve(root, env.EREMITE_DATA_DIR);
    const socket = net.createServer(); await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
    const port = socket.address().port; await new Promise(resolve => socket.close(resolve));
    const output = [];
    const server = spawn(process.execPath, ['scripts/run-next.mjs', 'start', '-H', '127.0.0.1', '-p', String(port)], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    server.stdout.on('data', b => output.push(b)); server.stderr.on('data', b => output.push(b));
    const closed = new Promise(resolve => server.once('close', resolve));
    try {
      let ready = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        if (server.exitCode !== null) throw Error(Buffer.concat(output).toString());
        try { const response = await fetch(`http://127.0.0.1:${port}/setup`, { signal: AbortSignal.timeout(1000) }); if (response.ok) { ready = true; break; } } catch {}
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      assert.ok(ready, Buffer.concat(output).toString());
      assert.ok(fs.statSync(path.join(expected, 'app.sqlite')).isFile());
      assert.throws(() => publishOutput(root, { output: '', files: [] }), /in use/u);
      assert.deepEqual(inventory(), original, 'active production must retain its complete original artifact');
      console.log(`PASS actual production start, ${mode} data directory, and active-publication exclusion`);
    } finally {
      server.kill();
      const timeout = setTimeout(() => { if (server.exitCode === null) spawn('taskkill', ['/PID', String(server.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); }, 10000);
      await closed; clearTimeout(timeout);
    }
  }
  for (const sentinel of fixture.sentinels) assert.equal(fs.readFileSync(path.join(root, sentinel.path), 'utf8'), sentinel.marker);
  assert.deepEqual(inventory(), original);
  console.log('Production build isolation HTTP gate PASS; synthetic private inputs and published bytes remain unchanged.');
} finally {
  if (path.dirname(path.resolve(temporary)) !== path.resolve(tmpdir())) throw Error('unsafe production-test cleanup');
  fs.rmSync(temporary, { recursive: true, force: true });
}
