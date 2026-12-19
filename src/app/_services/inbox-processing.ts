import { acceptDraftAction, actionHasContentItem, createAction, type ActionPriority } from "@/modules/actions/service";
import { markContentProcessed } from "@/modules/inbox/service";
import { finishNewAction, finishLinkedDraft } from "./inbox-outcomes.mjs";
import { withUnitOfWork } from "@/platform/db/database";

export class InboxProcessingError extends Error {
  constructor(public readonly code: "action_not_linked") {
    super(code);
    this.name = "InboxProcessingError";
  }
}

export function processContentWithoutAction(input: { contentId: string; expectedContentRevision: number }) {
  return withUnitOfWork((uow) => ({
    contentRevision: markContentProcessed(uow, { id: input.contentId, expectedRevision: input.expectedContentRevision }),
  }));
}

export function processContentWithNewAction(input: {
  contentId: string;
  expectedContentRevision: number;
  title: string;
  priority: ActionPriority;
  dueDate?: string | null;
  projectId: string | null;
}) {
  return withUnitOfWork((uow) => finishNewAction(
    () => createAction({
      title: input.title,
      priority: input.priority,
      dueDate: input.dueDate ?? undefined,
      projectId: input.projectId,
      status: "active",
      contentItemIds: [input.contentId],
    }),
    () => markContentProcessed(uow, { id: input.contentId, expectedRevision: input.expectedContentRevision }),
  ));
}

export function processContentWithAcceptedDraft(input: {
  contentId: string;
  expectedContentRevision: number;
  actionId: string;
  expectedActionRevision: number;
}) {
  return withUnitOfWork((uow) => finishLinkedDraft(
    () => {
      if (!actionHasContentItem(input.actionId, input.contentId)) throw new InboxProcessingError("action_not_linked");
      return acceptDraftAction(input.actionId, input.expectedActionRevision);
    },
    () => markContentProcessed(uow, { id: input.contentId, expectedRevision: input.expectedContentRevision }),
  ));
}
