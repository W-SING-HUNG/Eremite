"use client";

import { useState } from "react";
import { batchContentAction } from "@/app/resource-actions";
import { useInboxUi } from "./inbox-ui-context";
import { AlertDialog, Dialog } from "./ui/dialog";
import { MutationForm } from "./ui/mutation-form";
import { DestinationBrowser } from "./destination-browser";
import type { Project } from "@/modules/projects/service";
import type { ResourceDestination } from "@/app/_lib/resource-navigation";

export type BatchContentMember = { id: string; expectedRevision: number; status: string };
export type BatchContentMode = "move" | "process" | "trash";

export function InboxBatchDialog({ mode, members, projects, close, complete, refresh }: {
  mode: BatchContentMode; members: BatchContentMember[]; projects: Project[];
  close(): void; complete(): void; refresh(): void;
}) {
  const ui = useInboxUi();
  const [location, setLocation] = useState<{ destination: ResourceDestination | null }>({ destination: null });
  const move = mode === "move";
  const trash = mode === "trash";
  const Shell = trash ? AlertDialog : Dialog;
  const title = move ? "批量移动资料" : trash ? "批量移到回收站" : "批量标记已处理";
  const explanation = move ? "选择这些资料的目标位置。"
    : trash ? "所有选中的资料及其版本记录都可从回收站恢复。"
      : "将选中的新资料标记为已处理，本次不会创建行动。";
  const formId = "batch-inbox-command";
  return <Shell open onClose={close} title={title} description={explanation}>
    {move && <DestinationBrowser projects={projects} allowUnassigned original={{}} formId={formId} onDestinationChange={setLocation} />}
    <MutationForm id={formId} action={ui?.batch ?? batchContentAction} className="drawer-form"
      onSuccess={complete} onConflict={refresh}>
      {({ pending }) => <>
        <input type="hidden" name="mode" value={mode} />
        {members.map(({ id, expectedRevision }) =>
          <input key={id} type="hidden" name="member" value={JSON.stringify({ id, expectedRevision })} />)}
        <p>已选择 {members.length} 条资料。</p>
        <div className="dialog-actions">
          <button data-dialog-initial-focus type="button" className="quiet-button" onClick={close} disabled={pending}>取消</button>
          <button className={trash ? "danger-button" : "primary-button"} disabled={pending || (move && !location.destination)}>确认{title}</button>
        </div>
      </>}
    </MutationForm>
  </Shell>;
}
