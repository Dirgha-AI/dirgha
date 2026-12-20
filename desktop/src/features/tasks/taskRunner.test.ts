import { describe, expect, it } from "vitest";

import type {
  AgentPanelTransport,
  AgentTaskSummary,
  InboxMessage,
  SendMessageInput,
  SentMessage,
  TaskTransitionInput,
} from "../agents/agentPanelTransport";
import { createCliTaskManagerRunner, CliTaskManagerRunner, taskRootSession } from "./taskRunner";
import type { TaskRoot } from "./taskManagerModel";

const NOW = 1_700_000_000_000;

class FakeTransport implements AgentPanelTransport {
  tasks: AgentTaskSummary[] = [];
  created: SendMessageInput[] = [];
  transitions: TaskTransitionInput[] = [];
  sessions: string[] = [];

  async listInbox(): Promise<InboxMessage[]> {
    return [];
  }

  async listTasks(session: string): Promise<AgentTaskSummary[]> {
    this.sessions.push(session);
    return this.tasks;
  }

  async sendMessage(input: SendMessageInput): Promise<SentMessage> {
    return { id: "msg", from: input.from, to: input.to, createdAt: NOW, attempt: 0 };
  }

  async createTask(input: SendMessageInput): Promise<AgentTaskSummary> {
    this.created.push(input);
    return summary({ id: "task-new", state: "submitted", toSession: input.to });
  }

  async taskTransition(input: TaskTransitionInput): Promise<AgentTaskSummary> {
    this.transitions.push(input);
    return summary({ id: input.id, state: "canceled", toSession: "taskroot-root-a" });
  }
}

function summary(overrides: Partial<AgentTaskSummary> = {}): AgentTaskSummary {
  return {
    id: "task-1",
    fromSession: "desktop",
    toSession: "taskroot-root-a",
    skillId: null,
    state: "working",
    attempt: 1,
    createdAt: NOW,
    expiresAt: null,
    updatedAt: NOW + 5,
    ...overrides,
  };
}

const root: TaskRoot = { id: "root-a", path: "/work/a", name: "Repo A" };

describe("CLI-backed task manager runner", () => {
  it("derives a stable safe session key per root", () => {
    expect(taskRootSession({ id: "root-a" })).toBe("taskroot-root-a");
    expect(taskRootSession({ id: "repo/with spaces" })).toBe(
      "taskroot-repo_with_spaces",
    );
  });

  it("lists tasks in the root session and leaves unreported metadata null", async () => {
    const transport = new FakeTransport();
    transport.tasks = [summary()];
    const runner = new CliTaskManagerRunner(transport);
    const tasks = await runner.listTasks(root);
    expect(transport.sessions).toEqual(["taskroot-root-a"]);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      id: "task-1",
      rootId: "root-a",
      rootPath: "/work/a",
      status: "running",
      rawStatus: "working",
      worktreePath: null,
      branch: null,
      model: null,
      tokens: null,
      lastActivityAt: NOW + 5,
      sessionId: "taskroot-root-a",
    });
  });

  it("spawns through the mailbox task create command with title and model", async () => {
    const transport = new FakeTransport();
    const runner = new CliTaskManagerRunner(transport);
    const spawned = await runner.spawnTask({
      root,
      title: "Fix onboarding",
      prompt: "Update the copy",
      model: "model-x",
    });
    expect(transport.created).toEqual([
      { from: "desktop", to: "taskroot-root-a", body: "Update the copy" },
    ]);
    expect(spawned).toMatchObject({
      id: "task-new",
      title: "Fix onboarding",
      status: "queued",
      model: "model-x",
      prompt: "Update the copy",
    });
  });

  it("stops through the mailbox task cancel transition", async () => {
    const transport = new FakeTransport();
    const runner = new CliTaskManagerRunner(transport);
    const task = await runner.listTasks(root).then(() =>
      runner.spawnTask({ root, title: "Ship", prompt: "Ship it" }),
    );
    const stopped = await runner.stopTask(task);
    expect(transport.transitions).toEqual([
      { id: "task-new", verb: "cancel", actor: "desktop" },
    ]);
    expect(stopped.status).toBe("stopped");
    expect(stopped.rawStatus).toBe("canceled");
  });

  it("attaches to the task's recorded session", async () => {
    const runner = new CliTaskManagerRunner(new FakeTransport());
    const attachment = await runner.attachTask({
      id: "task-1",
      rootId: "root-a",
      rootPath: "/work/a",
      title: "Ship",
      status: "running",
      rawStatus: "working",
      worktreePath: null,
      branch: null,
      model: null,
      tokens: null,
      lastActivityAt: NOW,
      sessionId: "sess-9",
      attachedAt: null,
      error: null,
    });
    expect(attachment).toMatchObject({
      taskId: "task-1",
      sessionId: "sess-9",
      logPath: null,
    });
    expect(attachment.attachedAt).toBeGreaterThan(0);
  });

  it("can be created over the existing CLI runner seam", async () => {
    const argvCalls: string[][] = [];
    const runner = createCliTaskManagerRunner(async (argv) => {
      argvCalls.push(argv);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ tasks: [summary()] }),
        stderr: "",
      };
    });
    const tasks = await runner.listTasks(root);
    expect(argvCalls[0]).toEqual([
      "agent",
      "task",
      "list",
      "taskroot-root-a",
      "--json",
    ]);
    expect(tasks[0].status).toBe("running");
  });
});
