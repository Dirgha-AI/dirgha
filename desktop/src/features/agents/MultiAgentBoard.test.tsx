/**
 * Multi-agent board tests (dirgha W92): grouping by project/worktree,
 * unknown-status honesty, read-only selection summary from the existing
 * transport, blocking conflict warnings, and the absence of any merge
 * action. All transports are mocks; the board must never send, create a
 * task, or transition one.
 */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import type {
  AgentPanelTransport,
  AgentTaskSummary,
  InboxMessage,
  SendMessageInput,
  SentMessage,
  TaskTransitionInput,
} from "./agentPanelTransport";
import {
  boardColumnForStatus,
  buildAgentsFromTasks,
  MultiAgentBoard,
  type BoardAgent,
} from "./MultiAgentBoard";

const NOW = 1_700_000_000_000;

function message(overrides: Partial<InboxMessage> = {}): InboxMessage {
  return {
    id: "msg-1",
    fromSession: "ses_a",
    toSession: "cli",
    body: "hello from ses_a",
    createdAt: NOW,
    deliveredAt: NOW + 1_000,
    readAt: null,
    attempt: 1,
    ...overrides,
  };
}

function task(overrides: Partial<AgentTaskSummary> = {}): AgentTaskSummary {
  return {
    id: "task-1",
    fromSession: "cli",
    toSession: "ses_a",
    skillId: null,
    state: "working",
    attempt: 1,
    createdAt: NOW,
    expiresAt: null,
    updatedAt: NOW,
    ...overrides,
  };
}

function agent(overrides: Partial<BoardAgent> = {}): BoardAgent {
  return {
    id: "ses_a",
    sessionId: "ses_a",
    currentTask: "task-1",
    currentTaskId: "task-1",
    rawStatus: "working",
    project: "dirgha",
    worktreePath: "D:/repo/.fleet/goal-a",
    branch: "fleet/goal/a",
    changedFileCount: 3,
    ...overrides,
  };
}

class FakeTransport implements AgentPanelTransport {
  inboxBySession = new Map<string, InboxMessage[]>();
  tasksBySession = new Map<string, AgentTaskSummary[]>();
  error: unknown = null;
  sent: SendMessageInput[] = [];
  created: SendMessageInput[] = [];
  transitions: TaskTransitionInput[] = [];
  inboxCalls: string[] = [];
  taskCalls: string[] = [];

  async listInbox(session: string): Promise<InboxMessage[]> {
    this.inboxCalls.push(session);
    if (this.error) throw this.error;
    return this.inboxBySession.get(session) ?? [];
  }

  async listTasks(session: string): Promise<AgentTaskSummary[]> {
    this.taskCalls.push(session);
    if (this.error) throw this.error;
    return this.tasksBySession.get(session) ?? [];
  }

  async sendMessage(input: SendMessageInput): Promise<SentMessage> {
    this.sent.push(input);
    return {
      id: "msg-sent",
      from: input.from,
      to: input.to,
      createdAt: NOW,
      attempt: 0,
    };
  }

  async createTask(input: SendMessageInput): Promise<AgentTaskSummary> {
    this.created.push(input);
    return task({
      state: "submitted",
      fromSession: input.from,
      toSession: input.to,
    });
  }

  async taskTransition(input: TaskTransitionInput): Promise<AgentTaskSummary> {
    this.transitions.push(input);
    return task({ state: "working", id: input.id });
  }
}

