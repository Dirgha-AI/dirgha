import { useMemo } from "react";

import type { Project, SkillInfo, Thread } from "../../generated/app-server";
import type { DesktopDestination } from "../../app/useDesktopUi";
import type { ClientRuntime } from "../../rpc/contracts";
import { AutomationsPage } from "../automations/AutomationsPage";
import { SkillsPage } from "../extensions/SkillsPage";
import { ExtensionsManagerPage } from "../extensions/manager/ExtensionsManagerPage";
import { MarketplacePanel } from "../extensions/marketplace";
import { PluginsPage } from "../plugins/PluginsPage";
import { McpPage } from "../mcp/McpPage";
import { AgentPanelPage } from "../agents/AgentPanelPage";
import { SciencePanelPage } from "../science/SciencePanelPage";
import { ControlPlanePage } from "../controlplane/ControlPlanePage";
import { EnterpriseSurfacesPage } from "../enterprise/EnterpriseSurfacesPage";
import { EvidencePage } from "../evidence/EvidencePage";
import { TaskManagerPage } from "../tasks/TaskManagerPage";
import { taskRootsFromProjects } from "../tasks/taskManagerModel";
import { WikiPanelPage } from "../wiki/WikiPanelPage";
import { createAppServerWikiClient } from "../wiki/wikiClient";

interface ManagementWorkspaceProps {
  destination: DesktopDestination;
  runtime: ClientRuntime;
  project: Project | null;
  /** Every open workspace root; the task manager groups tasks by these. */
  projects: Project[];
  /** The active session; the wiki is read from its workspace. */
  threadId?: string | null;
  onThreadCreated(thread: Thread): void;
  onOpenThread(threadId: string): void;
  onOpenReview?(): void;
  onCreateSkill(skill: SkillInfo): Promise<void>;
  onOpenSource?(path: string): void;
}

export function ManagementWorkspace({
  destination,
  runtime,
  project,
  projects,
  threadId = null,
  onThreadCreated,
  onOpenThread,
  onOpenReview,
  onCreateSkill,
  onOpenSource,
}: ManagementWorkspaceProps) {
  const wikiClient = useMemo(
    () => createAppServerWikiClient({ runtime, threadId }),
    [runtime, threadId],
  );
  if (destination === "automations") {
    return (
      <AutomationsPage
        key={project?.id ?? "global"}
        runtime={runtime}
        project={project}
        onThreadCreated={onThreadCreated}
        onOpenThread={onOpenThread}
      />
    );
  }
  if (destination === "skills") {
    return (
      <SkillsPage
        runtime={runtime}
        project={project}
        onCreateSkill={onCreateSkill}
      />
    );
  }
  if (destination === "plugins") {
    return <PluginsPage runtime={runtime} />;
  }
  if (destination === "extensions") {
    return (
      <>
        <ExtensionsManagerPage runtime={runtime} />
        <MarketplacePanel />
      </>
    );
  }
  if (destination === "agents") {
    return <AgentPanelPage onOpenReview={onOpenReview} />;
  }
  if (destination === "tasks") {
    return <TaskManagerPage roots={taskRootsFromProjects(projects)} />;
  }
  if (destination === "wiki") {
    return (
      <WikiPanelPage
        client={wikiClient}
        projectName={project?.displayName ?? null}
        onOpenSource={onOpenSource}
      />
    );
  }
  if (destination === "science") {
    return <SciencePanelPage />;
  }
  if (destination === "control-plane") {
    return <ControlPlanePage />;
  }
  if (destination === "enterprise") {
    return <EnterpriseSurfacesPage />;
  }
  if (destination === "evidence") {
    return <EvidencePage />;
  }
  return <McpPage runtime={runtime} project={project} />;
}
