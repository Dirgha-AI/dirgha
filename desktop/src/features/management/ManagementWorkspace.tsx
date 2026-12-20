import type { Project, SkillInfo, Thread } from "../../generated/app-server";
import type { DesktopDestination } from "../../app/useDesktopUi";
import type { ClientRuntime } from "../../rpc/contracts";
import { AutomationsPage } from "../automations/AutomationsPage";
import { SkillsPage } from "../extensions/SkillsPage";
import { PluginsPage } from "../plugins/PluginsPage";
import { McpPage } from "../mcp/McpPage";
import { AgentPanelPage } from "../agents/AgentPanelPage";
import { SciencePanelPage } from "../science/SciencePanelPage";
import { ControlPlanePage } from "../controlplane/ControlPlanePage";
import { EvidencePage } from "../evidence/EvidencePage";
import { TaskManagerPage } from "../tasks/TaskManagerPage";
import { taskRootsFromProjects } from "../tasks/taskManagerModel";

interface ManagementWorkspaceProps {
  destination: DesktopDestination;
  runtime: ClientRuntime;
  project: Project | null;
  /** Every open workspace root; the task manager groups tasks by these. */
  projects: Project[];
  onThreadCreated(thread: Thread): void;
  onOpenThread(threadId: string): void;
  onOpenReview?(): void;
  onCreateSkill(skill: SkillInfo): Promise<void>;
}

export function ManagementWorkspace({
  destination,
  runtime,
  project,
  projects,
  onThreadCreated,
  onOpenThread,
  onOpenReview,
  onCreateSkill,
}: ManagementWorkspaceProps) {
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
  if (destination === "agents") {
    return <AgentPanelPage onOpenReview={onOpenReview} />;
  }
  if (destination === "tasks") {
    return <TaskManagerPage roots={taskRootsFromProjects(projects)} />;
  }
  if (destination === "science") {
    return <SciencePanelPage />;
  }
  if (destination === "control-plane") {
    return <ControlPlanePage />;
  }
  if (destination === "evidence") {
    return <EvidencePage />;
  }
  return <McpPage runtime={runtime} project={project} />;
}
