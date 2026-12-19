import { CircleAlert, Inbox as EmptyIcon } from "lucide-react";

export function WorkspaceHeader({ title, description, headingId, count, children }: {
  title: string;
  description: string;
  headingId?: string;
  count?: number;
  children?: React.ReactNode;
}) {
  return <header className="workspace-toolbar">
    <div className="workspace-title-block">
      <h1 id={headingId} title={title}>{title}{count !== undefined && <span className="workspace-count" aria-label={`共 ${count} 项`}>{count}</span>}</h1>
      {description && <p title={description}>{description}</p>}
    </div>
    {children && <div className="toolbar-actions">{children}</div>}
  </header>;
}

export function EmptyState({ title, description, action, icon: Icon = EmptyIcon, announce }: {
  title: string;
  description: string;
  action?: React.ReactNode;
  icon?: typeof EmptyIcon;
  announce?: boolean;
}) {
  return <div className="unified-empty" role={announce ? "status" : undefined}>
    <Icon size={28} aria-hidden="true" />
    <h2>{title}</h2>
    <p>{description}</p>
    {action}
  </div>;
}

export function Notice({ kind, children }: { kind: "success" | "error" | "info"; children: React.ReactNode }) {
  return <div className={`notice ${kind}`} role={kind === "error" ? "alert" : "status"}>{kind === "error" && <CircleAlert size={16} />}{children}</div>;
}
