import type { DocumentFailureCode, DocumentPosition, DocumentWindow } from '@/platform/files/document-contracts';
import type { DocumentSourceIdentity, DocumentSourceDescriptor } from '@/modules/inbox/service';

export type AIDocumentGrant = DocumentSourceIdentity & { cursor?: string };
export type AIDocumentDescriptor = DocumentSourceDescriptor;
export type AIDocumentEvidence = {
  receiptId: string; sha256: string; byteSize: number; versionNumber: number; format: 'pdf' | 'docx'; extractorVersion: string;
  scope: 'page_text' | 'main_body'; status: 'partial' | 'complete' | 'empty' | 'failed'; code?: DocumentFailureCode;
  start: DocumentPosition; next: DocumentPosition | null; nextCursor: string | null; totalUnits: number; inspectedThrough: number;
  spans: Array<{ kind: string; path: string; unit: number; start: number; end: number }>;
  textChars: number; excerptSha256: string; warnings: string[];
};
export type AIDocumentToolResult = (DocumentWindow | { status: 'failed'; code: DocumentFailureCode; segments: [] }) & { receiptId: string };

export function documentEvidenceLabel(evidence: AIDocumentEvidence) {
  if (evidence.status === 'failed') return `正文未提供：${documentFailureMessage(evidence.code ?? 'parse_failed')}`;
  const range = evidence.spans.length ? evidence.spans.map(s => evidence.format === 'pdf' ? `第 ${s.unit} 页 ${s.start}–${s.end}` : `${s.path} ${s.start}–${s.end}`).join('；') : '本段无可提取文字';
  return `已加入模型请求：${range}。${evidence.next ? '仅覆盖部分正文' : evidence.scope === 'main_body' ? '到达主正文末尾' : '到达文档末尾'}。`;
}
export function documentFailureMessage(code: DocumentFailureCode) {
  const labels: Record<DocumentFailureCode, string> = {
    source_unavailable: '来源不可用', identity_mismatch: '文件版本身份不符，请重新授权', integrity_error: '文件完整性校验失败', unsupported_format: '不支持此文档格式', unsupported_encoding: '不支持此 XML 编码', encrypted: '不支持加密文档', corrupted: '文档结构或校验损坏', resource_limit: '超过安全资源上限', invalid_cursor: '续读位置无效，请重新开始', busy: '已有文档正在解析，请稍后重试', cancelled: '已停止读取', timeout: '正文读取超时', parse_failed: '正文解析失败', requires_authorization: '需要本次正文授权', read_scope_denied: '本轮只能读取授权文档', context_budget_exhausted: '已达到本次读取上限',
  };
  return labels[code];
}
