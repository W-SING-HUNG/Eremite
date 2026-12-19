// Kept free of Next-specific hooks so the same React fields render from either host.
export function linkFields(h, { pending = false, showTags = false, autoFocus = false } = {}) {
  return [
    h('label', { key: 'url' }, '链接', h('input', { autoFocus, name: 'url', type: 'url', placeholder: 'https://', required: true, disabled: pending })),
    h('label', { key: 'title' }, '标题（可选）', h('input', { name: 'title', disabled: pending })),
    showTags && h('label', { key: 'tags' }, '标签（可选）', h('input', { name: 'tags', placeholder: '例如：参考, 重要', disabled: pending })),
  ];
}

export const contentStatusLabels = Object.freeze({ inbox: '新资料', processed: '已处理', archived: '已归档' });

export function contentRowMeta(h, item, location) {
  return [
    h('span', { className: 'location-text', title: location, key: 'location' }, location),
    h('span', { className: 'status-text', key: 'status' }, contentStatusLabels[item.status]),
    h('time', { key: 'updated' }, new Date(item.updated_at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })),
  ];
}

/** Next and the browser Workspace use the same Project form fields. */
export function projectFields(h, { pending = false, name = '', description = '', autoFocus = false } = {}) {
  return [
    h('label', { key: 'name' }, '名称', h('input', { name: 'name', defaultValue: name, autoFocus, required: true, maxLength: 120, disabled: pending })),
    h('label', { key: 'description' }, '用途说明（可选）', h('textarea', { name: 'description', defaultValue: description, maxLength: 2000, rows: 4, disabled: pending })),
  ];
}
