import 'server-only';
import { getAvailableContentItemSummary, getFileAssetForViewing } from '@/modules/inbox/service';
import { readManagedFileSnapshot } from '@/platform/files/service';
import { DocumentReadError, documentLimits } from '@/platform/files/document-contracts';
export type DocumentSourceIdentity = { contentId: string; fileVersionId: string; sha256: string; byteSize: number };
export type DocumentSourceDescriptor = DocumentSourceIdentity & { title: string; originalName: string; versionNumber: number; isCurrent: boolean; format: 'pdf' | 'docx'; supported: boolean };

/** Inbox owns visibility and immutable version lookup. This does not parse bytes. */
export function describeDocumentForAI(contentId: string, versionId?: string): DocumentSourceDescriptor {
  const item = getAvailableContentItemSummary(contentId);
  if (!item || item.status === 'archived') throw new DocumentReadError('source_unavailable');
  if (item.kind !== 'file') throw new DocumentReadError('unsupported_format');
  const asset = getFileAssetForViewing(contentId, versionId);
  if (!asset) throw new DocumentReadError('source_unavailable');
  const format = asset.storedViewerKind === 'pdf' ? 'pdf' : asset.storedViewerKind === 'docx' ? 'docx' : null;
  if (!format) throw new DocumentReadError('unsupported_format');
  return { contentId, fileVersionId: asset.versionId, sha256: asset.sha256, byteSize: asset.byteSize, title: item.title.slice(0, 240), originalName: asset.originalName.slice(0, 240), versionNumber: asset.versionNumber, isCurrent: asset.isCurrent === 1, format, supported: asset.byteSize <= (format === 'pdf' ? documentLimits.pdfBytes : documentLimits.docxBytes) };
}

export async function readDocumentBytesForAI(expected: DocumentSourceIdentity, signal: AbortSignal) {
  const source = describeDocumentForAI(expected.contentId, expected.fileVersionId);
  if (source.sha256 !== expected.sha256 || source.byteSize !== expected.byteSize) throw new DocumentReadError('identity_mismatch');
  const asset = getFileAssetForViewing(source.contentId, source.fileVersionId)!;
  const bytes = await readManagedFileSnapshot(asset.storageKey, source.byteSize, source.sha256, source.format === 'pdf' ? documentLimits.pdfBytes : documentLimits.docxBytes, signal);
  if (source.format === 'pdf' ? bytes.subarray(0, 5).toString('ascii') !== '%PDF-' : bytes.readUInt32LE(0) !== 0x04034b50) throw new DocumentReadError('unsupported_format');
  // Visibility is rechecked after asynchronous IO, never silently select current.
  describeDocumentForAI(source.contentId, source.fileVersionId);
  return { source, bytes };
}
