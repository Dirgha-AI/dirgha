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
  AvatarDetail,
  AvatarDto,
  AvatarTemplateDto,
  AvatarVersionDto,
  AvatarStatus as WorkspaceAvatarStatus,
} from "../controlplane/controlPlaneContract";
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

const cp = vi.hoisted(() => ({
  usable: false as boolean,
  connection: {
    baseUrl: "http://127.0.0.1:4100",
    authMode: "token" as "token" | "session",
    token: "",
    workspaceId: null as string | null,
  },
  session: {
    phase: "unconfigured" as
      | "unconfigured"
      | "connecting"
      | "ready"
      | "unreachable"
      | "unauthorized"
      | "error",
    identity: null as null | {
      user: { id: string; email: string; name: string };
      workspaces: Array<{ id: string; name: string; slug: string }>;
    },
    health: null as unknown,
    error: null as unknown,
    refresh: vi.fn(),
  },
  listAvatars: vi.fn(),
  createAvatar: vi.fn(),
  getAvatar: vi.fn(),
  updateAvatar: vi.fn(),
  deleteAvatar: vi.fn(),
  listAvatarVersions: vi.fn(),
  listAvatarTemplates: vi.fn(),
  targetOf: vi.fn((connection: unknown) => connection),
}));

vi.mock("../controlplane/controlPlaneClient", () => ({
  ControlPlaneClient: class {
    listAvatars = cp.listAvatars;
    createAvatar = cp.createAvatar;
    getAvatar = cp.getAvatar;
    updateAvatar = cp.updateAvatar;
    deleteAvatar = cp.deleteAvatar;
    listAvatarVersions = cp.listAvatarVersions;
    listAvatarTemplates = cp.listAvatarTemplates;
  },
  targetOf: (connection: unknown) => cp.targetOf(connection),
}));

vi.mock("../controlplane/controlPlaneConnection", () => ({
  loadConnection: () => cp.connection,
  connectionUsable: () => cp.usable,
}));

vi.mock("../controlplane/useControlPlane", () => ({
  useControlPlaneSession: () => cp.session,
}));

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

function avatarDto(overrides: Partial<AvatarDto> = {}): AvatarDto {
  return {
    id: "avt_1",
    workspaceId: "ws-1",
    name: "Dirgha Engineer",
    role: "Full-stack software engineer",
    instructions: "Read the code before changing it.",
    instructionsVersion: 1,
    model: "test/model",
    thinkingLevel: "medium",
    status: "idle",
    avatarColor: "terracotta",
    policyProfile: "standard",
    memoryScope: "workspace",
    budgetCents: 2500,
    spentCents: 125,
    capabilities: ["read_code"],
    templateId: "engineer",
    createdBy: "usr_1",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    lastActiveAt: null,
    ...overrides,
  };
}

