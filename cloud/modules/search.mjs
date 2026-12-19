import { assertCloudContext } from '../identity/identity.mjs';
import { normalizeKey } from '../../src/platform/shared/normalization-rules.mjs';
import { DomainError, keysetInput, keysetPage, validateId } from './common.mjs';

const normalizedConnections = new WeakSet();
const allowedTypes = Object.freeze(['action', 'automation', 'content', 'folder', 'project']);
const fields = Object.freeze(['id', 'type', 'title', 'status', 'project_id', 'folder_id', 'updated_at', 'revision']);
const escapeLike = value => value.replace(/[\\%_]/gu, character => '\\' + character);
const reject = () => { throw new DomainError('invalid_search'); };

/** Search owns only this metadata read model; all product writes use owner services. */
export function createSearchService(database, context, _services = {}) {
  assertCloudContext(context, database);
  if (!normalizedConnections.has(database)) {
    database.function('eremite_normalize_key', { deterministic: true }, value => typeof value === 'string' ? normalizeKey(value) : '');
    normalizedConnections.add(database);
  }

  const history = database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='automation_runs'").get();
  const typesForSchema = history ? allowedTypes : allowedTypes.filter(type => type !== 'automation');
  return Object.freeze({
    search(input = {}) {
      // A factory/context cannot retain authorization after revocation or FK loss.
      assertCloudContext(context, database);
      if (!input || Array.isArray(input) || Object.getPrototypeOf(input) !== Object.prototype
        || Object.keys(input).some(key => !['query', 'types', 'projectId', 'folderId', 'tagId', 'limit', 'cursor'].includes(key))) reject();
      if (typeof input.query !== 'string' || input.query.length > 500 || /[\u0000-\u001f\u007f]/u.test(input.query)) reject();
      const query = normalizeKey(input.query);
      const types = input.types === undefined ? typesForSchema : input.types;
      if (!Array.isArray(types) || !types.length || types.length > typesForSchema.length || types.some(type => !typesForSchema.includes(type)) || new Set(types).size !== types.length) reject();
      const selectedTypes = [...types].sort();
      const projectId = input.projectId === undefined ? null : validateId(input.projectId);
      const folderId = input.folderId === undefined ? null : validateId(input.folderId);
      if (folderId && !projectId) reject();
      const tagId = input.tagId === undefined ? null : validateId(input.tagId);
      // A referenced object must belong to this Workspace even when the query
      // would match nothing. Public owner services resolve references when
      // composed; the standalone read model has only fixed scoped metadata
      // existence reads, never an implicit Local service/database fallback.
      if (projectId) {
        const project = _services.projects
          ? _services.projects.get({ id: projectId })
          : database.prepare('SELECT id FROM projects WHERE workspace_id=? AND id=?').get(context.workspaceId, projectId);
        if (!project) throw new DomainError('not_found');
      }
      if (folderId) {
        const folder = _services.folders
          ? _services.folders.isAvailable({ id: folderId, projectId })
          : database.prepare('SELECT id FROM folders WHERE workspace_id=? AND project_id=? AND id=? AND trashed_at IS NULL').get(context.workspaceId, projectId, folderId);
        if (!folder) throw new DomainError('not_found');
      }
      if (tagId) {
        const tag = _services.tags
          ? _services.tags.get({ id: tagId })
          : database.prepare('SELECT id FROM tags WHERE workspace_id=? AND id=?').get(context.workspaceId, tagId);
        if (!tag) throw new DomainError('not_found');
      }
      const page = keysetInput(input, { module: 'search', version: 1, workspaceId: context.workspaceId, query, types: selectedTypes, projectId, folderId, tagId, order: 'updated-desc-id-desc-type-asc' }, 3);
      if (page.cursor && (page.cursor.some(value => typeof value !== 'string') || !typesForSchema.includes(page.cursor[2]))) throw new DomainError('invalid_pagination');
      // Local's empty search has no results unless a Tag supplies the predicate.
      if (!query && !tagId) return { items: [], total: 0, nextCursor: null };

      // Every recursive branch, source and association scopes Workspace before
      // matching, UNION, count, ordering or pagination. No depth limit hides a
      // valid arbitrary-depth Folder tree. Archived Projects retain Local's read
      // semantics; inherited Folder trash suppresses Folder/Content results.
      const cte = `WITH RECURSIVE available_folders(id,project_id) AS (
        SELECT id,project_id FROM folders WHERE workspace_id=? AND parent_id IS NULL AND trashed_at IS NULL
        UNION ALL
        SELECT child.id,child.project_id FROM folders child JOIN available_folders parent ON child.parent_id=parent.id AND child.project_id=parent.project_id
          WHERE child.workspace_id=? AND child.trashed_at IS NULL
      ), folder_scope(id) AS (
        SELECT id FROM available_folders WHERE id=? AND project_id=?
        UNION ALL
        SELECT child.id FROM folders child JOIN folder_scope root ON child.parent_id=root.id
          WHERE child.workspace_id=? AND child.project_id=? AND child.trashed_at IS NULL
      ), candidates AS (`;
      const params = [context.workspaceId, context.workspaceId, folderId, projectId, context.workspaceId, projectId];
      const branches = [];
      const match = (expression, branchParams, plain = expression, noTags = '1=1') => {
        if (!query) return '1=1';
        const pattern = '%' + escapeLike(query) + '%';
        branchParams.push(pattern, pattern);
        // A printable-ASCII prefix hit survives NFKC/whitespace folding and
        // appending space-separated Tags: the trimmed query has no edge spaces.
        // A miss is final only when that prefix has canonical whitespace and
        // no Tags. Every other case retains the exact shared Unicode normalizer.
        // Check NUL explicitly because SQLite GLOB sees only its prefix.
        const ascii = `(${plain} NOT GLOB '*[^ -~]*' AND instr(${plain},char(0))=0)`;
        return `CASE WHEN ${ascii} AND lower(${plain}) LIKE ? ESCAPE '\\' THEN 1 WHEN ${ascii} AND instr(${plain},'  ')=0 AND ${noTags} THEN 0 ELSE eremite_normalize_key(${expression}) LIKE ? ESCAPE '\\' END`;
      };

      const add = (sql, values) => { branches.push(sql); params.push(...values); };

      if (selectedTypes.includes('content')) {
        const values = [context.workspaceId];
        const plain = `ci.title || ' ' || COALESCE(ci.source_url,'') || ' ' || ci.status || ' ' || ci.kind`;
        const metadata = `ci.title || ' ' || COALESCE(ci.source_url,'') || ' ' || ci.status || ' ' || ci.kind || ' ' || COALESCE((SELECT group_concat(t.name,' ') FROM content_item_tags ct JOIN tags t ON t.workspace_id=ct.workspace_id AND t.id=ct.tag_id WHERE ct.workspace_id=ci.workspace_id AND ct.content_item_id=ci.id),'')`;
        let where = `ci.workspace_id=? AND ci.trashed_at IS NULL AND (ci.folder_id IS NULL OR ci.folder_id IN (SELECT id FROM available_folders)) AND ${match(metadata, values, plain, 'NOT EXISTS (SELECT 1 FROM content_item_tags ct WHERE ct.workspace_id=ci.workspace_id AND ct.content_item_id=ci.id)')}`;
        if (projectId) { where += ' AND ci.project_id=?'; values.push(projectId); }
        if (folderId) where += ' AND ci.folder_id IN (SELECT id FROM folder_scope)';
        if (tagId) { where += ' AND EXISTS (SELECT 1 FROM content_item_tags ct WHERE ct.workspace_id=ci.workspace_id AND ct.content_item_id=ci.id AND ct.tag_id=?)'; values.push(tagId); }
        add(`SELECT ci.id,'content' AS type,ci.title,ci.status,ci.project_id,ci.folder_id,ci.updated_at,ci.revision FROM content_items ci WHERE ${where}`, values);
      }
      if (selectedTypes.includes('action') && !folderId) {
        const values = [context.workspaceId];
        const plain = `a.title || ' ' || a.status || ' ' || a.priority || ' ' || COALESCE(a.due_date,'')`;
        const metadata = `a.title || ' ' || a.status || ' ' || a.priority || ' ' || COALESCE(a.due_date,'') || ' ' || COALESCE((SELECT group_concat(t.name,' ') FROM action_tags at JOIN tags t ON t.workspace_id=at.workspace_id AND t.id=at.tag_id WHERE at.workspace_id=a.workspace_id AND at.action_id=a.id),'')`;
        let where = `a.workspace_id=? AND a.trashed_at IS NULL AND ${match(metadata, values, plain, 'NOT EXISTS (SELECT 1 FROM action_tags at WHERE at.workspace_id=a.workspace_id AND at.action_id=a.id)')}`;
        if (projectId) { where += ' AND a.project_id=?'; values.push(projectId); }
        if (tagId) { where += ' AND EXISTS (SELECT 1 FROM action_tags at WHERE at.workspace_id=a.workspace_id AND at.action_id=a.id AND at.tag_id=?)'; values.push(tagId); }
        add(`SELECT a.id,'action' AS type,a.title,a.status,a.project_id,NULL AS folder_id,a.updated_at,a.revision FROM actions a WHERE ${where}`, values);
      }
      if (selectedTypes.includes('automation') && !folderId) {
        const values = [context.workspaceId];
        const title = "COALESCE(r.target_name_snapshot,r.automation_key)";
        const metadata = title + " || ' ' || r.status || ' ' || COALESCE(r.input_summary,'') || ' ' || COALESCE(r.output_summary,'')";
        let where = `r.workspace_id=? AND r.trashed_at IS NULL AND ${match(metadata, values)}`;
        if (projectId) { where += ' AND r.project_id=?'; values.push(projectId); }
        if (tagId) { where += ' AND EXISTS (SELECT 1 FROM automation_run_tags rt WHERE rt.workspace_id=r.workspace_id AND rt.automation_run_id=r.id AND rt.tag_id=?)'; values.push(tagId); }
        add(`SELECT r.id,'automation' AS type,${title} AS title,r.status,r.project_id,NULL AS folder_id,r.created_at AS updated_at,r.revision FROM automation_runs r WHERE ${where}`, values);
      }
      // Projects/Folders have no Tag association in the Local read contract.
      if (selectedTypes.includes('project') && !projectId && !tagId) {
        const values = [context.workspaceId];
        add(`SELECT p.id,'project' AS type,p.name AS title,CASE WHEN p.archived_at IS NULL THEN 'active' ELSE 'archived' END AS status,p.id AS project_id,NULL AS folder_id,p.updated_at,p.revision FROM projects p WHERE p.workspace_id=? AND p.trashed_at IS NULL AND ${match("p.name || ' ' || p.description", values)}`, values);
      }
      if (selectedTypes.includes('folder') && !tagId) {
        const values = [context.workspaceId];
        let where = `f.workspace_id=? AND f.id IN (SELECT id FROM available_folders) AND ${match('f.name', values)}`;
        if (projectId) { where += ' AND f.project_id=?'; values.push(projectId); }
        if (folderId) { where += ' AND f.id IN (SELECT id FROM folder_scope) AND f.id<>?'; values.push(folderId); }
        add(`SELECT f.id,'folder' AS type,f.name AS title,'active' AS status,f.project_id,f.id AS folder_id,f.updated_at,f.revision FROM folders f WHERE ${where}`, values);
      }
      if (!branches.length) return { items: [], total: 0, nextCursor: null };
      const source = cte + branches.join('\nUNION ALL\n') + ')';
      const total = database.prepare(source + ' SELECT COUNT(*) AS total FROM candidates').get(...params).total;
      const cursorParams = [];
      let after = '';
      if (page.cursor) {
        const [updated, id, type] = page.cursor;
        after = ' WHERE updated_at < ? OR (updated_at = ? AND id < ?) OR (updated_at = ? AND id = ? AND type > ?)';
        cursorParams.push(updated, updated, id, updated, id, type);
      }
      const rows = database.prepare(source + ` SELECT ${fields.join(',')} FROM candidates${after} ORDER BY updated_at DESC,id DESC,type ASC LIMIT ?`).all(...params, ...cursorParams, page.limit + 1);
      return keysetPage(rows, total, page, row => [row.updated_at, row.id, row.type], row => Object.fromEntries(fields.map(field => [field, row[field]])));
    },
  });
}
