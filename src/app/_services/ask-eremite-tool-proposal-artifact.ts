import "server-only";
import type { AIToolRunProposalRow } from '@/modules/ai/tool-run-store';
import type { AIToolRunProposalArtifact } from '@/modules/ai/chat-contracts';
import { FILE_CONVERTER_TOOL_ID,PDF_TOOLS_TOOL_ID } from '@/modules/automations/tools/catalog';
type RunReader=(id:string)=>{id:string;status:'running'|'completed'|'failed';error_message:string|null;output_payload_json:string|null}|undefined|null;
type StoredProjection={
  sources:Array<{contentId:string;title:string;originalName:string}>;
  operationLabel:string;parametersLabel:string;destination:{label:string};
};
export function toToolProposalArtifact(row: AIToolRunProposalRow, getAutomationRun: RunReader): AIToolRunProposalArtifact {
  const stored = JSON.parse(row.input_json) as StoredProjection;
  const run = row.automation_run_id ? getAutomationRun(row.automation_run_id) : undefined;
  let outputs: Array<{ contentId: string; originalName: string; previewable: boolean }> = [];
  if (run?.status === 'completed' && run.output_payload_json) {
    try {
      const payload = JSON.parse(run.output_payload_json);
      const candidates = row.tool_id === FILE_CONVERTER_TOOL_ID ? [payload] : payload.outputs;
      if (Array.isArray(candidates)) outputs = candidates.filter(value => typeof value?.contentId === 'string' && typeof value?.originalName === 'string').map(value => ({ contentId: value.contentId, originalName: value.originalName, previewable: row.tool_id === PDF_TOOLS_TOOL_ID || value.previewable === true }));
    } catch { /* A damaged payload never becomes a success link. */ }
  }
  return { id: row.id, toolId: row.tool_id, toolName: row.tool_id === FILE_CONVERTER_TOOL_ID ? '文件格式转换器' : 'PDF 工具',
    lifecycle: row.lifecycle, sources: stored.sources.map(source => ({ contentId: source.contentId, title: source.title, originalName: source.originalName })),
    operationLabel: stored.operationLabel, parametersLabel: stored.parametersLabel, destinationLabel: stored.destination.label,
    run: run ? { id: run.id, status: run.status, errorMessage: run.status === 'failed' ? run.error_message : null, outputs } : null };
}
