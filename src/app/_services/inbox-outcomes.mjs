/** Runs inside the caller's transaction over its authorized owner services. */
export function finishNewAction(create, markProcessed) {
  const actionId = create();
  const contentRevision = markProcessed();
  return { actionId, contentRevision };
}

/** The acceptance callback must verify linkage using the action owner. */
export function finishLinkedDraft(acceptLinkedDraft, markProcessed) {
  const actionRevision = acceptLinkedDraft();
  const contentRevision = markProcessed();
  return { actionRevision, contentRevision };
}
