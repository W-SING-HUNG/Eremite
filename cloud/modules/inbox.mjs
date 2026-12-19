import { assertCloudContext } from '../identity/identity.mjs';
import { createWorkspaceRepository, assertUnitOfWork } from '../runtime/workspace.mjs';
import { applyInboxBatch, normalizeLinkInput, validateContentMetadata, isAllowedMetadataStatusTransition } from '../../src/modules/inbox/rules.mjs';
import { businessFail, createId, now, validateId, validateRevision, eq, cas, keysetInput, keysetPage, assertSqlIdentifier } from './common.mjs';

const columns = 'id,kind,title,source_url,status,project_id,folder_id,restore_folder_id,trashed_at,revision,created_at,updated_at';
export function contentProjection(row) {
  return row ? { id: row.id, kind: row.kind, title: row.title, source_url: row.source_url, status: row.status,
    project_id: row.project_id, folder_id: row.folder_id, restore_folder_id: row.restore_folder_id, trashed_at: row.trashed_at,
    revision: row.revision, created_at: row.created_at, updated_at: row.updated_at } : null;
}

export function createInboxService(database, context, projects, folders) {
  const repository = createWorkspaceRepository(database, context, 'inbox', 'content_items');
  const check = () => assertCloudContext(context, database);
  const raw = id => repository.get(validateId(id));
  const requireItem = id => { const row = raw(id); if (!row) businessFail('not_found'); return row; };
  function available(id) {
    const row = raw(id);
    if (!row || row.trashed_at || (row.folder_id && !folders.isAvailable({ id: row.folder_id, projectId: row.project_id }))) return null;
    return row;
  }
  const active = id => { const row = available(id); if (!row) businessFail('not_found'); return row; };
  function location(projectId = null, folderId = null) {
    if (folderId !== null && !projectId) businessFail('invalid_location');
    if (projectId === null) return { project_id: null, folder_id: null };
    projects.assertAcceptsMembers({ id: projectId });
    if (folderId !== null) {
      if (!folders.get({ id: folderId })) businessFail('not_found');
      if (!folders.isAvailable({ id: folderId, projectId })) businessFail('invalid_location');
    }
    return { project_id: projectId, folder_id: folderId };
  }
  function visibilitySql(alias = 'item') {
    assertSqlIdentifier(alias);
    const visibility = folders.visibilitySql('folder', 'cloud_hidden_content_folders');
    return Object.freeze({ cte: visibility.cte, predicate: `(${alias}.folder_id IS NULL OR ${alias}.folder_id NOT IN (SELECT id FROM ${visibility.cteName}))`, params: visibility.params });
  }
  const service = {
    processMany(unit, { ids }) {
      return applyInboxBatch(ids, row => service.process(unit, row), businessFail);
    },
    trashMany(unit, { ids }) {
      return applyInboxBatch(ids, row => service.trash(unit, row), businessFail);
    },
    // Public Inbox policy for file admission/publication; no implicit Local authority.
    validateFileLocation({ projectId = null, folderId = null } = {}) { check(); return location(projectId, folderId); },
    get({ id }) { return contentProjection(raw(id)); },
    requireLive({ id }) { return contentProjection(active(id)); },
    isVisible({ id }) { return Boolean(available(id)); },
    sqlVisibility: visibilitySql,
    list(input = {}) {
      check();
      if (input.status !== undefined && !['inbox', 'processed', 'archived'].includes(input.status)) businessFail('invalid_status');
      if (input.trashOnly !== undefined && typeof input.trashOnly !== 'boolean') businessFail('invalid_filter');
      const where = ['item.workspace_id=?']; const params = [context.workspaceId];
      if (input.status !== undefined) { where.push('item.status=?'); params.push(input.status); }
      if (Object.hasOwn(input, 'projectId')) {
        if (input.projectId === null) where.push('item.project_id IS NULL');
        else { if (!projects.get({ id: input.projectId })) businessFail('not_found'); where.push('item.project_id=?'); params.push(input.projectId); }
      }
      if (Object.hasOwn(input, 'folderId')) {
        if (input.folderId === null) where.push('item.folder_id IS NULL');
        else {
          const folder = folders.get({ id: input.folderId }); if (!folder) businessFail('not_found');
          if (Object.hasOwn(input, 'projectId') && folder.project_id !== input.projectId) businessFail('invalid_location');
          where.push('item.folder_id=?'); params.push(input.folderId);
        }
      }
      const visibility = visibilitySql('item');
      where.push(input.trashOnly ? 'item.trashed_at IS NOT NULL' : `item.trashed_at IS NULL AND ${visibility.predicate}`);
      const page = keysetInput(input, ['inbox', context.workspaceId, input.status ?? null, Boolean(input.trashOnly), Object.hasOwn(input, 'projectId'), input.projectId ?? null, Object.hasOwn(input, 'folderId'), input.folderId ?? null]);
      if (page.cursor && page.cursor.some(value => typeof value !== 'string')) businessFail('invalid_pagination');
      const prefix = `WITH RECURSIVE ${visibility.cte}`;
      const total = database.prepare(`${prefix} SELECT COUNT(*) AS n FROM content_items item WHERE ${where.join(' AND ')}`).get(...visibility.params, ...params).n;
      const boundary = page.cursor ? 'AND (item.updated_at<? OR (item.updated_at=? AND item.id<?))' : '';
      const rows = database.prepare(`${prefix} SELECT ${columns.split(',').map(column => 'item.' + column).join(',')} FROM content_items item WHERE ${where.join(' AND ')} ${boundary} ORDER BY item.updated_at DESC,item.id DESC LIMIT ?`).all(...visibility.params, ...params, ...(page.cursor ? [page.cursor[0], page.cursor[0], page.cursor[1]] : []), page.limit + 1);
      return keysetPage(rows, total, page, row => [row.updated_at, row.id], contentProjection);
    },
    create(unit, input) {
      assertUnitOfWork(unit, database, context);
      if (typeof input.title !== 'string' || typeof input.url !== 'string') businessFail('invalid_metadata');
      let values;
      try { values = normalizeLinkInput(input); } catch { businessFail('invalid_url'); }
      const parsed = new URL(values.url);
      if (!['http:', 'https:'].includes(parsed.protocol) || values.url.length > 12000) businessFail('invalid_url');
      if (values.title.length < 1 || values.title.length > 500) businessFail('invalid_metadata');
      const destination = location(input.projectId ?? null, input.folderId ?? null);
      // A replica can reserve its own canonical UUID for an offline link.
      const id = input.clientId ?? createId();
      if (input.clientId !== undefined) {
        if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(id)) businessFail('invalid_id');
        const known = database.prepare("SELECT 1 FROM workspace_sync_changes WHERE workspace_id=? AND table_name='content_items' AND row_key=? LIMIT 1").get(context.workspaceId, id);
        if (raw(id) || known) businessFail('revision_conflict');
      }
      const timestamp = now();
      repository.insert(unit, { id, kind: 'link', title: values.title, source_url: values.url, status: 'inbox', ...destination, created_at: timestamp, updated_at: timestamp });
      return contentProjection(raw(id));
    },
    update(unit, input) {
      assertUnitOfWork(unit, database, context); const current = active(input.id);
      const title = validateContentMetadata(input, businessFail);
      if (!isAllowedMetadataStatusTransition(current.status, input.status)) businessFail('invalid_status_transition');
      cas(repository, unit, current, { expectedRevision: input.expectedRevision, title, status: input.status });
      return contentProjection(raw(input.id));
    },
    process(unit, input) {
      assertUnitOfWork(unit, database, context); const current = active(input.id);
      validateRevision(input.expectedRevision);
      if (current.revision !== input.expectedRevision) businessFail('revision_conflict');
      if (current.status !== 'inbox') businessFail('not_inbox');
      cas(repository, unit, current, { expectedRevision: input.expectedRevision, status: 'processed' });
      return contentProjection(raw(input.id));
    },
    move(unit, input) {
      assertUnitOfWork(unit, database, context);
      if (!Array.isArray(input.ids) || input.ids.length < 1 || input.ids.length > 256 || input.ids.some(item => !item || typeof item !== 'object' || Array.isArray(item)) || new Set(input.ids.map(item => item.id)).size !== input.ids.length) businessFail('invalid_items');
      const members = input.ids.map(item => {
        const current = active(item.id); validateRevision(item.expectedRevision);
        if (current.revision !== item.expectedRevision) businessFail('revision_conflict');
        return current;
      });
      const destination = location(input.projectId ?? null, input.folderId ?? null);
      for (const current of members) cas(repository, unit, current, { expectedRevision: current.revision, ...destination });
      return members.map(current => contentProjection(raw(current.id)));
    },
    // Inbox public write contract for the app-composed Folder subtree transaction.
    rehomeFolderMembers(unit, { folderIds, projectId }) {
      assertUnitOfWork(unit, database, context); projects.assertAcceptsMembers({ id: projectId });
      if (!Array.isArray(folderIds) || !folderIds.length) businessFail('invalid_items');
      for (const folderId of folderIds) {
        const folder = folders.get({ id: folderId });
        if (!folder || folder.project_id !== projectId) businessFail('invalid_location');
        let page;
        do {
          const rows = repository.list({ filters: [eq('folder_id', folderId)], order: [{ column: 'id', direction: 'asc' }], limit: 256, ...(page ? { filters: [eq('folder_id', folderId), { column: 'id', op: 'gt', value: page }] } : {}) });
          for (const row of rows) cas(repository, unit, row, { expectedRevision: row.revision, project_id: projectId });
          page = rows.length === 256 ? rows.at(-1).id : null;
        } while (page);
      }
    },
    trash(unit, input) {
      assertUnitOfWork(unit, database, context); const current = active(input.id);
      cas(repository, unit, current, { expectedRevision: input.expectedRevision, restore_folder_id: current.folder_id, folder_id: null, trashed_at: now() });
      return contentProjection(raw(input.id));
    },
    restore(unit, input) {
      assertUnitOfWork(unit, database, context); const current = requireItem(input.id);
      if (!current.trashed_at) businessFail('not_trashed');
      const project = current.project_id ? projects.get({ id: current.project_id }) : null;
      const projectId = project && !project.archived_at && !project.trashed_at ? project.id : null;
      const folder = projectId && (current.folder_id || current.restore_folder_id) ? folders.isAvailable({ id: current.folder_id || current.restore_folder_id, projectId }) : null;
      const folderId = folder?.id ?? null;
      cas(repository, unit, current, { expectedRevision: input.expectedRevision, project_id: projectId, folder_id: folderId, restore_folder_id: null, trashed_at: null });
      return { ...contentProjection(raw(input.id)), fallbackToRoot: Boolean(current.restore_folder_id && !folderId) };
    },
  };
  return Object.freeze(service);
}
