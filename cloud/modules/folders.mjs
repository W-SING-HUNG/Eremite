import { assertCloudContext } from '../identity/identity.mjs';
import { createWorkspaceRepository, assertUnitOfWork } from '../runtime/workspace.mjs';
import { cleanFolderName } from '../../src/modules/projects/rules.mjs';
import { normalizeKey } from '../../src/platform/shared/normalization-rules.mjs';
import { DomainError, businessFail, createId, now, validateId, validateRevision, eq, cas, keysetInput, keysetPage, assertSqlIdentifier } from './common.mjs';

const columns = 'id,project_id,parent_id,restore_parent_id,name,name_key,trashed_at,revision,created_at,updated_at';
export function folderProjection(row) {
  return row ? { id: row.id, project_id: row.project_id, parent_id: row.parent_id, restore_parent_id: row.restore_parent_id,
    name: row.name, trashed_at: row.trashed_at, revision: row.revision, created_at: row.created_at, updated_at: row.updated_at } : null;
}

export function createFolderService(database, context, projects) {
  const repository = createWorkspaceRepository(database, context, 'projects', 'folders');
  const plans = new WeakMap();
  const check = () => assertCloudContext(context, database);
  const raw = id => repository.get(validateId(id));
  const requireFolder = id => { const row = raw(id); if (!row) businessFail('not_found'); return row; };
  function available(id, projectId) {
    const row = raw(id);
    if (!row || (projectId !== undefined && row.project_id !== projectId)) return null;
    const seen = new Set(); let ancestor = row;
    while (ancestor) {
      if (seen.has(ancestor.id) || ancestor.trashed_at) return null;
      seen.add(ancestor.id);
      if (!ancestor.parent_id) return row;
      ancestor = raw(ancestor.parent_id);
      if (!ancestor || ancestor.project_id !== row.project_id) return null;
    }
    return null;
  }
  const active = id => { const row = available(id); if (!row) businessFail('not_found'); return row; };
  function translate(error) {
    if (error instanceof DomainError) throw error;
    if (error instanceof Error && /folders_live_(?:root|child)_name_uq|UNIQUE constraint failed: folders/u.test(error.message)) businessFail('name_conflict');
    if (error instanceof Error && /folder_cycle/u.test(error.message)) businessFail('cycle');
    if (error instanceof Error && /FOREIGN KEY constraint failed/u.test(error.message)) businessFail('project_mismatch');
    throw error;
  }
  function nameExists(projectId, parentId, name, excludedId) {
    check();
    return Boolean(database.prepare(`SELECT 1 FROM folders WHERE workspace_id=? AND project_id=? AND ${parentId ? 'parent_id=?' : 'parent_id IS NULL'} AND name_key=? AND trashed_at IS NULL AND id<>?`).get(context.workspaceId, projectId, ...(parentId ? [parentId] : []), normalizeKey(name), excludedId ?? ''));
  }
  function subtree(id) {
    check();
    return database.prepare(`WITH RECURSIVE subtree(id) AS (
      SELECT id FROM folders WHERE workspace_id=? AND id=?
      UNION SELECT child.id FROM folders child JOIN subtree parent ON child.parent_id=parent.id WHERE child.workspace_id=?
    ) SELECT ${columns.split(',').map(column => 'folder.' + column).join(',')} FROM folders folder JOIN subtree ON folder.id=subtree.id WHERE folder.workspace_id=? ORDER BY folder.id`).all(context.workspaceId, id, context.workspaceId, context.workspaceId);
  }
  function visibilitySql(alias = 'folder', cteName = 'cloud_hidden_folders') {
    assertSqlIdentifier(alias); assertSqlIdentifier(cteName);
    return Object.freeze({
      cte: `${cteName}(id) AS (
        SELECT id FROM folders WHERE workspace_id=? AND trashed_at IS NOT NULL
        UNION SELECT child.id FROM folders child JOIN ${cteName} parent ON child.parent_id=parent.id WHERE child.workspace_id=?
      )`,
      predicate: `${alias}.id NOT IN (SELECT id FROM ${cteName})`,
      params: [context.workspaceId, context.workspaceId], cteName,
    });
  }
  return Object.freeze({
    get({ id }) { return folderProjection(raw(id)); },
    isAvailable({ id, projectId }) { return folderProjection(available(id, projectId)); },
    requireLive({ id }) { return folderProjection(active(id)); },
    visibilitySql,
    breadcrumbs({ id }) {
      const folder = requireFolder(id); const result = []; const seen = new Set(); let row = folder;
      while (row) {
        if (seen.has(row.id)) businessFail('cycle');
        seen.add(row.id); result.push(folderProjection(row));
        row = row.parent_id ? raw(row.parent_id) : null;
      }
      return result.reverse();
    },
    list(input = {}) {
      check();
      if (input.trashOnly !== undefined && typeof input.trashOnly !== 'boolean') businessFail('invalid_filter');
      const where = ['folder.workspace_id=?']; const params = [context.workspaceId];
      if (input.projectId !== undefined) { validateId(input.projectId); if (!projects.get({ id: input.projectId })) businessFail('not_found'); where.push('folder.project_id=?'); params.push(input.projectId); }
      if (Object.hasOwn(input, 'parentId')) {
        if (input.parentId !== null) {
          const parent = active(input.parentId);
          if (input.projectId !== undefined && parent.project_id !== input.projectId) businessFail('project_mismatch');
          where.push('folder.parent_id=?'); params.push(parent.id);
        } else where.push('folder.parent_id IS NULL');
      }
      const visibility = visibilitySql('folder');
      where.push(input.trashOnly ? 'folder.trashed_at IS NOT NULL' : visibility.predicate);
      const page = keysetInput(input, ['folders', context.workspaceId, input.projectId ?? null, Object.hasOwn(input, 'parentId'), input.parentId ?? null, Boolean(input.trashOnly)]);
      if (page.cursor && page.cursor.some(value => typeof value !== 'string')) businessFail('invalid_pagination');
      const prefix = `WITH RECURSIVE ${visibility.cte}`;
      const total = database.prepare(`${prefix} SELECT COUNT(*) AS n FROM folders folder WHERE ${where.join(' AND ')}`).get(...visibility.params, ...params).n;
      const boundary = page.cursor ? 'AND (folder.name_key>? OR (folder.name_key=? AND folder.id>?))' : '';
      const rows = database.prepare(`${prefix} SELECT ${columns.split(',').map(column => 'folder.' + column).join(',')} FROM folders folder WHERE ${where.join(' AND ')} ${boundary} ORDER BY folder.name_key,folder.id LIMIT ?`).all(...visibility.params, ...params, ...(page.cursor ? [page.cursor[0], page.cursor[0], page.cursor[1]] : []), page.limit + 1);
      return keysetPage(rows, total, page, row => [row.name_key, row.id], folderProjection);
    },
    create(unit, input) {
      assertUnitOfWork(unit, database, context); projects.assertAcceptsMembers({ id: input.projectId });
      if (!input.projectId) businessFail('invalid_location');
      if (input.parentId !== undefined && input.parentId !== null) validateId(input.parentId);
      const parent = input.parentId ? active(input.parentId) : null;
      if (parent && parent.project_id !== input.projectId) businessFail('project_mismatch');
      const name = cleanFolderName(input.name, businessFail); const id = createId(); const timestamp = now();
      try {
        repository.insert(unit, { id, project_id: input.projectId, parent_id: parent?.id ?? null, name, name_key: normalizeKey(name), created_at: timestamp, updated_at: timestamp });
        projects.touch(unit, { ids: [input.projectId] });
      } catch (error) { translate(error); }
      return folderProjection(raw(id));
    },
    rename(unit, input) {
      assertUnitOfWork(unit, database, context); const folder = active(input.id);
      const name = cleanFolderName(input.name, businessFail);
      try {
        cas(repository, unit, folder, { expectedRevision: input.expectedRevision, name, name_key: normalizeKey(name) });
        projects.touch(unit, { ids: [folder.project_id] });
      } catch (error) { translate(error); }
      return folderProjection(raw(input.id));
    },
    planMove(unit, input) {
      assertUnitOfWork(unit, database, context);
      const folder = active(input.id); validateRevision(input.expectedRevision);
      if (folder.revision !== input.expectedRevision) businessFail('revision_conflict');
      const targetProjectId = input.targetProjectId ?? input.projectId;
      projects.assertAcceptsMembers({ id: targetProjectId }); if (!targetProjectId) businessFail('invalid_location');
      const parentId = input.targetParentId ?? input.parentId ?? null;
      if (parentId !== null) validateId(parentId);
      const targetParent = parentId ? active(parentId) : null;
      if (targetParent && targetParent.project_id !== targetProjectId) businessFail('project_mismatch');
      const members = subtree(folder.id);
      if (targetParent && members.some(row => row.id === targetParent.id)) businessFail('cycle');
      const plan = Object.freeze({ sourceProjectId: folder.project_id, targetProjectId, folderIds: Object.freeze(members.map(row => row.id)), crossProject: folder.project_id !== targetProjectId });
      plans.set(plan, { unit, folder, targetParent, members });
      return plan;
    },
    applyMove(unit, plan) {
      assertUnitOfWork(unit, database, context); const state = plans.get(plan);
      if (!state || state.unit !== unit) businessFail('invalid_move_plan');
      const timestamp = now();
      try {
        for (const folder of state.members) {
          const values = folder.id === state.folder.id
            ? { project_id: plan.targetProjectId, parent_id: state.targetParent?.id ?? null }
            : plan.crossProject ? { project_id: plan.targetProjectId } : null;
          if (!values) continue;
          const result = repository.update(unit, { ...values, revision: folder.revision + 1, updated_at: timestamp }, [eq('id', folder.id), eq('revision', folder.revision)]);
          if (Number(result.changes) !== 1) businessFail('revision_conflict');
        }
        projects.touch(unit, { ids: [plan.sourceProjectId, plan.targetProjectId] });
        plans.delete(plan);
      } catch (error) { translate(error); }
      return folderProjection(raw(state.folder.id));
    },
    trash(unit, input) {
      assertUnitOfWork(unit, database, context); const folder = active(input.id); const timestamp = now();
      try {
        cas(repository, unit, folder, { expectedRevision: input.expectedRevision, restore_parent_id: folder.parent_id, parent_id: null, trashed_at: timestamp });
        projects.touch(unit, { ids: [folder.project_id] });
      } catch (error) { translate(error); }
      return folderProjection(raw(input.id));
    },
    restore(unit, input) {
      assertUnitOfWork(unit, database, context); const folder = requireFolder(input.id);
      if (!folder.trashed_at) businessFail('not_trashed');
      projects.assertAcceptsMembers({ id: folder.project_id });
      const originalParent = folder.restore_parent_id ? available(folder.restore_parent_id, folder.project_id) : null;
      const parentId = originalParent?.id ?? null; let name = folder.name;
      if (nameExists(folder.project_id, parentId, name, folder.id)) {
        let found = false;
        for (let suffix = 1; suffix <= 10000; suffix++) {
          const ending = suffix === 1 ? ' (restored)' : ` (restored ${suffix})`;
          const candidate = folder.name.slice(0, 255 - ending.length) + ending;
          if (!nameExists(folder.project_id, parentId, candidate, folder.id)) { name = candidate; found = true; break; }
        }
        if (!found) businessFail('name_conflict');
      }
      try {
        cas(repository, unit, folder, { expectedRevision: input.expectedRevision, parent_id: parentId, restore_parent_id: null, name, name_key: normalizeKey(name), trashed_at: null });
        projects.touch(unit, { ids: [folder.project_id] });
      } catch (error) { translate(error); }
      return { ...folderProjection(raw(input.id)), renamed: name !== folder.name, fallbackToProjectRoot: Boolean(folder.restore_parent_id && !originalParent) };
    },
  });
}
