ALTER TABLE ai_messages ADD COLUMN provider_replay_policy TEXT NOT NULL DEFAULT 'allow'
  CHECK(provider_replay_policy IN ('allow', 'local_only'));

-- Old requests did not record their authorization mode. Receipts and pinned
-- document-context sources identify document runs, including metadata-only
-- answers. An unfinished/failed/cancelled old run may have stopped before
-- recording either, so its mode is unknown and must also be isolated.
-- Include the paired user question and every existing descendant: either role
-- may quote a document, and old ordinary answers may derive from that history.
WITH anchors AS (
  SELECT m.thread_id, m.ordinal - 1 AS first_ordinal
    FROM ai_document_reads d JOIN ai_messages m ON m.id = d.message_id
  UNION ALL
  SELECT m.thread_id, m.ordinal - 1
    FROM ai_message_sources s JOIN ai_messages m ON m.id = s.message_id
   WHERE s.module = 'inbox' AND s.entity = 'content'
     AND s.file_version_id IS NOT NULL
     AND s.href = '/viewer/' || s.entity_id || '?version=' || s.file_version_id
  UNION ALL
  SELECT m.thread_id, m.ordinal - 1
    FROM ai_runs r JOIN ai_messages m ON m.id = r.message_id
   WHERE r.status <> 'completed'
), boundaries AS (
  SELECT thread_id, MIN(first_ordinal) AS first_ordinal FROM anchors GROUP BY thread_id
)
UPDATE ai_messages SET provider_replay_policy = 'local_only'
 WHERE EXISTS (SELECT 1 FROM boundaries b
                WHERE b.thread_id = ai_messages.thread_id
                  AND ai_messages.ordinal >= b.first_ordinal);

-- This is a per-message restriction, never a permanent thread restriction.
-- Checkpoints, completion, recovery and later requests cannot relax it.
CREATE TRIGGER ai_messages_provider_policy_monotonic
BEFORE UPDATE OF provider_replay_policy ON ai_messages
WHEN OLD.provider_replay_policy = 'local_only' AND NEW.provider_replay_policy <> 'local_only'
BEGIN SELECT RAISE(ABORT, 'ai_message_provider_policy_immutable'); END;
