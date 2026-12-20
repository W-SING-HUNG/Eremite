import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:https';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createNativeEngine } from '../cloud/sync/native-tools.mjs';
import { assertManagedToolPrivacy, readManagedToolFile, readManagedToolSettings } from '../cloud/runtime/managed-native-tools.mjs';
import { readToolFrame, toolFrame } from '../cloud/http/native-tool-frame.mjs';
import { conversions, pdf } from '../cloud/modules/native-tool-catalog.mjs';

const limit = 512 * 1024 * 1024;
const error = (code, status = 400) => Object.assign(new Error(code), { code, status });
const exactFields = (value, keys) => value && !Array.isArray(value) && typeof value === 'object' &&
  Object.keys(value).every(key => keys.includes(key));
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function executionPlan(header) {
  if (!exactFields(header, ['id', 'plan']) || typeof header.id !== 'string' || !uuid.test(header.id)) throw error('native_frame_invalid');
  const plan = header.plan;
  const allowed = ['toolId', 'toolVersion', 'sources', 'operation', 'parameters', 'outputMode',
    'conversionId', 'sourceFormat', 'profile', 'target', 'previewable', 'engine'];
  if (!exactFields(plan, allowed) || !Array.isArray(plan.sources) || plan.sources.length < 1 || plan.sources.length > 32) {
    throw error('native_frame_invalid');
  }
  for (const input of plan.sources) {
    if (!exactFields(input, ['originalName', 'mimeType', 'sha256', 'byteSize']) ||
        typeof input.originalName !== 'string' || input.originalName.length < 1 || input.originalName.length > 255 ||
        /[\\/\u0000-\u001f\u007f]/u.test(input.originalName) ||
        typeof input.mimeType !== 'string' || input.mimeType.length > 255 ||
        typeof input.sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(input.sha256) ||
        !Number.isSafeInteger(input.byteSize) || input.byteSize < 1) throw error('native_source_invalid');
  }
  if (plan.toolId === pdf.toolId && plan.toolVersion === pdf.toolVersion) {
    const operation = pdf.operations.find(item => item.id === plan.operation);
    if (operation && plan.sources.length >= operation.minimumInputs && plan.sources.length <= operation.maximumInputs &&
        operation.outputMode === plan.outputMode && plan.conversionId === undefined) return header;
  }
  if (plan.toolId === conversions.toolId && plan.toolVersion === conversions.toolVersion && plan.sources.length === 1) {
    const operation = conversions.conversions.find(item => item.id === plan.conversionId);
    if (operation && plan.sourceFormat === operation.source && plan.profile === operation.defaultProfile &&
        plan.target === operation.target && plan.engine === operation.engine && plan.operation === undefined) return header;
  }
  throw error('native_tool_selection_invalid');
}

export async function startManagedNativeWorker(filename) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw error('native_worker_platform_unsupported');
  const settings = readManagedToolSettings(filename, { worker: true });
  if (typeof settings.scratch !== 'string' || !path.isAbsolute(settings.scratch) || settings.scratch.startsWith('\\\\') ||
      settings.scratch !== realpathSync(settings.scratch) || !lstatSync(settings.scratch).isDirectory()) throw error('native_short_workspace_unavailable');
  assertManagedToolPrivacy(settings.scratch);
  // The nominated directory is dedicated to this worker. The engine further
  // verifies a short plain hierarchy and uses separately owned job directories.
  const engine = createNativeEngine({ scratch: settings.scratch });
  const { port, host } = new URL(settings.origin);
  const trusted = Buffer.from('Bearer ' + settings.key);
  let working = false, currentAbort, closing = false;
  const json = (outgoing, status, value) => {
    const body = Buffer.from(JSON.stringify(value));
    outgoing.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
    outgoing.end(body);
  };
  const tls = { cert: readManagedToolFile(settings.certificate, 64 * 1024),
    key: readManagedToolFile(settings.privateKey, 64 * 1024, { secret: true }), minVersion: 'TLSv1.2' };
  const server = createServer({ ...tls, maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 30000 }, async (incoming, outgoing) => {
    const supplied = Buffer.from(incoming.headers.authorization ?? '');
    if (closing || incoming.socket.remoteAddress !== '127.0.0.1' || incoming.headers.host !== host ||
        incoming.headers.origin || incoming.headers.cookie || supplied.length !== trusted.length || !timingSafeEqual(supplied, trusted)) {
      outgoing.writeHead(403, { Connection: 'close' }).end(); return;
    }
    const available = incoming.method === 'GET' && incoming.url === '/availability' && incoming.headers['content-length'] === undefined &&
      incoming.headers['transfer-encoding'] === undefined;
    if (available) {
      try { json(outgoing, 200, await engine.availability()); }
      catch { json(outgoing, 503, { code: 'native_executor_unavailable' }); }
      return;
    }
    if (incoming.method !== 'POST' || incoming.url !== '/execute' || incoming.headers['transfer-encoding'] !== undefined) {
      outgoing.writeHead(403, { Connection: 'close' }).end(); return;
    }
    if (working) { outgoing.writeHead(409, { Connection: 'close' }).end(); return; }
    working = true;
    const controller = new AbortController();
    currentAbort = controller;
    const disconnect = () => { if (!outgoing.writableEnded) controller.abort(); };
    outgoing.once('close', disconnect);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(285000)]);
    let frame;
    try {
      frame = await readToolFrame({ headers: new Headers(incoming.headers), body: Readable.toWeb(incoming) }, signal);
      const { id, plan } = executionPlan(frame.header);
      const size = plan.sources.reduce((total, source) => total + source.byteSize, 0);
      if (!Number.isSafeInteger(size) || size > limit) throw error('native_source_size', 413);
      frame.assertLength(size);
      await engine.execute({ id, plan, signal,
        readSource: (source, index) => frame.member(source.byteSize, index === plan.sources.length - 1),
      }, async (receipt, readOutput) => {
        const result = toolFrame(receipt, receipt.outputs);
        outgoing.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': result.byteLength, 'Cache-Control': 'no-store' });
        await pipeline(Readable.from(result.bytes(readOutput)), outgoing, { signal });
      });
    } catch (failure) {
      if (outgoing.headersSent) outgoing.destroy();
      else if (!outgoing.destroyed) json(outgoing, [400, 413, 415].includes(failure.status) ? failure.status : 503, { code: 'native_executor_unavailable' });
    } finally {
      frame?.close();
      outgoing.removeListener('close', disconnect);
      currentAbort = null;
      working = false;
    }
  });
  server.maxConnections = 16;
  await engine.prepare();
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: '127.0.0.1', port: Number(port), exclusive: true }, resolve);
    });
  } catch (failure) {
    await engine.close();
    throw failure;
  }
  return async () => {
    closing = true;
    currentAbort?.abort();
    await new Promise(resolve => server.close(resolve));
    while (working) await new Promise(resolve => setTimeout(resolve, 20));
    await engine.close();
  };
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 3) throw error('native_executor_config_invalid');
    const close = await startManagedNativeWorker(process.argv[2]);
    console.log(JSON.stringify({ event: 'managed_native_worker_ready' }));
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
  } catch (failure) {
    console.error(failure.code ?? 'native_worker_start_rejected');
    if (failure.code === 'native_short_workspace_unavailable') {
      console.error('Choose a private local scratch directory or set EREMITE_TOOL_SHORT_ROOT to a shorter existing directory.');
    }
    process.exitCode = 1;
  }
}
