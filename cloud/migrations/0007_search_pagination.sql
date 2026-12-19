-- Additive Cloud read paths. Preserve scoped source ownership and all result
-- semantics; broad lists/searches need a page-order index without Project/status.
CREATE INDEX content_items_workspace_page ON content_items(workspace_id,trashed_at,updated_at DESC,id DESC);
CREATE INDEX actions_workspace_page ON actions(workspace_id,trashed_at,updated_at DESC,id DESC);

-- Native deterministic expression keys avoid rebuilding/scanning the same
-- ASCII metadata for every count row. Unicode and Tag-only matches retain the
-- shared normalizer; these keys never grant visibility or change source rows.
-- Keep the expressions identical to the fixed Search-owned read contracts.
CREATE INDEX content_items_search_metadata ON content_items(
 workspace_id,trashed_at,folder_id,id,
 (title || ' ' || COALESCE(source_url,'') || ' ' || status || ' ' || kind),
 ((title || ' ' || COALESCE(source_url,'') || ' ' || status || ' ' || kind) GLOB '*[^ -~]*'),
 instr((title || ' ' || COALESCE(source_url,'') || ' ' || status || ' ' || kind),char(0)),
 lower(title || ' ' || COALESCE(source_url,'') || ' ' || status || ' ' || kind),
 instr((title || ' ' || COALESCE(source_url,'') || ' ' || status || ' ' || kind),'  ')
);
CREATE INDEX actions_search_metadata ON actions(
 workspace_id,trashed_at,id,
 (title || ' ' || status || ' ' || priority || ' ' || COALESCE(due_date,'')),
 ((title || ' ' || status || ' ' || priority || ' ' || COALESCE(due_date,'')) GLOB '*[^ -~]*'),
 instr((title || ' ' || status || ' ' || priority || ' ' || COALESCE(due_date,'')),char(0)),
 lower(title || ' ' || status || ' ' || priority || ' ' || COALESCE(due_date,'')),
 instr((title || ' ' || status || ' ' || priority || ' ' || COALESCE(due_date,'')),'  ')
);
