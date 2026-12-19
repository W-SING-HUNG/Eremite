/** Data-only extraction contract. Offsets are UTF-16, end-exclusive. */
export type DocumentPosition = { unit: number; offset: number };
export type DocumentLocation = DocumentPosition & { path: string };
export type DocumentSegment = { text: string; kind: string; start: DocumentLocation; end: DocumentLocation; headingLevel?: number; list?: { id: string; level: number; format: string; template: string }; merge?: string };
export type DocumentWindow = {
  format: 'pdf' | 'docx'; extractorVersion: string; scope: 'page_text' | 'main_body';
  status: 'partial' | 'complete' | 'empty'; segments: DocumentSegment[];
  start: DocumentPosition; next: DocumentPosition | null; totalUnits: number;
  inspectedThrough: number; warnings: string[];
};
export type DocumentFailureCode = 'source_unavailable' | 'identity_mismatch' | 'integrity_error' | 'unsupported_format' | 'unsupported_encoding' | 'encrypted' | 'corrupted' | 'resource_limit' | 'invalid_cursor' | 'busy' | 'cancelled' | 'timeout' | 'parse_failed' | 'requires_authorization' | 'read_scope_denied' | 'context_budget_exhausted';
export class DocumentReadError extends Error {
  constructor(public readonly code: DocumentFailureCode) { super(code); this.name = 'DocumentReadError'; }
}
export const documentLimits = Object.freeze({ pdfBytes: 32 * 1024 * 1024, docxBytes: 20 * 1024 * 1024, windowChars: 4_000, timeoutMs: 10_000 });
