import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { readDocumentWindow } from '@/platform/files/document-reader';
import { openDocumentZip, inspectDocumentZip } from '../src/platform/files/document-zip.mjs';
import { makePdfFixture, encryptedPdfFixture } from './viewer-fixtures.mjs';
import { docxFixture, patchZipEntry, xmlEscape } from './document-fixtures.mjs';

const read = (bytes, format = 'docx', start = { unit: 1, offset: 0 }, signal, options) => readDocumentWindow(bytes, format, start, signal, options);
const text = result => result.segments.map(s => s.text).join('');
test('synthetic real Office-engine files match provenance and extract bilingual text', async () => {
  const manifest = JSON.parse(await readFile('tests/fixtures/documents/manifest.json', 'utf8'));
  for (const [name, metadata] of Object.entries(manifest.files)) {
    const bytes = await readFile(`tests/fixtures/documents/${name}`);
    assert.equal(bytes.length, metadata.byteSize); assert.equal(createHash('sha256').update(bytes).digest('hex'), metadata.sha256);
    const result = await read(bytes, name.endsWith('.pdf') ? 'pdf' : 'docx');
    assert.match(text(result), /OFFICE-FIRST/u); assert.match(text(result), /中文正文/u); assert.match(text(result), /CELL-A1/u); assert.match(text(result), /OFFICE-SECOND/u);
    if (name.endsWith('.pdf')) assert.equal(result.totalUnits, 2);
  }
});
test('real DOCX parsing: UTF-8, UTF-16LE/BE and namespace prefixes', async () => {
  for (const encoding of ['utf-8', 'utf-16le', 'utf-16be']) {
    const result = await read(await docxFixture({ encoding, prefix: 'x' }));
    assert.equal(text(result), '正文 A1 中文 😀'); assert.equal(result.status, 'complete');
    assert.equal(result.segments[0].start.path, 'body/p[1]');
  }
});
test('headings, inherited styles, list metadata, table order, merges and exclusions', async () => {
  const styles = '<w:style w:styleId="Base"><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style><w:style w:styleId="Child"><w:basedOn w:val="Base"/></w:style>';
  const numbering = '<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>';
  const body = '<w:p><w:pPr><w:pStyle w:val="Child"/></w:pPr><w:r><w:t>标题</w:t></w:r></w:p><w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>列表</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>单元格</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>嵌套</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:tc></w:tr></w:tbl><w:p><w:del><w:r><w:t>删除秘密</w:t></w:r></w:del><w:r><w:rPr><w:vanish/></w:rPr><w:t>隐藏秘密</w:t></w:r><w:r><w:instrText>远程命令</w:instrText><w:t>末尾</w:t></w:r></w:p>';
  const result = await read(await docxFixture({ styles, numbering, body }));
  assert.deepEqual(result.segments.map(s => s.text), ['标题', '列表', '单元格', '嵌套', '末尾']);
  assert.equal(result.segments[0].headingLevel, 2); assert.equal(result.segments[1].list.format, 'decimal');
  assert.match(result.segments[2].merge, /gridSpan=2/u); assert.match(result.segments[3].start.path, /tbl\[1\].*tbl\[1\]/u);
  assert.doesNotMatch(JSON.stringify(result), /删除秘密|隐藏秘密|远程命令/u);
});
test('long paragraph continuation is lossless and does not split surrogate pairs', async () => {
  const expected = '文😀 A & B '.repeat(900), bytes = await docxFixture({ body: `<w:p><w:r><w:t>${xmlEscape(expected)}</w:t></w:r></w:p>` });
  let start = { unit: 1, offset: 0 }, output = '', calls = 0;
  do { const result = await read(bytes, 'docx', start); output += text(result); start = result.next; calls++; assert.ok(JSON.stringify(result).length <= 14000); assert.ok(!/[\uD800-\uDBFF]$/u.test(text(result))); } while (start);
  assert.equal(output, expected); assert.ok(calls > 1);
});
test('default/inherited hidden text, style cycles and external relationships are handled safely', async () => {
  const styles = '<w:docDefaults><w:rPrDefault><w:rPr><w:vanish/></w:rPr></w:rPrDefault></w:docDefaults>';
  const body = '<w:p><w:r><w:t>HIDDEN-DEFAULT</w:t></w:r></w:p><w:p><w:r><w:rPr><w:vanish w:val="0"/></w:rPr><w:t>VISIBLE</w:t></w:r></w:p>';
  const result = await read(await docxFixture({ styles, body, extra: { 'word/_rels/document.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="external" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" TargetMode="External" Target="https://forbidden.invalid/private"/></Relationships>' } }));
  assert.equal(text(result), 'VISIBLE'); assert.ok(result.warnings.includes('external_relationships_ignored')); assert.doesNotMatch(JSON.stringify(result), /HIDDEN-DEFAULT|forbidden\.invalid/u);
  const cycle = '<w:style w:styleId="A"><w:basedOn w:val="B"/></w:style><w:style w:styleId="B"><w:basedOn w:val="A"/></w:style>';
  await assert.rejects(async () => read(await docxFixture({ styles: cycle, body: '<w:p><w:pPr><w:pStyle w:val="A"/></w:pPr><w:r><w:t>x</w:t></w:r></w:p>' })), { code: 'corrupted' });
});
test('actual file, ZIP entry and aggregate XML element limits reject bounded fixtures', async () => {
  await assert.rejects(() => read(Buffer.alloc(20 * 1024 * 1024 + 1)), { code: 'resource_limit' });
  await assert.rejects(async () => read(await docxFixture({ extra: Object.fromEntries(Array.from({ length: 2001 }, (_, n) => [`extra/${n}.xml`, 'x'])) })), { code: 'resource_limit' });
  const body = `<w:p>${Array.from({ length: 51000 }, () => `<w:r><w:t>${randomUUID()}</w:t></w:r>`).join('')}</w:p>`;
  await assert.rejects(async () => read(await docxFixture({ body })), { code: 'resource_limit' });
});
test('ZIP bomb with false declarations stops during inflation, before full output exists', async () => {
  const bytes = await docxFixture({ extra: { 'word/bomb.xml': Buffer.alloc(8 * 1024 * 1024, 65) } });
  const forged = patchZipEntry(bytes, 'word/bomb.xml', { size: 32768 });
  const part = await openDocumentZip(forged);
  await assert.rejects(() => part('word/bomb.xml', 64 * 1024), /corrupted|resource_limit/u);
  assert.ok(part.progress().bytes <= 64 * 1024, 'inflation paused after bounded chunks, not after collecting 8 MiB');
});
test('CRC, names, local/central mismatch, encryption and resource boundaries fail closed', async () => {
  const bytes = await docxFixture();
  await assert.rejects(() => read(patchZipEntry(bytes, 'word/document.xml', { crc: 1 })), { code: 'corrupted' });
  await assert.rejects(() => read(patchZipEntry(bytes, 'word/document.xml', { flags: 1 })), { code: 'encrypted' });
  await assert.rejects(() => read(patchZipEntry(bytes, 'word/document.xml', { size: 9 * 1024 * 1024 })), { code: 'resource_limit' });
  assert.throws(() => inspectDocumentZip(patchZipEntry(bytes, 'word/document.xml', { name: '../x/document.xml' })), /corrupted/u);
  const other = await docxFixture({ extra: { 'word/Document.xml': 'duplicate case' } });
  await assert.rejects(() => read(other), { code: 'corrupted' });
  const mismatch = Buffer.from(bytes); mismatch[30] ^= 1;
  assert.throws(() => inspectDocumentZip(mismatch), /corrupted/u);
});
test('XXE, malformed XML, unknown namespaces/encoding and depth fail safely', async () => {
  for (const documentXml of ['<!DOCTYPE x [<!ENTITY e SYSTEM "file:///secret">]><x/>', '<w:document><w:body/></w:document>', '<x><y></x>']) await assert.rejects(async () => read(await docxFixture({ documentXml })));
  await assert.rejects(async () => read(await docxFixture({ body: '<w:sdt>'.repeat(70) + '<w:p/>' + '</w:sdt>'.repeat(70) })), { code: 'resource_limit' });
  const invalidEncoding = await docxFixture({ documentBytes: Buffer.from('<?xml version="1.0" encoding="windows-1252"?><x/>') });
  await assert.rejects(() => read(invalidEncoding), { code: 'unsupported_encoding' });
});
test('real PDF text, page positions, password and corrupt PDF classification', async () => {
  const result = await read(makePdfFixture('A1 PDF', 3), 'pdf');
  assert.equal(result.totalUnits, 3); assert.match(text(result), /A1 PDF - Page 2/u);
  assert.deepEqual(result.segments.map(s => s.start.unit), [1, 2, 3]);
  await assert.rejects(() => read(encryptedPdfFixture(), 'pdf'), { code: 'encrypted' });
  await assert.rejects(() => read(Buffer.from('%PDF-1.7\ninvalid\n%%EOF'), 'pdf'));
  const blank = makePdfFixture('blank', 1).toString('ascii').replace(/\([^\n]*\) Tj/u, match => '() Tj' + ' '.repeat(match.length - 5));
  const empty = await read(Buffer.from(blank), 'pdf'); assert.equal(empty.status, 'empty'); assert.equal(empty.next, null); assert.equal(empty.segments.length, 0);
});
test('abort, hard timeout, heap failure and busy release the actual parsing process', async () => {
  const bytes = await docxFixture();
  const controller = new AbortController();
  const pending = read(bytes, 'docx', undefined, controller.signal);
  await assert.rejects(() => read(bytes), { code: 'busy' }); controller.abort();
  await assert.rejects(() => pending, { code: 'cancelled' });
  await assert.rejects(() => read(bytes, 'docx', undefined, undefined, { timeoutMs: 1 }), { code: 'timeout' });
  const heapInput = await docxFixture({ body: Array.from({ length: 10000 }, () => `<w:p><w:r><w:t>${randomUUID()}</w:t></w:r></w:p>`).join('') });
  await assert.rejects(() => read(heapInput, 'docx', undefined, undefined, { timeoutMs: 100 }), { code: 'timeout' });
  const during = new AbortController(), parsing = read(heapInput, 'docx', undefined, during.signal);
  const cancelTimer = setTimeout(() => during.abort(), 100);
  try { await assert.rejects(() => parsing, { code: 'cancelled' }); } finally { clearTimeout(cancelTimer); }
  await assert.rejects(() => read(heapInput, 'docx', undefined, undefined, { heapMb: 8 }), { code: 'resource_limit' });
  assert.equal((await read(bytes)).status, 'complete');
});
