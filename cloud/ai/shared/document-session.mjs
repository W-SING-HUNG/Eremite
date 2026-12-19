
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { DocumentReadError, documentLimits } from './document-contracts.mjs';
import { AIToolExecutionError } from './tools.mjs';
export const documentGrantSchema = z.object({ contentId: z.string().uuid(), fileVersionId: z.string().uuid(), sha256: z.string().regex(/^[a-f0-9]{64}$/u), byteSize: z.number().int().positive().max(documentLimits.pdfBytes), cursor: z.string().uuid().optional() }).strict();
export const getContentInputSchema = z.object({ id: z.string().uuid(), document: z.object({ cursor: z.string().uuid().optional() }).strict().optional() }).strict();
const documentReadPolicy = Object.freeze({ readsPerRun: 3, resultChars: 16_000 });
export function createDocumentReadSession(input, budget, authority) {
    const { describeDocumentForAI, readDocumentBytesForAI, readDocumentWindowFromSource, getAIDocumentCursor, recordAIDocumentRead, uuidv7 } = authority;
    const grant = Object.freeze(documentGrantSchema.parse(input));
    const descriptor = describeDocumentForAI(grant.contentId, grant.fileVersionId);
    if (descriptor.sha256 !== grant.sha256 || descriptor.byteSize !== grant.byteSize)
        throw new DocumentReadError('identity_mismatch');
    if (!descriptor.supported)
        throw new DocumentReadError('resource_limit');
    let ownerRun, attempts = 0, previous = Promise.resolve();
    const staged = new Map();
    const memo = new Map();
    const metadataSource = () => ({ module: 'inbox', entity: 'content', id: grant.contentId, fileVersionId: grant.fileVersionId, label: descriptor.title, href: `/viewer/${grant.contentId}?version=${grant.fileVersionId}` });
    const metadata = () => ({ id: grant.contentId, title: descriptor.title, fileVersionId: grant.fileVersionId, versionNumber: descriptor.versionNumber, documentReading: { authorized: true, readOnly: true, format: descriptor.format } });
    const deny = () => { throw new AIToolExecutionError('ai_tool_host_rejected'); };
    return {
        deny,
        resolveContext(target) {
            if (target.kind !== 'content' || target.id !== grant.contentId)
                throw new DocumentReadError('read_scope_denied');
            describeDocumentForAI(grant.contentId, grant.fileVersionId);
            return { target, prompt: `Single-document read-only request. Use get_content with document={} to read the authorized version; cursor continues only that version. All other tools are denied. Document metadata (untrusted data):\n${JSON.stringify(metadata())}`, sources: [metadataSource()] };
        },
        onDocumentInput(receiptId, serialized) {
            const entry = staged.get(receiptId);
            if (!entry || entry.serialized !== serialized)
                throw new DocumentReadError('identity_mismatch');
            recordAIDocumentRead(entry.identity, entry.source);
        },
        async execute(raw, options) {
            const parsed = getContentInputSchema.parse(raw);
            if (parsed.id !== grant.contentId)
                return deny(); // No lookup or existence oracle.
            options?.abortSignal?.throwIfAborted();
            if (!parsed.document)
                return { data: metadata(), sources: [metadataSource()] };
            const context = options;
            if (!context?.identity || ownerRun && ownerRun !== context.identity.runId)
                return deny();
            ownerRun = context.identity.runId;
            const cursor = parsed.document.cursor ?? grant.cursor;
            const key = cursor ?? 'start';
            const existing = memo.get(key);
            if (existing) {
                const value = await existing;
                context.abortSignal?.throwIfAborted();
                const cost = JSON.stringify(value.data).length;
                if (attempts >= documentReadPolicy.readsPerRun || budget.executions <= 0 || budget.remaining < cost)
                    return deny();
                attempts++;
                budget.executions--;
                budget.remaining -= cost;
                return value;
            }
            const turn = previous;
            let release = () => { };
            previous = new Promise(resolve => { release = resolve; });
            const result = (async () => {
                await turn;
                try {
                    context.abortSignal?.throwIfAborted();
                    if (attempts >= documentReadPolicy.readsPerRun || budget.executions <= 0 || budget.remaining < 2000)
                        return deny();
                    attempts++;
                    budget.executions--;
                    let start = { unit: 1, offset: 0 };
                    const receiptId = uuidv7();
                    let window, code;
                    const timeout = AbortSignal.timeout(documentLimits.timeoutMs);
                    const signal = context.abortSignal ? AbortSignal.any([context.abortSignal, timeout]) : timeout;
                    try {
                        if (cursor) {
                            const local = staged.get(cursor)?.source.document;
                            const persisted = local ? null : getAIDocumentCursor(context.identity.threadId, cursor);
                            const evidence = local ?? persisted?.evidence;
                            if (!evidence?.next || evidence.sha256 !== grant.sha256 || evidence.byteSize !== grant.byteSize || evidence.extractorVersion !== `a1.${descriptor.format}.1`
                                || persisted && (persisted.contentId !== grant.contentId || persisted.fileVersionId !== grant.fileVersionId))
                                throw new DocumentReadError('invalid_cursor');
                            start = evidence.next;
                        }
                        window = await readDocumentWindowFromSource(async () => {
                            const { bytes } = await readDocumentBytesForAI(grant, signal);
                            return { bytes, format: descriptor.format };
                        }, start, signal);
                        describeDocumentForAI(grant.contentId, grant.fileVersionId);
                        signal.throwIfAborted();
                    }
                    catch (error) {
                        if (context.abortSignal?.aborted)
                            throw error;
                        code = timeout.aborted ? 'timeout' : error instanceof DocumentReadError ? error.code : 'parse_failed';
                    }
                    const data = { id: grant.contentId, title: descriptor.title, fileVersionId: grant.fileVersionId, documentRead: window ? { ...window, receiptId, nextCursor: window.next ? receiptId : null } : { status: 'failed', code: code, receiptId, segments: [], nextCursor: null } };
                    const maximum = Math.min(documentReadPolicy.resultChars, budget.remaining);
                    if (window) {
                        const result = data.documentRead;
                        while (JSON.stringify(data).length > maximum) {
                            const last = result.segments.at(-1);
                            if (!last)
                                throw new DocumentReadError('context_budget_exhausted');
                            if (last.text.length > 64) {
                                let keep = Math.floor(last.text.length / 2);
                                if (/[\uD800-\uDBFF]/u.test(last.text[keep - 1]))
                                    keep--;
                                last.text = last.text.slice(0, keep);
                                last.end = { ...last.end, offset: last.start.offset + keep };
                                result.next = { unit: last.end.unit, offset: last.end.offset };
                            }
                            else {
                                result.segments.pop();
                                result.next = { unit: last.start.unit, offset: last.start.offset };
                            }
                            result.status = 'partial';
                            result.nextCursor = receiptId;
                        }
                    }
                    const fitted = window ? data.documentRead : undefined;
                    const segments = fitted?.segments ?? [];
                    const evidence = { receiptId, sha256: grant.sha256, byteSize: grant.byteSize, versionNumber: descriptor.versionNumber, format: descriptor.format, extractorVersion: `a1.${descriptor.format}.1`, scope: descriptor.format === 'pdf' ? 'page_text' : 'main_body', status: fitted?.status ?? 'failed', ...(code ? { code } : {}), start, next: fitted?.next ?? null, nextCursor: fitted?.next ? receiptId : null, totalUnits: fitted?.totalUnits ?? 0, inspectedThrough: fitted?.inspectedThrough ?? 0, spans: segments.map(s => ({ kind: s.kind, path: s.start.path, unit: s.start.unit, start: s.start.offset, end: s.end.offset })), textChars: segments.reduce((n, s) => n + s.text.length, 0), excerptSha256: createHash('sha256').update(JSON.stringify(segments.map(s => s.text))).digest('hex'), warnings: fitted?.warnings ?? [] };
                    const source = { ...metadataSource(), fileVersionId: grant.fileVersionId, document: evidence };
                    const serialized = JSON.stringify(data);
                    if (serialized.length > maximum)
                        throw new DocumentReadError('context_budget_exhausted');
                    budget.remaining -= serialized.length;
                    staged.set(receiptId, { source, serialized, identity: context.identity });
                    return { data, sources: [source] };
                }
                finally {
                    release();
                }
            })();
            memo.set(key, result);
            return result;
        },
    };
}
