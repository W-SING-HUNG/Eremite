import conversions from '../../src/modules/automations/tools/file-converter/accepted-capabilities.json' with { type: 'json' };
import pdf from '../../src/modules/automations/tools/pdf-tools/accepted-capabilities.json' with { type: 'json' };
import { inferNativeConversionSource, isNativePdf } from '../../src/modules/automations/tools/native-format-policy.mjs';

const normalize = value => String(value ?? '').normalize('NFKC').trim().toLowerCase();

// Options are derived from the authenticated replica for presentation only.
// The Host revalidates every selected version and destination at execution.
export function nativeToolOptions(state, params) {
  const toolId = params.get('toolId');
  if (![pdf.toolId, conversions.toolId].includes(toolId)) {
    throw Object.assign(new Error('native_tool_selection_invalid'), { code: 'native_tool_selection_invalid', status: 400 });
  }
  const values = Object.values(state.rows ?? {});
  const list = table => values.filter(value => value.table === table).map(value => value.row);
  const assets = new Map(list('file_assets').map(row => [row.content_item_id, row.current_version_id]));
  const versions = new Map(list('file_versions').map(row => [row.id, row]));
  const blobs = new Map(list('file_blobs').map(row => [row.id, row]));
  const folders = new Map(list('folders').map(row => [row.id, row]));
  const projects = new Map(list('projects').map(row => [row.id, row]));
  const query = normalize(params.get('q'));
  const constrained = params.get('constrainProject') === '1', projectId = params.get('projectId') || null;
  const scope = id => {
    const names = [], seen = new Set();
    while (id) {
      const row = folders.get(id);
      if (!row || row.trashed_at || seen.has(id)) return null;
      seen.add(id); names.unshift(row.name); id = row.parent_id;
    }
    return names.join(' / ');
  };
  const items = list('content_items').flatMap(item => {
    if (item.kind !== 'file' || item.trashed_at || item.status === 'archived' || (constrained && item.project_id !== projectId) ||
        (item.project_id && (!projects.get(item.project_id) || projects.get(item.project_id).trashed_at || projects.get(item.project_id).archived_at)) ||
        scope(item.folder_id) === null) return [];
    const asset = versions.get(assets.get(item.id)), blob = asset && blobs.get(asset.blob_id);
    if (!blob || blob.byte_size < 1 || !normalize(item.title + ' ' + asset.file_name).includes(query)) return [];
    const value = { id: item.id, versionId: asset.id, title: item.title, project_id: item.project_id, folder_id: item.folder_id,
      originalName: asset.file_name, byteSize: blob.byte_size };
    if (toolId === pdf.toolId) return isNativePdf(asset.file_name, asset.mime_type) ? [value] : [];
    const sourceFormat = inferNativeConversionSource(asset.file_name, asset.mime_type);
    const options = conversions.conversions.filter(row => row.source === sourceFormat).map(row => row.id);
    return options.length ? [{ ...value, sourceFormat, conversions: options }] : [];
  }).sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id)).slice(0, 50);
  const destinationFolders = [...folders.values()].filter(row => projectId && row.project_id === projectId).flatMap(row => {
    const label = scope(row.id);
    return label === null ? [] : [{ id: row.id, path: label }];
  });
  return { items, destinationFolders };
}
