import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash, randomUUID, scryptSync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { seedLegacyAIHistory } from './ai-history-legacy-fixture.mjs';
import { docxFixture } from './document-fixtures.mjs';
import { makePdfFixture } from './viewer-fixtures.mjs';

assert.match(process.env.EREMITE_DATA_DIR ?? '', /eremite-a1-gate-/u);
const directory = await mkdtemp(path.join(tmpdir(), 'eremite-a1-privacy-'));
process.env.EREMITE_DATA_DIR = directory;
const requests = [], checks = [], diagnostics = [];
const entities = {}, sessionId = randomUUID();
const secrets = { pdf: 'A1_PDF_BODY_75a361', docx: 'A1_DOCX_BODY_75a361', txt: 'A1_TXT_BODY_e52b91', md: 'A1_MARKDOWN_BODY_e52b91' };
let provider, server, baseURL, providerURL, phase = 'setup', selected, database;
function query(sql, ...args) {
  const db = new DatabaseSync(path.join(directory, 'app.sqlite'), { readOnly: true });
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
}
async function waitFor(check, name) {
  for (let n = 0; n < 100; n++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`privacy_wait_timeout:${name}`);
}
async function stopServer() {
  if (!server?.pid || server.exitCode !== null || server.signalCode !== null) return;
  const exited = once(server, 'exit');
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/PID', String(server.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    await once(killer, 'exit');
  } else server.kill('SIGKILL');
  await exited;
}
async function startServer() {
  let spawnError;
  server = spawn(process.execPath, ['scripts/run-next.mjs', 'start', '-H', '127.0.0.1', '-p', new URL(baseURL).port], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, EREMITE_DATA_DIR: directory, EREMITE_AI_BASE_URL: providerURL, EREMITE_AI_API_KEY: 'fixture-only-privacy-key', EREMITE_AI_MODEL: 'privacy-local-fake' },
  });
  server.stdout.on('data', data => diagnostics.push(String(data)));
  server.stderr.on('data', data => diagnostics.push(String(data)));
  server.on('error', error => { spawnError = error; diagnostics.push(error.message); });
  for (let n = 0; n < 150; n++) {
    if (spawnError) throw spawnError;
    if (server.exitCode !== null || server.signalCode !== null) throw new Error('privacy_server_exit');
    const response = await fetch(`${baseURL}/login`, { signal: AbortSignal.timeout(2000) }).catch(() => null);
    if (response?.ok) return;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error('privacy_server_timeout');
}
let legacy;
try {
  legacy = await seedLegacyAIHistory(directory);
  database = await import('@/platform/db/database');
  const inbox = await import('@/modules/inbox/service');
  const db = database.db();
  const stamp = new Date().toISOString();
  db.prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)').run('auth.password', `privacy-salt:${scryptSync('fictional-password', 'privacy-salt', 64).toString('hex')}`, stamp);
  db.prepare('INSERT INTO sessions (id, expires_at, created_at) VALUES (?, ?, ?)').run(sessionId, new Date(Date.now() + 3600000).toISOString(), stamp);
  for (const [format, bytes] of [
    ['pdf', makePdfFixture(secrets.pdf, 1)],
    ['docx', await docxFixture({ body: `<w:p><w:r><w:t>${secrets.docx}</w:t></w:r></w:p>` })],
    ['txt', Buffer.from(secrets.txt)], ['md', Buffer.from(secrets.md)],
  ]) {
    entities[format] = await inbox.createFileContentItemFromStream({ body: new File([bytes], `privacy.${format}`).stream(), originalName: `privacy.${format}`, mimeType: format === 'pdf' ? 'application/pdf' : format === 'docx' ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' : format === 'md' ? 'text/markdown' : 'text/plain', expectedSize: bytes.length });
  }
  assert.deepEqual(database.all('SELECT id, thread_id, ordinal, role, content, created_at FROM ai_messages ORDER BY id'), legacy.messages);
  db.close(); database = null;
  provider = createServer(async (request, response) => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks), rawBody = bytes.toString('utf8');
      const input = JSON.parse(rawBody);
      requests.push({ phase, path: request.url, byteSize: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), rawBody });
      const results = input.messages.filter(m => m.role === 'tool');
      const isDocument = phase.startsWith('document-');
      if (phase === 'document-before-read-error' || phase === 'document-error' && results.length) {
        response.writeHead(401, { 'Content-Type': 'application/json' }); response.end('{"error":{"message":"fictional-provider-failure"}}'); return;
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const chunk = (delta, finish_reason = null) => response.write(`data: ${JSON.stringify({ id: 'privacy-mock', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
      if ((isDocument || phase === 'plain-tool') && !results.length) {
        chunk({ tool_calls: [{ index: 0, id: 'privacy-call', type: 'function', function: { name: 'get_content', arguments: JSON.stringify({ id: selected, ...(isDocument ? { document: {} } : {}) }) } }] });
        chunk({}, 'tool_calls'); response.end('data: [DONE]\n\n'); return;
      }
      const text = isDocument ? `DOCUMENT_DERIVED_PARAPHRASE: Quoted and explained: ${results.at(-1)?.content}` : phase === 'plain-tool' ? `Quoted and explained: ${results.at(-1)?.content}` : `SAFE_ANSWER_${phase}`;
      chunk({ content: text });
      if (['document-stop', 'document-crash'].includes(phase)) return; // test-controlled open upstream stream
      if (phase === 'document-disconnect') { setTimeout(() => response.destroy(), 150); return; }
      chunk({}, 'stop'); response.end('data: [DONE]\n\n');
    } catch (error) { response.destroy(error); }
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  providerURL = `http://127.0.0.1:${provider.address().port}`;
  const reservation = createServer(); await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  baseURL = `http://127.0.0.1:${reservation.address().port}`; await new Promise(resolve => reservation.close(resolve));
  await startServer();
  const headers = { cookie: `eremite_session=${sessionId}`, origin: baseURL, 'Content-Type': 'application/json' };
  const post = body => fetch(`${baseURL}/api/ai`, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
  const detail = async id => { const r = await fetch(`${baseURL}/api/ai?threadId=${id}`, { headers, signal: AbortSignal.timeout(10000) }); assert.equal(r.status, 200); return r.json(); };
  const create = async () => (await post({ action: 'create' })).json();
  const grant = async id => { const r = await post({ action: 'describe_document', contentId: id }); assert.equal(r.status, 200); const d = await r.json(); return Object.fromEntries(['contentId', 'fileVersionId', 'sha256', 'byteSize'].map(k => [k, d[k]])); };
  const send = (thread, text, context = { kind: 'global' }, documentRead) => post({ action: 'send', threadId: thread.id, expectedRevision: thread.revision, requestId: randomUUID(), text, context, ...(documentRead ? { documentRead } : {}) });
  async function finish(thread, text, context, documentRead) {
    const response = await send(thread, text, context, documentRead); const body = await response.text(); assert.equal(response.status, 200, body);
    const current = await detail(thread.id);
    assert.equal(current.messages.at(-1).status, 'completed', `${phase}: ${JSON.stringify(current.messages.at(-1))}`);
    return current;
  }
  function cleanSince(index, markers) {
    const actual = requests.slice(index); assert.ok(actual.length, 'must observe an actual Provider request');
    for (const request of actual) for (const marker of markers) assert.equal(request.rawBody.includes(marker), false, `${request.phase} leaked ${marker}`);
    checks.push({ name: phase, requests: actual.map(r => r.sha256), absent: markers });
  }
  async function ordinaryAfter(threadId, markers, label, context = { kind: 'global' }) {
    phase = `normal-${label}`; const before = requests.length;
    const current = await detail(threadId);
    const next = await finish(current.thread, `SAFE_USER_${label}`, context);
    cleanSince(before, [...markers, 'DOCUMENT_DERIVED_PARAPHRASE']); assert.equal(next.messages.at(-1).status, 'completed');
    return next;
  }
  // Migration runs before the HTTP server starts, through the real application's
  // startup migration and backup. All local content/receipts remain inspectable.
  for (const [name, id] of Object.entries(legacy.threads)) {
    const current = await detail(id);
    if (name === 'contaminated') assert.ok(JSON.stringify(current).includes('LEGACY_SOURCE_FIELD'));
    const d = await ordinaryAfter(id, legacy.protected, `legacy-${name}`);
    if (name === 'ordinary') assert.ok(requests.at(-1).rawBody.includes('UNRELATED_SAFE_ASSISTANT'));
    await ordinaryAfter(id, legacy.protected, `legacy-${name}-again`);
    assert.ok(requests.at(-1).rawBody.includes(`SAFE_ANSWER_normal-legacy-${name}`), 'normal context resumes after upgrade');
    assert.ok(d.messages.length > current.messages.length);
  }
  // Correct same-origin request declarations remain valid. A model/body cannot
  // grant itself access; client-supplied history/policy fields stay forbidden.
  const docGrant = await grant(entities.docx);
  selected = entities.docx; let thread = await create();
  const beforeReject = requests.length;
  for (const extra of [{ messages: [] }, { providerReplayPolicy: 'allow' }]) {
    const r = await post({ action: 'send', threadId: thread.id, expectedRevision: thread.revision, requestId: randomUUID(), text: 'test', context: { kind: 'global' }, ...extra }); assert.equal(r.status, 400);
  }
  for (const [documentRead, context, status] of [[{ ...docGrant, sha256: '0'.repeat(64) }, { kind: 'content', id: selected }, 409], [docGrant, { kind: 'content', id: entities.pdf }, 403]]) {
    assert.equal((await send(thread, 'invalid identity', context, documentRead)).status, status);
  }
  assert.equal(requests.length, beforeReject);
  phase = 'document-no-grant'; let before = requests.length;
  await finish(thread, 'read without grant', { kind: 'content', id: selected });
  cleanSince(before, [secrets.docx]);
  assert.match(requests.at(-1).rawBody, /ai_tool_host_rejected/u);
  for (const format of ['pdf', 'docx']) {
    selected = entities[format]; const documentRead = await grant(selected); thread = await create();
    phase = `document-success-${format}`; before = requests.length;
    const userQuote = `A1_AUTHORIZED_USER_QUOTE_${format}`;
    let d = await finish(thread, `${userQuote}: ${secrets[format]}`, { kind: 'content', id: selected }, documentRead);
    assert.ok(requests.slice(before).some(r => JSON.parse(r.rawBody).messages.some(m => m.role === 'tool' && m.content.includes(secrets[format]))), 'actual Tool body reaches the Provider independently of the quoted user input');
    assert.ok(requests.slice(before).every(r => r.rawBody.includes(userQuote)), 'current authorized user input is not filtered');
    assert.ok(d.messages.at(-1).content.includes(secrets[format]), 'assistant really quotes the protected body');
    assert.deepEqual(query('SELECT provider_replay_policy FROM ai_messages WHERE thread_id = ?', thread.id).map(m => m.provider_replay_policy), ['local_only', 'local_only']);
    d = await ordinaryAfter(thread.id, [secrets[format], userQuote], `after-${format}`, { kind: 'content', id: selected });
    await ordinaryAfter(thread.id, [secrets[format], userQuote], `after-${format}-again`);
    assert.ok(requests.at(-1).rawBody.includes(`SAFE_ANSWER_normal-after-${format}`));
    assert.ok((await detail(thread.id)).messages.some(m => m.content.includes(secrets[format])), 'reload preserves original local answer');
    // Same fields, fresh send: explicit reauthorization still works and never
    // replays the earlier document question, answer or ordinary history.
    phase = `document-reauthorized-${format}`; before = requests.length;
    await finish((await detail(thread.id)).thread, `FRESH_AUTH_${format}`, { kind: 'content', id: selected }, documentRead);
    cleanSince(before, [userQuote, `SAFE_USER_after-${format}`]);
  }
  selected = entities.pdf; phase = 'document-other-scope'; before = requests.length;
  await finish((await detail(thread.id)).thread, 'read this different document', { kind: 'content', id: selected }, await grant(selected));
  cleanSince(before, [secrets.docx, 'A1_AUTHORIZED_USER_QUOTE_docx']);
  // Before-read failure, after-read Provider rejection, partial network failure,
  // Stop and a real process restart all retain the same durable restriction.
  selected = entities.docx;
  for (const mode of ['before-read-error', 'error', 'disconnect', 'stop', 'crash']) {
    thread = await create(); phase = `document-${mode}`;
    const userQuote = `A1_FAILURE_USER_${mode}`;
    const response = await send(thread, `${userQuote}: ${secrets.docx}`, { kind: 'content', id: selected }, docGrant);
    assert.equal(response.status, 200); const reader = response.body.getReader();
    if (mode === 'stop' || mode === 'crash') {
      await waitFor(() => query('SELECT content FROM ai_messages WHERE id = ?', response.headers.get('X-Eremite-Message-Id'))[0]?.content.includes(secrets.docx), 'durable partial quote');
      const count = requests.length;
      const activeDetail = await detail(thread.id);
      assert.equal((await send(activeDetail.thread, 'CONCURRENT_SAFE_REQUEST')).status, 409);
      assert.equal(requests.length, count, 'busy request makes no Provider call');
      if (mode === 'crash') {
        await stopServer(); await startServer();
        const restarted = await detail(thread.id);
        assert.equal(restarted.messages.at(-1).status, 'running');
        assert.ok(restarted.messages.at(-1).content.includes(secrets.docx));
      }
      assert.equal((await post({ action: 'stop', threadId: thread.id, runId: response.headers.get('X-Eremite-Run-Id') })).status, 200);
    }
    try { while (!(await reader.read()).done) {} } catch (error) { if (mode !== 'crash') throw error; }
    await waitFor(() => query('SELECT status FROM ai_runs WHERE id = ?', response.headers.get('X-Eremite-Run-Id'))[0]?.status !== 'running', 'terminal state');
    const d = await detail(thread.id);
    assert.equal(d.messages.at(-1).status, ['stop', 'crash'].includes(mode) ? 'cancelled' : 'failed');
    assert.deepEqual(query('SELECT provider_replay_policy FROM ai_messages WHERE thread_id = ?', thread.id).map(m => m.provider_replay_policy), ['local_only', 'local_only']);
    await ordinaryAfter(thread.id, [secrets.docx, userQuote], `after-${mode}`);
  }
  await ordinaryAfter(legacy.threads.contaminated, legacy.protected, 'legacy-after-restart');
  assert.ok(requests.at(-1).rawBody.includes('SAFE_ANSWER_normal-legacy-contaminated-again'), 'ordinary post-upgrade history remains replayable after real restart');
  // Plain text remains an ordinary outbound capability, including history.
  for (const format of ['txt', 'md']) {
    selected = entities[format]; thread = await create(); phase = `plain-context-${format}`; before = requests.length;
    let d = await finish(thread, 'ordinary text context', { kind: 'content', id: selected });
    assert.ok(requests.slice(before).some(r => r.rawBody.includes(secrets[format])));
    phase = 'plain-tool'; before = requests.length;
    d = await finish(d.thread, `ordinary text tool ${format}`);
    assert.ok(requests.slice(before).some(r => r.rawBody.includes(secrets[format])));
    phase = `plain-history-${format}`; before = requests.length;
    await finish(d.thread, 'ordinary followup');
    assert.ok(requests.slice(before).some(r => r.rawBody.includes(secrets[format])), 'normal text answer remains in history');
  }
  assert.equal(query('PRAGMA integrity_check')[0].integrity_check, 'ok');
  assert.deepEqual(query('PRAGMA foreign_key_check'), []);
  assert.equal(query('SELECT COUNT(*) AS n FROM ai_tool_run_proposals')[0].n, 0);
  assert.equal(query('SELECT COUNT(*) AS n FROM automation_runs')[0].n, 0);
  console.log(`AI A1 privacy HTTP PASS: ${requests.length} complete actual loopback requests; legacy migration, both roles, PDF/DOCX quotes, scope rejection, reauthorization, failed/partial/Stop/restart/concurrent requests, local reload and normal TXT/Markdown context.`);
} catch (error) { diagnostics.push(error.stack); console.error(diagnostics.join('').slice(-5000)); throw error; }
finally {
  await stopServer();
  provider?.closeAllConnections(); if (provider) await new Promise(resolve => provider.close(resolve));
  database?.db().close();
  if (process.env.EREMITE_A1_EVIDENCE_DIR) {
    const output = process.env.EREMITE_A1_EVIDENCE_DIR; await mkdir(output, { recursive: true });
    await writeFile(path.join(output, `privacy-http-${Date.now()}.json`), JSON.stringify({ providerURL, appURL: baseURL, requests, checks, diagnostics, legacy }, null, 2));
  }
  assert.match(path.basename(path.resolve(directory)), /^eremite-a1-privacy-/u);
  assert.equal(path.dirname(path.resolve(directory)), path.resolve(tmpdir()));
  await rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
