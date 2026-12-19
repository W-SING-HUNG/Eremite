import { createContext, useContext } from "react";
import type { ViewerDescriptor } from "@/modules/viewer/contracts";

export type FileVersion = { id: string; version_number: number; original_name: string; byte_size: number; sha256: string;
  change_source: string; created_at: string; is_current: number };
export type TextDocument = { contentId: string; versionId: string; text: string; encoding: string; newline: string; mixedNewlines: boolean; localDraft?: string };
export type FileWrite = { contentId: string; expectedVersionId: string; idempotencyKey: string };
export type WorkspaceFileUi = {
  describe(id: string, versionId?: string): ViewerDescriptor | null;
  versions(id: string): FileVersion[];
  download(id: string, versionId: string): void;
  readText(id: string, versionId?: string): Promise<TextDocument>;
  hasOfflineText?(id:string,versionId:string,options?:{draftOnly?:boolean}):Promise<boolean>;
  saveText(input: FileWrite & { text: string; convertToUtf8: boolean }): Promise<{ versionId: string }|{draftSaved:true}>;
  restore(input: FileWrite & { versionId: string }): Promise<unknown>;
  replace(file: File, target: { contentId: string; expectedVersionId: string }): Promise<void>;
  refresh(): void;
  online: boolean;
  initialVersion?: string;
};
export const WorkspaceFileContext = createContext<WorkspaceFileUi | null>(null);
export const useWorkspaceFile = () => useContext(WorkspaceFileContext);
