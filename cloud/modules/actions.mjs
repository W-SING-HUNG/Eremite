import { assertCloudContext } from '../identity/identity.mjs';
import { createWorkspaceRepository, assertUnitOfWork } from '../runtime/workspace.mjs';
import { actionReferenceKey, ActionContextError, cleanActionTitle, validateActionPriority, normalizeDueDate, assertAvailableActionContent, inferActionProjectId, assertActionStatusMutable, assertDraftAction, assertDraftContentLimit } from '../../src/modules/actions/rules.mjs';
import { DomainError, businessFail, validateId, validateRevision, now, createId, eq, keysetInput, keysetPage } from './common.mjs';

const referenceConnections = new WeakSet();
const statuses = ['draft', 'active', 'done', 'cancelled', 'archived'];
const priorityRank = value => value === 'high' ? 0 : value === 'normal' ? 1 : 2;
const tuple = row => [priorityRank(row.priority), row.due_date === null ? 1 : 0, row.due_date ?? '', row.created_at, row.id];
const columns = 'a.id,a.title,a.status,a.priority,a.due_date,a.project_id,a.completed_at,a.trashed_at,a.revision,a.created_at,a.updated_at';
const rank = "CASE a.priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END";
function rule(callback) {
  try { return callback(); } catch (failure) {
    if (failure instanceof ActionContextError) throw new DomainError(failure.code, ['draft_confirmation_required', 'not_draft'].includes(failure.code) ? 409 : 400);
    throw failure;
  }
}
function projectId(value) { return value === null || value === undefined ? value : validateId(value); }
function fields(input) {
  if (typeof input?.title !== 'string' || typeof input?.priority !== 'string' || (input.dueDate !== undefined && input.dueDate !== null && typeof input.dueDate !== 'string')) businessFail('invalid_request');
  const title = rule(() => cleanActionTitle(input.title));
  if (title.length > 500) businessFail('invalid_title');
  rule(() => validateActionPriority(input.priority));
  return { title, priority: input.priority, due_date: rule(() => normalizeDueDate(input.dueDate)) };
}
function contentIds(value = []) {
  if (!Array.isArray(value) || value.length > 100) businessFail('too_many_content_items');
  return [...new Set(value.map(validateId))];
}
function project(row, sourceCount) {
  return { id: row.id, title: row.title, status: row.status, priority: row.priority, due_date: row.due_date, project_id: row.project_id, completed_at: row.completed_at, trashed_at: row.trashed_at, revision: row.revision, created_at: row.created_at, updated_at: row.updated_at, source_count: Number(sourceCount) };
}

