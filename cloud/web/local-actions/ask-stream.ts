import type { consumeAIChat as localConsume } from "@/modules/ai/chat-client";
import type { AIActivity } from "@/modules/ai/chat-contracts";

// The shared SDK emits text/event-stream. This adapter reads only the UI
// message parts the original Ask panel consumes and never submits a retry.
export const consumeAIChat: typeof localConsume = async ({ request, onRun, onText, onActivity, onError,
  threadId, expectedRevision, requestId, text, context, documentRead, signal }) => {
  if (!request) throw Error("ai_unavailable");
  const response = await request("/api/ai", {
    method: "POST", headers: { "Content-Type": "application/json" }, signal,
    body: JSON.stringify({ action: "send", threadId, expectedRevision, requestId, text, context, ...(documentRead ? { documentRead } : {}) }),
  });
  if (!response.ok) {
    const failure = await response.json().catch(() => null);
    throw Error(failure?.code ?? "ai_generation_failed");
  }
  const runId = response.headers.get("X-Eremite-Run-Id");
  if (runId) onRun(runId);
  if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) throw Error("ai_generation_failed");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const reader = response.body.getReader();
  const kinds = new Set(["search","content","project","actions","draft","update","tool-run"]);
  const states = new Set(["started","succeeded","failed","needs_input"]);
  let bytes = 0, wire = "", messageId = "", content = "", done = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 1024 * 1024) throw Error("ai_generation_failed");
      wire += decoder.decode(chunk.value, { stream: true });
      for (;;) {
        const end = wire.indexOf("\n\n");
        if (end < 0) break;
        const line = wire.slice(0, end);
        wire = wire.slice(end + 2);
        if (!line.startsWith("data: ")) continue;
        const data = line.slice(6);
        if (data === "[DONE]") { done = true; continue; }
        const part = JSON.parse(data);
        if (part.type === "start" && typeof part.messageId === "string") messageId = part.messageId;
        if (part.type === "text-delta" && messageId && typeof part.delta === "string") {
          content += part.delta;
          onText(messageId, content);
        }
        if (part.type === "data-activity" && kinds.has(part.data?.kind) && states.has(part.data?.state)) onActivity(part.data as AIActivity);
        if (part.type === "error") onError(typeof part.errorText === "string" ? part.errorText : "ai_generation_failed");
      }
    }
    decoder.decode();
    if (!done) throw Error("ai_interrupted");
  } finally {
    if (!done) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
};
