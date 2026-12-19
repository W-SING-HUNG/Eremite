"use client";

import { createContext, useContext, type ReactNode } from "react";
import type { MutationResult } from "@/app/_lib/mutation-result";
import type { ContentItem } from "@/modules/inbox/service";

type Command<T = undefined> = (form: FormData) => Promise<MutationResult<T>>;

export type MountedPreviewImage = { contentId: string; versionId: string; url: string };
export type WorkspacePreviewOptions = {
  mode?: "inspector" | "thumbnail";
  zoom?: number;
  onImageReady?: (image: MountedPreviewImage | null) => void;
};
export type WorkspacePreviewNavigation = {
  entries: { id: string; title: string }[];
  index: number;
  total: number;
  open(id: string): void;
};

export type InboxUiTransport = {
  create: Command<{ objectId: string }>;
  update: Command;
  move: Command<{ objectId: string }>;
  trash: Command;
  process: Command<{ contentRevision: number }>;
  processWithNewAction: Command<{ actionId: string; contentRevision: number }>;
  processWithLinkedDraft: Command<{ actionRevision: number; contentRevision: number }>;
  batch: Command;
  createFolder: Command<{ objectId: string }>;
  destinations(query: URLSearchParams, signal: AbortSignal): Promise<{
    folders: { id: string; name: string; path: string }[];
    breadcrumbs: { id: string; name: string }[];
  }>;
  select(id: string): void;
  openAsk?(item: ContentItem): void;
  download(file: ContentItem): void;
  navigate(path: string): void;
  href(path: string): string;
  renderPreview(id: string, versionId?: string, options?: WorkspacePreviewOptions): ReactNode;
  imagePreview?(id: string, mode: "inspector" | "thumbnail"): ReactNode;
  renderExtras?(content: ContentItem): ReactNode;
  upload(file: File, input: { title: string; projectId: string | null; folderId: string | null }): Promise<void>;
  uploadLimit: string;
};

export const InboxUiContext = createContext<InboxUiTransport | null>(null);
export const useInboxUi = () => useContext(InboxUiContext);
