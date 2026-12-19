export class DocumentReadError extends Error {
    code;
    constructor(code) {
        super(code);
        this.code = code;
        this.name = 'DocumentReadError';
    }
}
export const documentLimits = Object.freeze({ pdfBytes: 32 * 1024 * 1024, docxBytes: 20 * 1024 * 1024, windowChars: 4_000, timeoutMs: 10_000 });
