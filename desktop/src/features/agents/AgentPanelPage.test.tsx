/**
 * Panel tests (dirgha-M20): fixture transports drive every visible state —
 * all lifecycle chips, designed empties, missing CLI, malformed output,
 * send/transition calls, and a `<script>` body that must stay inert text.
 */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import {
  AgentCliMalformedError,
  AgentCliMissingError,
  TASK_STATES,
  type AgentPanelTransport,
  type AgentTaskSummary,
  type InboxMessage,
  type SendMessageInput,
  type TaskTransitionInput,
} from "./agentPanelTransport";
import type { Thread, Turn, WorkflowRun } from "../../generated/app-server";
import type { ApprovalRecord } from "../controlplane/controlPlaneContract";
import type { ControlPlanePendingApprovalsState } from "../controlplane/useControlPlane";
import { AgentPanelPage } from "./AgentPanelPage";

const NOW = 1_700_000_000_000;

function message(overrides: Partial<InboxMessage> = {}): InboxMessage {
  return {
    id: "msg-1",
    fromSession: "ses_a",
    toSession: "cli",
    body: "please review the patch",
    createdAt: NOW,
    deliveredAt: NOW + 1_000,
    readAt: NOW + 2_000,
    attempt: 1,
    ...overrides,
  };
}

function task(state: AgentTaskSummary["state"], overrides: Partial<AgentTaskSummary> = {}): AgentTaskSummary {
  return {
    id: `task-${state}`,
    fromSession: "cli",
    toSession: "ses_a",
    skillId: null,
    state,
    attempt: 1,
    createdAt: NOW,
    expiresAt: null,
    updatedAt: NOW,
    ...overrides,
  };
}

function approval(overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    id: "apr_1",
    workspaceId: "wsp_1",
    tool: "bash",
    action: "shell.run",
    target: "git push origin main",
    input: { command: "git push origin main" },
    hostDigest: "d".repeat(64),
    ruleId: "s2-push",
    ttlSeconds: 45,
    requestedAt: new Date(NOW).toISOString(),
    expiresAt: new Date(NOW + 44_000).toISOString(),
    status: "pending",
    decidedAt: null,
    decidedBy: null,
    decisionNote: null,
    decisionSignature: null,
    secondsRemaining: 44,
    ...overrides,
  };
}

function approvalsSignal(
  overrides: Partial<ControlPlanePendingApprovalsState> = {},
): ControlPlanePendingApprovalsState {
  return {
    phase: "ready",
    approvals: [],
    count: 0,
    known: true,
    loading: false,
    error: null,
    ...overrides,
  };
}

function threadFixture(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-1",
    projectId: "project-1",
    parentThreadId: null,
    title: "Fix the flaky test",
    mode: "code",
    status: "idle",
    model: null,
    connectionId: null,
    reasoningEffort: null,
    contextWindow: null,
    accessPresetOverride: null,
    workspacePath: "/tmp/project",
    worktreePath: null,
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    archivedAt: null,
    ...overrides,
  };
}

function turnFixture(overrides: Partial<Turn> = {}): Turn {
  return {
    id: "turn-1",
    threadId: "thread-1",
    ordinal: 1,
    prompt: "please fix it",
    status: "failed",
    stopReason: null,
    errorCode: null,
    errorMessage: null,
    startedAt: new Date(NOW).toISOString(),
    completedAt: new Date(NOW + 1_000).toISOString(),
    ...overrides,
  };
}

function workflowFixture(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id: "workflow-1",
    threadId: "thread-1",
    turnId: "turn-9",
    kind: "paper2code",
    status: "failed",
    input: {},
    result: {},
    attempt: 1,
    retryOf: null,
    currentStage: "generating",
    progressCurrent: 1,
    progressTotal: 2,
    checkpoint: {},
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW + 2_000).toISOString(),
    startedAt: new Date(NOW).toISOString(),
    completedAt: new Date(NOW + 2_000).toISOString(),
    errorCode: null,
    errorMessage: null,
    ...overrides,
  };
}

class FakeTransport implements AgentPanelTransport {
  inbox: InboxMessage[] = [];
  tasks: AgentTaskSummary[] = [];
  inboxError: unknown = null;
  /** When set, the next `listInbox` waits for it instead of answering. */
  pendingInbox: Promise<InboxMessage[]> | null = null;
  sent: SendMessageInput[] = [];
  created: SendMessageInput[] = [];
  transitions: TaskTransitionInput[] = [];
  inboxCalls = 0;

