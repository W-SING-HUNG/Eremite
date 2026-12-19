import { assertCloudContext } from '../identity/identity.mjs';
import { createWorkspaceRepository, assertUnitOfWork } from '../runtime/workspace.mjs';
import { TagError, cleanName } from '../../src/modules/tags/rules.mjs';
import { normalizeKey } from '../../src/platform/shared/normalization-rules.mjs';
import { DomainError, businessFail, validateId, validateRevision, now, createId, eq, keysetInput, keysetPage } from './common.mjs';

const columns = 'tag.id,tag.name,tag.name_key,tag.color,tag.revision,tag.created_at,tag.updated_at';
function name(value) {
  if (typeof value !== 'string') businessFail('invalid_name');
  try { return cleanName(value); } catch (failure) { if (failure instanceof TagError) throw new DomainError(failure.code); throw failure; }
}
function color(value) {
  if (value !== undefined && value !== null && (typeof value !== 'string' || value.length > 128)) businessFail('invalid_color');
  return value?.trim() || null;
}
function projection(row) { return { id: row.id, name: row.name, name_key: row.name_key, color: row.color, revision: row.revision, created_at: row.created_at, updated_at: row.updated_at }; }
function constraint(failure) {
  if (failure instanceof Error && /UNIQUE constraint failed: tags\.(?:workspace_id|name_key)/u.test(failure.message)) throw new DomainError('name_conflict', 409);
  throw failure;
}

