import type { ViewerDescriptor } from "@/modules/viewer/contracts";
import { useEffect, useState } from "react";
import { ArrowLeft, ChevronLeft, ChevronRight, File as FileIcon, Info, Minus, Plus } from "lucide-react";
import { useInboxUi, type WorkspacePreviewNavigation, type MountedPreviewImage } from "@/app/_components/inbox-ui-context";
import { FileLifecycleDrawer } from "@/app/_components/file-viewer/file-lifecycle-drawer";
import { Dialog } from "@/app/_components/ui/dialog";
import { Menu, MenuItem } from "@/app/_components/ui/menu";
import { TextEditor } from "@/app/_components/file-viewer/text-editor";
import { useWorkspaceFile } from "@/app/_components/file-viewer/workspace-file-context";

export function QuickViewer({ contentId, onClose, onPrevious, onNext, onCreateAction, onProcessContent, navigation }: {
  contentId: string; onClose(): void; onPrevious?(): void; onNext?(): void; onCreateAction?(): void; onProcessContent?(): void; navigation?: WorkspacePreviewNavigation;
}) {
  const ui = useInboxUi();
  const files = useWorkspaceFile();
  const [pinnedVersion, setPinnedVersion] = useState({ contentId, versionId: files?.initialVersion });
  const versionId = pinnedVersion.contentId === contentId ? pinnedVersion.versionId : undefined;
  const setVersionId = (id: string | undefined) => setPinnedVersion({ contentId, versionId: id });
  const [history, setHistory] = useState(false);
  const [showDetails, setShowDetails] = useState(() => window.matchMedia("(min-width: 1100px)").matches);
  useEffect(() => {
    const media = window.matchMedia("(min-width: 1100px)");
    const resize = () => setShowDetails(media.matches);
    media.addEventListener("change", resize);
    return () => media.removeEventListener("change", resize);
  }, []);
  const [activeImage, setActiveImage] = useState<MountedPreviewImage | null>(null);
  const [editing, setEditing] = useState<ViewerDescriptor | null>(null);
  const descriptor = files?.describe(contentId,versionId);
  const [cached,setCached]=useState(false);
  const [magnification, setMagnification] = useState({ contentId, versionId, scale: 1 });
  const zoom = magnification.contentId === contentId && magnification.versionId === versionId ? magnification.scale : 1;
  const zoomable = descriptor?.kind === "image" || descriptor?.kind === "pdf";
  const setZoom = (scale: number) => setMagnification({ contentId, versionId, scale: Math.min(4, Math.max(1, scale)) });
  useEffect(()=>{
    let active=true;
    setCached(false);
    if(descriptor&&files?.hasOfflineText)void files.hasOfflineText(contentId,descriptor.versionId,{draftOnly:!descriptor.isCurrent})
      .then(value=>{if(active)setCached(value);}).catch(()=>{});
    return ()=>{active=false;};
  },[contentId,descriptor?.versionId,descriptor?.isCurrent,editing]);
  if (!ui || !files) throw Error("Workspace preview unavailable");
  if (editing) return <Dialog open dismissible={false} title="编辑文本" hideHeader onClose={() => undefined}>
    <TextEditor descriptor={editing} onClose={() => setEditing(null)} onSaved={files.refresh} />
  </Dialog>;

  return <Dialog open title="快速预览" hideHeader onClose={onClose} className="unified-preview-dialog">
    <header className="unified-preview-toolbar" onKeyDown={event => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      const next = event.key === "ArrowLeft" ? onPrevious : onNext;
      if (next) { event.preventDefault(); next(); }
    }}>
      <button type="button" className="quiet-button" data-dialog-initial-focus aria-label="关闭预览" onClick={onClose}><ArrowLeft size={16} /><span>关闭预览</span></button>
      <div className="unified-preview-title"><strong>{descriptor?.originalName ?? "文件预览"}</strong><small>只读查看原件</small></div>
      <button type="button" className="quiet-button" onClick={onPrevious} aria-label="上一个" disabled={!onPrevious}><ChevronLeft size={16} /><span>上一个</span></button>
      <button type="button" className="quiet-button" onClick={onNext} aria-label="下一个" disabled={!onNext}><span>下一个</span><ChevronRight size={16} /></button>
      {descriptor && <button type="button" className="quiet-button" aria-label="原件信息"
        aria-expanded={showDetails} aria-controls="unified-original-info" onClick={() => setShowDetails(!showDetails)}>
        <Info size={16} /><span>原件信息</span>
      </button>}
      {(descriptor || versionId || onProcessContent || onCreateAction) && <Menu label="原件操作">
        {descriptor && <MenuItem onClick={() => setHistory(true)}>版本历史</MenuItem>}
        {versionId && <MenuItem onClick={() => setVersionId(undefined)}>返回当前版本</MenuItem>}
        {descriptor && (files.online && descriptor.isCurrent || cached) && /\.(txt|md|markdown)$/iu.test(descriptor.originalName) &&
          <MenuItem onClick={() => setEditing(descriptor)}>编辑文本</MenuItem>}
        {onProcessContent && <MenuItem onClick={onProcessContent}>处理资料</MenuItem>}
        {onCreateAction && <MenuItem onClick={onCreateAction}>创建行动</MenuItem>}
      </Menu>}
    </header>
    <div className="unified-viewer-body">
      {navigation && navigation.total > 1 && <nav className="unified-viewer-strip" aria-label="预览文件" onKeyDown={event => {
        const next = event.key === "ArrowLeft" ? onPrevious : event.key === "ArrowRight" ? onNext : undefined;
        if (next) { event.preventDefault(); next(); }
      }}>
        {navigation.entries.map(item => (
          <button key={item.id} type="button" aria-current={item.id === contentId ? "true" : undefined}
            aria-label={item.title} title={item.title} onClick={() => { if (item.id !== contentId) navigation.open(item.id); }}>
            <span className="unified-viewer-thumb"><FileIcon size={18} aria-hidden />{item.id === contentId && descriptor?.isCurrent
              ? activeImage?.contentId === contentId && activeImage.versionId === descriptor.versionId &&
                <img src={activeImage.url} alt="" />
              : ui.imagePreview?.(item.id, "thumbnail")}</span>
            <span className="unified-thumb-label">{item.title}</span>
          </button>
        ))}
      </nav>}
      {ui.renderPreview(contentId, versionId, { zoom, onImageReady: setActiveImage })}
      {descriptor && showDetails && <aside className="unified-original-info" id="unified-original-info" aria-label="原件信息">
        <header><h3>原件信息</h3><button className="quiet-button" type="button" onClick={() => {
          setShowDetails(false);
          document.querySelector<HTMLButtonElement>('[aria-controls="unified-original-info"]')?.focus();
        }}>收起</button></header>
        <strong>{descriptor.originalName}</strong>
        <dl>
          <div><dt>版本</dt><dd>v{descriptor.versionNumber} · {descriptor.isCurrent ? "当前版本" : "历史版本"}</dd></div>
          <div><dt>格式</dt><dd>{descriptor.detectedMimeType === "application/octet-stream" ? descriptor.declaredMimeType : descriptor.detectedMimeType}</dd></div>
          <div><dt>大小</dt><dd>{new Intl.NumberFormat("zh-CN").format(descriptor.byteSize)} 字节</dd></div>
          <div><dt>创建时间</dt><dd><time dateTime={descriptor.createdAt}>{new Date(descriptor.createdAt).toLocaleString("zh-CN")}</time></dd></div>
        </dl>
      </aside>}
    </div>
    <footer className="unified-viewer-controls">
      <span>{navigation ? `${navigation.index + 1} / ${navigation.total} 个文件` : "文件预览"}</span>
      {zoomable && <div role="group" aria-label="预览缩放">
        <button type="button" className="quiet-button" aria-label="缩小" disabled={zoom <= 1} onClick={() => setZoom(zoom / 1.25)}><Minus size={16} /></button>
        <button type="button" className="quiet-button" onClick={() => setZoom(1)} aria-label="适应窗口">{zoom === 1 ? "适应窗口" : Math.round(zoom * 100) + "%"}</button>
        <button type="button" className="quiet-button" aria-label="放大" disabled={zoom >= 4} onClick={() => setZoom(zoom * 1.25)}><Plus size={16} /></button>
      </div>}
    </footer>
    {descriptor && <FileLifecycleDrawer open={history} descriptor={descriptor} onClose={() => setHistory(false)}
      onChanged={files.refresh} onViewVersion={id => { setVersionId(id); setHistory(false); }} />}
  </Dialog>;
}