  async listInbox(): Promise<InboxMessage[]> {
    this.inboxCalls += 1;
    if (this.pendingInbox) {
      const pending = this.pendingInbox;
      this.pendingInbox = null;
      return pending;
    }
    if (this.inboxError) throw this.inboxError;
    return this.inbox;
  }

  async listTasks(): Promise<AgentTaskSummary[]> {
    if (this.inboxError) throw this.inboxError;
    return this.tasks;
  }

  async sendMessage(input: SendMessageInput) {
    this.sent.push(input);
    return { id: "msg-sent", from: input.from, to: input.to, createdAt: NOW, attempt: 0 };
  }

  async createTask(input: SendMessageInput) {
    this.created.push(input);
    return task("submitted", { fromSession: input.from, toSession: input.to });
  }

  async taskTransition(input: TaskTransitionInput) {
    this.transitions.push(input);
    const state = {
      working: "working",
      "input-required": "input-required",
      complete: "completed",
      fail: "failed",
      cancel: "canceled",
    }[input.verb] as AgentTaskSummary["state"];
    return task(state, { id: input.id });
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

describe("agent panel states", () => {
  it("renders inbox read states and every task lifecycle chip with expiry", async () => {
    const transport = new FakeTransport();
    transport.inbox = [
      message(),
      message({
        id: "msg-2",
        fromSession: "ses_b",
        body: "second opinion?",
        deliveredAt: null,
        readAt: null,
        attempt: 0,
      }),
    ];
    transport.tasks = TASK_STATES.map((state) =>
      task(
        state,
        state === "submitted" ? { expiresAt: NOW + 3_600_000, skillId: "read" } : {},
      ),
    );
    render(<AgentPanelPage transport={transport} />);

    expect(await screen.findByText(/please review the patch/)).toBeTruthy();
    expect(screen.getByText(/second opinion/)).toBeTruthy();
    // Read-state chips carry text, not colour alone.
    expect(screen.getByText("Read")).toBeTruthy();
    expect(screen.getByText("Undelivered")).toBeTruthy();
    // Every lifecycle state label is visible as text.
    for (const label of ["Submitted", "Working", "Input required", "Completed", "Failed", "Canceled"]) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }
    expect(screen.getByText(/Expires/)).toBeTruthy();
    expect(screen.getByText(/Skill read/)).toBeTruthy();
  });

  it("renders a <script> body as inert text, never as DOM", async () => {
    const transport = new FakeTransport();
    const payload = '<script>alert("xss")</script><img src=x onerror="alert(1)">';
    transport.inbox = [message({ body: payload })];
    const { container } = render(<AgentPanelPage transport={transport} />);

    expect(await screen.findByText(payload)).toBeTruthy();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain(payload);
  });

  it("shows designed empty states for an empty inbox and task list", async () => {
    render(<AgentPanelPage transport={new FakeTransport()} />);
    expect(
      await screen.findByText("No mail for this session yet"),
    ).toBeTruthy();
    expect(screen.getByText("No tasks for this session yet")).toBeTruthy();
  });

  it("shows the named missing-CLI state with the exact install command", async () => {
    const transport = new FakeTransport();
    transport.inboxError = new AgentCliMissingError(
      "`dirgha` was not found. Install the CLI (npm install -g @dirgha/code) and make sure it is on PATH",
    );
    render(<AgentPanelPage transport={transport} />);

    expect(
      await screen.findByText("The Dirgha CLI is not reachable"),
    ).toBeTruthy();
    expect(screen.getByText("npm install -g @dirgha/code")).toBeTruthy();
    // Not a fake empty inbox.
    expect(screen.queryByText("No mail for this session yet")).toBeNull();
  });

  it("quotes a malformed-output parse failure instead of faking an empty list", async () => {
    const transport = new FakeTransport();
    transport.inboxError = new AgentCliMalformedError(
      'inbox output is not JSON (Unexpected token); first bytes: "this is not json"',
    );
    render(<AgentPanelPage transport={transport} />);

    expect(
      await screen.findByText("The CLI output could not be read"),
    ).toBeTruthy();
    expect(screen.getByText(/this is not json/)).toBeTruthy();
    expect(screen.queryByText("No mail for this session yet")).toBeNull();
    expect(screen.queryByText("No tasks for this session yet")).toBeNull();
  });
});

describe("agent panel actions", () => {
  it("sends a message with the exact fields and refreshes", async () => {
    const transport = new FakeTransport();
    render(<AgentPanelPage transport={transport} />);
    await screen.findByText("No mail for this session yet");
    const callsBefore = transport.inboxCalls;

    fireEvent.change(screen.getByLabelText("Target session"), {
      target: { value: "ses_b" },
    });
    fireEvent.change(screen.getByLabelText("Message"), {
      target: { value: "hold the patch; $(still-not-a-shell)" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() =>
      expect(transport.sent).toEqual([
        {
          from: "cli",
          to: "ses_b",
          body: "hold the patch; $(still-not-a-shell)",
        },
      ]),
    );
    expect(await screen.findByText(/Sent msg-sent to ses_b/)).toBeTruthy();
    await waitFor(() =>
      expect(transport.inboxCalls).toBeGreaterThan(callsBefore),
    );
  });

  it("creates a task when the task option is chosen", async () => {
    const transport = new FakeTransport();
    render(<AgentPanelPage transport={transport} />);
    await screen.findByText("No tasks for this session yet");

    fireEvent.change(screen.getByLabelText("Target session"), {
      target: { value: "ses_b" },
    });
    fireEvent.change(screen.getByLabelText("Message"), {
      target: { value: "review the migration" },
    });
    fireEvent.click(
      screen.getByLabelText(/Create as a task instead of a plain message/),
    );
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));

    await waitFor(() => expect(transport.created).toHaveLength(1));
    expect(transport.created[0]).toMatchObject({
      to: "ses_b",
      body: "review the migration",
    });
    expect(transport.sent).toHaveLength(0);
  });

  it("transitions a task as the shown session, by aria-labelled button", async () => {
    const transport = new FakeTransport();
    transport.tasks = [
      task("submitted", { id: "task-42" }),
      task("completed", { id: "task-done" }),
    ];
    render(<AgentPanelPage transport={transport} />);
    await screen.findByText("Submitted");

    fireEvent.click(
      screen.getByRole("button", { name: "Mark task task-42 as Working" }),
    );
    await waitFor(() =>
      expect(transport.transitions).toEqual([
        { id: "task-42", verb: "working", actor: "cli" },
      ]),
    );
    // Terminal tasks expose no transition buttons.
    expect(
      screen.queryByRole("button", { name: /task-done/ }),
    ).toBeNull();
  });

  it("labels every control for keyboard and assistive use", async () => {
    render(<AgentPanelPage transport={new FakeTransport()} />);
    await screen.findByText("No mail for this session yet");

    expect(screen.getByLabelText("Session")).toBeTruthy();
    expect(screen.getByLabelText("Target session")).toBeTruthy();
    expect(screen.getByLabelText("From session")).toBeTruthy();
    expect(screen.getByLabelText("Message")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send message" })).toBeTruthy();
  });
});

/* ---------------------- needs-you inbox (ux13 slice) ---------------------- */

describe("agent panel needs-you", () => {
  it("renders a pending approval row whose button jumps to the Control plane", async () => {
    const onOpenControlPlaneApprovals = vi.fn();
    render(
      <AgentPanelPage
        transport={new FakeTransport()}
        controlPlaneApprovals={approvalsSignal({
          approvals: [approval()],
          count: 1,
        })}
        onOpenControlPlaneApprovals={onOpenControlPlaneApprovals}
      />,
    );

    expect(await screen.findByText("git push origin main")).toBeTruthy();
    expect(screen.getByText("Pending")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", {
        name: "Review approval bash in Control plane",
      }),
    );
    expect(onOpenControlPlaneApprovals).toHaveBeenCalledTimes(1);
  });

  it("shows unavailable copy when the control plane is disconnected, never an empty queue", async () => {
    const onOpenControlPlaneApprovals = vi.fn();
    render(
      <AgentPanelPage
        transport={new FakeTransport()}
        controlPlaneApprovals={approvalsSignal({
          phase: "unconfigured",
          count: null,
          known: false,
        })}
        onOpenControlPlaneApprovals={onOpenControlPlaneApprovals}
      />,
    );

    expect(await screen.findByText("Approvals unavailable")).toBeTruthy();
    expect(screen.getByText(/This is not an empty queue/)).toBeTruthy();
    expect(screen.queryByText("No approvals waiting")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open Control plane" }));
    expect(onOpenControlPlaneApprovals).toHaveBeenCalledTimes(1);
  });

  it("keeps loading, unavailable, and known-empty approvals states distinct", async () => {
    const { unmount } = render(
      <AgentPanelPage
        transport={new FakeTransport()}
        controlPlaneApprovals={approvalsSignal({
          phase: "connecting",
          count: null,
          known: false,
          loading: true,
        })}
      />,
    );
    expect(await screen.findByText("Loading pending approvals…")).toBeTruthy();
    expect(screen.queryByText("Approvals unavailable")).toBeNull();
    expect(screen.queryByText("No approvals waiting")).toBeNull();
    unmount();

    render(
      <AgentPanelPage
        transport={new FakeTransport()}
        controlPlaneApprovals={approvalsSignal()}
      />,
    );
    expect(await screen.findByText("No approvals waiting")).toBeTruthy();
    expect(screen.queryByText("Approvals unavailable")).toBeNull();
  });

  it("lists failed and interrupted turns and failed workflows, opening their Session", async () => {
    const onOpenThread = vi.fn();
    render(
      <AgentPanelPage
        transport={new FakeTransport()}
        threads={[threadFixture()]}
        turns={[
          turnFixture({
            id: "turn-failed",
            status: "failed",
            errorMessage: "boom: the test run died",
          }),
          turnFixture({
            id: "turn-stopped",
            ordinal: 2,
            status: "interrupted",
            errorMessage: null,
            prompt: "summarise the results",
          }),
          turnFixture({
            id: "turn-ok",
            ordinal: 3,
            status: "completed",
            errorMessage: "must not be listed",
          }),
        ]}
        workflows={[
          workflowFixture({ errorMessage: "boom: generation stopped" }),
          workflowFixture({
            id: "workflow-ok",
            status: "completed",
            errorMessage: "must not be listed either",
          }),
        ]}
        selectedThreadId="thread-1"
        onOpenThread={onOpenThread}
      />,
    );

    expect(await screen.findByText("boom: the test run died")).toBeTruthy();
    expect(screen.getByText("summarise the results")).toBeTruthy();
    expect(screen.getByText("boom: generation stopped")).toBeTruthy();
    expect(screen.getAllByText("Failed").length).toBeGreaterThan(0);
    expect(screen.getByText("Interrupted")).toBeTruthy();
    expect(screen.queryByText("must not be listed")).toBeNull();
    expect(screen.queryByText("must not be listed either")).toBeNull();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Open Session Fix the flaky test run workflow-1",
      }),
    );
    expect(onOpenThread).toHaveBeenCalledWith("thread-1");
  });

  it("says no Session is loaded instead of claiming no failures when nothing is loaded", async () => {
    render(
      <AgentPanelPage
        transport={new FakeTransport()}
        threads={[threadFixture()]}
        turns={[]}
        workflows={[]}
        selectedThreadId={null}
      />,
    );

    expect(await screen.findByText("No Session is loaded")).toBeTruthy();
    expect(screen.queryByText("No failed runs in this Session")).toBeNull();
  });
});

