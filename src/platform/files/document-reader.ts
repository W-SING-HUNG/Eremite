import 'server-only';
import type { Readable } from 'node:stream';
import path from 'node:path';
import { z } from 'zod';
import { DocumentReadError, documentLimits, type DocumentPosition, type DocumentWindow } from '@/platform/files/document-contracts';

const stateKey = Symbol.for('eremite.document-reader.active');
const state = globalThis as typeof globalThis & { [stateKey]?: boolean };
type DocumentSnapshot = { bytes: Uint8Array; format: 'pdf' | 'docx' };
type DocumentReaderOptions = { timeoutMs?: number; heapMb?: number };

/** Byte-only callers share the same admission; never acquire again in the parser. */
export async function readDocumentWindow(bytes: Uint8Array, format: 'pdf' | 'docx', start: DocumentPosition, signal?: AbortSignal, options: DocumentReaderOptions = {}): Promise<DocumentWindow> {
  return readDocumentWindowFromSource(async () => ({ bytes, format }), start, signal, options);
}

/** Admit before invoking Host-owned snapshot IO/hash/allocation. No queue or retry. */
export async function readDocumentWindowFromSource(readSnapshot: () => Promise<DocumentSnapshot>, start: DocumentPosition, signal?: AbortSignal, options: DocumentReaderOptions = {}): Promise<DocumentWindow> {
  signal?.throwIfAborted();
  if (state[stateKey]) throw new DocumentReadError('busy');
  state[stateKey] = true;
  let snapshot: DocumentSnapshot | undefined;
  try {
    snapshot = await readSnapshot();
    signal?.throwIfAborted();
    return await parseDocumentWindow(snapshot.bytes, snapshot.format, start, signal, options);
  } finally {
    // Snapshot IO has settled/closed its handle, and the parser has awaited
    // child close (including all stdio). Drop our bytes before another request enters.
    snapshot = undefined;
    state[stateKey] = false;
  }
}

const positionSchema = z.object({ unit: z.number().int().min(1).max(50_001), offset: z.number().int().min(0).max(2_000_000) }).strict();
const locationSchema = positionSchema.extend({ path: z.string().min(1).max(4000) }).strict();
const segmentSchema = z.object({
  text: z.string().min(1).max(documentLimits.windowChars), kind: z.enum(['page', 'paragraph', 'heading', 'list']), start: locationSchema, end: locationSchema,
  headingLevel: z.number().int().min(1).max(9).optional(),
  list: z.object({ id: z.string(), level: z.number().int().nonnegative(), format: z.string(), template: z.string() }).strict().optional(), merge: z.string().optional(),
}).strict();
const windowSchema = z.object({
  format: z.enum(['pdf', 'docx']), extractorVersion: z.string(), scope: z.enum(['page_text', 'main_body']), status: z.enum(['partial', 'complete', 'empty']),
  segments: z.array(segmentSchema).max(32), start: positionSchema, next: positionSchema.nullable(), totalUnits: z.number().int().min(0).max(50_000),
  inspectedThrough: z.number().int().min(0).max(50_000), warnings: z.array(z.enum(['pdf_content_order_not_layout', 'no_text_in_returned_range', 'main_body_only', 'no_layout_pagination', 'external_relationships_ignored', 'unresolved_style', 'excluded_body_content', 'field_instructions_ignored', 'hidden_text_ignored', 'unresolved_numbering', 'incomplete_field'])).max(16),
}).strict();
const failureSchema = z.enum(['unsupported_encoding', 'unsupported_format', 'encrypted', 'corrupted', 'resource_limit', 'invalid_cursor', 'parse_failed']);
const envelopeSchema = z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), result: windowSchema }).strict(), z.object({ ok: z.literal(false), code: failureSchema }).strict()]);
const compare = (a: DocumentPosition, b: DocumentPosition) => a.unit - b.unit || a.offset - b.offset;

/** Treat parser output as untrusted, even after a normal OS process close. */
function validateOutput(bytes: Buffer, format: 'pdf' | 'docx', start: DocumentPosition): DocumentWindow {
  const fail = () => { throw new DocumentReadError('parse_failed'); };
  let decoded: unknown;
  try { decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return fail(); }
  const parsed = envelopeSchema.safeParse(decoded);
  if (!parsed.success) return fail();
  if (!parsed.data.ok) throw new DocumentReadError(parsed.data.code);
  const result = parsed.data.result;
  if (JSON.stringify(result).length > 14000 || result.format !== format || result.extractorVersion !== `a1.${format}.1` || result.scope !== (format === 'pdf' ? 'page_text' : 'main_body')
    || compare(result.start, start) !== 0 || result.inspectedThrough > result.totalUnits || result.inspectedThrough < Math.min(start.unit - 1, result.totalUnits)
    || format === 'pdf' && (result.totalUnits < 1 || result.totalUnits > 1000)
    || (result.status === 'partial') !== (result.next !== null) || (result.status === 'empty') !== (!result.next && !result.segments.length)
    || !result.next && result.inspectedThrough !== result.totalUnits) return fail();
  let previous = start, chars = 0;
  for (const segment of result.segments) {
    chars += segment.text.length;
    if (chars > documentLimits.windowChars || /[\uD800-\uDFFF]/u.test(segment.text) || compare(segment.start, previous) < 0 || segment.start.unit !== segment.end.unit
      || segment.end.offset - segment.start.offset !== segment.text.length || segment.end.unit > result.inspectedThrough || segment.start.path !== segment.end.path
      || (format === 'pdf' ? segment.kind !== 'page' || segment.start.path !== `page[${segment.start.unit}]` || segment.headingLevel !== undefined || segment.list !== undefined || segment.merge !== undefined : segment.kind === 'page' || !segment.start.path.startsWith('body/'))
      || segment.kind === 'heading' && segment.headingLevel === undefined || segment.headingLevel !== undefined && !['heading', 'list'].includes(segment.kind)
      || (segment.kind === 'list') !== (segment.list !== undefined)) return fail();
    previous = segment.end;
  }
  if (result.next && (compare(result.next, start) <= 0 || compare(result.next, previous) < 0 || result.next.unit > result.totalUnits || result.inspectedThrough < result.next.unit - 1)) return fail();
  return result;
}

