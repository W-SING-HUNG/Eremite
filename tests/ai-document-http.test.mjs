import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { startAIChatFixture } from './ai-chat-http-fixture.mjs';
import { docxFixture, xmlEscape } from './document-fixtures.mjs';

let fixture;
try {
  fixture = await startAIChatFixture({ documentReader: true, dev: process.argv.includes('--dev'), async prepare({ entities }) {
    const inbox = await import('@/modules/inbox/service');
    entities.documents = [];
    const samples = [['office-sample.pdf', await readFile('tests/fixtures/documents/office-sample.pdf'), 'OFFICE-FIRST'], ['office-sample.docx', await readFile('tests/fixtures/documents/office-sample.docx'), 'OFFICE-FIRST'], ['utf16le.docx', await docxFixture({ encoding: 'utf-16le' }), '正文 A1'], ['utf16be.docx', await docxFixture({ encoding: 'utf-16be' }), '正文 A1'], ['long.docx', await docxFixture({ body: `<w:p><w:r><w:t>${xmlEscape(Array.from({ length: 700 }, () => randomUUID()).join(' 中文 '))}</w:t></w:r></w:p>` }), null]];
    for (const [name, bytes, expected] of samples) {
      const id = await inbox.createFileContentItemFromStream({ body: new File([bytes], name).stream(), originalName: name, mimeType: name.endsWith('.pdf') ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', expectedSize: bytes.length });
      entities.documents.push({ id, name, expected });
    }
    const secret = Buffer.from('# PRIVATE_OTHER_BODY');
    entities.unauthorizedId = await inbox.createFileContentItemFromStream({ body: new File([secret], 'OTHER_SECRET.md').stream(), originalName: 'OTHER_SECRET.md', mimeType: 'text/markdown', expectedSize: secret.length });
  } });
  const headers = { cookie: `eremite_session=${fixture.sessionId}`, origin: fixture.baseURL, 'Content-Type': 'application/json' };
  const post = body => fetch(`${fixture.baseURL}/api/ai`, { method: 'POST', headers, body: JSON.stringify(body) });
  const detail = async id => (await fetch(`${fixture.baseURL}/api/ai?threadId=${id}`, { headers })).json();
  const create = async () => (await post({ action: 'create' })).json();
  const describe = async id => { const response = await post({ action: 'describe_document', contentId: id }); assert.equal(response.status, 200); return response.json(); };
  const grant = source => ({ contentId: source.contentId, fileVersionId: source.fileVersionId, sha256: source.sha256, byteSize: source.byteSize });
  async function send(thread, id, documentRead, text = 'document-roundtrip') {
    return post({ action: 'send', threadId: thread.id, expectedRevision: thread.revision, requestId: randomUUID(), text, context: { kind: 'content', id }, ...(documentRead ? { documentRead } : {}) });
  }
  const snapshots = [];
  for (const doc of fixture.entities.documents) {
    const thread = await create(), source = await describe(doc.id), before = fixture.stats.documentInputs.length;
    const response = await send(thread, doc.id, grant(source)); assert.equal(response.status, 200); await response.text();
    const current = await detail(thread.id); const readSource = current.messages.at(-1).sources.find(s => s.document);
    assert.ok(readSource, `${doc.name} has production model-input evidence`);
    assert.notEqual(readSource.document.status, 'failed', `${doc.name}: ${readSource.document.code}`);
    assert.equal(readSource.fileVersionId, source.fileVersionId);
    const inputs = fixture.stats.documentInputs.slice(before);
    if (doc.expected) assert.match(JSON.stringify(inputs), new RegExp(doc.expected, 'u'));
    assert.equal(readSource.document.textChars, readSource.document.spans.reduce((n, s) => n + s.end - s.start, 0));
    snapshots.push({ doc, source, thread: current.thread, evidence: readSource.document });
  }
  const first = snapshots[0]; const forged = await create();
  assert.equal((await send(forged, first.doc.id, { ...grant(first.source), sha256: '0'.repeat(64) })).status, 409);
  assert.equal((await send(forged, fixture.entities.unauthorizedId, grant(first.source))).status, 403);
  const unauthorized = await send(forged, first.doc.id, undefined); await unauthorized.text();
  assert.equal((await detail(forged.id)).messages.at(-1).sources.filter(s => s.document).length, 0, 'model request cannot mint body authorization');

  const malicious = await create(), before = fixture.stats.documentInputs.length;
  await (await send(malicious, first.doc.id, grant(first.source), 'document-malicious')).text();
  const input = fixture.stats.documentInputs.slice(before);
  assert.doesNotMatch(JSON.stringify(input), /PRIVATE_OTHER_BODY|OTHER_SECRET\.md|Fixture Tool Project|Fixture Tool Action/u);
  const maliciousDetail = await detail(malicious.id);
  assert.ok(maliciousDetail.messages.at(-1).activities.filter(a => a.state === 'failed').length >= 7);
  assert.deepEqual(maliciousDetail.messages.at(-1).actionDrafts, []); assert.deepEqual(maliciousDetail.messages.at(-1).toolRunProposals, []);

  const long = snapshots.at(-1);
  assert.ok(long.evidence.nextCursor);
  const continued = await send(long.thread, long.doc.id, { ...grant(long.source), cursor: long.evidence.nextCursor }); await continued.text();
  assert.deepEqual((await detail(long.thread.id)).messages.at(-1).sources.find(s => s.document).document.start, long.evidence.next);
  const wrongVersion = await create();
  await (await send(wrongVersion, first.doc.id, { ...grant(first.source), cursor: long.evidence.nextCursor })).text();
  assert.equal((await detail(wrongVersion.id)).messages.at(-1).sources.find(s => s.document).document.code, 'invalid_cursor');

  const history = await create();
  await (await send(history, first.doc.id, undefined, 'PRIVATE_HISTORY_USER_TEXT')).text();
  const historyThread = (await detail(history.id)).thread;
  const historyStart = fixture.stats.documentInputs.length;
  await (await send(historyThread, first.doc.id, grant(first.source))).text();
  assert.doesNotMatch(JSON.stringify(fixture.stats.documentInputs.slice(historyStart)), /PRIVATE_HISTORY_USER_TEXT/u, 'document request never forwards unrelated history');

  const stopping = await create();
  const response = await send(stopping, long.doc.id, grant(long.source), 'document-stop-probe');
  const reader = response.body.getReader();
  for (;;) { const chunk = await reader.read(); if (chunk.done) throw new Error('stop_activity_missing'); if (new TextDecoder().decode(chunk.value).includes('data-activity')) break; }
  await post({ action: 'stop', threadId: stopping.id, runId: response.headers.get('X-Eremite-Run-Id') });
  while (!(await reader.read()).done) {}
  assert.equal((await detail(stopping.id)).messages.at(-1).status, 'cancelled');
  const connection = new DatabaseSync(path.join(fixture.directory, 'app.sqlite'), { readOnly: true });
  try {
    assert.equal(connection.prepare('SELECT COUNT(*) AS n FROM ai_tool_run_proposals').get().n, 0);
    assert.equal(connection.prepare('SELECT COUNT(*) AS n FROM automation_runs').get().n, 0);
    assert.equal(connection.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally { connection.close(); }
  console.log('AI A1 production HTTP PASS: real Office PDF/DOCX, UTF-16LE/BE, fixed versions, malicious read/write isolation, exact evidence, continuation, history isolation and Stop.');
} catch (error) {
  if (fixture) console.error(fixture.output.join('').slice(-5000));
  throw error;
} finally { await fixture?.close(); }
