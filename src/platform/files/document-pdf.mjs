import { createRequire } from 'node:module';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

export async function extractPdf(bytes, start, maximumChars) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const packageRoot = path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  class LocalResources {
    async fetch({ kind, filename }) {
      const directory = { cMapUrl: 'cmaps', standardFontDataUrl: 'standard_fonts' }[kind];
      if (!directory || !/^[a-zA-Z0-9_.-]+$/u.test(filename) || filename.includes('..')) throw new Error('resource_unavailable');
      const root = await realpath(path.join(packageRoot, directory));
      const file = await realpath(path.join(root, filename));
      if (path.dirname(file) !== root) throw new Error('resource_unavailable');
      const data = await readFile(file);
      if (data.length > 4 * 1024 * 1024) throw new Error('resource_limit');
      return new Uint8Array(data);
    }
  }
  const task = getDocument({ data: bytes, stopAtErrors: true, enableXfa: false, useWorkerFetch: false, useSystemFonts: false, disableFontFace: true, useWasm: false, verbosity: 0, BinaryDataFactory: LocalResources });
  try {
    const document = await task.promise;
    const metadata = await document.getMetadata();
    if (metadata.info.EncryptFilterName) throw new Error('encrypted');
    if (document.numPages > 1000) throw new Error('resource_limit');
    if (!Number.isSafeInteger(start.unit) || start.unit < 1 || start.unit > document.numPages || !Number.isSafeInteger(start.offset) || start.offset < 0) throw new Error('invalid_cursor');
    const segments = []; let remaining = maximumChars, unit = start.unit, offset = start.offset, inspectedThrough = start.unit - 1;
    for (let count = 0; count < 10 && unit <= document.numPages; count++) {
      const page = await document.getPage(unit);
      let text = '', items = 0;
      const reader = page.streamTextContent().getReader();
      try {
        for (;;) {
          const chunk = await reader.read(); if (chunk.done) break;
          for (const item of chunk.value.items) {
            if (++items > 50000) throw new Error('resource_limit');
            if (typeof item.str !== 'string') continue;
            text += item.str + (item.hasEOL ? '\n' : '');
            if (text.length > 100000) throw new Error('resource_limit');
          }
        }
      } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); page.cleanup(); }
      inspectedThrough = unit;
      if (offset > text.length) throw new Error('invalid_cursor');
      let end = Math.min(text.length, offset + remaining);
      if (end < text.length && end > offset && /[\uD800-\uDBFF]/u.test(text[end - 1])) end--;
      if (end > offset) {
        segments.push({ text: text.slice(offset, end), kind: 'page', start: { unit, offset, path: `page[${unit}]` }, end: { unit, offset: end, path: `page[${unit}]` } });
        remaining -= end - offset;
      }
      offset = end;
      if (offset < text.length) break;
      unit++; offset = 0;
      if (remaining === 0) break;
    }
    const next = unit <= document.numPages ? { unit, offset } : null;
    return { format: 'pdf', extractorVersion: 'a1.pdf.1', scope: 'page_text', status: next ? 'partial' : segments.length ? 'complete' : 'empty', segments, start, next, totalUnits: document.numPages, inspectedThrough, warnings: ['pdf_content_order_not_layout', ...(segments.length ? [] : ['no_text_in_returned_range'])] };
  } catch (error) {
    if (error.name === 'PasswordException') throw new Error('encrypted');
    if (['InvalidPDFException', 'UnknownErrorException'].includes(error.name)) throw new Error('corrupted');
    throw error;
  } finally { await task.destroy().catch(() => undefined); }
}
