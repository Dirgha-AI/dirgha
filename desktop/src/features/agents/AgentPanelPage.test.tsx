/**
 * Panel tests (dirgha-M20): fixture transports drive every visible state —
 * all lifecycle chips, designed empties, missing CLI, malformed output,
 * send/transition calls, and a `<script>` body that must stay inert text.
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

class FakeTransport implements AgentPanelTransport {
  inbox: InboxMessage[] = [];
  tasks: AgentTaskSummary[] = [];
  inboxError: unknown = null;
  sent: SendMessageInput[] = [];
  created: SendMessageInput[] = [];
  transitions: TaskTransitionInput[] = [];
  inboxCalls = 0;

  async listInbox(): Promise<InboxMessage[]> {
    this.inboxCalls += 1;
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
