// Offline owner-approved migration mapping. Never invoked by HTTP or a job runner.
export const historyTables = Object.freeze(['automation_runs','automation_run_inputs','automation_run_outputs','automation_run_tags','ai_threads','ai_messages','ai_runs','ai_document_reads','ai_message_sources','ai_message_action_drafts','ai_action_update_proposals','ai_action_disambiguations','ai_action_disambiguation_candidates','ai_tool_run_proposals','ai_message_activities']);
export const businessTables = Object.freeze(['projects','folders','tags','file_blobs','content_items','file_assets','file_versions','actions','action_content_items','content_item_tags','action_tags',...historyTables,'file_write_operations','blob_gc_queue']);
const q = name => `"${name.replaceAll('"','""')}"`;
const fail = code => { throw new Error(code); };
export function targetTable(table) { return ({file_write_operations:'local_file_write_history',blob_gc_queue:'local_blob_gc_history'})[table] ?? table; }
export function assertTransferable(row) {
  if (Buffer.byteLength(JSON.stringify(row),'utf8') > 1024 * 1024) fail('import_row_exceeds_transfer_budget');
  function metadata(value, key = '') {
    if (/(?:password|api.?key|secret|cipher|authorization|cookie|owner.?token|process.?identity|staged.?path|absolute.?path|workspace.?root)/iu.test(key)) fail('import_metadata_has_execution_authority');
    if (typeof value === 'string' && (/^[a-z]:[\\/]/iu.test(value) || /^\\\\/u.test(value) || /^\/(?:tmp|home|Users|var|etc|mnt|root|data)\//u.test(value))) fail('import_metadata_has_absolute_path');
    if (Array.isArray(value)) value.forEach(item => metadata(item));
    else if (value && typeof value === 'object') for (const [name,item] of Object.entries(value)) metadata(item,name);
  }
  for (const [key,value] of Object.entries(row)) if (key.endsWith('_json') && value !== null) { let parsed; try { parsed=JSON.parse(value); } catch { fail('import_history_json_invalid'); } metadata(parsed); }
}
export function mapLocalRow(table, row, workspaceId, receiptId, source) {
  const result = {...row,workspace_id:workspaceId};
  if (table === 'content_items') { result.legacy_tags_text=result.tags; delete result.tags; }
  if (table === 'file_blobs') { result.local_created_at=row.created_at; result.created_at=Date.parse(row.created_at); result.unreferenced_since=null; if (!Number.isSafeInteger(result.created_at) || new Date(result.created_at).toISOString() !== row.created_at) fail('import_blob_timestamp_invalid'); }
  if (table === 'file_assets') { const owners=source.prepare('SELECT id FROM content_items WHERE file_asset_id=?').all(row.id); if(owners.length!==1)fail('import_file_owner_invalid'); result.content_item_id=owners[0].id; }
  if (table === 'file_versions') { result.file_name=result.original_name; result.mime_type=result.declared_mime_type; delete result.original_name; delete result.declared_mime_type; result.text_metadata=null; }
  if (historyTables.includes(table) || ['file_write_operations','blob_gc_queue'].includes(table)) result.import_receipt_id=receiptId;
  // Journals stay server-only. All data that may reach devices has a bounded row.
  if (!['file_write_operations','blob_gc_queue'].includes(table)) assertTransferable(result);
  return result;
}
export function insertLocalHistory(source, target, {workspaceId,receiptId}) {
  const imported=[];
  for(const table of businessTables){
    const destination=targetTable(table), columns=new Set(target.prepare(`PRAGMA table_info(${q(destination)})`).all().map(row=>row.name));
    let count=0;
    for(const row of source.prepare(`SELECT * FROM ${q(table)}`).iterate()){
      const mapped=mapLocalRow(table,row,workspaceId,receiptId,source), fields=Object.keys(mapped);
      if(fields.some(field=>!columns.has(field)))fail('import_unmapped_column');
      try { target.prepare(`INSERT INTO ${q(destination)} (${fields.map(q).join(',')}) VALUES (${fields.map(()=>'?').join(',')})`).run(...fields.map(field=>mapped[field])); }
      catch(error){throw new Error('import_identity_name_or_constraint_conflict',{cause:error});}
      count++;
    }
    imported.push({sourceTable:table,targetTable:destination,rows:count});
  }
  return imported;
}
export function verifyLocalHistory(source,target,{workspaceId,receiptId}) {
  for(const table of businessTables){
    const destination=targetTable(table), primary=source.prepare(`PRAGMA table_info(${q(table)})`).all().filter(row=>row.pk).sort((a,b)=>a.pk-b.pk).map(row=>row.name);
    for(const row of source.prepare(`SELECT * FROM ${q(table)}`).iterate()){
      const expected=mapLocalRow(table,row,workspaceId,receiptId,source);
      const actual=target.prepare(`SELECT * FROM ${q(destination)} WHERE workspace_id=? AND ${primary.map(field=>`${q(field)} IS ?`).join(' AND ')}`).get(workspaceId,...primary.map(field=>row[field]));
      if(!actual || Object.keys(expected).some(field=>actual[field]!==expected[field]))fail('import_field_verification_failed');
    }
  }
  if(target.prepare('PRAGMA foreign_key_check').all().length || target.prepare('PRAGMA integrity_check').get().integrity_check!=='ok')fail('import_target_integrity_failed');
}
