import { createNativeToolRuns } from '../modules/native-tool-runs.mjs';
import { readToolFrame } from './native-tool-frame.mjs';
import { readBoundedJson, securityHeaders } from './security.mjs';

const fail = (code, status = 400) => { throw Object.assign(new Error(code), { code, status }); };
const reply = body => Response.json(body, { headers: securityHeaders() });
const publicRun = ({ id, status, errorCode }) => ({ id, status, errorCode });

export async function handleNativeToolRequest(request, entry, host, context) {
  if (new URL(request.url).search) fail('native_tool_query_invalid');
  const hosted = entry.executor === 'host';
  const service = createNativeToolRuns(host, context, request, { executor: hosted ? 'host' : 'device' });
  if (request.method === 'GET') return reply(await host.state.managedNativeTools.availability(request.signal));
  if (entry.body === 'binary') {
    const frame = await readToolFrame(request, request.signal);
    try { return reply(await service.publish(frame.header, frame)); }
    finally { frame.close(); }
  }
  const input = await readBoundedJson(request, { maxBytes: 65536, timeoutMs: 10000 });
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('native_tool_request_invalid');
  if (input.action === 'status') {
    const run = service.status(input);
    return reply(hosted ? publicRun(run) : run);
  }
  if (input.action === 'fail' && !hosted) return reply(service.refuse(input));
  if (input.action !== 'begin') fail('native_tool_request_invalid');
  const job = service.begin(input);
  if (!hosted) return reply(job);
  if (!job.dispatch) return reply(publicRun(job));
  try {
    const finished = await host.state.managedNativeTools.run({ id: job.id, plan: job.plan, signal: request.signal,
      readSource: service.readSource, publish: service.publish });
    return reply(publicRun(finished));
  } catch (failure) {
    // The durable record is authoritative even if the acknowledgement failed.
    const current = service.status({ action: 'status', runId: job.id });
    if (current.status !== 'running') return reply(publicRun(current));
    const code = /^[a-z][a-z0-9_]{0,79}$/u.test(failure.code ?? '') ? failure.code : 'native_run_interrupted';
    return reply(publicRun(service.refuse({ action: 'fail', runId: job.id, code })));
  }
}
