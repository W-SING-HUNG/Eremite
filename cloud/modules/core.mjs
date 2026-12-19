import { withWorkspaceTransaction } from '../runtime/workspace.mjs';
import { createProjectService } from './projects.mjs';
import { createFolderService } from './folders.mjs';
import { createInboxService } from './inbox.mjs';
import { createActionsService } from './actions.mjs';
import { createTagsService } from './tags.mjs';
import { finishNewAction, finishLinkedDraft } from '../../src/app/_services/inbox-outcomes.mjs';
import { businessFail } from './common.mjs';
import { createAutomationHistory } from './automation-history.mjs';
import { createSearchService } from './search.mjs';

/** Explicit Cloud composition. No Local service or implicit database authority enters here. */
export function createCoreServices(database, context) {
  const projects = createProjectService(database, context);
  const folderOwner = createFolderService(database, context, projects);
  const inbox = createInboxService(database, context, projects, folderOwner);
  // App owns cross-module transaction composition; neither owner queries the other's tables.
  const { planMove, applyMove, ...folderReadsAndWrites } = folderOwner;
  const folders = Object.freeze({ ...folderReadsAndWrites,
    move(unit, input) {
      const plan = planMove(unit, input);
      const moved = applyMove(unit, plan);
      if (plan.crossProject) inbox.rehomeFolderMembers(unit, { folderIds: plan.folderIds, projectId: plan.targetProjectId });
      return moved;
    },
  });
  const actions = createActionsService(database, context, { projects, inbox });
  const tags = createTagsService(database, context, { projects, inbox, actions });
  const search = createSearchService(database, context, { projects, folders, inbox, actions, tags });
  const automation = createAutomationHistory(database, context);
  return Object.freeze({ projects, folders, inbox, actions, tags, search, automation,
    createAction(unit, { tagNames, ...input }) {
      const created = actions.create(unit, input);
      if (tagNames?.length) tags.setByNames(unit, { type: 'action', objectId: created.id, names: tagNames, observedTags: [] });
      return created;
    },
    createLink(unit, { tagNames, ...input }) {
      const created = inbox.create(unit, input);
      if (tagNames?.length) tags.setByNames(unit, { type: 'content', objectId: created.id, names: tagNames, observedTags: [] });
      return created;
    },
    processWithNewAction(unit, { id, expectedRevision, ...details }) {
      return finishNewAction(
        () => actions.create(unit, { ...details, contentItemIds: [id] }).id,
        () => inbox.process(unit, { id, expectedRevision }).revision,
      );
    },
    processWithLinkedDraft(unit, { id, expectedRevision, actionId, expectedActionRevision }) {
      return finishLinkedDraft(
        () => {
          if (!actions.requireLive({ id: actionId }).contentItemIds.includes(id)) businessFail('action_not_linked');
          return actions.confirm(unit, { id: actionId, expectedRevision: expectedActionRevision }).revision;
        },
        () => inbox.process(unit, { id, expectedRevision }).revision,
      );
    },
    transaction(callback) { return withWorkspaceTransaction(database, context, callback); },
  });
}
