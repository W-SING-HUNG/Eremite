import { Inbox, SquareCheckBig, Folders, Search, Sparkles, Workflow, Tag, Trash2, FolderDown, Settings, Menu, PanelTop, LockKeyhole, ArrowUpFromLine, Check, ArrowDownToLine, X } from "lucide-react";
import { AutomationsWorkspace } from "@/app/_components/automations-workspace";
import { WorkspaceToolsContext,type WorkspaceToolsTransport,type NativeWorkspaceTools } from "@/app/_components/automations/workspace-tools-context";
import { listTools } from "@/modules/automations/tools/catalog";
import { useMemo, useState, type ReactNode } from "react";
import { WorkspaceFileContext, type WorkspaceFileUi } from "@/app/_components/file-viewer/workspace-file-context";
import type { ViewerDescriptor } from "@/modules/viewer/contracts";
import { TrashWorkspace } from "@/app/_components/trash-workspace";
import type { AutomationRun } from "@/modules/automations/service";
import { ProjectsWorkspace } from "@/app/_components/projects-workspace";
import { ProjectContentWorkspace } from "@/app/_components/project-content-workspace";
import { ProjectWorkspaceHeader } from "@/app/_components/project-workspace-header";
import { ProjectUiContext, type ProjectUiTransport } from "@/app/_components/project-ui-context";
import { MutationForm } from "@/app/_components/ui/mutation-form";
import { normalizeKey } from "@/platform/shared/normalization-rules.mjs";
import { TagManager, type TagManagerTransport } from "@/app/_components/tag-manager";
import { SearchScopeForm } from "@/app/_components/search-scope-form";
import { InboxWorkspace } from "@/app/_components/inbox-workspace";
import { InboxUiContext, type InboxUiTransport, type WorkspacePreviewOptions } from "@/app/_components/inbox-ui-context";
import { ActionsWorkspace } from "@/app/_components/actions-workspace";
import { ActionUiContext, type ActionUiTransport } from "@/app/_components/action/action-ui-context";
import { ToastViewport } from "@/app/_components/ui/toast";
import { mutationErrorMessage, mutationSuccess, type MutationFailure, type MutationResult } from "@/app/_lib/mutation-result";
import type { ActionItem, DraftActionForContentItem } from "@/modules/actions/service";
import type { ContentItem } from "@/modules/inbox/service";
import type { Project } from "@/modules/projects/service";
import type { Tag } from "@/modules/tags/service";
import { NavigationContext } from "./navigation";
export { nativeToolOptions } from "../../sync/native-tool-options.mjs";

import type { FolderDestination, Folder as FolderRecord } from "@/modules/projects/folders";
type Folder = Omit<FolderRecord, "name_key">;
type Asset = { id: string; current_version_id: string; content_item_id: string };
type Version = {
  id: string; asset_id: string; blob_id: string; file_name: string; mime_type: string | null;
  version_number: number; created_at: string; change_source: string;
  detected_mime_type: string | null; viewer_kind: ViewerDescriptor["kind"] | null;
};
type StoredBlob = { id: string; byte_size: number; sha256: string };
const workspaceIcons = { library: Inbox, actions: SquareCheckBig, projects: Folders, search: Search, ai: Sparkles,
  automation: Workflow, tags: Tag, trash: Trash2, originals: FolderDown, settings: Settings, menu: Menu, legacy: PanelTop,
  lock: LockKeyhole, upload: ArrowUpFromLine, synced: Check, download: ArrowDownToLine, close: X };

export { WorkspaceHeader } from "@/app/_components/ui/surface";

export function WorkspaceNavIcon({ view }: { view: keyof typeof workspaceIcons }) {
  const Icon = workspaceIcons[view];
  return <Icon size={18} strokeWidth={1.7} aria-hidden />;
}

type Receipt = { id?: string; revision?: number; contentRevision?: number; actionRevision?: number; actionId?: string };
type QueuedReceipt = { waitForSync(signal: AbortSignal): Promise<Receipt> };
type Association = { action_id: string; tag_id: string };
type Relation = { action_id: string; content_item_id: string };
export const workspaceTools = listTools("global").map(({ id, name }) => ({ id, name }));

type Props = {
  initialCreate?: boolean;
  state: { rows: Record<string, { table: string; row: unknown }>; epoch?:string|null };
  mutate(path: string, input: object): Promise<Receipt | QueuedReceipt>;
  refresh(): void;
  onNavigate(view: string, scope?: Parameters<typeof SearchScopeForm>[0]["initial"]): void;
  openContent(id: string): void;
  readOnly: boolean;
  initialSelectedId?: string;
  initialContentId?: string;
};

