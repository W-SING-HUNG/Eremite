// A browser build must receive authenticated Workspace bindings through ActionUiContext.
function unavailable(): never {
  throw new Error("the original Local server action is unavailable in this browser");
}
export const acceptActionDraftAction = unavailable;
export const createActionAction = unavailable;
export const replaceActionContentItemsAction = unavailable;
export const updateActionDetailsAction = unavailable;
export const updateActionStatusAction = unavailable;
export const setObjectTagsResultAction = unavailable;
export const trashActionAction = unavailable;
export const createLinkAction = unavailable;
export const updateContentAction = unavailable;
export const moveContentResultAction = unavailable;
export const trashContentAction = unavailable;
export const processContentWithoutActionAction = unavailable;
export const processContentWithNewActionAction = unavailable;
export const processContentWithAcceptedDraftAction = unavailable;
export const createFolderAction = unavailable;
export const batchContentAction = unavailable;
export const archiveProjectAction = unavailable;
export const createProjectAction = unavailable;
export const trashProjectAction = unavailable;
export const unarchiveProjectAction = unavailable;
export const moveFolderResultAction = unavailable;
export const renameFolderAction = unavailable;
export const trashFolderAction = unavailable;
export const createTagAction = unavailable;
export const deleteTagAction = unavailable;
export const mergeTagsAction = unavailable;
export const renameTagAction = unavailable;
export const permanentlyDeleteActionAction = unavailable;
export const permanentlyDeleteAutomationAction = unavailable;
export const permanentlyDeleteContentAction = unavailable;
export const permanentlyDeleteFolderAction = unavailable;
export const permanentlyDeleteProjectAction = unavailable;
export const restoreActionAction = unavailable;
export const restoreAutomationAction = unavailable;
export const restoreContentAction = unavailable;
export const restoreFolderAction = unavailable;
export const restoreProjectAction = unavailable;

export const executeAutomationToolAction = unavailable;
export const retryAutomationToolAction = unavailable;
export const trashAutomationAction = unavailable;