beforeEach(() => {
  initI18n();
  __setLocaleForTests("en");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("board status mapping", () => {
  it("maps known states honestly and keeps everything else unknown", () => {
    expect(boardColumnForStatus("submitted")).toBe("queued");
    expect(boardColumnForStatus("pending")).toBe("queued");
    expect(boardColumnForStatus("queued")).toBe("queued");
    expect(boardColumnForStatus("working")).toBe("running");
    expect(boardColumnForStatus("running")).toBe("running");
    expect(boardColumnForStatus("input-required")).toBe("waiting");
    expect(boardColumnForStatus("waiting")).toBe("waiting");
    expect(boardColumnForStatus("waiting_approval")).toBe("waiting");
    expect(boardColumnForStatus("completed")).toBe("complete");
    expect(boardColumnForStatus("complete")).toBe("complete");
    expect(boardColumnForStatus("failed")).toBe("failed");
    // Terminal-but-not-failed states are never guessed into failed.
    expect(boardColumnForStatus("canceled")).toBe("unknown");
    expect(boardColumnForStatus("cancelled")).toBe("unknown");
    expect(boardColumnForStatus("lost")).toBe("unknown");
    expect(boardColumnForStatus("idle")).toBe("unknown");
    expect(boardColumnForStatus("archived")).toBe("unknown");
    expect(boardColumnForStatus("interrupted")).toBe("unknown");
    expect(boardColumnForStatus("mystery")).toBe("unknown");
    expect(boardColumnForStatus("  WORKING ")).toBe("running");
  });

  it("derives one agent per other session with the latest task as current", () => {
    const agents = buildAgentsFromTasks(
      [
        task({ id: "old", toSession: "ses_a", updatedAt: NOW }),
        task({ id: "new", toSession: "ses_a", updatedAt: NOW + 5_000 }),
        task({ id: "b", fromSession: "ses_b", toSession: "cli" }),
      ],
      [],
      "cli",
    );
    expect(agents).toHaveLength(2);
    expect(agents[0]).toMatchObject({
      sessionId: "ses_a",
      currentTask: "new",
      rawStatus: "working",
      project: null,
      worktreePath: null,
    });
    expect(agents[1].sessionId).toBe("ses_b");
  });
});

describe("multi-agent board", () => {
  it("groups agents by project/worktree with all six columns", async () => {
    const transport = new FakeTransport();
    const agents = [
      agent({ id: "ses_a", sessionId: "ses_a", rawStatus: "working" }),
      agent({
        id: "ses_b",
        sessionId: "ses_b",
        rawStatus: "submitted",
        project: "dirgha",
        worktreePath: "D:/repo/.fleet/goal-b",
      }),
      agent({
        id: "ses_c",
        sessionId: "ses_c",
        rawStatus: "completed",
        project: "other",
        worktreePath: "D:/repo/.fleet/goal-c",
      }),
    ];
    render(
      <MultiAgentBoard transport={transport} session="cli" agents={agents} />,
    );

    expect(await screen.findByTestId("multi-agent-board")).toBeTruthy();
    // Two project/worktree groups in the first fixture pair plus "other".
    expect(screen.getAllByText("dirgha").length).toBeGreaterThan(0);
    expect(screen.getAllByText("other")).toHaveLength(1);
    for (const column of [
      "Queued",
      "Running",
      "Waiting",
      "Complete",
      "Failed",
      "Unknown",
    ]) {
      expect(screen.getAllByText(column).length).toBeGreaterThan(0);
    }
    // Agent cards show task, worktree path and changed-file count.
    expect(
      screen.getAllByText(/Current task: task-1/).length,
    ).toBeGreaterThan(0);
    expect(screen.getByText("D:/repo/.fleet/goal-a")).toBeTruthy();
    expect(screen.getAllByText("3 changed files").length).toBeGreaterThan(0);
  });

  it("renders an unrecognised status in Unknown with its raw text kept", async () => {
    const transport = new FakeTransport();
    render(
      <MultiAgentBoard
        transport={transport}
        session="cli"
        agents={[
          agent({ id: "ses_x", sessionId: "ses_x", rawStatus: "mystery" }),
          agent({ id: "ses_y", sessionId: "ses_y", rawStatus: "canceled" }),
        ]}
      />,
    );
    expect(await screen.findByTestId("multi-agent-board")).toBeTruthy();
    expect(screen.getByText(/Status: mystery/)).toBeTruthy();
    expect(screen.getByText(/Status: canceled/)).toBeTruthy();
    // Neither was guessed into Failed: the Failed column stays empty.
    const failedColumn = document.querySelector('[data-column="failed"]');
    expect(failedColumn?.textContent).toContain("No agents here.");
    const unknownColumn = document.querySelector('[data-column="unknown"]');
    expect(unknownColumn?.textContent).toContain("ses_x");
    expect(unknownColumn?.textContent).toContain("ses_y");
  });

  it("opens a read-only summary from the existing transport on selection", async () => {
    const transport = new FakeTransport();
    transport.inboxBySession.set("ses_a", [
      message({ id: "m-1", body: "summary event text" }),
    ]);
    const taskRow = task({ id: "task-9", state: "completed" });
    transport.tasksBySession.set("ses_a", [taskRow]);
    const onOpenAgent = vi.fn();
    render(
      <MultiAgentBoard
        transport={transport}
        session="cli"
        agents={[agent()]}
        onOpenAgent={onOpenAgent}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: "Select agent ses_a for summary",
      }),
    );
    const summary = await screen.findByTestId("board-summary");
    expect(summary.textContent).toContain("Agent summary");
    expect(await screen.findByText("summary event text")).toBeTruthy();
    expect(screen.getByText("task-9")).toBeTruthy();
    // The summary read the selected session through the existing transport.
    expect(transport.inboxCalls).toContain("ses_a");
    expect(transport.taskCalls).toContain("ses_a");
    // Read-only: selection performed no write of any kind.
    expect(transport.sent).toHaveLength(0);
    expect(transport.created).toHaveLength(0);
    expect(transport.transitions).toHaveLength(0);

    fireEvent.click(
      screen.getByRole("button", { name: "Open agent detail for ses_a" }),
    );
    expect(onOpenAgent).toHaveBeenCalledWith("ses_a");
  });

  it("shows a blocking warning for conflicting worktrees and never merges", async () => {
    const transport = new FakeTransport();
    render(
      <MultiAgentBoard
        transport={transport}
        session="cli"
        agents={[
          agent({ id: "ses_a", sessionId: "ses_a" }),
          agent({
            id: "ses_b",
            sessionId: "ses_b",
            currentTask: "task-2",
            currentTaskId: "task-2",
          }),
        ]}
      />,
    );
    await screen.findByTestId("multi-agent-board");
    expect(screen.getAllByRole("alert").length).toBeGreaterThan(0);
    expect(
      screen.getAllByText(/Conflicting worktrees/)[0],
    ).toBeTruthy();
    expect(screen.getAllByText("Worktree conflict")).toBeTruthy();
    // There is no merge control to press, in any state.
    expect(
      screen.queryByRole("button", { name: /merge/i }),
    ).toBeNull();
  });

  it("navigates to Changes for review without merging or changing tasks", async () => {
    const transport = new FakeTransport();
    const onOpenReview = vi.fn();
    const row = agent();
    render(
      <MultiAgentBoard
        transport={transport}
        session="cli"
        agents={[row]}
        onOpenReview={onOpenReview}
      />,
    );
    await screen.findByTestId("multi-agent-board");
    fireEvent.click(
      screen.getByRole("button", { name: "Review agent ses_a in Changes" }),
    );
    await waitFor(() => expect(onOpenReview).toHaveBeenCalledTimes(1));
    expect(onOpenReview.mock.calls[0][0]).toEqual(row);
    expect(transport.sent).toHaveLength(0);
    expect(transport.transitions).toHaveLength(0);
  });

  it("shows a designed empty state and omits unavailable counts", async () => {
    render(
      <MultiAgentBoard
        transport={new FakeTransport()}
        session="cli"
        agents={[]}
      />,
    );
    expect(await screen.findByText("No agents found")).toBeTruthy();
    expect(
      screen.queryByText(/changed files/),
    ).toBeNull();
  });

  it("derives agents from the anchor session transport when no read-model is given", async () => {
    const transport = new FakeTransport();
    transport.tasksBySession.set("cli", [
      task({ id: "task-1", toSession: "ses_a", state: "working" }),
      task({ id: "task-2", fromSession: "ses_b", toSession: "cli", state: "submitted" }),
    ]);
    render(<MultiAgentBoard transport={transport} session="cli" />);
    expect(await screen.findByText("Unknown project")).toBeTruthy();
    expect(screen.getByText("Unknown worktree")).toBeTruthy();
    expect(screen.getByText(/Current task: task-1/)).toBeTruthy();
    expect(screen.getByText(/Current task: task-2/)).toBeTruthy();
    expect(screen.getByText(/Status: submitted/)).toBeTruthy();
  });

  it("quotes a transport failure instead of faking an empty board", async () => {
    const transport = new FakeTransport();
    transport.error = new Error("the CLI is down");
    render(<MultiAgentBoard transport={transport} session="cli" />);
    expect(
      await screen.findByText("Agents could not be read"),
    ).toBeTruthy();
    expect(screen.getByText(/the CLI is down/)).toBeTruthy();
    expect(screen.queryByText("No agents found")).toBeNull();
  });
});