const field = (data: FormData, key: string) => String(data.get(key) ?? "");
const strings = (data: FormData, key: string) => data.getAll(key).map(String);
const names = (data: FormData) => field(data, "tags").replaceAll("，", ",").split(",").map(value => value.trim()).filter(Boolean);
const observed = (data: FormData) => ({ id: field(data, "id"), expectedRevision: Number(field(data, "revision")) });
const details = (data: FormData) => ({ title: field(data, "title"), priority: field(data, "priority"), dueDate: field(data, "dueDate"), projectId: field(data, "projectId") || null });

function failure(error: unknown): MutationFailure {
  const message = error instanceof Error ? error.message : "";
  const code = message === "command_conflict" || message === "resolve_conflict_first" ? "conflict" : "unavailable";
  return { ok: false, code, message: mutationErrorMessage(code) };
}

function safeLink(origin: string | null) {
  if (!origin) return null;
  try {
    const url = new URL(origin);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch { return null; }
}

function buildView(state: Props["state"]) {
  const tables = new Map<string, unknown[]>();
  for (const entry of Object.values(state.rows)) {
    let table = tables.get(entry.table);
    if (!table) { table = []; tables.set(entry.table, table); }
    table.push(entry.row);
  }
  const projects = (tables.get("projects") ?? []) as Project[];
  const tags = (tables.get("tags") ?? []) as Tag[];
  const links = (tables.get("action_content_items") ?? []) as Relation[];
  const byProject = new Map(projects.map(row => [row.id, row]));
  const folders = ((tables.get("folders") ?? []) as Folder[]).map(folder => ({ ...folder, name_key: normalizeKey(folder.name) }));
  const byFolder = new Map(folders.map(row => [row.id, row]));
  const assets = new Map(((tables.get("file_assets") ?? []) as Asset[]).map(row => [row.content_item_id, row]));
  const versions = new Map(((tables.get("file_versions") ?? []) as Version[]).map(row => [row.id, row]));
  const blobs = new Map(((tables.get("file_blobs") ?? []) as StoredBlob[]).map(row => [row.id, row]));
  const byTag = new Map(tags.map(row => [row.id, row]));
  const pathVisible = (start: string | null, projectId: string | null) => {
    const visited = new Set<string>();
    let parentId = start;
    while (parentId) {
      if (visited.has(parentId)) return false;
      visited.add(parentId);
      const folder = byFolder.get(parentId);
      if (!folder || folder.trashed_at || folder.project_id !== projectId) return false;
      parentId = folder.parent_id;
    }
    return true;
  };
  const selectable = (row: ContentItem) => !row.trashed_at && (!row.project_id || !byProject.get(row.project_id)?.trashed_at)
    && pathVisible(row.folder_id, row.project_id);
  const isFolderVisible = (folder: FolderRecord, projectId: string) => folder.project_id === projectId && pathVisible(folder.id, projectId);
  const counts = new Map<string, number>();
  for (const link of links) counts.set(link.action_id, (counts.get(link.action_id) ?? 0) + 1);
  const tagsByAction: Record<string, Tag[]> = Object.create(null);
  for (const link of (tables.get("action_tags") ?? []) as Association[]) {
    const tag = byTag.get(link.tag_id);
    if (tag) (tagsByAction[link.action_id] ??= []).push(tag);
  }
  const tagsByContent: Record<string, Tag[]> = Object.create(null);
  for (const row of (tables.get("content_item_tags") ?? []) as { content_item_id: string; tag_id: string }[]) {
    const tag = byTag.get(row.tag_id);
    if (tag) (tagsByContent[row.content_item_id] ??= []).push(tag);
  }
  const allContent = ((tables.get("content_items") ?? []) as ContentItem[])
    .map(row => {
      const asset = assets.get(row.id);
      const version = asset && versions.get(asset.current_version_id);
      const blob = version && blobs.get(version.blob_id);
      return { ...row, source_url: safeLink(row.source_url), tags: "", storage_key: null,
        current_version_id: version?.id ?? null, original_name: version?.file_name ?? null, mime_type: version?.mime_type ?? null,
        byte_size: blob?.byte_size ?? null, sha256: blob?.sha256 ?? null };
    })
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id));
  const content = allContent.filter(selectable);
  const priority = { high: 0, normal: 1, low: 2 };
  const actions = ((tables.get("actions") ?? []) as ActionItem[])
    .filter(row => !row.trashed_at && (!row.project_id || !byProject.get(row.project_id)?.trashed_at))
    .map(row => ({ ...row, source_count: counts.get(row.id) ?? 0 }))
    .sort((a, b) => priority[a.priority] - priority[b.priority] ||
      (a.due_date ?? "~").localeCompare(b.due_date ?? "~") || b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
  const drafts = new Map(actions.filter(row => row.status === "draft").map(row => [row.id, row]));
  const linkedDrafts: DraftActionForContentItem[] = [];
  for (const link of links) {
    const action = drafts.get(link.action_id);
    if (action) linkedDrafts.push({ ...action, content_item_id: link.content_item_id });
  }
  return { actions, content, allContent, projectsInTrash: projects.filter(row => row.trashed_at), assets, versions, blobs, projects: projects.filter(row => !row.trashed_at && !row.archived_at),
    allProjects: projects.filter(row => !row.trashed_at), folders, byFolder, isFolderVisible, tags, tagsByAction, tagsByContent, linkedDrafts, links };
}