/** One admitted request, one disposable OS process; no native addon in Host. */
async function parseDocumentWindow(bytes: Uint8Array, format: 'pdf' | 'docx', start: DocumentPosition, signal: AbortSignal | undefined, options: DocumentReaderOptions): Promise<DocumentWindow> {
  signal?.throwIfAborted();
  if (!['pdf', 'docx'].includes(format) || bytes.byteLength > (format === 'pdf' ? documentLimits.pdfBytes : documentLimits.docxBytes)) throw new DocumentReadError('resource_limit');
  const position = positionSchema.safeParse(start);
  if (!position.success) throw new DocumentReadError('invalid_cursor');
  const { spawn } = process.getBuiltinModule('child_process') as typeof import('node:child_process');
  const directory = path.join(process.cwd(), 'src/platform/files');
  // No inherited NODE_OPTIONS, Provider credentials, database path or Host handles.
  // Node permissions are defense in depth; native addons are not an OS sandbox.
  const child = spawn(process.execPath, [
    `--max-old-space-size=${Math.min(256, Math.max(8, options.heapMb ?? 256))}`, '--max-semi-space-size=16', '--stack-size=4096',
    '--permission', '--allow-addons', '--no-experimental-sqlite', `--allow-fs-read=${directory}`, `--allow-fs-read=${path.join(process.cwd(), 'node_modules')}`,
    path.join(directory, 'document-reader.process.mjs'),
  ], { cwd: directory, env: {} as NodeJS.ProcessEnv, windowsHide: true, shell: false, stdio: ['pipe', 'ignore', 'pipe', 'pipe'] });
  return await new Promise<DocumentWindow>((resolve, reject) => {
    let failure: DocumentReadError | undefined, output: Buffer[] = [], outputBytes = 0, outputEnded = false, terminationRequested = false, heapExhausted = false, diagnosticTail = '';
    const stop = (code: 'cancelled' | 'timeout' | 'parse_failed' | 'resource_limit') => {
      failure ??= new DocumentReadError(code); output = [];
      // kill failure never releases admission: only the real close below does.
      if (!terminationRequested && child.exitCode === null && child.signalCode === null) {
        terminationRequested = true;
        try { if (!child.kill()) failure = new DocumentReadError('parse_failed'); } catch { failure = new DocumentReadError('parse_failed'); }
      }
    };
    const abort = () => stop(signal?.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled');
    const timer = setTimeout(() => stop('timeout'), Math.min(options.timeoutMs ?? documentLimits.timeoutMs, documentLimits.timeoutMs));
    signal?.addEventListener('abort', abort, { once: true });
    child.on('error', () => stop('parse_failed'));
    child.stdin!.once('error', () => stop('parse_failed'));
    // Retain only a bounded suffix to recognize a V8 fatal OOM across chunks.
    // A generic abort/native crash is not evidence of exhausted resources.
    child.stderr!.on('data', (chunk: Buffer) => {
      const scan = diagnosticTail + chunk.toString('utf8');
      heapExhausted ||= /FATAL ERROR: [^\r\n]*Allocation failed - JavaScript heap out of memory/u.test(scan);
      diagnosticTail = scan.slice(-256);
    });
    const channel = child.stdio[3] as Readable;
    channel.once('error', () => stop('parse_failed'));
    channel.once('end', () => { outputEnded = true; });
    channel.once('close', () => { if (!outputEnded) stop('parse_failed'); });
    channel.on('data', (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > 3 * 14064) stop('resource_limit');
      else if (!failure) output.push(chunk);
    });
    child.once('close', (code, exitSignal) => {
      clearTimeout(timer); signal?.removeEventListener('abort', abort); diagnosticTail = '';
      if (signal?.aborted) failure ??= new DocumentReadError(signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled');
      if (failure) { reject(failure); return; }
      if (!outputEnded) { reject(new DocumentReadError('parse_failed')); return; }
      if (code !== 0 || exitSignal) { reject(new DocumentReadError(heapExhausted && (code === 134 || exitSignal === 'SIGABRT') ? 'resource_limit' : 'parse_failed')); return; }
      try { resolve(validateOutput(Buffer.concat(output), format, start)); } catch (error) { reject(error); }
      finally { output = []; }
    });
    if (signal?.aborted) { abort(); return; }
    const metadata = Buffer.from(JSON.stringify({ format, start: position.data, maximumChars: documentLimits.windowChars, byteLength: bytes.byteLength }));
    const header = Buffer.alloc(4 + metadata.length); header.writeUInt32BE(metadata.length); metadata.copy(header, 4);
    child.stdin!.write(header); child.stdin!.end(bytes);
  });
}
