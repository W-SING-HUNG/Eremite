// Test-only real OS process. Production never accepts this entry or a mode.
import assert from 'node:assert/strict';
import { writeSync, closeSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { Worker } from 'node:worker_threads';

for await (const _chunk of process.stdin) { /* consume the real bounded request */ }
const mode = process.argv[2];
const text = 'UNPUBLISHED-PARSER-TEXT';
const result = { format: 'docx', extractorVersion: 'a1.docx.1', scope: 'main_body', status: 'complete', segments: [{ kind: 'paragraph', text, start: { unit: 1, offset: 0, path: 'body/p[1]' }, end: { unit: 1, offset: text.length, path: 'body/p[1]' } }], start: { unit: 1, offset: 0 }, next: null, totalUnits: 1, inspectedThrough: 1, warnings: ['main_body_only', 'no_layout_pagination'] };
const send = value => { const bytes = Buffer.from(JSON.stringify(value)); for (let offset = 0; offset < bytes.length;) offset += writeSync(3, bytes, offset, bytes.length - offset); };
if (mode === 'permissions') {
  assert.equal(process.env.EREMITE_AI_TEST_SECRET, undefined); assert.equal(process.env.NODE_OPTIONS, undefined); assert.equal(process.env.EREMITE_DATA_DIR, undefined);
  assert.equal(process.permission.has('fs.write'), false);
  assert.throws(() => readFileSync(process.argv[3]), { code: 'ERR_ACCESS_DENIED' });
  assert.throws(() => writeFileSync(process.argv[3], 'bad'), { code: 'ERR_ACCESS_DENIED' });
  assert.throws(() => spawn(process.execPath, ['-e', 'process.exit(99)']), { code: 'ERR_ACCESS_DENIED' });
  assert.throws(() => new Worker('0', { eval: true }), { code: 'ERR_ACCESS_DENIED' });
  await assert.rejects(() => import('node:sqlite'), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' });
} else if (mode === 'wrong-format') result.format = 'pdf';
else if (mode === 'wrong-version') result.extractorVersion = 'a1.docx.2';
else if (mode === 'wrong-start') result.start.offset = 1;
else if (mode === 'bad-range') result.segments[0].end.offset++;
else if (mode === 'bad-coverage') result.inspectedThrough = 0;
else if (mode === 'wrong-status') result.next = { unit: 1, offset: text.length };
else if (mode === 'wrong-path') result.segments[0].start.path = '../app.sqlite';
else if (mode === 'extra-field') result.command = 'not allowed';
else if (mode === 'oversize') { for (let n = 0; n < 10; n++) writeSync(3, Buffer.alloc(8192, 65)); closeSync(3); process.exit(0); }
else if (mode === 'invalid-utf8') { writeSync(3, Buffer.from([0xff])); closeSync(3); process.exit(0); }
else if (mode === 'disconnect') { closeSync(3); process.exit(0); }
else if (mode === 'malformed') { writeSync(3, '{'); closeSync(3); process.exit(0); }
else if (mode === 'exit-immediately') process.exit(9);
send({ ok: true, result });
if (mode === 'duplicate') send({ ok: true, result });
if (mode === 'crash-after-output') process.abort();
if (mode === 'exit-after-output') process.exit(7);
closeSync(3);
if (mode === 'hold-after-output') setInterval(() => {}, 1000);