function requireId(id?: string) {
  if (!id) throw Error("missing_result_id");
  return id;
}
function requireRevision(revision?: number) {
  if (!Number.isSafeInteger(revision)) throw Error("missing_revision");
  return revision!;
}
const objectId = (result: Receipt) => ({ objectId: requireId(result.id) });

function bindWorkspace({ mutate, openContent }: Props, data: ReturnType<typeof buildView>) {
  async function command<T>(path: string, input: object, select: (result: Receipt) => T): Promise<MutationResult<T>> {
    try {
      const result = await mutate("/api/core/" + path, input);
      if ("waitForSync" in result) return {
        ok: false, code: "unavailable", message: "已保存到本机队列，等待同步确认。请勿重复提交。",
        async waitForSync(signal) {
          try { return mutationSuccess(select(await result.waitForSync(signal))); }
          catch (error) { return failure(error); }
        },
      };
      return mutationSuccess(select(result));
    } catch (error) { return failure(error); }
  }
  const revision = (value: { revision?: number }) => {
    if (!Number.isSafeInteger(value.revision)) throw new Error("missing_revision");
    return { revision: value.revision! };
  };
  const transport: ActionUiTransport = {
    commands: {
      create: form => command("actions/create", { ...details(form), contentItemIds: strings(form, "contentItemIds"), tagNames: names(form) }, result => {
        if (!result.id) throw Error("missing_action_id");
        return { objectId: result.id };
      }),
      status: form => command("actions/status", { ...observed(form), status: field(form, "status") }, revision),
      accept: form => command("actions/confirm", observed(form), revision),
      details: form => command("actions/update", { ...observed(form), ...details(form) }, revision),
      relations: form => command("actions/replaceLinks", { ...observed(form), contentItemIds: strings(form, "contentItemIds") }, revision),
      tags: form => command("tags/setByNames", { type: field(form, "type"), objectId: field(form, "id"), names: names(form), observedTags: strings(form, "observedTag").map(value => JSON.parse(value)) }, () => undefined),
      trash: form => command("actions/trash", observed(form), () => undefined),
    },
    async contentOptions({ query, cursor, signal }) {
      signal?.throwIfAborted();
      const needle = query.normalize("NFKC").trim().toLowerCase();
      const items = data.content.filter(row => row.title.normalize("NFKC").toLowerCase().includes(needle));
      const found = cursor ? items.findIndex(row => row.id === cursor) : -1;
      if (cursor && found < 0) throw Error("content_cursor_changed");
      const offset = found + 1;
      const page = items.slice(offset, offset + 24);
      return { items: page, nextCursor: offset + page.length < items.length ? page.at(-1)!.id : null };
    },
    viewerHref: id => "/workspace?material=" + encodeURIComponent(id),
    openViewer: openContent,
  };
  return { command, transport };
}

export function SharedActions(props: Props) {
  const { state, refresh, onNavigate, readOnly, initialSelectedId, initialContentId } = props;
  const data = useMemo(() => buildView(state), [state]);
  const { transport } = bindWorkspace(props, data);
  const navigation = { replace() {}, refresh, navigate(path: string) { if (path === "/tags") onNavigate("tags"); }, push(path: string) { this.navigate(path); } };
  return <NavigationContext.Provider value={navigation}><ActionUiContext.Provider value={transport}>
    <ActionsWorkspace actions={data.actions} projects={data.projects} content={data.content} availableTags={data.tags}
      tagsByAction={data.tagsByAction} links={data.links} initialCreate={Boolean(props.initialCreate)} initialSelectedId={initialSelectedId} initialContentId={initialContentId} compactHeader readOnly={readOnly} />
    <ToastViewport />
  </ActionUiContext.Provider></NavigationContext.Provider>;
}

type InboxProps = Props & {
  projectMode?: boolean;
  tagsMode?: boolean;
  trashMode?: boolean;
  initialTab?: "actions" | "automations" | "content" | "settings";
  onRoute?: (target: { id: string | null; folderId: string | null; tab: string }) => void;
  initialProjectId?: string;
  initialFolderId?: string;
  history(projectId: string): ReactNode;

  upload: InboxUiTransport["upload"];
  uploadLimit: string;
  openAsk(item: ContentItem): void;
  initialFileVersion?: string;
  select(id: string): void;
  openAction(id: string): void;
  preview(id: string, versionId?: string, options?: WorkspacePreviewOptions): ReactNode;
  fileOperations: Pick<WorkspaceFileUi, "download" | "replace" | "readText" | "saveText" | "restore" | "hasOfflineText">;
  fileOnline: boolean;
  extras(content: ContentItem): ReactNode;
  download: InboxUiTransport["download"];
};

