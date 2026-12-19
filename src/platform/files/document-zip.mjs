import JSZip from 'jszip';
import { crc32, createInflateRaw } from 'node:zlib';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const fail = code => { throw new Error(code); };
const limits = { entries: 2000, directory: 2 * 1024 * 1024, totalDeclared: 128 * 1024 * 1024, ratio: 100 };

/** Validate raw names/headers BEFORE JSZip can sanitize paths or overwrite duplicates. */
export function inspectDocumentZip(input) {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (bytes.readUInt32LE(i) === 0x06054b50 && i + 22 + bytes.readUInt16LE(i + 20) === bytes.length) { end = i; break; }
  }
  if (end < 0 || bytes.readUInt16LE(end + 4) || bytes.readUInt16LE(end + 6)) fail('corrupted');
  const count = bytes.readUInt16LE(end + 10), size = bytes.readUInt32LE(end + 12), start = bytes.readUInt32LE(end + 16);
  if (count === 65535 || size === 0xffffffff || start === 0xffffffff || count !== bytes.readUInt16LE(end + 8)) fail('corrupted');
  if (count > limits.entries || size > limits.directory) fail('resource_limit');
  if (start + size !== end || count < 1) fail('corrupted');
  const entries = new Map(), names = new Set(), ranges = [];
  const checkExtra = (first, length) => {
    const last = first + length;
    while (first < last) {
      if (first + 4 > last) fail('corrupted');
      const kind = bytes.readUInt16LE(first), size = bytes.readUInt16LE(first + 2);
      if (kind === 1 || first + 4 + size > last) fail('corrupted');
      first += 4 + size;
    }
  };
  let offset = start, total = 0;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) fail('corrupted');
    const flags = bytes.readUInt16LE(offset + 8), method = bytes.readUInt16LE(offset + 10), crc = bytes.readUInt32LE(offset + 16);
    const compressed = bytes.readUInt32LE(offset + 20), uncompressed = bytes.readUInt32LE(offset + 24);
    const nameLength = bytes.readUInt16LE(offset + 28), extra = bytes.readUInt16LE(offset + 30), comment = bytes.readUInt16LE(offset + 32), local = bytes.readUInt32LE(offset + 42);
    if (flags & 1) fail('encrypted');
    if (flags & ~(0x0800 | 0x0008 | 0x0006) || ![0, 8].includes(method) || bytes.readUInt16LE(offset + 34)) fail('corrupted');
    if (!nameLength || offset + 46 + nameLength + extra + comment > end || [compressed, uncompressed, local].includes(0xffffffff)) fail('corrupted');
    const rawName = bytes.subarray(offset + 46, offset + 46 + nameLength);
    checkExtra(offset + 46 + nameLength, extra);
    let name;
    try { name = new TextDecoder('utf-8', { fatal: true }).decode(rawName); } catch { fail('corrupted'); }
    // OPC names with escapes or ambiguous components are deliberately outside A1.
    if (/[\\:%\u0000-\u001f]/u.test(name) || name.startsWith('/') || name.split('/').some((part, n, parts) => part === '.' || part === '..' || !part && n !== parts.length - 1)) fail('corrupted');
    const key = name.normalize('NFC').toLowerCase();
    if (names.has(key)) fail('corrupted');
    names.add(key);
    const unixMode = bytes.readUInt32LE(offset + 38) >>> 16;
    if ((unixMode & 0xf000) === 0xa000) fail('corrupted');
    if (local + 30 > start || bytes.readUInt32LE(local) !== 0x04034b50 || bytes.readUInt16LE(local + 6) !== flags || bytes.readUInt16LE(local + 8) !== method) fail('corrupted');
    const localNameLength = bytes.readUInt16LE(local + 26), localExtra = bytes.readUInt16LE(local + 28);
    const dataStart = local + 30 + localNameLength + localExtra;
    if (dataStart + compressed > start || !bytes.subarray(local + 30, local + 30 + localNameLength).equals(rawName)) fail('corrupted');
    checkExtra(local + 30 + localNameLength, localExtra);
    let dataEnd = dataStart + compressed;
    if (flags & 8) {
      if (dataEnd + 12 > start) fail('corrupted');
      if (bytes.readUInt32LE(dataEnd) === 0x08074b50) dataEnd += 4;
      if (dataEnd + 12 > start || bytes.readUInt32LE(dataEnd) !== crc || bytes.readUInt32LE(dataEnd + 4) !== compressed || bytes.readUInt32LE(dataEnd + 8) !== uncompressed) fail('corrupted');
      dataEnd += 12;
      for (const [at, expected] of [[14, crc], [18, compressed], [22, uncompressed]]) if (![0, expected].includes(bytes.readUInt32LE(local + at))) fail('corrupted');
    } else if (bytes.readUInt32LE(local + 14) !== crc || bytes.readUInt32LE(local + 18) !== compressed || bytes.readUInt32LE(local + 22) !== uncompressed) fail('corrupted');
    if (method === 0 && compressed !== uncompressed) fail('corrupted');
    ranges.push([local, dataEnd]); total += uncompressed;
    if (total > limits.totalDeclared) fail('resource_limit');
    entries.set(name, { name, compressed, uncompressed, crc, method, dataStart });
    offset += 46 + nameLength + extra + comment;
  }
  ranges.sort((a, b) => a[0] - b[0]);
  let previous = 0;
  for (const [first, last] of ranges) { if (first !== previous) fail('corrupted'); previous = last; }
  if (offset !== end || previous !== start) fail('corrupted');
  return entries;
}

