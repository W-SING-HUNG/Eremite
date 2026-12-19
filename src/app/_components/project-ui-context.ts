"use client";
import { createContext, useContext } from "react";
import type { MutationResult } from "@/app/_lib/mutation-result";

type Command<T = undefined> = (input: FormData) => Promise<MutationResult<T>>;
export type ProjectUiTransport = {
  readOnly: boolean;
  create: Command<{ objectId: string }>;
  update: Command;
  toggleArchive: Command;
  pin: Command;
  trash: Command;
  renameFolder: Command;
  moveFolder: Command<{ objectId: string }>;
  trashFolder: Command;
};

export const ProjectUiContext = createContext<ProjectUiTransport | null>(null);
export const useProjectUi = () => useContext(ProjectUiContext);
