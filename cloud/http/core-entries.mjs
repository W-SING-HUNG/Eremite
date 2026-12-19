const read = (owner, operation, fields, run) => ({ method: 'GET', path: '/api/core/' + owner + '/' + operation, identity: true, csrf: false, kind: 'core', fields, run });
const write = (owner, operation, fields, run, recent = false) => ({ method: 'POST', path: '/api/core/' + owner + '/' + operation, identity: true, csrf: true, kind: 'core', fields, run, recent });
const page = { limit: 'integer?', cursor: 'string?' };
const row = { id: 'id', expectedRevision: 'integer' };
const project = { name: 'string', description: 'string?', color: 'string?' };
const location = { projectId: 'id|null?', folderId: 'id|null?' };
const action = { title: 'string', priority: 'string', dueDate: 'string?', projectId: 'id|null?' };
export const coreEntries = Object.freeze([
    read('projects', 'list', { ...page, includeArchived: 'boolean?', trashOnly: 'boolean?' }, (s, i) => s.projects.list(i)),
    read('projects', 'get', { id: 'id' }, (s, i) => s.projects.get(i)),
    write('projects', 'create', project, (s, u, i) => s.projects.create(u, i)),
    write('projects', 'update', { ...row, ...project }, (s, u, i) => s.projects.update(u, i)),
    write('projects', 'pin', { ...row, pinned: 'boolean' }, (s, u, i) => s.projects.pin(u, i)),
    write('projects', 'archive', row, (s, u, i) => s.projects.archive(u, i)),
    write('projects', 'unarchive', row, (s, u, i) => s.projects.unarchive(u, i)),
    write('projects', 'trash', row, (s, u, i) => s.projects.trash(u, i), true),
    write('projects', 'restore', row, (s, u, i) => s.projects.restore(u, i)),
    read('folders', 'list', { ...page, projectId: 'id', parentId: 'id|null?', trashOnly: 'boolean?' }, (s, i) => s.folders.list(i)),
    read('folders', 'get', { id: 'id' }, (s, i) => s.folders.get(i)),
    read('folders', 'breadcrumbs', { id: 'id' }, (s, i) => s.folders.breadcrumbs(i)),
    write('folders', 'create', { projectId: 'id', parentId: 'id|null?', name: 'string' }, (s, u, i) => s.folders.create(u, i)),
    write('folders', 'rename', { ...row, name: 'string' }, (s, u, i) => s.folders.rename(u, i)),
    write('folders', 'move', { ...row, targetProjectId: 'id', targetParentId: 'id|null?' }, (s, u, i) => s.folders.move(u, i)),
    write('folders', 'trash', row, (s, u, i) => s.folders.trash(u, i), true),
    write('folders', 'restore', row, (s, u, i) => s.folders.restore(u, i)),
    read('inbox', 'list', { ...page, ...location, status: 'string?', trashOnly: 'boolean?' }, (s, i) => s.inbox.list(i)),
    read('inbox', 'get', { id: 'id' }, (s, i) => s.inbox.get(i)),
    write('inbox', 'create', { title: 'string', url: 'string', clientId: 'id?', tagNames: 'tagNames?', ...location }, (s, u, i) => s.createLink(u, i)),
    write('inbox', 'update', { ...row, title: 'string', status: 'string' }, (s, u, i) => s.inbox.update(u, i)),
    write('inbox', 'process', row, (s, u, i) => s.inbox.process(u, i)),
    write('inbox', 'processWithNewAction', { ...row, ...action, projectId: 'id|null' }, (s, u, i) => s.processWithNewAction(u, i)),
    write('inbox', 'processWithLinkedDraft', { ...row, actionId: 'id', expectedActionRevision: 'integer' }, (s, u, i) => s.processWithLinkedDraft(u, i)),
    write('inbox', 'move', { ids: 'revisions', projectId: 'id|null', folderId: 'id|null' }, (s, u, i) => s.inbox.move(u, i)),
    write('inbox', 'processMany', { ids: 'revisions' }, (s, u, i) => s.inbox.processMany(u, i)),
    write('inbox', 'trashMany', { ids: 'revisions' }, (s, u, i) => s.inbox.trashMany(u, i), true),
    write('inbox', 'trash', row, (s, u, i) => s.inbox.trash(u, i), true),
    write('inbox', 'restore', row, (s, u, i) => s.inbox.restore(u, i)),
    read('actions', 'list', { ...page, status: 'string?', projectId: 'id|null?', trashOnly: 'boolean?' }, (s, i) => s.actions.list(i)),
    read('actions', 'get', { id: 'id' }, (s, i) => s.actions.get(i)),
    write('actions', 'create', { ...action, contentItemIds: 'ids?', draft: 'boolean?', tagNames: 'tagNames?' }, (s, u, i) => s.createAction(u, i)),
    write('actions', 'update', { ...row, ...action }, (s, u, i) => s.actions.update(u, i)),
    write('actions', 'status', { ...row, status: 'string' }, (s, u, i) => s.actions.status(u, i)),
    write('actions', 'confirm', row, (s, u, i) => s.actions.confirm(u, i)),
    write('actions', 'reject', row, (s, u, i) => s.actions.reject(u, i), true),
    write('actions', 'trash', row, (s, u, i) => s.actions.trash(u, i), true),
    write('actions', 'restore', row, (s, u, i) => s.actions.restore(u, i)),
    write('actions', 'replaceLinks', { ...row, contentItemIds: 'ids' }, (s, u, i) => s.actions.replaceLinks(u, i)),
    read('tags', 'list', page, (s, i) => s.tags.list(i)),
    read('tags', 'get', { id: 'id' }, (s, i) => s.tags.get(i)),
    read('tags', 'forObject', { type: 'string', objectId: 'id' }, (s, i) => s.tags.forObject(i)),
    write('tags', 'create', { name: 'string', color: 'string?' }, (s, u, i) => s.tags.create(u, i)),
    write('tags', 'rename', { ...row, name: 'string', color: 'string?' }, (s, u, i) => s.tags.rename(u, i)),
    write('tags', 'merge', { sourceId: 'id', expectedSourceRevision: 'integer', targetId: 'id', expectedTargetRevision: 'integer' }, (s, u, i) => s.tags.merge(u, i), true),
    write('tags', 'delete', { id: 'id', expectedRevision: 'integer?' }, (s, u, i) => s.tags.delete(u, i), true),
    write('tags', 'assign', { type: 'string', objectId: 'id', tagId: 'id' }, (s, u, i) => s.tags.assign(u, i)),
    write('tags', 'remove', { type: 'string', objectId: 'id', tagId: 'id' }, (s, u, i) => s.tags.remove(u, i)),
    write('tags', 'setByNames', { type: 'string', objectId: 'id', names: 'tagNames', observedTags: 'tagRevisions' }, (s, u, i) => s.tags.setByNames(u, i)),
    write('automation', 'restore', row, (s, u, i) => s.automation.restore(u, i)),
    read('search', 'search', { ...page, query: 'string', types: 'strings?', projectId: 'id?', folderId: 'id?', tagId: 'id?' }, (s, i) => s.search.search(i)),
].map(entry => Object.freeze({ ...entry, fields: Object.freeze(entry.fields) })));
const fail = () => { throw Object.assign(new Error('invalid_request'), { code: 'invalid_request', status: 400 }); };
function id(value) { return typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\u0000-\u0020\u007f]/u.test(value); }
export function parseCoreInput(entry, source, { query = false } = {}) {
    const input = {};
    const pairs = query ? [...source.entries()] : Object.entries(source);
    for (const [name, raw] of pairs) {
        if (!Object.hasOwn(entry.fields, name) || Object.hasOwn(input, name))
            fail();
        const declared = entry.fields[name];
        const type = declared.replace(/\?$/u, '');
        let value = raw;
        if (query) {
            if (type === 'boolean') {
                if (!['true', 'false'].includes(raw))
                    fail();
                value = raw === 'true';
            }
            else if (type === 'integer') {
                if (!/^[1-9][0-9]{0,8}$/u.test(raw))
                    fail();
                value = Number(raw);
            }
            else if (type === 'id|null' && raw === 'null')
                value = null;
            else if (type === 'strings')
                value = raw.split(',');
        }
        if (type === 'string' && (typeof value !== 'string' || value.length > 12000))
            fail();
        if (type === 'id' && !id(value))
            fail();
        if (type === 'id|null' && value !== null && !id(value))
            fail();
        if (type === 'boolean' && typeof value !== 'boolean')
            fail();
        if (type === 'integer' && (!Number.isSafeInteger(value) || value < 1 || value > 100000000))
            fail();
        if (type === 'strings' && (!Array.isArray(value) || value.length < 1 || value.length > 8 || value.some(item => typeof item !== 'string' || item.length > 40)))
            fail();
        if (type === 'ids' && (!Array.isArray(value) || value.length > 100 || value.some(item => !id(item))))
            fail();
        if (type === 'tagNames' && (!Array.isArray(value) || value.length > 256 || value.some(item => typeof item !== 'string' || item.length > 256)))
            fail();
        if ((type === 'revisions' || type === 'tagRevisions') && (!Array.isArray(value) || (type === 'revisions' && value.length < 1) || value.length > (type === 'revisions' ? 100 : 256) || value.some(item => !item || Object.keys(item).sort().join(',') !== 'expectedRevision,id' || !id(item.id) || !Number.isSafeInteger(item.expectedRevision) || item.expectedRevision < 1)))
            fail();
        input[name] = value;
    }
    for (const [name, type] of Object.entries(entry.fields))
        if (!type.endsWith('?') && !Object.hasOwn(input, name))
            fail();
    return input;
}