/** JSZip validates compatibility; Node's cancellable pipeline owns inflation.
 * JSZip pause() cannot interrupt the current pako.push(), so it is deliberately
 * never used to decompress an untrusted part. No extraction or filesystem IO.
 */
export async function openDocumentZip(bytes) {
  const entries = inspectDocumentZip(bytes);
  const archive = await JSZip.loadAsync(bytes, { checkCRC32: false, createFolders: false });
  const consumed = { bytes: 0 };
  const readPart = async function readPart(name, maximum, optional = false) {
    const entry = entries.get(name);
    if (!entry) { if (optional) return null; fail('corrupted'); }
    if (entry.uncompressed > maximum || entry.uncompressed > Math.max(1, entry.compressed) * limits.ratio) fail('resource_limit');
    const file = archive.file(name);
    if (!file || file.unsafeOriginalName !== name) fail('corrupted');
    const chunks = []; let length = 0, crc = 0;
    const compressed = bytes.subarray(entry.dataStart, entry.dataStart + entry.compressed);
    const input = Readable.from((function* () { for (let at = 0; at < compressed.length; at += 16384) yield compressed.subarray(at, at + 16384); })());
    const inflater = entry.method === 8 ? createInflateRaw({ chunkSize: 16384, highWaterMark: 16384 }) : null;
    const guard = new Transform({ highWaterMark: 16384, transform(chunk, _encoding, callback) {
      length += chunk.length; consumed.bytes += chunk.length;
      if (length > maximum || consumed.bytes > 12 * 1024 * 1024) { callback(new Error('resource_limit')); return; }
      if (length > entry.uncompressed) { callback(new Error('corrupted')); return; }
      crc = crc32(chunk, crc); callback(null, chunk);
    } });
    const output = new Writable({ highWaterMark: 16384, write(chunk, _encoding, callback) { chunks.push(chunk); callback(); } });
    try { await pipeline(...[input, inflater, guard, output].filter(Boolean)); }
    catch (error) { fail(error.message === 'resource_limit' ? 'resource_limit' : 'corrupted'); }
    if (length !== entry.uncompressed || crc !== entry.crc || inflater && inflater.bytesWritten !== entry.compressed) fail('corrupted');
    return Buffer.concat(chunks, length);
  };
  // Bounded progress is useful to validate that decompression stopped in-flight.
  readPart.progress = () => ({ bytes: consumed.bytes });
  return readPart;
}
