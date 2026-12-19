import { writeSync, closeSync } from 'node:fs';
import { extractDocx } from './document-docx.mjs';
import { extractPdf } from './document-pdf.mjs';

// Data-only, one-shot parser. No Host imports, database, paths or credentials.
const safeCodes = new Set(['unsupported_encoding', 'unsupported_format', 'encrypted', 'corrupted', 'resource_limit', 'invalid_cursor']);
async function input() {
  let prefix = Buffer.alloc(0), headerSize, metadata, bytes, received = 0;
  for await (let chunk of process.stdin) {
    if (!metadata) {
      const wanted = headerSize === undefined ? 4 : 4 + headerSize;
      const take = Math.min(chunk.length, wanted - prefix.length);
      prefix = Buffer.concat([prefix, chunk.subarray(0, take)]); chunk = chunk.subarray(take);
      if (headerSize === undefined && prefix.length === 4) {
        headerSize = prefix.readUInt32BE();
        if (headerSize < 1 || headerSize > 1024) throw new Error('resource_limit');
      }
      if (headerSize !== undefined && prefix.length < 4 + headerSize && chunk.length) {
        const more = Math.min(chunk.length, 4 + headerSize - prefix.length);
        prefix = Buffer.concat([prefix, chunk.subarray(0, more)]); chunk = chunk.subarray(more);
      }
      if (headerSize !== undefined && prefix.length === 4 + headerSize) {
        metadata = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(prefix.subarray(4)));
        if (JSON.stringify(Object.keys(metadata).sort()) !== JSON.stringify(['byteLength', 'format', 'maximumChars', 'start'])
          || !['pdf', 'docx'].includes(metadata.format) || metadata.maximumChars !== 4000
          || !Number.isSafeInteger(metadata.byteLength) || metadata.byteLength < 1 || metadata.byteLength > (metadata.format === 'pdf' ? 32 : 20) * 1024 * 1024
          || !metadata.start || JSON.stringify(Object.keys(metadata.start).sort()) !== '["offset","unit"]'
          || !Number.isSafeInteger(metadata.start.unit) || metadata.start.unit < 1 || !Number.isSafeInteger(metadata.start.offset) || metadata.start.offset < 0) throw new Error('resource_limit');
        bytes = Buffer.alloc(metadata.byteLength); prefix = undefined;
      }
    }
    if (metadata) {
      if (received + chunk.length > bytes.length) throw new Error('resource_limit');
      bytes.set(chunk, received); received += chunk.length;
    }
  }
  if (!metadata || received !== bytes.length) throw new Error('corrupted');
  return { ...metadata, bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
}

let envelope;
try {
  const { bytes, format, start, maximumChars } = await input();
  const result = await (format === 'pdf' ? extractPdf : extractDocx)(bytes, start, maximumChars);
  const hadText = result.segments.length > 0;
  while (JSON.stringify(result).length > 14000) {
    const last = result.segments.pop();
    if (!last) throw new Error('resource_limit');
    result.next = { unit: last.start.unit, offset: last.start.offset }; result.status = 'partial';
  }
  if (hadText && !result.segments.length) throw new Error('resource_limit');
  envelope = { ok: true, result };
} catch (error) {
  envelope = { ok: false, code: safeCodes.has(error?.message) ? error.message : error instanceof RangeError ? 'resource_limit' : 'parse_failed' };
}
// fd 3 is the sole result channel. stdout/stderr never become model input.
const output = Buffer.from(JSON.stringify(envelope));
for (let offset = 0; offset < output.length;) offset += writeSync(3, output, offset, output.length - offset);
closeSync(3);
