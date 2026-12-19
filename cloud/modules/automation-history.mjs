import { assertCloudContext } from '../identity/identity.mjs';
import { createWorkspaceRepository, assertUnitOfWork } from '../runtime/workspace.mjs';
import { businessFail, eq, validateId, validateRevision } from './common.mjs';

// Imported history can be restored without acquiring a Tool or Provider execution capability.
export function createAutomationHistory(database, context) {
  const assertCloudContextForHistory=()=>assertCloudContext(context,database);
  const runs = createWorkspaceRepository(database, context, 'automations', 'automation_runs');
  return Object.freeze({
    get(id){
      assertCloudContextForHistory();
      validateId(id);
      return database.prepare('SELECT id,status,error_message,output_payload_json FROM automation_runs WHERE workspace_id=? AND id=?').get(context.workspaceId,id);
    },
    restore(unit, { id, expectedRevision }) {
      assertUnitOfWork(unit, database, context);
      validateId(id);
      validateRevision(expectedRevision);
      const row = runs.get(id);
      if (!row) businessFail('not_found');
      if (row.revision !== expectedRevision) businessFail('revision_conflict');
      if (!row.trashed_at) businessFail('not_trashed');
      const result = runs.update(unit, { trashed_at: null, revision: expectedRevision + 1 }, [
        eq('id', id), eq('revision', expectedRevision), { column: 'trashed_at', op: 'notNull' },
      ]);
      if (Number(result.changes) !== 1) businessFail('revision_conflict');
      return { id, revision: expectedRevision + 1 };
    },
  });
}
