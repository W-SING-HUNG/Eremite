import assert from 'node:assert/strict';
import test from 'node:test';
import nativeChildProcess, { ChildProcess } from 'node:child_process';
import { writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { readDocumentWindow } from '@/platform/files/document-reader';
import { docxFixture } from './document-fixtures.mjs';

assert.match(process.env.EREMITE_DATA_DIR ?? '', /eremite-a1-gate-/u);
const originalSpawn = nativeChildProcess.spawn, originalEmit = ChildProcess.prototype.emit;
const fixture = path.resolve('tests/fixtures/document-parser-process.mjs');
let mode, extra, children = [], outputReady;
nativeChildProcess.spawn = function(executable, args, options) {
  if (!args.at(-1)?.endsWith('document-reader.process.mjs')) return originalSpawn.call(this, executable, args, options);
  assert.equal(executable, process.execPath); assert.equal(options.shell, false); assert.equal(options.windowsHide, true); assert.deepEqual(options.env, {});
  assert.ok(args.includes('--no-experimental-sqlite') && args.includes('--permission'));
  assert.equal(args.some(a => /--allow-(child-process|worker|fs-write)/u.test(a)), false);
  const child = originalSpawn.call(this, executable, mode ? [...args.slice(0, -1), fixture, mode, ...(extra ? [extra] : [])] : args, options);
  children.push(child); child.stdio[3].once('data', () => outputReady?.()); return child;
};
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const wait = async promise => { let timer; try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('process_barrier_timeout')), 5000); })]); } finally { clearTimeout(timer); } };
const dead = () => { for (const child of children) { assert.ok(child.exitCode !== null || child.signalCode !== null); assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' }); } children = []; };
const bytes = await docxFixture();
const read = (signal, options) => readDocumentWindow(bytes, 'docx', { unit: 1, offset: 0 }, signal, options);
const recover = async () => { mode = undefined; assert.equal((await read()).status, 'complete'); dead(); };

try {
  await test('native abort, nonzero exit and broken/invalid output fail after real process close; Host lives and admission recovers', async () => {
    for (const failure of ['crash-after-output', 'exit-after-output', 'exit-immediately', 'disconnect', 'malformed', 'invalid-utf8', 'duplicate', 'wrong-format', 'wrong-version', 'wrong-start', 'bad-range', 'bad-coverage', 'wrong-status', 'wrong-path', 'extra-field', 'oversize']) {
      mode = failure; await assert.rejects(() => read(), { code: mode === 'oversize' ? 'resource_limit' : 'parse_failed' });
      console.log('Real parser process failure:', JSON.stringify({ mode, hostPid: process.pid, childPid: children.at(-1).pid, exitCode: children.at(-1).exitCode, signal: children.at(-1).signalCode, hostAlive: true }));
      dead(); await recover();
    }
  });
  await test('valid output stays buffered until close; Stop, timeout and kill failure cannot publish it', async () => {
    for (const ending of ['stop', 'timeout', 'kill-failure', 'ipc-interrupted']) {
      mode = 'hold-after-output'; const ready = deferred(); outputReady = () => { if (ending === 'ipc-interrupted') children.at(-1).stdio[3].destroy(); ready.resolve(); };
      const controller = new AbortController(); let published = false;
      const pending = read(controller.signal, { timeoutMs: ending === 'timeout' ? 500 : 5000 }).then(value => { published = true; return { value }; }, error => ({ error }));
      await wait(ready.promise); assert.equal(published, false);
      if (ending !== 'ipc-interrupted') await assert.rejects(() => read(), { code: 'busy' });
      if (ending === 'kill-failure') {
        const child = children.at(-1), kill = child.kill.bind(child); child.kill = () => false;
        controller.abort(); await assert.rejects(() => read(), { code: 'busy' });
        assert.equal(published, false); kill();
      } else if (ending === 'stop') controller.abort();
      const outcome = await pending; assert.equal(outcome.value, undefined);
      assert.equal(outcome.error.code, ending === 'stop' ? 'cancelled' : ending === 'timeout' ? 'timeout' : 'parse_failed');
      outputReady = undefined; dead(); await recover();
    }
  });
  await test('bytes are not released while process close notification is pending', async () => {
    mode = undefined; const ready = deferred(), release = deferred(); let done = false;
    ChildProcess.prototype.emit = function(event, ...args) {
      if (event === 'close' && this.spawnargs?.at(-1)?.endsWith('document-reader.process.mjs')) { ready.resolve(); release.promise.then(() => originalEmit.call(this, event, ...args)); return true; }
      return originalEmit.call(this, event, ...args);
    };
    const pending = read().then(value => { done = true; return value; });
    try { await wait(ready.promise); assert.equal(done, false); await assert.rejects(() => read(), { code: 'busy' }); }
    finally { release.resolve(); ChildProcess.prototype.emit = originalEmit; }
    assert.equal((await pending).status, 'complete'); dead(); await recover();
  });
  await test('parser has no inherited secret, database builtin, business filesystem write/read, process or Worker permission', async () => {
    extra = path.join(process.env.EREMITE_DATA_DIR, 'permission-secret.txt'); await writeFile(extra, 'ISOLATED-SENTINEL');
    process.env.EREMITE_AI_TEST_SECRET = 'DO-NOT-INHERIT'; mode = 'permissions';
    try { assert.equal((await read()).status, 'complete'); assert.equal(await readFile(extra, 'utf8'), 'ISOLATED-SENTINEL'); }
    finally { delete process.env.EREMITE_AI_TEST_SECRET; extra = undefined; }
    dead(); await recover();
  });
  await test('real PDF/DOCX never load the canvas native addon in the Host process', async () => {
    mode = undefined;
    for (const format of ['pdf', 'docx']) {
      const sample = await readFile(`tests/fixtures/documents/office-sample.${format}`);
      assert.equal((await readDocumentWindow(sample, format, { unit: 1, offset: 0 })).status, 'complete');
    }
    assert.deepEqual(process.report.getReport().sharedObjects.filter(s => /skia.*\.node/iu.test(s)), []); dead();
  });
} finally {
  nativeChildProcess.spawn = originalSpawn; ChildProcess.prototype.emit = originalEmit;
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
}