/** Workspace-bound Actions owner. Cross-module reads use only injected public services. */
export function createActionsService(database, context, { projects, inbox }) {
  const rows = createWorkspaceRepository(database, context, 'actions', 'actions');
  const relations = createWorkspaceRepository(database, context, 'actions', 'action_content_items');
  function owned(id) {
    const row = rows.get(validateId(id));
    if (!row) businessFail('not_found');
    return row;
  }
  function links(id) {
    assertCloudContext(context, database);
    return database.prepare('SELECT content_item_id FROM action_content_items WHERE workspace_id=? AND action_id=? ORDER BY created_at,content_item_id').all(context.workspaceId, id).map(row => row.content_item_id);
  }
  function detail(row) { const ids = links(row.id); return { ...project(row, ids.length), contentItemIds: ids }; }
  function get({ id }) { return detail(owned(id)); }
  function requireLive({ id }) { const row = owned(id); if (row.trashed_at) businessFail('not_found'); return detail(row); }
  function current(input, allowTrash = false) {
    const row = owned(input.id);
    validateRevision(input.expectedRevision);
    if (row.revision !== input.expectedRevision) businessFail('revision_conflict');
    if (!allowTrash && row.trashed_at) businessFail('revision_conflict');
    return row;
  }
  function updateRow(unit, row, values, { trashed = false } = {}) {
    const result = rows.update(unit, { ...values, revision: row.revision + 1, updated_at: now() }, [eq('id', row.id), eq('revision', row.revision), { column: 'trashed_at', op: trashed ? 'notNull' : 'isNull' }]);
    if (Number(result.changes) !== 1) businessFail('revision_conflict');
    return get({ id: row.id });
  }
  function available(ids) {
    const content = ids.map(id => inbox.requireLive({ id }));
    rule(() => assertAvailableActionContent(content));
    return content;
  }
  function insertLinks(unit, actionId, ids, timestamp) {
    for (const id of ids) relations.insert(unit, { action_id: actionId, content_item_id: id, created_at: timestamp });
  }
  return Object.freeze({
    get, requireLive,
    listActiveActionReferenceMatches(title) {
      assertCloudContext(context,database);
      if (!referenceConnections.has(database)){
        database.function('eremite_action_reference',{deterministic:true},actionReferenceKey);
        referenceConnections.add(database);
      }
      const key=actionReferenceKey(title);
      if(!key)return [];
      const results=database.prepare("SELECT id,title,project_id,due_date,priority,revision,created_at FROM actions WHERE workspace_id=? AND status='active' AND trashed_at IS NULL AND eremite_action_reference(title)=? ORDER BY id LIMIT 101")
        .all(context.workspaceId,key);
      if(results.length>100)businessFail('ai_action_update_ambiguous');
      return results;
    },
    applyControlledUpdate(unit,input){
      assertUnitOfWork(unit,database,context);
      const row=current(input);
      if(row.status!=='active')businessFail('action_not_active');
      if(input.transition!==undefined){
        if(!['done','cancelled'].includes(input.transition))businessFail('invalid_status');
        return updateRow(unit,row,{status:input.transition,completed_at:input.transition==='done'?now():null});
      }
      projects.assertAcceptsMembers({id:row.project_id});
      const title=input.title===undefined?row.title:rule(()=>cleanActionTitle(input.title));
      if(!title||title.length>240)businessFail('invalid_title');
      const priority=input.priority??row.priority;
      rule(()=>validateActionPriority(priority));
      const due_date=input.dueDate===undefined?row.due_date:rule(()=>normalizeDueDate(input.dueDate));
      return updateRow(unit,row,{title,priority,due_date,completed_at:null});
    },
    // Public owner read used by the metadata-only Tool; matches Local batch
    // semantics, including links to trashed/cancelled Actions.
    hasForContent({ contentItemId }) {
      assertCloudContext(context, database);
      return relations.count([eq('content_item_id', validateId(contentItemId))]) > 0;
    },
    list(input = {}) {
      if (input.status !== undefined && !statuses.includes(input.status)) businessFail('invalid_status');
      if (input.trashOnly !== undefined && typeof input.trashOnly !== 'boolean') businessFail('invalid_request');
      const selectedProject = projectId(input.projectId);
      if (selectedProject !== undefined && selectedProject !== null && !projects.get({ id: selectedProject })) businessFail('not_found');
      const trash = input.trashOnly === true;
      const page = keysetInput(input, [context.workspaceId, 'actions', trash ? 'trash' : 'live', input.status ?? null, selectedProject === undefined ? ['all'] : selectedProject, trash ? 'trashed_desc_id_desc' : 'priority_due_created_id'], trash ? 2 : 5);
      const filters = [{ column: 'trashed_at', op: trash ? 'notNull' : 'isNull' }];
      let where = 'a.workspace_id=? AND a.trashed_at IS ' + (trash ? 'NOT NULL' : 'NULL');
      const params = [context.workspaceId];
      if (input.status !== undefined) { filters.push(eq('status', input.status)); where += ' AND a.status=?'; params.push(input.status); }
      if (selectedProject !== undefined) {
        filters.push(selectedProject === null ? { column: 'project_id', op: 'isNull' } : eq('project_id', selectedProject));
        where += selectedProject === null ? ' AND a.project_id IS NULL' : ' AND a.project_id=?';
        if (selectedProject !== null) params.push(selectedProject);
      }
      const total = rows.count(filters);
      if (page.cursor) {
        const v = page.cursor;
        if (trash) {
          if (v.some(value => typeof value !== 'string')) businessFail('invalid_pagination');
          where += ' AND (a.trashed_at<? OR (a.trashed_at=? AND a.id<?))'; params.push(v[0], v[0], v[1]);
        } else {
          if (!Number.isInteger(v[0]) || v[0] < 0 || v[0] > 2 || ![0, 1].includes(v[1]) || v.slice(2).some(value => typeof value !== 'string')) businessFail('invalid_pagination');
          where += ` AND (${rank}>? OR (${rank}=? AND (a.due_date IS NULL)>?) OR (${rank}=? AND (a.due_date IS NULL)=? AND coalesce(a.due_date,'')>?) OR (${rank}=? AND (a.due_date IS NULL)=? AND coalesce(a.due_date,'')=? AND (a.created_at<? OR (a.created_at=? AND a.id<?))))`;
          params.push(v[0], v[0], v[1], v[0], v[1], v[2], v[0], v[1], v[2], v[3], v[3], v[4]);
        }
      }
      const order = trash ? 'a.trashed_at DESC,a.id DESC' : `${rank},a.due_date IS NULL,a.due_date,a.created_at DESC,a.id DESC`;
      assertCloudContext(context, database);
      const items = database.prepare(`SELECT ${columns},COUNT(link.content_item_id) AS source_count FROM actions a LEFT JOIN action_content_items link ON link.workspace_id=a.workspace_id AND link.action_id=a.id WHERE ${where} GROUP BY a.id ORDER BY ${order} LIMIT ?`).all(...params, page.limit + 1);
      return keysetPage(items, total, page, trash ? row => [row.trashed_at, row.id] : tuple, row => project(row, row.source_count));
    },
    create(unit, input) {
      assertUnitOfWork(unit, database, context);
      const values = fields(input);
      if (input.draft !== undefined && typeof input.draft !== 'boolean') businessFail('invalid_request');
      const ids = contentIds(input.contentItemIds);
      if (input.draft) rule(() => assertDraftContentLimit(ids));
      const content = available(ids);
      const selectedProject = rule(() => inferActionProjectId(content, projectId(input.projectId)));
      projects.assertAcceptsMembers({ id: selectedProject });
      const id = createId(); const timestamp = now();
      rows.insert(unit, { id, ...values, status: input.draft === true ? 'draft' : 'active', project_id: selectedProject ?? null, completed_at: null, trashed_at: null, revision: 1, sort_order: 0, created_at: timestamp, updated_at: timestamp });
      insertLinks(unit, id, ids, timestamp);
      return get({ id });
    },
    update(unit, input) {
      assertUnitOfWork(unit, database, context);
      const row = current(input); const values = fields(input); const selectedProject = projectId(input.projectId);
      if (selectedProject === undefined) businessFail('invalid_request');
      projects.assertAcceptsMembers({ id: selectedProject });
      return updateRow(unit, row, { ...values, project_id: selectedProject });
    },
    status(unit, input) {
      assertUnitOfWork(unit, database, context);
      const row = current(input);
      rule(() => assertActionStatusMutable(row.status));
      if (!['active', 'done', 'cancelled', 'archived'].includes(input.status)) businessFail('invalid_status');
      return updateRow(unit, row, { status: input.status, completed_at: input.status === 'done' ? now() : null });
    },
    confirm(unit, input) {
      assertUnitOfWork(unit, database, context);
      const row = current(input); rule(() => assertDraftAction(row.status));
      return updateRow(unit, row, { status: 'active', completed_at: null });
    },
    reject(unit, input) {
      assertUnitOfWork(unit, database, context);
      const row = current(input); rule(() => assertDraftAction(row.status));
      return updateRow(unit, row, { trashed_at: now() });
    },
    trash(unit, input) {
      assertUnitOfWork(unit, database, context);
      return updateRow(unit, current(input), { trashed_at: now() });
    },
    restore(unit, input) {
      assertUnitOfWork(unit, database, context);
      const row = current(input, true); if (!row.trashed_at) businessFail('not_trashed');
      let selectedProject = row.project_id;
      if (selectedProject) {
        const destination = projects.get({ id: selectedProject });
        if (!destination || destination.trashed_at || destination.archived_at) selectedProject = null;
      }
      return updateRow(unit, row, { project_id: selectedProject, trashed_at: null }, { trashed: true });
    },
    replaceLinks(unit, input) {
      assertUnitOfWork(unit, database, context);
      const row = current(input); const ids = contentIds(input.contentItemIds);
      available(ids);
      const currentIds = links(row.id);
      const desired = new Set(ids);
      const alreadyLinked = new Set(currentIds);
      let retained = 0;
      for (const id of currentIds) {
        if (desired.has(id)) continue;
        // Hidden sources are outside the picker's selection and survive restoration.
        if (!inbox.isVisible({ id })) { retained++; continue; }
        relations.delete(unit, [eq('action_id', row.id), eq('content_item_id', id)]);
      }
      if (retained + ids.length > 100) businessFail('too_many_content_items');
      insertLinks(unit, row.id, ids.filter(id => !alreadyLinked.has(id)), now());
      return updateRow(unit, row, {});
    },
  });
}