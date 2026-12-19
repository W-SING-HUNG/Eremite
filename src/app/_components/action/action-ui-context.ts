"use client";

import { createContext, useContext } from "react";
import type { MutationResult } from "@/app/_lib/mutation-result";
import type { ContentPickerItem } from "@/modules/inbox/service";

type Revision = { revision: number };
export type ActionUiCommands = {
  create(data: FormData): Promise<MutationResult<{ objectId: string }>>;
  status(data: FormData): Promise<MutationResult<Revision>>;
  accept(data: FormData): Promise<MutationResult<Revision>>;
  details(data: FormData): Promise<MutationResult<Revision>>;
  relations(data: FormData): Promise<MutationResult<Revision>>;
  tags(data: FormData): Promise<MutationResult>;
  trash(data: FormData): Promise<MutationResult>;
};
export type ActionUiTransport = {
  commands: ActionUiCommands;
  contentOptions(input: { query: string; cursor: string; signal?: AbortSignal }): Promise<{ items: ContentPickerItem[]; nextCursor: string | null }>;
  viewerHref(id: string): string;
  openViewer(id: string): void;
};
export const ActionUiContext = createContext<ActionUiTransport | null>(null);

export function useActionUi() {
  return useContext(ActionUiContext);
}
