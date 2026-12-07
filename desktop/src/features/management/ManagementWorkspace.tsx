import type {
  Project,
  SkillInfo,
  Thread,
  Turn,
  WorkflowRun,
} from "../../generated/app-server";
import type { DesktopDestination } from "../../app/useDesktopUi";
import type { ClientRuntime } from "../../rpc/contracts";
import type { ControlPlanePendingApprovalsState } from "../controlplane/useControlPlane";
import { AutomationsPage } from "../automations/AutomationsPage";
import { SkillsPage } from "../extensions/SkillsPage";
import { PluginsPage } from "../plugins/PluginsPage";
import { McpPage } from "../mcp/McpPage";
import { AgentPanelPage } from "../agents/AgentPanelPage";
import { SciencePanelPage } from "../science/SciencePanelPage";
import { ControlPlanePage } from "../controlplane/ControlPlanePage";

interface ManagementWorkspaceProps {
  destination: DesktopDestination;
  runtime: ClientRuntime;
  project: Project | null;
  onThreadCreated(thread: Thread): void;
  onOpenThread(threadId: string): void;
  onCreateSkill(skill: SkillInfo): Promise<void>;
  /**
   * Agent-inbox needs-you inputs, forwarded only to that destination. The
   * approvals signal is the App-level hook result shared with the sidebar
   * badge — this layer creates no second control-plane session.
   */
  threads?: Thread[];
  turns?: Turn[];
  workflows?: WorkflowRun[];
  selectedThreadId?: string | null;
  controlPlaneApprovals?: ControlPlanePendingApprovalsState;
  onOpenControlPlaneApprovals?: () => void;
}

export function ManagementWorkspace({
  destination,
  runtime,
  project,
  onThreadCreated,
  onOpenThread,
  onCreateSkill,
  threads,
  turns,
  workflows,
  selectedThreadId,
  controlPlaneApprovals,
  onOpenControlPlaneApprovals,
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
    return (
      <AgentPanelPage
        threads={threads}
        turns={turns}
        workflows={workflows}
        selectedThreadId={selectedThreadId}
        controlPlaneApprovals={controlPlaneApprovals}
        onOpenControlPlaneApprovals={onOpenControlPlaneApprovals}
        onOpenThread={onOpenThread}
      />
    );
  }
  if (destination === "science") {
    return <SciencePanelPage />;
  }
  if (destination === "control-plane") {
    return <ControlPlanePage />;
  }
  return <McpPage runtime={runtime} project={project} />;
}
