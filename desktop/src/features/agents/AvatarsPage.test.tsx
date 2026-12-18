/**
 * Avatars surface tests (desktop, Wave 1): the roster is derived from real
 * mocked mailbox rows only, selection shows the Avatar's detail plus inbox
 * and tasks read through the existing transport, loading/empty/error states
 * are honest, missing fields stay Unknown, there is no merge control, and
 * the surface is reachable from the agents destination tab.
 */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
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
import { AgentPanelPage } from "./AgentPanelPage";
import { AvatarsPage } from "./AvatarsPage";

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

class FakeTransport implements AgentPanelTransport {
  inboxBySession = new Map<string, InboxMessage[]>();
  tasksBySession = new Map<string, AgentTaskSummary[]>();
  error: unknown = null;
  /** When set, every read waits for it before answering. */
  rosterGate: Promise<void> | null = null;
  inboxCalls: string[] = [];
  taskCalls: string[] = [];
  sent: SendMessageInput[] = [];
  created: SendMessageInput[] = [];
  transitions: TaskTransitionInput[] = [];

  async listInbox(session: string): Promise<InboxMessage[]> {
    this.inboxCalls.push(session);
    if (this.rosterGate) await this.rosterGate;
    if (this.error) throw this.error;
    return this.inboxBySession.get(session) ?? [];
  }

