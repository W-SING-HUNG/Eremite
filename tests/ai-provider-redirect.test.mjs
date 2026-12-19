import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createOpenAICompatibleAIProvider } from '@/modules/ai/provider';
import { createAIRuntime } from '@/modules/ai/runtime';
import { testAIProviderConnection } from '@/modules/ai/provider-probe.server';
import { z } from 'zod';

const tools = ['search_content', 'get_content', 'get_project', 'list_project_actions', 'create_action_draft', 'propose_action_update', 'propose_tool_run'].map((name, index) => ({
  access: index < 4 ? 'read' : ['draft-write', 'update-proposal', 'tool-run-proposal'][index - 4],
  definition: { name, description: 'Isolated unused fixture', inputSchema: z.object({}) },
  async execute() { throw new Error('redirect must fail before any tool execution'); },
}));

const requests = [];
let status = 307;
let destination;
const sinkRequests = [];
const sink = createServer((request, response) => {
  sinkRequests.push(request.headers.authorization);
  request.resume(); response.end('unexpected destination');
});
const source = createServer((request, response) => {
  requests.push({ path: request.url, key: request.headers.authorization });
  request.resume();
  response.writeHead(status, { location: destination }); response.end();
});
await new Promise(resolve => sink.listen(0, '127.0.0.1', resolve));
await new Promise(resolve => source.listen(0, '127.0.0.1', resolve));
const baseURL = `http://127.0.0.1:${source.address().port}`;
const config = { baseURL: `${baseURL}/v1`, model: 'fictional-model', apiKey: 'fictional-p0-redirect-key' };
const originalFetch = globalThis.fetch;
globalThis.fetch = () => { throw new Error('AI provider must use the pinned HTTP client'); };
try {
  for (status of [301, 302, 303, 307, 308]) {
    for (destination of [`${baseURL}/unapproved/chat/completions`, `http://127.0.0.1:${sink.address().port}/stolen`]) {
      const runtime = createAIRuntime(createOpenAICompatibleAIProvider(config));
      const start = requests.length;
      await assert.rejects(() => runtime.generateText({ prompt: 'fictional ordinary request', maxOutputTokens: 16 }));
      const afterText = requests.length;
      assert.equal(afterText - start, 1);
      let completion;
      const streamed = runtime.streamChat({
        messageId: 'fictional-message', runId: 'fictional-run', threadId: 'fictional-thread',
        messages: [{ role: 'user', content: 'fictional streamed request' }],
        context: { target: { kind: 'global' }, prompt: 'isolated fixture', sources: [] }, tools,
        abortSignal: new AbortController().signal, onCheckpoint() {}, onComplete(result) { completion = result; },
      });
      assert.match(await streamed.text(), /ai_generation_failed/u);
      assert.equal(completion.status, 'failed');
      assert.equal(requests.length - afterText, 1);
      const afterStream = requests.length;
      assert.deepEqual(await testAIProviderConnection(config), { text: false, structuredOutput: false, toolCalling: false, success: false });
      assert.equal(requests.length - afterStream, 4, 'probe uses text, structured, structured fallback and tool SDK paths');
      assert.ok(requests.every(request => request.path === '/v1/chat/completions'));
      assert.ok(requests.every(request => request.key === `Bearer ${config.apiKey}`));
      assert.equal(sinkRequests.length, 0);
      console.log(`Redirect ${status} ${destination.startsWith(baseURL + '/') ? 'same-origin' : 'cross-origin'}: ordinary, stream and connection probe PASS; destination requests=0.`);
    }
  }
} finally {
  globalThis.fetch = originalFetch;
  for (const server of [source, sink]) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
