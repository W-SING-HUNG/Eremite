import assert from 'node:assert/strict';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';

/** A real pre-0015 database, never a post-upgrade simulation. */
export async function seedLegacyAIHistory(directory) {
  assert.match(directory, /eremite-a1-(history|privacy)-/u);
  await mkdir(directory, { recursive: true });
  const db = new DatabaseSync(path.join(directory, 'app.sqlite'));
  const stamp = '2026-10-16T00:00:00.000Z';
  const result = { protected: [], threads: {} };
  try {
    db.exec('PRAGMA foreign_keys = ON');
    db.function('eremite_uuidv7', () => randomUUID());
    db.function('eremite_normalize_key', value => String(value ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase());
    db.exec('CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT');
    for (const name of (await readdir('db/migrations')).filter(n => n.endsWith('.sql') && n < '0015').sort()) {
      const sql = await readFile(path.join('db/migrations', name), 'utf8');
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(name, createHash('sha256').update(sql).digest('hex'), stamp);
    }
    function thread(name) {
      const id = randomUUID(); result.threads[name] = id;
      db.prepare('INSERT INTO ai_threads (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, name, stamp, stamp);
      return id;
    }
    function pair(threadId, ordinal, user, answer, status = 'completed') {
      const userId = randomUUID(), messageId = randomUUID(), runId = randomUUID();
      for (const [id, offset, role, content] of [[userId, 0, 'user', user], [messageId, 1, 'assistant', answer]]) {
        db.prepare('INSERT INTO ai_messages (id, thread_id, ordinal, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, threadId, ordinal + offset, role, content, stamp);
      }
      db.prepare("INSERT INTO ai_runs (id, thread_id, message_id, request_id, task_id, provider, model, status, created_at, deadline_at) VALUES (?, ?, ?, ?, 'ask-eremite.v1', 'openai-compatible', 'legacy-fake', ?, ?, ?)").run(runId, threadId, messageId, randomUUID(), status, stamp, stamp);
      return { threadId, userId, messageId, runId };
    }
    const contaminated = thread('contaminated');
    pair(contaminated, 1, 'LEGACY_SAFE_USER', 'LEGACY_SAFE_ASSISTANT');
    const doc = pair(contaminated, 3, 'LEGACY_DOC_USER_QUOTE', 'LEGACY_DOCUMENT_BODY', 'running');
    const receiptId = randomUUID(), contentId = randomUUID(), fileVersionId = randomUUID();
    const evidence = { receiptId, sha256: 'a'.repeat(64), byteSize: 128, versionNumber: 1, format: 'docx', extractorVersion: 'a1.docx.1', scope: 'main_body', status: 'complete', start: { unit: 1, offset: 0 }, next: null, nextCursor: null, totalUnits: 1, inspectedThrough: 1, spans: [{ kind: 'paragraph', path: 'body/p[1]', unit: 1, start: 0, end: 20 }], textChars: 20, excerptSha256: 'b'.repeat(64), warnings: ['LEGACY_EVIDENCE_FIELD'] };
    db.prepare('INSERT INTO ai_document_reads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(receiptId, contaminated, doc.messageId, doc.runId, contentId, fileVersionId, evidence.sha256, evidence.byteSize, JSON.stringify(evidence), stamp);
    db.prepare("UPDATE ai_runs SET status = 'completed' WHERE id = ?").run(doc.runId);
    db.prepare("INSERT INTO ai_message_sources (message_id, source_key, module, entity, entity_id, label, href, file_version_id, document_read_id) VALUES (?, ?, 'inbox', 'content', ?, 'LEGACY_SOURCE_FIELD', ?, ?, ?)").run(doc.messageId, 'legacy-document', contentId, `/viewer/${contentId}?version=${fileVersionId}`, fileVersionId, receiptId);
    pair(contaminated, 5, 'LEGACY_DERIVED_USER', 'LEGACY_DERIVED_ANSWER');
    result.protected.push('LEGACY_DOC_USER_QUOTE', 'LEGACY_DOCUMENT_BODY', 'LEGACY_DERIVED_USER', 'LEGACY_DERIVED_ANSWER', 'LEGACY_SOURCE_FIELD', 'LEGACY_EVIDENCE_FIELD');

    const metadata = pair(thread('metadata'), 1, 'LEGACY_METADATA_USER_QUOTE', 'LEGACY_METADATA_ANSWER');
    db.prepare("INSERT INTO ai_message_sources (message_id, source_key, module, entity, entity_id, label, href, file_version_id) VALUES (?, ?, 'inbox', 'content', ?, 'metadata', ?, ?)").run(metadata.messageId, 'metadata-only', contentId, `/viewer/${contentId}?version=${fileVersionId}`, fileVersionId);
    result.protected.push('LEGACY_METADATA_USER_QUOTE', 'LEGACY_METADATA_ANSWER');
    for (const status of ['running', 'cancelled', 'failed']) {
      pair(thread(status), 1, `LEGACY_${status}_USER`, `LEGACY_${status}_ANSWER`, status);
      result.protected.push(`LEGACY_${status}_USER`, `LEGACY_${status}_ANSWER`);
    }
    pair(thread('ordinary'), 1, 'UNRELATED_SAFE_USER', 'UNRELATED_SAFE_ASSISTANT');
    result.messages = db.prepare('SELECT id, thread_id, ordinal, role, content, created_at FROM ai_messages ORDER BY id').all().map(row => ({ ...row }));
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    return result;
  } finally { db.close(); }
}