/** Tags owns both association tables; target visibility is resolved by target owner services. */
export function createTagsService(database, context, { inbox, actions }) {
  const rows = createWorkspaceRepository(database, context, 'tags', 'tags');
  const content = createWorkspaceRepository(database, context, 'tags', 'content_item_tags');
  const action = createWorkspaceRepository(database, context, 'tags', 'action_tags');
  const history = database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='automation_run_tags'").get();
  function owned(id) { const row = rows.get(validateId(id)); if (!row) businessFail('not_found'); return row; }
  function get({ id }) { return projection(owned(id)); }
  function association(type) {
    if (type === 'content') return { repository: content, table: 'content_item_tags', column: 'content_item_id', target: inbox };
    if (type === 'action') return { repository: action, table: 'action_tags', column: 'action_id', target: actions };
    businessFail('invalid_object_type');
  }
  function target(input) {
    const relation = association(input.type);
    relation.target.requireLive({ id: validateId(input.objectId) });
    return relation;
  }
  function unique(nameKey, exceptId) {
    const filters = [eq('name_key', nameKey)];
    if (exceptId !== undefined) filters.push({ column: 'id', op: 'ne', value: exceptId });
    if (rows.count(filters)) throw new DomainError('name_conflict', 409);
  }
  function usage(row) {
    return { ...projection(row), content_count: content.count([eq('tag_id', row.id)]), action_count: action.count([eq('tag_id', row.id)]), run_count: history ? database.prepare('SELECT count(*) n FROM automation_run_tags WHERE workspace_id=? AND tag_id=?').get(context.workspaceId, row.id).n : 0 };
  }
  function create(unit, input) {
    assertUnitOfWork(unit, database, context);
    const value = name(input?.name);
    const key = normalizeKey(value);
    const selectedColor = color(input.color);
    unique(key);
    const id = createId();
    const timestamp = now();
    try {
      rows.insert(unit, { id, name: value, name_key: key, color: selectedColor, revision: 1, created_at: timestamp, updated_at: timestamp });
    } catch (failure) { constraint(failure); }
    return get({ id });
  }

  function setByNames(unit, input) {
    assertUnitOfWork(unit, database, context);
    const relation = target(input);
    if (!Array.isArray(input.names) || input.names.length > 256 || !Array.isArray(input.observedTags) || input.observedTags.length > 256)
      businessFail('invalid_request');
    const filters = [eq(relation.column, input.objectId)];
    const prior = database.prepare(`SELECT tag.id,tag.revision FROM tags tag JOIN ${relation.table} assoc
      ON assoc.workspace_id=tag.workspace_id AND assoc.tag_id=tag.id
      WHERE tag.workspace_id=? AND assoc.${relation.column}=?`).all(context.workspaceId, input.objectId);
    const observed = new Map(input.observedTags.map(({ id, expectedRevision }) => [validateId(id), validateRevision(expectedRevision)]));
    if (prior.length !== observed.size || prior.some(({ id, revision }) => observed.get(id) !== revision))
      businessFail('revision_conflict');
    const cleaned = new Map();
    for (const value of input.names) {
      const cleanedName = name(value);
      cleaned.set(normalizeKey(cleanedName), cleanedName);
    }
    const wanted = new Set();
    for (const [key, value] of cleaned) {
      const existing = rows.list({ filters: [eq('name_key', key)], limit: 1 })[0];
      wanted.add((existing ?? create(unit, { name: value })).id);
    }
    for (const { id } of prior) {
      if (!wanted.has(id)) relation.repository.delete(unit, [...filters, eq('tag_id', id)]);
    }
    const existing = new Set(prior.map(row => row.id));
    for (const id of wanted) {
      if (!existing.has(id)) relation.repository.insert(unit, { [relation.column]: input.objectId, tag_id: id, created_at: now() });
    }
    return { updated: true };
  }

  return Object.freeze({
    get, create, setByNames,
    list(input = {}) {
      const page = keysetInput(input, [context.workspaceId, 'tags', 'name_key_id_asc']);
      if (page.cursor?.some(value => typeof value !== 'string')) businessFail('invalid_pagination');
      const total = rows.count();
      const cursor = page.cursor ? ' AND (tag.name_key>? OR (tag.name_key=? AND tag.id>?))' : '';
      const params = page.cursor ? [page.cursor[0], page.cursor[0], page.cursor[1]] : [];
      assertCloudContext(context, database);
      const items = database.prepare(`SELECT ${columns} FROM tags tag WHERE tag.workspace_id=?${cursor} ORDER BY tag.name_key,tag.id LIMIT ?`).all(context.workspaceId, ...params, page.limit + 1);
      return keysetPage(items, total, page, row => [row.name_key, row.id], usage);
    },
    rename(unit, input) {
      assertUnitOfWork(unit, database, context);
      const row = owned(input.id); validateRevision(input.expectedRevision);
      if (row.revision !== input.expectedRevision) businessFail('revision_conflict');
      const value = name(input.name); const key = normalizeKey(value); const selectedColor = color(input.color); unique(key, row.id);
      try {
        const result = rows.update(unit, { name: value, name_key: key, color: selectedColor, revision: row.revision + 1, updated_at: now() }, [eq('id', row.id), eq('revision', row.revision)]);
        if (Number(result.changes) !== 1) businessFail('revision_conflict');
      } catch (failure) { constraint(failure); }
      // Cloud search reads the normalized Tags association source; no Local compatibility text is written.
      return get({ id: row.id });
    },
    merge(unit, input) {
      assertUnitOfWork(unit, database, context);
      if (input.sourceId === input.targetId) businessFail('not_found');
      const source = owned(input.sourceId);
      const target = owned(input.targetId);
      validateRevision(input.expectedSourceRevision);
      validateRevision(input.expectedTargetRevision);
      if (source.revision !== input.expectedSourceRevision || target.revision !== input.expectedTargetRevision) businessFail('revision_conflict');
      const associations = [
        ['content_item_tags', 'content_item_id', false],
        ['action_tags', 'action_id', false],
        ...(history ? [['automation_run_tags', 'automation_run_id', true]] : []),
      ];
      for (const [table, key, imported] of associations) {
        const provenance = imported ? ',import_receipt_id' : '';
        database.prepare(`INSERT INTO ${table}(workspace_id,${key},tag_id,created_at${provenance})
          SELECT workspace_id,${key},?,created_at${provenance} FROM ${table} WHERE workspace_id=? AND tag_id=?
          ON CONFLICT(workspace_id,${key},tag_id) DO NOTHING`).run(target.id, context.workspaceId, source.id);
      }
      rows.update(unit, { revision: target.revision + 1, updated_at: now() }, [eq('id', target.id)]);
      rows.delete(unit, [eq('id', source.id)]);
      return get({ id: target.id });
    },
    delete(unit, input) {
      assertUnitOfWork(unit, database, context);
      const row = owned(input.id);
      if (input.expectedRevision !== undefined && row.revision !== validateRevision(input.expectedRevision)) businessFail('revision_conflict');
      rows.delete(unit, [eq('id', row.id)]);
      return { deleted: true };
    },
    assign(unit, input) {
      assertUnitOfWork(unit, database, context);
      const tag = owned(input.tagId); const relation = target(input);
      const filters = [eq(relation.column, input.objectId), eq('tag_id', tag.id)];
      if (!relation.repository.count(filters)) relation.repository.insert(unit, { [relation.column]: input.objectId, tag_id: tag.id, created_at: now() });
      return { assigned: true };
    },
    remove(unit, input) {
      assertUnitOfWork(unit, database, context);
      const tag = owned(input.tagId); const relation = target(input);
      relation.repository.delete(unit, [eq(relation.column, input.objectId), eq('tag_id', tag.id)]);
      return { removed: true };
    },
    forObject(input) {
      const relation = target(input);
      assertCloudContext(context, database);
      return database.prepare(`SELECT ${columns} FROM tags tag JOIN ${relation.table} relation ON relation.workspace_id=tag.workspace_id AND relation.tag_id=tag.id WHERE tag.workspace_id=? AND relation.workspace_id=? AND relation.${relation.column}=? ORDER BY tag.name_key,tag.id`).all(context.workspaceId, context.workspaceId, input.objectId).map(projection);
    },
  });
}