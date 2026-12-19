import { assertCloudContext } from '../identity/identity.mjs';
import { createWorkspaceRepository, assertUnitOfWork } from '../runtime/workspace.mjs';
import { validateProjectValues } from '../../src/modules/projects/rules.mjs';
import { businessFail, createId, now, validateId, validateRevision, eq, cas, keysetInput, keysetPage } from './common.mjs';

const columns = 'id,name,name_key,description,color,pinned_at,archived_at,trashed_at,revision,created_at,updated_at';
export function projectProjection(row) {
  return row ? { id: row.id, name: row.name, description: row.description, color: row.color, pinned_at: row.pinned_at,
    archived_at: row.archived_at, trashed_at: row.trashed_at, revision: row.revision, created_at: row.created_at, updated_at: row.updated_at } : null;
}

export function createProjectService(database, context) {
  const repository = createWorkspaceRepository(database, context, 'projects', 'projects');
  const check = () => assertCloudContext(context, database);
  const raw = id => repository.get(validateId(id));
  const requireProject = id => { const row = raw(id); if (!row) businessFail('not_found'); return row; };
  function active(id) {
    const project = requireProject(id);
    if (project.archived_at || project.trashed_at) businessFail('archived');
    return project;
  }
  function translate(error) {
    if (error instanceof Error && /UNIQUE constraint failed: projects\./u.test(error.message)) businessFail('name_conflict');
    throw error;
  }
  function write(unit, input, values) {
    assertUnitOfWork(unit, database, context);
    const current = requireProject(input.id);
    validateRevision(input.expectedRevision);
    cas(repository, unit, current, { expectedRevision: input.expectedRevision, ...values });
    return projectProjection(raw(input.id));
  }
  return Object.freeze({
    get({ id }) { return projectProjection(raw(id)); },
    requireLive({ id }) { const row = requireProject(id); if (row.trashed_at) businessFail('not_found'); return projectProjection(row); },
    assertAcceptsMembers({ id }) { if (id === null || id === undefined) return null; return projectProjection(active(id)); },
    list(input = {}) {
      check();
      if ((input.includeArchived !== undefined && typeof input.includeArchived !== 'boolean') || (input.trashOnly !== undefined && typeof input.trashOnly !== 'boolean')) businessFail('invalid_filter');
      const scope = ['projects', context.workspaceId, Boolean(input.includeArchived), Boolean(input.trashOnly)];
      const page = keysetInput(input, scope, 4);
      const filters = input.trashOnly ? 'trashed_at IS NOT NULL' : `trashed_at IS NULL${input.includeArchived ? '' : ' AND archived_at IS NULL'}`;
      const base = `workspace_id = ? AND ${filters}`;
      const total = database.prepare(`SELECT COUNT(*) AS n FROM projects WHERE ${base}`).get(context.workspaceId).n;
      const boundary = page.cursor ? `AND ((pinned_at IS NULL) > ? OR ((pinned_at IS NULL) = ? AND (COALESCE(pinned_at,'') < ? OR (COALESCE(pinned_at,'') = ? AND (updated_at < ? OR (updated_at = ? AND id < ?))))))` : '';
      if (page.cursor && (!(page.cursor[0] === 0 || page.cursor[0] === 1) || page.cursor.slice(1).some(value => typeof value !== 'string'))) businessFail('invalid_pagination');
      const values = page.cursor ? [page.cursor[0], page.cursor[0], page.cursor[1], page.cursor[1], page.cursor[2], page.cursor[2], page.cursor[3]] : [];
      const rows = database.prepare(`SELECT ${columns} FROM projects WHERE ${base} ${boundary} ORDER BY pinned_at IS NULL,pinned_at DESC,updated_at DESC,id DESC LIMIT ?`).all(context.workspaceId, ...values, page.limit + 1);
      return keysetPage(rows, total, page, row => [row.pinned_at === null ? 1 : 0, row.pinned_at ?? '', row.updated_at, row.id], projectProjection);
    },
    create(unit, input) {
      assertUnitOfWork(unit, database, context);
      const values = validateProjectValues(input, businessFail);
      if (input.color !== undefined && typeof input.color !== 'string') businessFail('invalid_color');
      const color = input.color?.trim() || null;
      if (color && color.length > 100) businessFail('invalid_color');
      const id = createId(); const timestamp = now();
      try { repository.insert(unit, { id, name: values.name, name_key: values.nameKey, description: values.description, color, created_at: timestamp, updated_at: timestamp }); }
      catch (error) { translate(error); }
      return projectProjection(raw(id));
    },
    update(unit, input) {
      assertUnitOfWork(unit, database, context); requireProject(input.id);
      const values = validateProjectValues(input, businessFail);
      if (input.color !== undefined && typeof input.color !== 'string') businessFail('invalid_color');
      const color = input.color?.trim() || null;
      if (color && color.length > 100) businessFail('invalid_color');
      try { return write(unit, input, { name: values.name, name_key: values.nameKey, description: values.description, color }); }
      catch (error) { translate(error); }
    },
    pin(unit, input) {
      if (typeof input.pinned !== 'boolean') businessFail('invalid_pinned');
      return write(unit, input, { pinned_at: input.pinned ? now() : null });
    },
    archive(unit, input) {
      assertUnitOfWork(unit, database, context); const row = requireProject(input.id);
      if (row.trashed_at || row.archived_at) businessFail('revision_conflict');
      return write(unit, input, { archived_at: now() });
    },
    unarchive(unit, input) {
      assertUnitOfWork(unit, database, context); const row = requireProject(input.id);
      if (row.trashed_at || !row.archived_at) businessFail('revision_conflict');
      return write(unit, input, { archived_at: null });
    },
    trash(unit, input) {
      assertUnitOfWork(unit, database, context); const row = requireProject(input.id);
      if (row.trashed_at) businessFail('revision_conflict');
      return write(unit, input, { trashed_at: now() });
    },
    restore(unit, input) {
      assertUnitOfWork(unit, database, context); const row = requireProject(input.id);
      if (!row.trashed_at) businessFail('not_trashed');
      return write(unit, input, { trashed_at: null });
    },
    // Public owner contract for Folder/Inbox app transactions. No foreign table writes.
    touch(unit, { ids }) {
      assertUnitOfWork(unit, database, context);
      for (const id of new Set(ids)) {
        const row = requireProject(id);
        repository.update(unit, { revision: row.revision + 1, updated_at: now() }, [eq('id', id), eq('revision', row.revision)]);
      }
    },
  });
}