/* ------------------------- auto-refresh (dirgha-M25) ---------------------- */

let panelVisibility: DocumentVisibilityState = "visible";

function setPanelVisibility(next: DocumentVisibilityState): void {
  act(() => {
    panelVisibility = next;
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

/** Drain the promise chain of one read without advancing any timer. */
async function flushRead(): Promise<void> {
  await act(async () => {
    // The read has a few awaits (Promise.all, then two setters); a handful of
    // microtask turns settles it without touching the clock.
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  });
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("agent panel auto-refresh", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    panelVisibility = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => panelVisibility,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("polls on the 15 s default while visible, pauses while hidden, and resumes", async () => {
    const transport = new FakeTransport();
    transport.inbox = [message()];
    render(<AgentPanelPage transport={transport} />);
    await flushRead();
    expect(transport.inboxCalls).toBe(1);

    await advance(15_000);
    expect(transport.inboxCalls).toBe(2);

    setPanelVisibility("hidden");
    await advance(60_000);
    expect(transport.inboxCalls).toBe(2);

    setPanelVisibility("visible");
    await advance(15_000);
    expect(transport.inboxCalls).toBe(3);
  });

  it("clears the timer on unmount (no fetch after the panel is gone)", async () => {
    const transport = new FakeTransport();
    const { unmount } = render(<AgentPanelPage transport={transport} />);
    await flushRead();
    expect(transport.inboxCalls).toBe(1);

    unmount();
    await advance(120_000);
    expect(transport.inboxCalls).toBe(1);
  });

  it("skips a tick that lands during an in-flight refresh instead of queueing it", async () => {
    const transport = new FakeTransport();
    transport.inbox = [message()];
    render(<AgentPanelPage transport={transport} />);
    await flushRead();
    expect(transport.inboxCalls).toBe(1);

    let resolvePending!: (rows: InboxMessage[]) => void;
    transport.pendingInbox = new Promise<InboxMessage[]>((resolve) => {
      resolvePending = resolve;
    });
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await flushRead();
    expect(transport.inboxCalls).toBe(2);

    // The timer is due while that read is still open: skipped, not queued.
    await advance(15_000);
    expect(transport.inboxCalls).toBe(2);

    await act(async () => {
      resolvePending([message()]);
      for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
    });

    // No catch-up burst: the next read is a full interval after completion.
    await advance(14_999);
    expect(transport.inboxCalls).toBe(2);
    await advance(1);
    expect(transport.inboxCalls).toBe(3);
  });

  it("backs off 30/60/120/240/300/300 s on failures and resets on success", async () => {
    const transport = new FakeTransport();
    transport.inboxError = new Error("the CLI is down");
    render(<AgentPanelPage transport={transport} />);
    await flushRead();
    expect(transport.inboxCalls).toBe(1);

    await advance(29_999);
    expect(transport.inboxCalls).toBe(1);
    await advance(1);
    expect(transport.inboxCalls).toBe(2); // +30 s

    await advance(59_999);
    expect(transport.inboxCalls).toBe(2);
    await advance(1);
    expect(transport.inboxCalls).toBe(3); // +60 s

    await advance(119_999);
    expect(transport.inboxCalls).toBe(3);
    await advance(1);
    expect(transport.inboxCalls).toBe(4); // +120 s

    await advance(239_999);
    expect(transport.inboxCalls).toBe(4);
    await advance(1);
    expect(transport.inboxCalls).toBe(5); // +240 s

    await advance(299_999);
    expect(transport.inboxCalls).toBe(5);
    await advance(1);
    expect(transport.inboxCalls).toBe(6); // +300 s (cap)

    await advance(299_999);
    expect(transport.inboxCalls).toBe(6);
    await advance(1);
    expect(transport.inboxCalls).toBe(7); // held at the cap

    transport.inboxError = null;
    await advance(299_999);
    expect(transport.inboxCalls).toBe(7);
    await advance(1);
    expect(transport.inboxCalls).toBe(8); // first success

    // Reset: the next read is one normal interval away, not the cap.
    await advance(15_000);
    expect(transport.inboxCalls).toBe(9);
    expect(
      screen.getByText("No mail for this session yet"),
    ).toBeTruthy();
  });

  it("merges by id, keeps the draft and the node, and announces only the delta", async () => {
    const transport = new FakeTransport();
    transport.inbox = [message({ id: "msg-1", body: "first message" })];
    const { container } = render(<AgentPanelPage transport={transport} />);
    await flushRead();

    // The same DOM node after a refresh is the proof the list was not
    // remounted; a remount is what would throw the reader's scroll away.
    const firstNode = screen.getByText("first message");
    fireEvent.change(screen.getByLabelText("Message"), {
      target: { value: "a draft still being typed" },
    });

    transport.inbox = [
      message({ id: "msg-1", body: "first message" }),
      message({ id: "msg-2", body: "second message" }),
    ];
    await advance(15_000);

    expect(screen.getByText("first message")).toBe(firstNode);
    expect(
      (screen.getByLabelText("Message") as HTMLTextAreaElement).value,
    ).toBe("a draft still being typed");

    const live = container.querySelector('[aria-live="polite"]');
    expect(live?.textContent).toBe("1 new message");
    // The live region never repeats the list itself.
    expect(live?.textContent).not.toContain("second message");
  });

  it("honours the 5 s and off choices and stores the preference", async () => {
    const transport = new FakeTransport();
    render(<AgentPanelPage transport={transport} />);
    await flushRead();
    expect(transport.inboxCalls).toBe(1);

    const select = screen.getByLabelText("Refresh every") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "5000" } });
    expect(
      localStorage.getItem("deepcode.desktop.agents.refresh.v1"),
    ).toContain("5000");

    await advance(5_000);
    expect(transport.inboxCalls).toBe(2);

    fireEvent.change(select, { target: { value: "0" } });
    await advance(60_000);
    expect(transport.inboxCalls).toBe(2);
  });

  it("keeps the last good data and names the staleness when a refresh fails", async () => {
    const transport = new FakeTransport();
    transport.inbox = [message({ body: "still on screen" })];
    render(<AgentPanelPage transport={transport} />);
    await flushRead();

    const node = screen.getByText("still on screen");
    transport.inboxError = new Error("the CLI is down");
    await advance(15_000);

    expect(screen.getByText("still on screen")).toBe(node);
    expect(screen.getByText(/The last refresh failed/)).toBeTruthy();
    expect(screen.getByText(/Last successful refresh:/)).toBeTruthy();
    // A background failure is a banner, not the fatal read-error screen.
    expect(screen.queryByText("The CLI did not answer as expected")).toBeNull();
  });
});