  async listTasks(session: string): Promise<AgentTaskSummary[]> {
    this.taskCalls.push(session);
    if (this.rosterGate) await this.rosterGate;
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
      id: "task-created",
      fromSession: input.from,
      toSession: input.to,
      state: "submitted",
    });
  }

  async taskTransition(input: TaskTransitionInput): Promise<AgentTaskSummary> {
    this.transitions.push(input);
    return task({ id: input.id, state: "working" });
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

describe("avatars surface", () => {
  it("renders the roster from real transport rows, selects an Avatar, and shows detail plus inbox", async () => {
    const transport = new FakeTransport();
    transport.tasksBySession.set("cli", [
      task({
        id: "task-1",
        fromSession: "cli",
        toSession: "ses_a",
        state: "working",
        updatedAt: NOW + 5_000,
      }),
      task({
        id: "task-2",
        fromSession: "cli",
        toSession: "ses_b",
        state: "completed",
        updatedAt: NOW + 2_000,
      }),
    ]);
    transport.inboxBySession.set("cli", [
      message({
        id: "msg-root",
        fromSession: "ses_b",
        toSession: "cli",
        body: "ses_b finished the review",
        createdAt: NOW + 3_000,
      }),
    ]);
    transport.inboxBySession.set("ses_a", [
      message({
        id: "msg-a",
        fromSession: "cli",
        toSession: "ses_a",
        body: "please patch the inbox",
        createdAt: NOW + 1_000,
      }),
    ]);
    transport.tasksBySession.set("ses_a", [
      task({
        id: "task-1",
        fromSession: "cli",
        toSession: "ses_a",
        state: "working",
        updatedAt: NOW + 5_000,
      }),
    ]);
    transport.tasksBySession.set("ses_b", [
      task({
        id: "task-2",
        fromSession: "cli",
        toSession: "ses_b",
        state: "completed",
        updatedAt: NOW + 2_000,
      }),
    ]);
    const onOpenReview = vi.fn();
    render(
      <AvatarsPage
        transport={transport}
        session="cli"
        onOpenReview={onOpenReview}
      />,
    );

    const roster = await screen.findByTestId("avatar-roster");
    expect(within(roster).getByText("ses_a")).toBeTruthy();
    expect(within(roster).getByText("ses_b")).toBeTruthy();
    expect(within(roster).getAllByText("Working").length).toBeGreaterThan(0);
    expect(within(roster).getAllByText("Completed").length).toBeGreaterThan(0);
    // Honest roadmap banner: this is mailbox data; full management is later.
    expect(
      screen.getByTestId("avatars-roadmap-banner").textContent,
    ).toContain("control-plane API");

    // The first Avatar is selected automatically; detail and activity load
    // from the selected session's own listInbox/listTasks reads.
    const detail = screen.getByTestId("avatar-detail");
    expect(
      within(detail).getByRole("heading", { name: "ses_a" }),
    ).toBeTruthy();
    expect(
      await within(detail).findByText("please patch the inbox"),
    ).toBeTruthy();
    expect(within(detail).getAllByText("task-1").length).toBeGreaterThan(0);
    expect(
      within(detail).getByText("Requested by cli; assigned to ses_a"),
    ).toBeTruthy();
    expect(detail.querySelector('[data-field="last-activity"] time')).toBeTruthy();

    // Selecting another Avatar reads its inbox/tasks and swaps the detail.
    fireEvent.click(within(roster).getByRole("button", { name: /ses_b/ }));
    expect(
      within(detail).getByRole("heading", { name: "ses_b" }),
    ).toBeTruthy();
    expect(
      await within(detail).findByText("No messages for this Avatar yet."),
    ).toBeTruthy();
    expect(within(detail).getAllByText("task-2").length).toBeGreaterThan(0);
    expect(
      within(detail).getByText(
        "No active task — latest task task-2 is completed",
      ),
    ).toBeTruthy();
    expect(transport.inboxCalls).toContain("ses_a");
    expect(transport.taskCalls).toContain("ses_b");

    // The read-only team board is embedded from the same real data; review
    // navigates outward and there is no merge control anywhere.
    const board = screen.getByTestId("multi-agent-board");
    expect(board).toBeTruthy();
    expect(screen.queryByRole("button", { name: /merge/i })).toBeNull();
    fireEvent.click(
      within(board).getByRole("button", {
        name: "Review agent ses_a in Changes",
      }),
    );
    await waitFor(() => expect(onOpenReview).toHaveBeenCalledTimes(1));
    expect(onOpenReview.mock.calls[0][0]).toMatchObject({
      sessionId: "ses_a",
      worktreePath: null,
    });

    // Read-only: no send, create or transition was ever attempted.
    expect(transport.sent).toHaveLength(0);
    expect(transport.created).toHaveLength(0);
    expect(transport.transitions).toHaveLength(0);
  });

  it("shows a loading status while the mailbox read is pending", async () => {
    const transport = new FakeTransport();
    let release!: () => void;
    transport.rosterGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    transport.tasksBySession.set("cli", [
      task({ id: "task-1", fromSession: "cli", toSession: "ses_a" }),
    ]);
    render(<AvatarsPage transport={transport} session="cli" />);

    expect(screen.getByRole("status").textContent).toContain(
      "Loading Avatars",
    );
    expect(screen.queryByTestId("avatar-roster")).toBeNull();

    await act(async () => {
      release();
      for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
    });

    const roster = await screen.findByTestId("avatar-roster");
    expect(within(roster).getByText("ses_a")).toBeTruthy();
    expect(screen.queryByText("Loading Avatars…")).toBeNull();
  });

  it("shows an honest empty state in role=status when the mailbox has no teammates", async () => {
    render(<AvatarsPage transport={new FakeTransport()} session="cli" />);

    const empty = await screen.findByTestId("avatars-empty");
    expect(empty.getAttribute("role")).toBe("status");
    expect(empty.textContent).toContain("No Avatars in this mailbox yet");
    // No invented rows and no empty board pretending to be data.
    expect(screen.queryByTestId("avatar-roster")).toBeNull();
    expect(screen.queryByTestId("multi-agent-board")).toBeNull();
  });

  it("shows role=alert with the real error and recovers on retry", async () => {
    const transport = new FakeTransport();
    transport.error = new Error("the CLI is down");
    render(<AvatarsPage transport={transport} session="cli" />);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Avatars could not be read");
    expect(alert.textContent).toContain("the CLI is down");
    // A failed read is never rendered as an empty roster.
    expect(screen.queryByTestId("avatars-empty")).toBeNull();
    expect(screen.queryByTestId("avatar-roster")).toBeNull();

    transport.error = null;
    transport.tasksBySession.set("cli", [
      task({
        id: "task-7",
        fromSession: "cli",
        toSession: "ses_retry",
        state: "submitted",
      }),
    ]);
    transport.tasksBySession.set("ses_retry", []);

    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));

    const roster = await screen.findByTestId("avatar-roster");
    expect(within(roster).getByText("ses_retry")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps missing role, instructions, task and status honestly Unknown", async () => {
    const transport = new FakeTransport();
    transport.inboxBySession.set("cli", [
      message({
        id: "msg-new",
        fromSession: "ses_new",
        toSession: "cli",
        body: "hello from a new session",
        createdAt: NOW,
        readAt: null,
      }),
    ]);
    transport.inboxBySession.set("ses_new", [
      message({
        id: "msg-new",
        fromSession: "cli",
        toSession: "ses_new",
        body: "hello from a new session",
        createdAt: NOW,
        readAt: null,
      }),
    ]);
    render(<AvatarsPage transport={transport} session="cli" />);

    const roster = await screen.findByTestId("avatar-roster");
    expect(within(roster).getByText("ses_new")).toBeTruthy();
    expect(within(roster).getByText("Role: Unknown")).toBeTruthy();
    expect(within(roster).getByText("Unknown")).toBeTruthy();
    expect(within(roster).getByText("Current task: None")).toBeTruthy();
    expect(within(roster).queryByText("Working")).toBeNull();

    const detail = screen.getByTestId("avatar-detail");
    expect(detail.querySelector('[data-field="role"]')?.textContent).toBe(
      "Unknown",
    );
    expect(
      detail.querySelector('[data-field="instructions"]')?.textContent,
    ).toBe("Unknown");
    expect(
      detail.querySelector('[data-field="current-task"]')?.textContent,
    ).toBe("No task on record");
    expect(detail.querySelector('[data-field="owner"]')?.textContent).toBe(
      "Unknown",
    );
    expect(detail.querySelector('[data-field="status"]')?.textContent).toBe(
      "Unknown",
    );
    // Last activity is a real timestamp from the message, not omitted.
    expect(detail.querySelector('[data-field="last-activity"] time')).toBeTruthy();
    expect(
      await within(detail).findByText("hello from a new session"),
    ).toBeTruthy();
    await waitFor(() =>
      expect(
        within(detail).getByText("No tasks for this Avatar yet."),
      ).toBeTruthy(),
    );

    // Unknown status stays in the board's Unknown column, raw text kept.
    const unknownColumn = document.querySelector('[data-column="unknown"]');
    expect(unknownColumn?.textContent).toContain("ses_new");
    expect(unknownColumn?.textContent).toContain("Status: unknown");
  });

  it("is reachable from the agents destination through the Avatars tab", async () => {
    const transport = new FakeTransport();
    transport.tasksBySession.set("cli", [
      task({
        id: "task-1",
        fromSession: "cli",
        toSession: "ses_a",
        state: "working",
      }),
    ]);
    transport.tasksBySession.set("ses_a", [
      task({
        id: "task-1",
        fromSession: "cli",
        toSession: "ses_a",
        state: "working",
      }),
    ]);
    render(<AgentPanelPage transport={transport} />);

    // The existing inbox remains the default tab and still renders.
    expect(
      await screen.findByText("No mail for this session yet"),
    ).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Inbox" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Board" })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Avatars" }));

    expect(
      screen.getByRole("heading", { level: 2, name: "Avatars" }),
    ).toBeTruthy();
    expect(
      screen.getByTestId("avatars-roadmap-banner").textContent,
    ).toContain("control-plane API");
    const roster = await screen.findByTestId("avatar-roster");
    expect(within(roster).getByText("ses_a")).toBeTruthy();
    expect(await screen.findByTestId("multi-agent-board")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /merge/i })).toBeNull();

    // Switching back keeps the original agent panel working.
    fireEvent.click(screen.getByRole("tab", { name: "Inbox" }));
    expect(
      await screen.findByText("No mail for this session yet"),
    ).toBeTruthy();
  });
});
