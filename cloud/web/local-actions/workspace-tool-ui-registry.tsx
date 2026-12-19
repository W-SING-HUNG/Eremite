import type { ComponentProps } from "react";
import { useWorkspaceTools } from "@/app/_components/automations/workspace-tools-context";
import { FileConverterLauncher } from "@/app/_components/automations/file-converter-launcher";
import { PdfToolsLauncher } from "@/app/_components/automations/pdf-tools-launcher";
import { ContentToActionDraftsLauncher } from "@/app/_components/automations/content-to-action-drafts-launcher";
import { FileConverterResultRenderer } from "@/app/_components/automations/file-converter-result-renderer";
import { PdfToolsResultRenderer } from "@/app/_components/automations/pdf-tools-result-renderer";
import { CONTENT_TO_ACTION_DRAFTS_TOOL_ID, FILE_CONVERTER_TOOL_ID, PDF_TOOLS_TOOL_ID } from "@/modules/automations/tools/catalog";

function AwaitingExecutionHost(){
  return <p className="lifecycle-banner">此工作区尚未启用该工具。您仍可查看运行记录和已生成的文件。</p>;
}
function WorkspaceConverter(props:ComponentProps<typeof FileConverterLauncher>){
  return useWorkspaceTools()?.native?<FileConverterLauncher {...props}/>:<AwaitingExecutionHost/>;
}
function WorkspacePdf(props:ComponentProps<typeof PdfToolsLauncher>){
  return useWorkspaceTools()?.native?<PdfToolsLauncher {...props}/>:<AwaitingExecutionHost/>;
}
export function getClientTool(id:string){
  if(id===CONTENT_TO_ACTION_DRAFTS_TOOL_ID)return {Launcher:ContentToActionDraftsLauncher};
  if(id===FILE_CONVERTER_TOOL_ID)return {Launcher:WorkspaceConverter,ResultRenderer:FileConverterResultRenderer};
  if(id===PDF_TOOLS_TOOL_ID)return {Launcher:WorkspacePdf,ResultRenderer:PdfToolsResultRenderer};
  return null;
}
