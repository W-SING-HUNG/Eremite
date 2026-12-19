import { WorkspaceHeader } from "./ui/surface";
import Link from "next/link";
import { CommandTrigger } from "@/app/_components/command-trigger";
import { useProjectUi } from "./project-ui-context";
import { ProjectLifecycleControls } from "@/app/_components/project-lifecycle-controls";
import type { Project } from "@/modules/projects/service";

const tabs = [
  ["content", "资料"],
  ["actions", "行动"],
  ["automations", "自动化"],
] as const;

export function ProjectWorkspaceHeader({
  project,
  activeTab,
}: {
  project: Project;
  activeTab: (typeof tabs)[number][0] | "settings";
}) {
  const ui = useProjectUi();
  return <>
    <WorkspaceHeader title={project.name} description={project.description || "集中管理专案资料、行动与自动化。"}>
      {!ui && <CommandTrigger />}<ProjectLifecycleControls project={project} />
    </WorkspaceHeader>
    <nav className="project-tabs" aria-label="专案视图">
      {tabs.map(([key, label]) => <Link className={activeTab === key ? "active" : ""} aria-current={activeTab === key ? "page" : undefined} href={`/projects/${project.id}?tab=${key}`} key={key}>{label}</Link>)}
    </nav>
  </>;
}
