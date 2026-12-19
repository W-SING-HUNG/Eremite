import JSZip from 'jszip';
import { crc32 } from 'node:zlib';

export const wordNs = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
export const xmlEscape = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
export function xmlBytes(source, encoding = 'utf-8') {
  const declaration = `<?xml version="1.0" encoding="${encoding === 'utf-8' ? 'UTF-8' : 'UTF-16'}"?>`;
  if (encoding === 'utf-8') return Buffer.from(declaration + source);
  const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(declaration + source, 'utf16le')]);
  return encoding === 'utf-16be' ? bytes.swap16() : bytes;
}
export async function docxFixture({ body = '<w:p><w:r><w:t>正文 A1 中文 😀</w:t></w:r></w:p>', encoding = 'utf-8', prefix = 'w', styles = '', numbering = '', extra = {}, documentXml, documentBytes } = {}) {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', xmlBytes('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'));
  zip.file('_rels/.rels', xmlBytes('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'));
  const document = documentXml ?? `<${prefix}:document xmlns:${prefix}="${wordNs}"><${prefix}:body>${body.replaceAll('w:', `${prefix}:`)}</${prefix}:body></${prefix}:document>`;
  zip.file('word/document.xml', documentBytes ?? xmlBytes(document, encoding));
  let rels = '';
  for (const [name, value] of [['styles', styles], ['numbering', numbering]]) if (value) {
    zip.file(`word/${name}.xml`, xmlBytes(`<w:${name} xmlns:w="${wordNs}">${value}</w:${name}>`, encoding));
    rels += `<Relationship Id="${name}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${name}" Target="${name}.xml"/>`;
  }
  zip.file('word/_rels/document.xml.rels', xmlBytes(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`));
  for (const [name, value] of Object.entries(extra)) zip.file(name, value);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
export function patchZipEntry(input, name, patch) {
  const bytes = Buffer.from(input);
  for (let at = 0; at + 46 <= bytes.length; at++) if (bytes.readUInt32LE(at) === 0x02014b50) {
    const length = bytes.readUInt16LE(at + 28);
    if (bytes.subarray(at + 46, at + 46 + length).toString() !== name) continue;
    const local = bytes.readUInt32LE(at + 42);
    if (patch.size !== undefined) { bytes.writeUInt32LE(patch.size, at + 24); bytes.writeUInt32LE(patch.size, local + 22); }
    if (patch.crc !== undefined) { bytes.writeUInt32LE(patch.crc, at + 16); bytes.writeUInt32LE(patch.crc, local + 14); }
    if (patch.flags !== undefined) { bytes.writeUInt16LE(patch.flags, at + 8); bytes.writeUInt16LE(patch.flags, local + 6); }
    if (patch.name) { const value = Buffer.from(patch.name); if (value.length !== length) throw new Error('fixture_length'); value.copy(bytes, at + 46); value.copy(bytes, local + 30); }
    return bytes;
  }
  throw new Error('fixture_entry_missing');
}
export const crc = bytes => crc32(bytes);
