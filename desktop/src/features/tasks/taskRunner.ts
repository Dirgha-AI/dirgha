/**
 * Task/agent manager runner (DESK-14).
 *
 * The manager never spawns processes itself. It talks to this injectable
 * interface, and the production implementation reuses the existing desktop
 * agent transport (the `dirgha agent task ... --json` CLI contract behind the
 * Tauri runner) — no new server, no new dependency, and tests inject a fake
 * runner. Each root maps to a stable session key so tasks stay grouped by the
 * workspace root they were spawned from.
 */

import {
  AgentCliMissingError,
  CliAgentTransport,
  type AgentPanelTransport,
  type AgentTaskSummary,
  type CliRunner,
} from "../agents/agentPanelTransport";
import { createDesktopAgentTransport } from "../agents/desktopAgentTransport";
import {
  normalizeTaskStatus,
  type ManagedTask,
  type TaskRoot,
} from "./taskManagerModel";

export interface SpawnTaskInput {
  root: TaskRoot;
  title: string;
  prompt: string;
  model?: string;
}

export interface TaskAttachment {
  taskId: string;
  sessionId: string;
  attachedAt: number;
  logPath: string | null;
}

/**
 * Everything the task manager needs from its host. Methods are async because
 * production shells the local CLI; fixtures answer synchronously or async.
 */
export interface TaskManagerRunner {
  listTasks(root: TaskRoot): Promise<ManagedTask[]>;
  spawnTask(input: SpawnTaskInput): Promise<ManagedTask>;
  stopTask(task: ManagedTask): Promise<ManagedTask>;
  attachTask(task: ManagedTask): Promise<TaskAttachment>;
}

/** The CLI session key that holds a root's managed tasks. */
export function taskRootSession(root: Pick<TaskRoot, "id">): string {
  const safe = root.id.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 90);
  return `taskroot-${safe || "root"}`;
}

function baseTask(
  root: Pick<TaskRoot, "id" | "path">,
  summary: AgentTaskSummary,
): ManagedTask {
  return {
    id: summary.id,
    rootId: root.id,
    rootPath: root.path,
    title: summary.skillId ?? `Task ${summary.id}`,
    status: normalizeTaskStatus(summary.state),
    rawStatus: summary.state,
    worktreePath: null,
    branch: null,
    model: null,
    tokens: null,
    lastActivityAt: summary.updatedAt,
    sessionId: summary.toSession,
    attachedAt: null,
    error: summary.state === "failed" ? "Task reported failed by the runner." : null,
  };
}

/**
 * Runner over the existing agent task CLI transport. It reuses the mailbox
 * task lifecycle (`createTask` / `taskTransition` / `listTasks`) and keeps
 * each workspace root in its own task session.
 *
 * Worktree, branch and token totals are not part of the CLI task summary, so
 * they stay null (rendered "Not reported") rather than being invented.
 */
export class CliTaskManagerRunner implements TaskManagerRunner {
  constructor(private readonly transport: AgentPanelTransport) {}

  async listTasks(root: TaskRoot): Promise<ManagedTask[]> {
    const summaries = await this.transport.listTasks(taskRootSession(root));
    return summaries.map((summary) => baseTask(root, summary));
  }

  async spawnTask(input: SpawnTaskInput): Promise<ManagedTask> {
    const summary = await this.transport.createTask({
      from: "desktop",
      to: taskRootSession(input.root),
      body: input.prompt.trim() || input.title.trim(),
    });
    const task = baseTask(input.root, summary);
    return {
      ...task,
      title: input.title.trim() || task.title,
      prompt: input.prompt,
      model: input.model?.trim() || null,
    };
  }

  async stopTask(task: ManagedTask): Promise<ManagedTask> {
    const updated = await this.transport.taskTransition({
      id: task.id,
      verb: "cancel",
      actor: "desktop",
    });
    const next = baseTask(
      { id: task.rootId, path: task.rootPath },
      updated,
    );
    return {
      ...task,
      status: next.status,
      rawStatus: next.rawStatus,
      lastActivityAt: next.lastActivityAt,
      sessionId: next.sessionId ?? task.sessionId,
    };
  }

  async attachTask(task: ManagedTask): Promise<TaskAttachment> {
    return {
      taskId: task.id,
      sessionId:
        task.sessionId ??
        taskRootSession({ id: task.rootId }),
      attachedAt: Date.now(),
      logPath: null,
    };
  }
}

/** Build a runner over any CliRunner (the same seam the agent panel uses). */
export function createCliTaskManagerRunner(run: CliRunner): TaskManagerRunner {
  return new CliTaskManagerRunner(new CliAgentTransport(run));
}

/** The desktop app's default runner; injectable in tests and previews. */
export function createDesktopTaskManagerRunner(): TaskManagerRunner {
  return new CliTaskManagerRunner(createDesktopAgentTransport());
}

export function isTaskRunnerCliMissing(error: unknown): boolean {
  if (error instanceof AgentCliMissingError) return true;
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (code === "ENOENT" || code === "AGENT_CLI_NOT_FOUND") return true;
  }
  return false;
}