export function SharedInbox(props: InboxProps) {
  const data = useMemo(() => buildView(props.state), [props.state]);
  const { command, transport } = bindWorkspace(props, data);
  type ProjectTab = "content" | "actions" | "automations" | "settings";
  const [route, setLocalRoute] = useState<{ id: string | null; folderId: string | null; tab: ProjectTab }>(() => ({
    id: props.initialProjectId ?? null, folderId: props.initialFolderId ?? null, tab: props.initialTab ?? "content",
  }));
  const setRoute = (next: typeof route) => {
    if (props.onRoute) props.onRoute(next);
    else setLocalRoute(next);
  };
  const project = data.allProjects.find(item => item.id === route.id);
  const navigate = (path: string) => {
    const url = new URL(path, location.origin);
    if (url.origin !== location.origin) return;
    const id = url.searchParams.get("selected");
    if (url.pathname === "/actions" && id) props.openAction(id);
    else if (url.pathname === "/search") {
      const projectId = url.searchParams.get("projectId") ?? undefined;
      const folderId = url.searchParams.get("folderId") ?? undefined;
      props.onNavigate("search", { query: "", scope: folderId ? "folder" : projectId ? "project" : "global", projectId, folderId });
    }
    else if (url.pathname === "/tags") props.onNavigate("tags");
    else if (url.pathname === "/projects") setRoute({ id: null, folderId: null, tab: "content" });
    else {
      const match = /^\/projects\/([^/]+)(?:\/folders\/([^/]+))?$/u.exec(url.pathname);
      if (!match || !data.allProjects.some(item => item.id === match[1])) return;
      const tab = url.searchParams.get("tab");
      setRoute({ id: match[1], folderId: match[2] ?? null, tab: tab === "actions" || tab === "automations" || tab === "settings" ? tab : "content" });
    }
  };
  const href = (path: string) => "/workspace" + path.replace(/^\/actions\?selected=/u, "?action=");
  const inbox: InboxUiTransport = {
    create: form => command("inbox/create", { title: field(form, "title"), url: field(form, "url"), tagNames: names(form),
      projectId: field(form, "projectId") || null, folderId: field(form, "folderId") || null }, objectId),
    update: form => command("inbox/update", { ...observed(form), title: field(form, "title"), status: field(form, "status") }, () => undefined),
    move: form => {
      const [projectId, folderId] = field(form, "destination").split("|");
      const source = observed(form);
      return command("inbox/move", { ids: [source], projectId: projectId === "inbox" ? null : projectId, folderId: folderId || null }, () => ({ objectId: source.id }));
    },
    trash: form => command("inbox/trash", observed(form), () => undefined),
    process: form => command("inbox/process", { id: field(form, "contentId"), expectedRevision: Number(field(form, "revision")) },
      result => ({ contentRevision: requireRevision(result.revision) })),
    processWithNewAction: form => command("inbox/processWithNewAction",
      { id: field(form, "contentId"), expectedRevision: Number(field(form, "revision")), ...details(form) },
      result => ({ contentRevision: requireRevision(result.contentRevision), actionId: requireId(result.actionId) })),
    processWithLinkedDraft: form => command("inbox/processWithLinkedDraft", {
      id: field(form, "contentId"), expectedRevision: Number(field(form, "revision")),
      actionId: field(form, "actionId"), expectedActionRevision: Number(field(form, "actionRevision")),
    }, result => ({ contentRevision: requireRevision(result.contentRevision), actionRevision: requireRevision(result.actionRevision) })),
    batch: form => {
      const mode = field(form, "mode");
      const ids = strings(form, "member").map(value => JSON.parse(value));
      if (mode === "move") {
        const [projectId, folderId] = field(form, "destination").split("|");
        return command("inbox/move", { ids, projectId: projectId === "inbox" ? null : projectId, folderId: folderId || null }, () => undefined);
      }
      return command(mode === "trash" ? "inbox/trashMany" : "inbox/processMany", { ids }, () => undefined);
    },
    createFolder: form => command("folders/create", {
      projectId: field(form, "projectId"), parentId: field(form, "parentId") || null, name: field(form, "name"),
    }, objectId),
    async destinations(query, signal) {
      signal.throwIfAborted();
      const project = data.projects.find(row => row.id === query.get("projectId"));
      const parentId = query.get("parentId");
      const excluded = query.get("exclude");
      if (!project || (parentId && data.byFolder.get(parentId)?.project_id !== project.id)) throw Error("destination_unavailable");
      const breadcrumbs: { id: string; name: string }[] = [];
      const visited = new Set<string>();
      let id = parentId;
      while (id) {
        const folder = data.byFolder.get(id);
        if (id === excluded || visited.has(id) || !folder || folder.trashed_at || folder.project_id !== project.id) throw Error("destination_unavailable");
        visited.add(id);
        breadcrumbs.unshift({ id, name: folder.name });
        id = folder.parent_id;
      }
      const folders = data.folders.filter(row => row.id !== excluded && !row.trashed_at && row.project_id === project.id && row.parent_id === parentId)
        .map(row => ({ id: row.id, name: row.name, path: [...breadcrumbs.map(part => part.name), row.name].join(" / ") }));
      return { folders, breadcrumbs };
    },
    select: props.select, navigate, href, download: props.download, openAsk: props.openAsk,
    renderPreview: props.preview,
    imagePreview: (id, mode) => {
      const file = describe(id);
      if (file?.kind !== "image" || (mode === "thumbnail" && file.byteSize > 2 * 1024 * 1024)) return null;
      return props.preview(id, file.versionId, { mode });
    },
    renderExtras: props.extras,
    upload: props.upload, uploadLimit: props.uploadLimit,
  };


  const describe = (id: string, versionId?: string): ViewerDescriptor | null => {
    const item = data.content.find(row => row.id === id);
    const asset = data.assets.get(id);
    const version = data.versions.get(versionId ?? asset?.current_version_id ?? "");
    const blob = version && data.blobs.get(version.blob_id);
    if (!item || !asset || !version || !blob || version.asset_id !== asset.id) return null;
    // Older replica rows may have no stored viewer kind. This is a layout hint
    // only. Inline and full previews still require the authoritative descriptor.
    const mime = version.detected_mime_type ?? version.mime_type;
    const imageHint = ["image/jpeg", "image/png", "image/webp"].includes(mime ?? "") || /\.(?:jpe?g|png|webp)$/iu.test(version.file_name);
    const pdfHint = mime === "application/pdf" || /\.pdf$/iu.test(version.file_name);
    const kind = version.viewer_kind ?? (imageHint ? "image" : pdfHint ? "pdf" : "unsupported");
    return {
      contentId: item.id, assetId: asset.id, versionId: version.id, versionNumber: version.version_number,
      isCurrent: asset.current_version_id === version.id, title: item.title, originalName: version.file_name,
      declaredMimeType: version.mime_type ?? "application/octet-stream", detectedMimeType: version.detected_mime_type ?? "application/octet-stream",
      byteSize: blob.byte_size, createdAt: version.created_at, kind,
      availability: "ready", formatMismatch: false, contentUrl: "", downloadUrl: "", etag: blob.sha256,
    };
  };
  const files: WorkspaceFileUi = {
    ...props.fileOperations, online: props.fileOnline, refresh: props.refresh, describe, initialVersion: props.initialFileVersion,
    versions(id) {
      const asset = data.assets.get(id);
      if (!asset || !data.content.some(item => item.id === id)) return [];
      return [...data.versions.values()].filter(version => version.asset_id === asset.id).sort((a, b) => b.version_number - a.version_number)
        .flatMap(version => {
          const blob = data.blobs.get(version.blob_id);
          return blob ? [{
            id: version.id, version_number: version.version_number, original_name: version.file_name, byte_size: blob.byte_size,
            sha256: blob.sha256, change_source: version.change_source, created_at: version.created_at,
            is_current: Number(asset.current_version_id === version.id),
          }] : [];
        });
    },
  };
  const organization: ProjectUiTransport = {
    readOnly: props.readOnly,
    create: form => command("projects/create", { name: field(form, "name"), description: field(form, "description") }, objectId),
    update: form => command("projects/update", { ...observed(form), name: field(form, "name"), description: field(form, "description"),
      ...(project?.color ? { color: project.color } : {}) }, () => undefined),
    toggleArchive: form => command(field(form, "archived") === "true" ? "projects/unarchive" : "projects/archive", observed(form), () => undefined),
    pin: form => command("projects/pin", { ...observed(form), pinned: field(form, "pinned") === "true" }, () => undefined),
    trash: form => command("projects/trash", observed(form), () => undefined),
    renameFolder: form => command("folders/rename", { ...observed(form), name: field(form, "name") }, () => undefined),
    moveFolder: form => {
      const [targetProjectId, parent] = field(form, "destination").split("|");
      return command("folders/move", { ...observed(form), targetProjectId, targetParentId: parent || null }, objectId);
    },
    trashFolder: form => command("folders/trash", observed(form), () => undefined),
  };
  const navigation = { replace() {}, refresh: props.refresh, navigate, push: navigate };
  const inboxView = <InboxWorkspace items={data.content} projects={data.allProjects} folders={data.folders} tagsByContent={data.tagsByContent}
    availableTags={data.tags} linkedDrafts={data.linkedDrafts} integrityProblems={[]} initialCreate={Boolean(props.initialCreate)}
    initialSelectedId={props.initialSelectedId} initialPreview={Boolean(props.initialFileVersion)} mutable={!props.readOnly} />;
  let screen = inboxView;
  if (props.tagsMode) {
    const counts = new Map<string, { content_count: number; action_count: number; run_count: number }>();
    for (const tag of data.tags) counts.set(tag.id, { content_count: 0, action_count: 0, run_count: 0 });
    const associationCounters = { content_item_tags: "content_count", action_tags: "action_count", automation_run_tags: "run_count" } as const;
    for (const { table, row } of Object.values(props.state.rows)) {
      const key = associationCounters[table as keyof typeof associationCounters];
      if (!key) continue;
      const count = counts.get((row as { tag_id: string }).tag_id);
      if (count) count[key]++;
    }
    const transport: TagManagerTransport = {
      readOnly: props.readOnly,
      create: form => command("tags/create", { name: field(form, "name") }, () => undefined),
      rename: form => {
        const current = data.tags.find(row => row.id === field(form, "id"));
        return command("tags/rename", { ...observed(form), name: field(form, "name"), ...(current?.color ? { color: current.color } : {}) }, () => undefined);
      },
      remove: form => command("tags/delete", observed(form), () => undefined),
      merge: form => {
        const target = data.tags.find(row => row.id === field(form, "targetId"));
        return command("tags/merge", { sourceId: field(form, "sourceId"), expectedSourceRevision: Number(field(form, "revision")),
          targetId: target?.id ?? "", expectedTargetRevision: Number(field(form, "targetRevision")) }, () => undefined);
      },
    };
    screen = <TagManager tags={data.tags.map(tag => ({ ...tag, ...counts.get(tag.id)! }))} transport={transport} />;
  }

  if (props.trashMode) {
    const rawRuns = Object.values(props.state.rows).filter(entry => entry.table === "automation_runs").map(entry => entry.row as AutomationRun);
    const rawActions = Object.values(props.state.rows).filter(entry => entry.table === "actions").map(entry => entry.row as ActionItem);
    const foldersByParent = new Map<string, FolderRecord[]>();
    for (const item of data.folders) {
      const parent = item.parent_id ?? item.restore_parent_id;
      if (!parent) continue;
      const siblings = foldersByParent.get(parent) ?? [];
      siblings.push(item);
      foldersByParent.set(parent, siblings);
    }
    const subtree = (id: string) => {
      const visited = new Set<string>();
      const pending = [id];
      while (pending.length) {
        const folder = pending.pop()!;
        if (visited.has(folder)) continue;
        visited.add(folder);
        for (const child of foldersByParent.get(folder) ?? []) pending.push(child.id);
      }
      return visited;
    };
    const owners = { project: "projects", folder: "folders", content: "inbox", action: "actions", run: "automation" } as const;
    screen = <TrashWorkspace projects={data.projectsInTrash.map(item => ({
      item, folders: data.folders.filter(row => row.project_id === item.id).length,
      content: data.allContent.filter(row => row.project_id === item.id).length,
      actions: rawActions.filter(row => row.project_id === item.id).length,
      runs: rawRuns.filter(row => row.project_id === item.id).length,
    }))} folders={data.folders.filter(item => item.trashed_at).map(item => {
      const descendants = subtree(item.id);
      return { item, folders: descendants.size, content: data.allContent.filter(row => descendants.has(row.folder_id ?? row.restore_folder_id ?? "")).length };
    })} content={data.allContent.filter(item => item.trashed_at)} actions={rawActions.filter(item => item.trashed_at)}
      runs={rawRuns.filter(item => item.trashed_at)} transport={{ refresh: props.refresh, readOnly: props.readOnly,
        restore: (kind, form) => command(owners[kind] + "/restore", observed(form), () => undefined),
      }} />;
  }
  if (props.projectMode) {
    if (!project) {
      const totals = new Map(data.allProjects.map(item => [item.id, { materialCount: 0, activeCount: 0 }]));
      for (const material of data.content) {
        const summary = material.project_id && totals.get(material.project_id);
        if (summary) summary.materialCount++;
      }
      for (const action of data.actions) {
        const summary = action.project_id && totals.get(action.project_id);
        if (summary && action.status === "active") summary.activeCount++;
      }
      screen = <ProjectsWorkspace projects={data.allProjects.map(item => ({ ...item, summary: totals.get(item.id) }))} />;
    } else {
      const ancestors: FolderRecord[] = [];
      const folder = route.folderId && data.byFolder.get(route.folderId);
      const usableFolder = folder && data.isFolderVisible(folder, project.id) ? folder : null;
      let cursor = usableFolder;
      while (cursor) {
        ancestors.unshift(cursor);
        cursor = cursor.parent_id ? data.byFolder.get(cursor.parent_id) ?? null : null;
      }
      const folders = data.folders.filter(folder => data.isFolderVisible(folder, project.id));
      const id = usableFolder?.id ?? null;
      const actions = data.actions.filter(action => action.project_id === project.id);
      const returnTo = "/projects/" + project.id + (id ? "/folders/" + id : "");
      screen = <section className="workspace-view resource-page">
        <button className="quiet-button" type="button" onClick={() => navigate("/projects")}>所有专案</button>
        <ProjectWorkspaceHeader project={project} activeTab={route.tab} />
        {route.tab === "content" && <ProjectContentWorkspace key={returnTo} project={project} projects={data.allProjects} allFolders={folders}
          currentFolder={usableFolder} breadcrumbs={ancestors} childFolders={folders.filter(folder => folder.parent_id === id)}
          content={data.content.filter(item => item.project_id === project.id && item.folder_id === id)}
          tagsByContent={data.tagsByContent} availableTags={data.tags} linkedDrafts={data.linkedDrafts}
          initialCreate={false} initialPreview={false} returnTo={returnTo} />}
        {route.tab === "actions" && <ActionsWorkspace actions={actions} projects={data.allProjects} content={data.content}
          tagsByAction={data.tagsByAction} availableTags={data.tags} links={data.links} initialCreate={false}
          contextProjectId={project.id} compactHeader readOnly={props.readOnly || Boolean(project.archived_at)} />}
        {route.tab === "automations" && props.history(project.id)}
        {route.tab === "settings" && <MutationForm key={project.id + ":" + project.revision} action={organization.update} className="drawer-form" onSuccess={props.refresh}>
          {({ pending }) => <>
            <input type="hidden" name="id" value={project.id} /><input type="hidden" name="revision" value={project.revision} />
            <label>名称<input name="name" defaultValue={project.name} required disabled={pending || props.readOnly} /></label>
            <label>用途说明<textarea name="description" defaultValue={project.description ?? ""} rows={4} disabled={pending || props.readOnly} /></label>
            <button className="primary-button" disabled={pending || props.readOnly}>保存更改</button>
          </>}
        </MutationForm>}
      </section>;
    }
  }
  return <NavigationContext.Provider value={navigation}><ActionUiContext.Provider value={transport}><InboxUiContext.Provider value={inbox}>
    <ProjectUiContext.Provider value={organization}><WorkspaceFileContext.Provider value={files}>{screen}</WorkspaceFileContext.Provider></ProjectUiContext.Provider>
    <ToastViewport />
  </InboxUiContext.Provider></ActionUiContext.Provider></NavigationContext.Provider>;
}