function versionDto(overrides: Partial<AvatarVersionDto> = {}): AvatarVersionDto {
  return {
    id: "avv_1",
    avatarId: "avt_1",
    version: 1,
    instructions: "Read the code before changing it.",
    changedBy: "usr_1",
    changeNote: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

const ENGINEER_TEMPLATE: AvatarTemplateDto = {
  id: "engineer",
  name: "Dirgha Engineer",
  role: "Full-stack software engineer",
  description: "Writes and verifies changes.",
  instructions: "Template instructions: verify every change.",
  thinkingLevel: "medium",
  avatarColor: "terracotta",
  policyProfile: "standard",
  memoryScope: "workspace",
  capabilities: ["read_code"],
};

function connect(
  options: {
    workspaceId?: string | null;
    workspaces?: Array<{ id: string; name: string; slug: string }>;
  } = {},
) {
  cp.usable = true;
  cp.connection = {
    baseUrl: "http://127.0.0.1:4100",
    authMode: "token",
    token: "drg_test",
    workspaceId: options.workspaceId ?? null,
  };
  cp.session.phase = "ready";
  cp.session.identity = {
    user: { id: "usr_1", email: "ada@example.test", name: "Ada" },
    workspaces: options.workspaces ?? [{ id: "ws-1", name: "Acme", slug: "acme" }],
  };
  cp.session.error = null;
}

function detailOf(avatar: AvatarDto, versions: AvatarVersionDto[] = [versionDto()]): AvatarDetail {
  return { avatar, versions };
}

beforeEach(() => {
  initI18n();
  __setLocaleForTests("en");
  cp.usable = false;
  cp.connection = {
    baseUrl: "http://127.0.0.1:4100",
    authMode: "token",
    token: "",
    workspaceId: null,
  };
  cp.session.phase = "unconfigured";
  cp.session.identity = null;
  cp.session.health = null;
  cp.session.error = null;
  cp.session.refresh.mockReset();
  cp.listAvatars.mockReset();
  cp.createAvatar.mockReset();
  cp.getAvatar.mockReset();
  cp.updateAvatar.mockReset();
  cp.deleteAvatar.mockReset();
  cp.listAvatarVersions.mockReset();
  cp.listAvatarTemplates.mockReset();
  cp.targetOf.mockReset();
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

describe("avatars surface — control-plane connected mode", () => {
  it("renders the workspace roster and selected Avatar detail from real DTOs", async () => {
    connect();
    const engineer = avatarDto({
      id: "avt_1",
      name: "Dirgha Engineer",
      role: "Full-stack software engineer",
      model: "test/model",
      instructionsVersion: 2,
      instructions: "Read the code before changing it.",
      budgetCents: 2500,
      spentCents: 125,
      templateId: "engineer",
    });
    const verifier = avatarDto({
      id: "avt_2",
      name: "Arniko Verifier",
      role: "Security reviewer",
      model: "test/verify",
      status: "paused",
      templateId: null,
      instructionsVersion: 1,
      instructions: "Review by reachability.",
      budgetCents: 0,
      spentCents: 0,
    });
    cp.listAvatars.mockResolvedValue({ avatars: [engineer, verifier], count: 2 });
    cp.listAvatarTemplates.mockResolvedValue({ templates: [ENGINEER_TEMPLATE] });
    cp.getAvatar.mockImplementation(async (_workspaceId: string, id: string) =>
      id === "avt_2"
        ? detailOf(verifier, [
            versionDto({
              id: "avv_2",
              avatarId: "avt_2",
              version: 1,
              instructions: "Review by reachability.",
            }),
          ])
        : detailOf(engineer, [
            versionDto({
              id: "avv_1b",
              avatarId: "avt_1",
              version: 2,
              instructions: "Read the code before changing it.",
              changeNote: "tightened",
            }),
            versionDto(),
          ]),
    );
    const transport = new FakeTransport();
    render(<AvatarsPage transport={transport} session="cli" />);

    const roster = await screen.findByTestId("workspace-avatar-roster");
    expect(within(roster).getByText("Dirgha Engineer")).toBeTruthy();
    expect(within(roster).getByText("Arniko Verifier")).toBeTruthy();
    expect(within(roster).getByText("Role: Full-stack software engineer")).toBeTruthy();
    expect(within(roster).getByText("Model: test/model")).toBeTruthy();
    expect(within(roster).getAllByText("Paused").length).toBeGreaterThan(0);
    expect(cp.listAvatars).toHaveBeenCalledWith("ws-1", expect.anything());
    expect(cp.targetOf).toHaveBeenCalled();
    // The local mailbox transport is untouched while workspace Avatars load.
    expect(transport.inboxCalls).toHaveLength(0);

    const detail = screen.getByTestId("workspace-avatar-detail");
    expect(
      await within(detail).findByRole("heading", { name: "Dirgha Engineer" }),
    ).toBeTruthy();
    expect(detail.querySelector('[data-field="role"]')?.textContent).toBe(
      "Full-stack software engineer",
    );
    expect(detail.querySelector('[data-field="status"]')?.textContent).toBe("Idle");
    expect(detail.querySelector('[data-field="model"]')?.textContent).toBe("test/model");
    expect(detail.querySelector('[data-field="instructions-version"]')?.textContent).toBe("v2");
    expect(detail.querySelector('[data-field="budget"]')?.textContent).toBe("$25.00");
    expect(detail.querySelector('[data-field="spent"]')?.textContent).toBe("$1.25");
    expect(detail.querySelector('[data-field="instructions"]')?.textContent).toBe(
      "Read the code before changing it.",
    );
    const versions = await within(detail).findByTestId("avatar-versions");
    expect(versions.textContent).toContain("Version 2");
    expect(versions.textContent).toContain("Version 1");
    expect(versions.textContent).toContain("Note: tightened");
    expect(cp.getAvatar).toHaveBeenCalledWith("ws-1", "avt_1", expect.anything());

    // Selecting another Avatar loads its own detail and version history.
    fireEvent.click(within(roster).getByRole("button", { name: /Arniko Verifier/ }));
    await waitFor(() =>
      expect(cp.getAvatar).toHaveBeenCalledWith("ws-1", "avt_2", expect.anything()),
    );
    await waitFor(() =>
      expect(
        detail.querySelector('[data-field="status"]')?.textContent,
      ).toBe("Paused"),
    );
    expect(detail.querySelector('[data-field="template"]')?.textContent).toBe("Custom");
    expect(detail.querySelector('[data-field="budget"]')?.textContent).toBe("No cap set");
    expect(within(detail).getAllByText("Review by reachability.").length).toBeGreaterThan(0);

    // Refresh history goes through listAvatarVersions and updates the list.
    cp.listAvatarVersions.mockResolvedValue({
      versions: [
        versionDto({
          id: "avv_3",
          avatarId: "avt_2",
          version: 3,
          instructions: "Review by reachability, newest first.",
        }),
      ],
    });
    fireEvent.click(screen.getByRole("button", { name: "Refresh history" }));
    await waitFor(() =>
      expect(cp.listAvatarVersions).toHaveBeenCalledWith("ws-1", "avt_2"),
    );
    await waitFor(() =>
      expect(within(detail).getByTestId("avatar-versions").textContent).toContain(
        "Version 3",
      ),
    );
  });

  it("uses the connection's workspace when identity lists it, otherwise the first workspace", async () => {
    connect({
      workspaceId: "ws-2",
      workspaces: [
        { id: "ws-1", name: "First", slug: "first" },
        { id: "ws-2", name: "Second", slug: "second" },
      ],
    });
    cp.listAvatars.mockResolvedValue({ avatars: [], count: 0 });
    cp.listAvatarTemplates.mockResolvedValue({ templates: [] });
    render(<AvatarsPage transport={new FakeTransport()} session="cli" />);
    await screen.findByTestId("workspace-avatars-empty");
    expect(cp.listAvatars).toHaveBeenCalledWith("ws-2", expect.anything());
    cleanup();

    connect({
      workspaceId: "ws_missing",
      workspaces: [{ id: "ws-1", name: "First", slug: "first" }],
    });
    cp.listAvatars.mockReset();
    cp.listAvatars.mockResolvedValue({ avatars: [], count: 0 });
    render(<AvatarsPage transport={new FakeTransport()} session="cli" />);
    await screen.findByTestId("workspace-avatars-empty");
    expect(cp.listAvatars).toHaveBeenCalledWith("ws-1", expect.anything());
  });

  it("creates an Avatar from a template with templateId and refreshes the roster", async () => {
    connect();
    const existing = avatarDto({ id: "avt_1", name: "Dirgha Engineer" });
    const created = avatarDto({
      id: "avt_engineer",
      name: "Builder",
      role: "Full-stack software engineer",
      model: "test/model",
      templateId: "engineer",
      instructions: "Review every diff.",
      instructionsVersion: 1,
      spentCents: 0,
    });
    let createdYet = false;
    cp.listAvatars.mockImplementation(async () =>
      createdYet
        ? { avatars: [existing, created], count: 2 }
        : { avatars: [existing], count: 1 },
    );
    cp.listAvatarTemplates.mockResolvedValue({ templates: [ENGINEER_TEMPLATE] });
    cp.getAvatar.mockImplementation(async (_workspaceId: string, id: string) =>
      id === "avt_engineer"
        ? detailOf(created, [
            versionDto({
              id: "avv_e",
              avatarId: "avt_engineer",
              instructions: "Review every diff.",
            }),
          ])
        : detailOf(existing),
    );
    cp.createAvatar.mockImplementation(async () => {
      createdYet = true;
      return created;
    });
    render(<AvatarsPage transport={new FakeTransport()} session="cli" />);

    const roster = await screen.findByTestId("workspace-avatar-roster");
    expect(within(roster).getByText("Dirgha Engineer")).toBeTruthy();

    const templateSelect = screen.getByLabelText("Template") as HTMLSelectElement;
    await waitFor(() =>
      expect(
        within(templateSelect).getByRole("option", { name: "Dirgha Engineer" }),
      ).toBeTruthy(),
    );
    fireEvent.change(templateSelect, { target: { value: "engineer" } });

    const nameInput = screen.getByLabelText("Name") as HTMLInputElement;
    const modelInput = screen.getByLabelText("Model") as HTMLInputElement;
    const roleInput = screen.getByLabelText("Role") as HTMLInputElement;
    const instructionsInput = screen.getByLabelText("Instructions") as HTMLTextAreaElement;
    // Template selection prefills name, role and instructions; role is fixed
    // by the template, while instructions stay editable as an override.
    expect(nameInput.value).toBe("Dirgha Engineer");
    expect(roleInput.value).toBe("Full-stack software engineer");
    expect(roleInput.disabled).toBe(true);
    expect(instructionsInput.value).toBe("Template instructions: verify every change.");
    expect(screen.getByTestId("avatar-template-description").textContent).toContain(
      "Writes and verifies changes.",
    );

    fireEvent.change(nameInput, { target: { value: "Builder" } });
    fireEvent.change(modelInput, { target: { value: "test/model" } });
    fireEvent.change(instructionsInput, { target: { value: "Review every diff." } });
    fireEvent.click(screen.getByRole("button", { name: "Create Avatar" }));

    await waitFor(() =>
      expect(cp.createAvatar).toHaveBeenCalledWith("ws-1", {
        templateId: "engineer",
        name: "Builder",
        model: "test/model",
        instructions: "Review every diff.",
      }),
    );
    await waitFor(() => expect(cp.listAvatars).toHaveBeenCalledTimes(2));
    const refreshed = await screen.findByTestId("workspace-avatar-roster");
    await waitFor(() => expect(within(refreshed).getByText("Builder")).toBeTruthy());
    expect((await screen.findByTestId("workspace-avatar-notice")).textContent).toContain(
      "Created Builder.",
    );
  });

  it("creates a custom Avatar with explicit fields when templates cannot be loaded", async () => {
    connect();
    const existing = avatarDto();
    cp.listAvatars.mockResolvedValue({ avatars: [existing], count: 1 });
    cp.listAvatarTemplates.mockRejectedValue(new Error("templates endpoint missing"));
    cp.getAvatar.mockResolvedValue(detailOf(existing));
    cp.createAvatar.mockResolvedValue(
      avatarDto({
        id: "avt_custom",
        name: "Release Captain",
        role: "Release gate owner",
        instructions: "Gate every release.",
        model: "test/model",
        templateId: null,
      }),
    );
    render(<AvatarsPage transport={new FakeTransport()} session="cli" />);

    const roster = await screen.findByTestId("workspace-avatar-roster");
    expect(within(roster).getByText("Dirgha Engineer")).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByTestId("avatar-templates-error").textContent).toContain(
        "templates endpoint missing",
      ),
    );
    // Template failure is non-fatal: only the Custom option remains and the
    // roster stays visible.
    const templateSelect = screen.getByLabelText("Template") as HTMLSelectElement;
    expect(templateSelect.options).toHaveLength(1);

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Release Captain" },
    });
    fireEvent.change(screen.getByLabelText("Role"), {
      target: { value: "Release gate owner" },
    });
    fireEvent.change(screen.getByLabelText("Instructions"), {
      target: { value: "Gate every release." },
    });
    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: "test/model" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create Avatar" }));

    await waitFor(() =>
      expect(cp.createAvatar).toHaveBeenCalledWith("ws-1", {
        name: "Release Captain",
        role: "Release gate owner",
        instructions: "Gate every release.",
        model: "test/model",
      }),
    );
    expect(within(roster).getByText("Dirgha Engineer")).toBeTruthy();
  });

  it("edits instructions through updateAvatar and refreshes detail and versions", async () => {
    connect();
    const original = avatarDto({
      id: "avt_1",
      name: "Dirgha Engineer",
      instructions: "Old instructions.",
      instructionsVersion: 1,
    });
    const updated = avatarDto({
      id: "avt_1",
      name: "Dirgha Engineer",
      instructions: "New instructions.",
      instructionsVersion: 2,
    });
    let saved = false;
    cp.listAvatars.mockImplementation(async () => ({
      avatars: [saved ? updated : original],
      count: 1,
    }));
    cp.listAvatarTemplates.mockResolvedValue({ templates: [] });
    cp.getAvatar.mockImplementation(async () =>
      saved
        ? detailOf(updated, [
            versionDto({
              id: "avv_2",
              version: 2,
              instructions: "New instructions.",
            }),
            versionDto({ id: "avv_1", version: 1, instructions: "Old instructions." }),
          ])
        : detailOf(original, [
            versionDto({ id: "avv_1", version: 1, instructions: "Old instructions." }),
          ]),
    );
    cp.updateAvatar.mockImplementation(async () => {
      saved = true;
      return updated;
    });
    render(<AvatarsPage transport={new FakeTransport()} session="cli" />);

    const detail = await screen.findByTestId("workspace-avatar-detail");
    await within(detail).findByTestId("avatar-versions");
    const edit = screen.getByLabelText("Edit instructions") as HTMLTextAreaElement;
    expect(edit.value).toBe("Old instructions.");
    const saveButton = screen.getByRole("button", {
      name: "Save instructions",
    }) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(true);

    fireEvent.change(edit, { target: { value: "New instructions." } });
    expect(saveButton.disabled).toBe(false);
    const getAvatarCallsBefore = cp.getAvatar.mock.calls.length;
    fireEvent.click(saveButton);

    await waitFor(() =>
      expect(cp.updateAvatar).toHaveBeenCalledWith("ws-1", "avt_1", {
        instructions: "New instructions.",
      }),
    );
    await waitFor(() =>
      expect(cp.getAvatar.mock.calls.length).toBeGreaterThan(getAvatarCallsBefore),
    );
    await waitFor(() =>
      expect(detail.querySelector('[data-field="instructions"]')?.textContent).toBe(
        "New instructions.",
      ),
    );
    expect(detail.querySelector('[data-field="instructions-version"]')?.textContent).toBe("v2");
    await waitFor(() =>
      expect(within(detail).getByTestId("avatar-versions").textContent).toContain(
        "Version 2",
      ),
    );
    expect((await screen.findByTestId("workspace-avatar-notice")).textContent).toContain(
      "saved as version 2",
    );
  });

  it("pauses and resumes an Avatar through updateAvatar", async () => {
    connect();
    let current = avatarDto({ id: "avt_1", name: "Dirgha Engineer", status: "idle" });
    cp.listAvatars.mockImplementation(async () => ({ avatars: [current], count: 1 }));
    cp.listAvatarTemplates.mockResolvedValue({ templates: [] });
    cp.getAvatar.mockImplementation(async () => detailOf(current));
    cp.updateAvatar.mockImplementation(
      async (
        _workspaceId: string,
        _avatarId: string,
        patch: { status?: WorkspaceAvatarStatus },
      ) => {
        current = { ...current, status: patch.status ?? current.status };
        return current;
      },
    );
    render(<AvatarsPage transport={new FakeTransport()} session="cli" />);

    const detail = await screen.findByTestId("workspace-avatar-detail");
    await waitFor(() =>
      expect(detail.querySelector('[data-field="status"]')?.textContent).toBe("Idle"),
    );

    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    await waitFor(() =>
      expect(cp.updateAvatar).toHaveBeenCalledWith("ws-1", "avt_1", {
        status: "paused",
      }),
    );
    await waitFor(() =>
      expect(detail.querySelector('[data-field="status"]')?.textContent).toBe("Paused"),
    );
    expect((await screen.findByTestId("workspace-avatar-notice")).textContent).toContain(
      "is paused",
    );

    const resumeButton = await screen.findByRole("button", { name: "Resume" });
    fireEvent.click(resumeButton);
    await waitFor(() =>
      expect(cp.updateAvatar).toHaveBeenCalledWith("ws-1", "avt_1", {
        status: "idle",
      }),
    );
    await waitFor(() =>
      expect(detail.querySelector('[data-field="status"]')?.textContent).toBe("Idle"),
    );
  });

  it("deletes an Avatar only after the inline confirmation and refreshes the roster", async () => {
    connect();
    let avatars = [
      avatarDto({ id: "avt_1", name: "Dirgha Engineer" }),
      avatarDto({ id: "avt_2", name: "Arniko Verifier", role: "Security reviewer" }),
    ];
    cp.listAvatars.mockImplementation(async () => ({
      avatars,
      count: avatars.length,
    }));
    cp.listAvatarTemplates.mockResolvedValue({ templates: [] });
    cp.getAvatar.mockImplementation(async (_workspaceId: string, id: string) =>
      detailOf(avatars.find((entry) => entry.id === id) ?? avatars[0]!),
    );
    cp.deleteAvatar.mockImplementation(async (_workspaceId: string, id: string) => {
      avatars = avatars.filter((entry) => entry.id !== id);
    });
    render(<AvatarsPage transport={new FakeTransport()} session="cli" />);

    const roster = await screen.findByTestId("workspace-avatar-roster");
    expect(within(roster).getByText("Dirgha Engineer")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete Avatar" }));
    expect(cp.deleteAvatar).not.toHaveBeenCalled();
    expect(
      screen.getByText(/Delete Dirgha Engineer and its instruction history\?/),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
    await waitFor(() =>
      expect(cp.deleteAvatar).toHaveBeenCalledWith("ws-1", "avt_1"),
    );
    await waitFor(() =>
      expect(within(roster).queryByText("Dirgha Engineer")).toBeNull(),
    );
    expect(within(roster).getByText("Arniko Verifier")).toBeTruthy();
  });

  it("shows a loading status while the workspace roster read is pending", async () => {
    connect();
    let release!: (value: { avatars: AvatarDto[]; count: number }) => void;
    cp.listAvatars.mockImplementation(
      () =>
        new Promise<{ avatars: AvatarDto[]; count: number }>((resolve) => {
          release = resolve;
        }),
    );
    cp.listAvatarTemplates.mockResolvedValue({ templates: [] });
    cp.getAvatar.mockResolvedValue(detailOf(avatarDto()));
    render(<AvatarsPage transport={new FakeTransport()} session="cli" />);

    const loading = await screen.findByTestId("workspace-avatars-loading");
    expect(loading.getAttribute("role")).toBe("status");
    expect(loading.textContent).toContain("Loading workspace Avatars");
    expect(screen.queryByTestId("workspace-avatar-roster")).toBeNull();

    await act(async () => {
      release({ avatars: [avatarDto()], count: 1 });
      for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
    });
    expect(await screen.findByTestId("workspace-avatar-roster")).toBeTruthy();
  });

  it("shows an honest empty state when the workspace has no Avatars", async () => {
    connect();
    cp.listAvatars.mockResolvedValue({ avatars: [], count: 0 });
    cp.listAvatarTemplates.mockResolvedValue({ templates: [] });
    render(<AvatarsPage transport={new FakeTransport()} session="cli" />);

    const empty = await screen.findByTestId("workspace-avatars-empty");
    expect(empty.getAttribute("role")).toBe("status");
    expect(empty.textContent).toContain("No Avatars in this workspace yet");
    expect(screen.queryByTestId("workspace-avatar-roster")).toBeNull();
    expect(screen.queryByTestId("avatar-roster")).toBeNull();
    expect(screen.queryByRole("button", { name: /merge/i })).toBeNull();
  });

  it("shows the control-plane error in role=alert and recovers on retry", async () => {
    connect();
    const engineer = avatarDto();
    cp.listAvatars
      .mockRejectedValueOnce(new Error("control plane unreachable"))
      .mockResolvedValue({ avatars: [engineer], count: 1 });
    cp.listAvatarTemplates.mockResolvedValue({ templates: [] });
    cp.getAvatar.mockResolvedValue(detailOf(engineer));
    render(<AvatarsPage transport={new FakeTransport()} session="cli" />);

    const alert = await screen.findByTestId("workspace-avatars-error");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("Workspace Avatars could not be read");
    expect(alert.textContent).toContain("control plane unreachable");
    // A failed read is never rendered as an empty roster or fake rows.
    expect(screen.queryByTestId("workspace-avatar-roster")).toBeNull();
    expect(screen.queryByTestId("workspace-avatars-empty")).toBeNull();

    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    const roster = await screen.findByTestId("workspace-avatar-roster");
    expect(within(roster).getByText("Dirgha Engineer")).toBeTruthy();
    expect(screen.queryByTestId("workspace-avatars-error")).toBeNull();
  });

  it("keeps local sessions reachable from the connected workspace view", async () => {
    connect();
    const engineer = avatarDto();
    cp.listAvatars.mockResolvedValue({ avatars: [engineer], count: 1 });
    cp.listAvatarTemplates.mockResolvedValue({ templates: [] });
    cp.getAvatar.mockResolvedValue(detailOf(engineer));
    const transport = new FakeTransport();
    transport.tasksBySession.set("cli", [
      task({ id: "task-1", fromSession: "cli", toSession: "ses_a" }),
    ]);
    transport.tasksBySession.set("ses_a", [
      task({ id: "task-1", fromSession: "cli", toSession: "ses_a" }),
    ]);
    render(<AvatarsPage transport={transport} session="cli" />);

    await screen.findByTestId("workspace-avatar-roster");
    // The local roster is not mounted while the workspace tab is active.
    expect(screen.queryByTestId("avatar-roster")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Local sessions" }));
    const localRoster = await screen.findByTestId("avatar-roster");
    expect(within(localRoster).getByText("ses_a")).toBeTruthy();
    expect(screen.getByTestId("avatars-roadmap-banner").textContent).toContain(
      "control-plane API",
    );
    fireEvent.click(screen.getByRole("tab", { name: "Workspace Avatars" }));
    expect(await screen.findByTestId("workspace-avatar-roster")).toBeTruthy();
  });
});

describe("avatars surface — disconnected and local fallback", () => {
  it("shows control-plane guidance and keeps the local mailbox sessions available when disconnected", async () => {
    const transport = new FakeTransport();
    transport.tasksBySession.set("cli", [
      task({ id: "task-1", fromSession: "cli", toSession: "ses_a", state: "working" }),
    ]);
    transport.inboxBySession.set("cli", [
      message({ id: "msg-a", fromSession: "ses_a", toSession: "cli", body: "local fallback mail" }),
    ]);
    transport.tasksBySession.set("ses_a", [
      task({ id: "task-1", fromSession: "cli", toSession: "ses_a", state: "working" }),
    ]);
    render(<AvatarsPage transport={transport} session="cli" />);

    const notice = await screen.findByTestId("avatars-disconnected");
    expect(notice.textContent).toContain("control plane");
    expect(notice.textContent).toContain("Connection settings");
    const roster = await screen.findByTestId("avatar-roster");
    expect(within(roster).getByText("ses_a")).toBeTruthy();
    expect(await screen.findByTestId("multi-agent-board")).toBeTruthy();
    expect(cp.listAvatars).not.toHaveBeenCalled();
    expect(cp.listAvatarTemplates).not.toHaveBeenCalled();
    // No workspace roster or invented rows appear while disconnected.
    expect(screen.queryByTestId("workspace-avatar-roster")).toBeNull();
    expect(screen.queryByTestId("workspace-avatars-empty")).toBeNull();
    expect(screen.queryByRole("button", { name: /merge/i })).toBeNull();
  });

  it("shows a connection failure with retry and still renders the local sessions fallback", async () => {
    cp.usable = true;
    cp.connection = {
      baseUrl: "http://127.0.0.1:4100",
      authMode: "token",
      token: "drg_test",
      workspaceId: null,
    };
    cp.session.phase = "unreachable";
    cp.session.identity = null;
    cp.session.error = new Error("http://127.0.0.1:4100 did not answer.");
    const transport = new FakeTransport();
    transport.tasksBySession.set("cli", [
      task({ id: "task-1", fromSession: "cli", toSession: "ses_a", state: "working" }),
    ]);
    transport.tasksBySession.set("ses_a", [
      task({ id: "task-1", fromSession: "cli", toSession: "ses_a", state: "working" }),
    ]);
    render(<AvatarsPage transport={transport} session="cli" />);

    const alert = await screen.findByTestId("avatars-connection-error");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("did not answer");
    expect(alert.textContent).toContain("Connection settings");
    expect(screen.queryByTestId("workspace-avatar-roster")).toBeNull();
    expect(screen.queryByTestId("workspace-avatars-error")).toBeNull();

    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(cp.session.refresh).toHaveBeenCalledTimes(1);

    const roster = await screen.findByTestId("avatar-roster");
    expect(within(roster).getByText("ses_a")).toBeTruthy();
    expect(cp.listAvatars).not.toHaveBeenCalled();
  });
});
