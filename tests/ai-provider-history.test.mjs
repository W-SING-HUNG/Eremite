import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { seedLegacyAIHistory } from './ai-history-legacy-fixture.mjs';

assert.match(process.env.EREMITE_DATA_DIR ?? '', /eremite-a1-gate-/u);
const directory = await mkdtemp(path.join(tmpdir(), 'eremite-a1-history-'));
process.env.EREMITE_DATA_DIR = directory;
let database;
try {
  const legacy = await seedLegacyAIHistory(directory);
  database = await import('@/platform/db/database');
  const store = await import('@/modules/ai/chat-store');
  const db = database.db();
  assert.deepEqual(database.all('SELECT id, thread_id, ordinal, role, content, created_at FROM ai_messages ORDER BY id'), legacy.messages);
  const backupNames = await readdir(path.join(directory, 'backups'));
  assert.equal(backupNames.length, 1, 'upgrade retains the existing verified pre-migration backup mechanism');
  const backupRoot = path.join(directory, 'backups', backupNames[0]);
  assert.equal(await readFile(path.join(backupRoot, 'complete'), 'utf8'), 'ok\n');
  assert.deepEqual(JSON.parse(await readFile(path.join(backupRoot, 'manifest.json'), 'utf8')).pendingMigrations, ['0015_ai_provider_history.sql']);
  const backup = new DatabaseSync(path.join(backupRoot, 'app.sqlite'), { readOnly: true });
  try {
    assert.equal(backup.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(backup.prepare('PRAGMA foreign_key_check').all(), []);
    assert.deepEqual(backup.prepare('SELECT id, thread_id, ordinal, role, content, created_at FROM ai_messages ORDER BY id').all().map(row => ({ ...row })), legacy.messages);
    assert.equal(backup.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE version = '0015_ai_provider_history.sql'").get().n, 0);
  } finally { backup.close(); }
  for (const id of Object.values(legacy.threads)) {
    const history = JSON.stringify(store.getAIProviderHistory(id));
    for (const marker of legacy.protected) assert.equal(history.includes(marker), false);
  }
  assert.deepEqual(store.getAIProviderHistory(legacy.threads.contaminated).map(m => m.content), ['LEGACY_SAFE_USER', 'LEGACY_SAFE_ASSISTANT']);
  assert.deepEqual(store.getAIProviderHistory(legacy.threads.ordinary).map(m => m.content), ['UNRELATED_SAFE_USER', 'UNRELATED_SAFE_ASSISTANT']);
  assert.equal(store.getAIThread(legacy.threads.contaminated).messages.length, 6);
  assert.equal('provider_replay_policy' in store.getAIThread(legacy.threads.contaminated).messages[0], false, 'policy stays internal');
  const thread = store.createAIThread();
  const base = { threadId: thread.id, expectedRevision: 1, requestId: randomUUID(), text: 'DOCUMENT_USER_QUOTE', model: 'fake', deadlineAt: new Date(Date.now() + 100000).toISOString(), providerReplayPolicy: 'local_only' };
  for (const status of ['completed', 'cancelled', 'failed', 'interrupted']) {
    const identity = store.beginAIRun({ ...base, expectedRevision: store.getAIThread(thread.id).thread.revision, requestId: randomUUID() });
    // A separate DB reader observes both policies before any output/checkpoint.
    const observer = new DatabaseSync(path.join(directory, 'app.sqlite'), { readOnly: true });
    try { assert.deepEqual(observer.prepare('SELECT provider_replay_policy FROM ai_messages WHERE id IN (?, ?)').all(identity.userId, identity.assistantId).map(m => m.provider_replay_policy), ['local_only', 'local_only']); }
    finally { observer.close(); }
    assert.deepEqual(store.getAIProviderHistory(thread.id), []);
    assert.throws(() => store.beginAIRun({ ...base, expectedRevision: store.getAIThread(thread.id).thread.revision, requestId: randomUUID(), providerReplayPolicy: 'allow' }), { code: 'ai_run_active' });
    store.checkpointAIMessage(identity.runId, 'DOCUMENT_ASSISTANT_QUOTE');
    if (status === 'interrupted') {
      database.run("UPDATE ai_runs SET deadline_at = '2000-01-01T00:00:00.000Z' WHERE id = ?", identity.runId);
      store.recoverExpiredAIRuns(thread.id);
    } else store.finishAIRun({ runId: identity.runId, status, content: 'DOCUMENT_ASSISTANT_QUOTE' });
    assert.deepEqual(store.getAIProviderHistory(thread.id), []);
    assert.throws(() => database.run("UPDATE ai_messages SET provider_replay_policy = 'allow' WHERE id = ?", identity.userId), /ai_message_provider_policy_immutable/u);
    assert.throws(() => database.run("UPDATE ai_messages SET provider_replay_policy = 'allow' WHERE id = ?", identity.assistantId), /ai_message_provider_policy_immutable/u);
  }
  // Protected tails must not consume the 30-message window or hide older safe
  // context behind the UI's 100-message pagination boundary.
  for (let n = 0; n < 55; n++) {
    const current = store.getAIThread(legacy.threads.contaminated).thread;
    const id = store.beginAIRun({ ...base, threadId: current.id, expectedRevision: current.revision, requestId: randomUUID() });
    store.finishAIRun({ runId: id.runId, status: 'completed', content: 'DOCUMENT_ASSISTANT_QUOTE' });
  }
  assert.deepEqual(store.getAIProviderHistory(legacy.threads.contaminated).map(m => m.content), ['LEGACY_SAFE_USER', 'LEGACY_SAFE_ASSISTANT']);
  const current = store.getAIThread(legacy.threads.contaminated).thread;
  const safe = store.beginAIRun({ ...base, threadId: current.id, expectedRevision: current.revision, requestId: randomUUID(), text: 'RECOVERED_NORMAL_USER', providerReplayPolicy: 'allow' });
  store.finishAIRun({ runId: safe.runId, status: 'completed', content: 'RECOVERED_NORMAL_ANSWER' });
  assert.deepEqual(store.getAIProviderHistory(current.id).map(m => m.content), ['LEGACY_SAFE_USER', 'LEGACY_SAFE_ASSISTANT', 'RECOVERED_NORMAL_USER', 'RECOVERED_NORMAL_ANSWER']);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  console.log('AI Provider history PASS: actual 0014 upgrade, user/assistant/derived/uncertain isolation, independent reader before output, active-run rejection, all terminal paths, monotonic policy, pagination and normal recovery.');
} finally {
  database?.db().close();
  assert.equal(path.dirname(path.resolve(directory)), path.resolve(tmpdir()));
  assert.match(path.basename(directory), /^eremite-a1-history-/u);
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