export function SharedSearchScope({ state, initial, onSearch }: { state: Props["state"]; initial: Parameters<typeof SearchScopeForm>[0]["initial"]; onSearch(fields: FormData): void }) {
  const data = useMemo(() => buildView(state), [state]);
  const folders: FolderDestination[] = [];
  for (const folder of data.folders) {
    if (!data.isFolderVisible(folder, folder.project_id)) continue;
    const path = [folder.name];
    const ancestorIds: string[] = [];
    let parent = folder.parent_id;
    while (parent) {
      const current = data.byFolder.get(parent)!;
      path.unshift(current.name);
      ancestorIds.unshift(parent);
      parent = current.parent_id;
    }
    folders.push({ ...folder, path: path.join(" / "), depth: ancestorIds.length, ancestor_ids: ancestorIds.join(",") });
  }
  return <SearchScopeForm projects={data.allProjects} folders={folders} tags={data.tags} initial={initial} onSearch={onSearch} />;
}

export function WorkspaceAutomations({state,initialRunId,initialToolId,projectId,readOnly,refresh,executeTool,native,downloadResult,navigate}:{
  state:Props["state"]; initialRunId?:string; initialToolId?: string; projectId?:string; readOnly:boolean; refresh():void;
  executeTool(input:object):Promise<{run:{id:string;status:"completed"|"failed"}}>;native?:NativeWorkspaceTools;downloadResult?:WorkspaceToolsTransport["downloadResult"];navigate(path:string):void;
}){
  const data=useMemo(()=>buildView(state),[state]);
  const entries=Object.values(state.rows);
  const history=entries.filter(entry=>entry.table==="automation_runs").map(entry=>entry.row as AutomationRun);
  const byId=new Map(history.map(row=>[row.id,row]));
  const children=new Map(history.filter(row=>row.retry_of_run_id).map(row=>[row.retry_of_run_id,row]));
  const runs:AutomationRun[]=history.map(row=>{
    let allowed=false;
    if(native&&row.status==="failed"&&row.automation_key.startsWith("workspace.native.")){
      try{const snapshot=JSON.parse(row.input_payload_json);allowed=snapshot.executor?.device===native.deviceId&&snapshot.executor?.epoch===state.epoch&&
        (snapshot.executor?.mode??'device')===(native.mode??'device');}
      catch{}
    }
    return {...row,retry:{allowed,reason:allowed?null:"retry_stale_tool",
      childRunId:children.get(row.id)?.id??null,childTrashed:Boolean(children.get(row.id)?.trashed_at),
      parentTrashed:Boolean(byId.get(row.retry_of_run_id??"")?.trashed_at)}};
  });
  for(const entry of entries){
    if(entry.table!=="database_tool_runs") continue;
    const row=entry.row as {id:string;tool_id:string;tool_version:number;created_at:string;completed_at:string;input_snapshot_json:string;output_snapshot_json:string};
    let input:{projectId?:string;items?:unknown[]}, output:{created?:unknown[];skipped?:unknown[]};
    try{input=JSON.parse(row.input_snapshot_json);output=JSON.parse(row.output_snapshot_json);}catch{continue;}
    runs.push({id:row.id,automation_key:row.tool_id,target_id:row.tool_id,target_version:row.tool_version,
      target_name_snapshot:"从资料生成行动草稿",operation_id:row.id,status:"completed",
      input_summary:"已选择 "+(input.items?.length??0)+" 条资料", input_payload_json:row.input_snapshot_json,
      output_summary:"已生成 "+(output.created?.length??0)+" 条待确认行动，跳过 "+(output.skipped?.length??0)+" 条。",
      output_payload_json:row.output_snapshot_json,error_code:null,error_message:null,project_id:input.projectId??null,
      project_name_snapshot:input.projectId?data.allProjects.find(project=>project.id===input.projectId)?.name??null:null,
      output_action_id:null,trashed_at:null,revision:1,created_at:row.created_at,completed_at:row.completed_at,retry_of_run_id:null});
  }
  const visible=runs.filter(row=>!row.trashed_at&&(!projectId||row.project_id===projectId)).sort((a,b)=>b.created_at.localeCompare(a.created_at)||b.id.localeCompare(a.id));
  const tagsByRun:Record<string,Tag[]>=Object.create(null);
  const tags=new Map(data.tags.map(tag=>[tag.id,tag]));
  for(const entry of entries){
    if(entry.table!=="automation_run_tags") continue;
    const row=entry.row as {automation_run_id:string;tag_id:string};
    const tag=tags.get(row.tag_id);
    if(tag)(tagsByRun[row.automation_run_id]??=[]).push(tag);
  }
  const transport:WorkspaceToolsTransport={
    native,downloadResult,
    async retry(form){
      try{
        if(!native)throw Error("native_executor_required");
        const job=await native.execute({confirmed:true,operationId:crypto.randomUUID(),retryOf:field(form,"runId")});
        await refresh();
        return mutationSuccess({objectId:job.id,status:job.status});
      }catch(error){return failure(error);}
    },
    async options(input,signal){
      signal?.throwIfAborted();
      const alreadyLinked=new Set(data.links.map(row=>row.content_item_id));
      const needle=normalizeKey(input.query);
      const items=data.content.filter(row=>row.status!=="archived"&&!alreadyLinked.has(row.id)&&
        (!input.constrainProject||row.project_id===input.projectId)&&normalizeKey(row.title).includes(needle));
      const start=input.cursor?items.findIndex(row=>row.id===input.cursor)+1:0;
      if(input.cursor&&start===0)throw Error("options_changed");
      const page=items.slice(start,start+24);
      return {items:page.map(row=>({...row,project_name:data.allProjects.find(project=>project.id===row.project_id)?.name??null})),
        nextCursor:start+page.length<items.length?page.at(-1)?.id??null:null};
    },
    async execute(form){
      try{
        const toolId=field(form,"toolId");
        if(native&&["core.pdf-tools","core.file-converter"].includes(toolId)){
          const references=strings(form,"nativeReference").map(value=>JSON.parse(value));
          const values=Object.fromEntries(["operation","conversionId","profile","splitEvery","pageSelector","pageOrder","rotateAngle","rotateMode"]
            .filter(key=>form.has(key)).map(key=>[key,field(form,key)]));
          const job=await native.execute({confirmed:true,operationId:field(form,"operationId"),toolId,values,references,
            projectId:field(form,"projectId")||null,folderId:field(form,"folderId")||null});
          await refresh();
          return mutationSuccess({objectId:job.id,status:job.status});
        }
        const revisions=strings(form,"expectedRevisions").map(value=>JSON.parse(value));
        const job=await executeTool({idempotencyKey:field(form,"operationId"),contentItemIds:strings(form,"contentItemIds"),expectedRevisions:revisions,
          ...(form.has("projectId")?{projectId:field(form,"projectId")||null}:{})});
        return mutationSuccess({objectId:job.run.id,status:job.run.status});
      }catch(error){return failure(error);}
    },
  };
  const navigation={replace() {},refresh,push:navigate,navigate};
  return <NavigationContext.Provider value={navigation}><WorkspaceToolsContext.Provider value={transport}>
    <AutomationsWorkspace tools={listTools(projectId?"project":"global")} tagsByRun={tagsByRun} availableTags={data.tags}
      runs={visible} initialToolId={initialToolId} initialSelectedId={initialRunId} contextProjectId={projectId??null} compactHeader={Boolean(projectId)}
      readOnly={readOnly||Boolean(projectId&&data.allProjects.find(row=>row.id===projectId)?.archived_at)} />
    {!projectId&&<ToastViewport />}
  </WorkspaceToolsContext.Provider></NavigationContext.Provider>;
}
