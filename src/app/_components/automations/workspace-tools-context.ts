"use client";
import { createContext,useContext } from 'react';
import type { MutationResult } from '@/app/_lib/mutation-result';
import type { ContentPickerItem } from '@/modules/inbox/service';

export type WorkspaceToolOption = ContentPickerItem & { revision?: number; project_name?: string|null };
export type WorkspaceToolRun = {id:string;status:'running'|'completed'|'failed'};
export type NativeWorkspaceTools = {
  deviceId:string;
  mode?:"device"|"host";
  availability<T>(id:string):Promise<T>;
  options<T>(id:string,query:URLSearchParams,signal?:AbortSignal):Promise<T>;
  execute(input:object):Promise<WorkspaceToolRun>;
};
export type WorkspaceToolsTransport = {
  native?:NativeWorkspaceTools;
  downloadResult?(id:string,versionId?:string,name?:string):void;
  retry?(form:FormData):Promise<MutationResult<{objectId:string;status:'running'|'completed'|'failed'}>>;
  execute(form:FormData):Promise<MutationResult<{objectId:string;status:'running'|'completed'|'failed'}>>;
  options(input:{query:string;constrainProject:boolean;projectId:string|null;cursor?:string},signal?:AbortSignal):Promise<{
    items:WorkspaceToolOption[];nextCursor:string|null;
  }>;
};
export const WorkspaceToolsContext=createContext<WorkspaceToolsTransport|null>(null);
export const useWorkspaceTools=()=>useContext(WorkspaceToolsContext);
