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
  ApprovalRecord,
  AutomationDto,
  AvatarComputerDto,
  AvatarDetail,
  AvatarDto,
  AvatarMemoryDto,
  AvatarTemplateDto,
  AvatarVersionDto,
  AvatarStatus as WorkspaceAvatarStatus,
  TeamDetail,
  TeamDto,
  TeamMemberDto,
  TeamMessageDto,
  TeamTaskDto,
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
  listAvatarTeams: vi.fn(),
  createAvatarTeam: vi.fn(),
  getAvatarTeam: vi.fn(),
  updateAvatarTeam: vi.fn(),
  deleteAvatarTeam: vi.fn(),
  addAvatarTeamMember: vi.fn(),
  removeAvatarTeamMember: vi.fn(),
  listAvatarTeamMessages: vi.fn(),
  postAvatarTeamMessage: vi.fn(),
  captainListFleet: vi.fn(),
  captainAct: vi.fn(),
  listAvatarTasks: vi.fn(),
  createAvatarTask: vi.fn(),
  updateAvatarTask: vi.fn(),
  listAvatarMemories: vi.fn(),
  createAvatarMemory: vi.fn(),
  updateAvatarMemory: vi.fn(),
  deleteAvatarMemory: vi.fn(),
  listAvatarComputers: vi.fn(),
  createAvatarComputer: vi.fn(),
  heartbeatAvatarComputer: vi.fn(),
  takeoverAvatarComputer: vi.fn(),
  releaseAvatarComputer: vi.fn(),
  deleteAvatarComputer: vi.fn(),
  recordAvatarUsage: vi.fn(),
  listAutomations: vi.fn(),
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
    listAvatarTeams = cp.listAvatarTeams;
    createAvatarTeam = cp.createAvatarTeam;
    getAvatarTeam = cp.getAvatarTeam;
    updateAvatarTeam = cp.updateAvatarTeam;
    deleteAvatarTeam = cp.deleteAvatarTeam;
    addAvatarTeamMember = cp.addAvatarTeamMember;
    removeAvatarTeamMember = cp.removeAvatarTeamMember;
    listAvatarTeamMessages = cp.listAvatarTeamMessages;
    postAvatarTeamMessage = cp.postAvatarTeamMessage;
    captainListFleet = cp.captainListFleet;
    captainAct = cp.captainAct;
    listAvatarTasks = cp.listAvatarTasks;
    createAvatarTask = cp.createAvatarTask;
    updateAvatarTask = cp.updateAvatarTask;
    listAvatarMemories = cp.listAvatarMemories;
    createAvatarMemory = cp.createAvatarMemory;
    updateAvatarMemory = cp.updateAvatarMemory;
    deleteAvatarMemory = cp.deleteAvatarMemory;
    listAvatarComputers = cp.listAvatarComputers;
    createAvatarComputer = cp.createAvatarComputer;
    heartbeatAvatarComputer = cp.heartbeatAvatarComputer;
    takeoverAvatarComputer = cp.takeoverAvatarComputer;
    releaseAvatarComputer = cp.releaseAvatarComputer;
    deleteAvatarComputer = cp.deleteAvatarComputer;
    recordAvatarUsage = cp.recordAvatarUsage;
    listAutomations = cp.listAutomations;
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

const VERIFICATION_TEMPLATE: AvatarTemplateDto = {
  id: "verification-engineer",
  name: "Verification Engineer",
  role: "Formal verification engineer",
  description: "Drafts proofs and counterexamples with honest toolchain states.",
  instructions: "Template instructions: report unavailable toolchains plainly.",
  thinkingLevel: "high",
  avatarColor: "warm-olive",
  policyProfile: "strict",
  memoryScope: "workspace",
  capabilities: ["read_code", "run_tests", "request_approval"],
};

const CODE_REVIEW_TEMPLATE: AvatarTemplateDto = {
  id: "code-review-lead",
  name: "Code Review Lead",
  role: "Multi-pass code review lead",
  description: "Reviews diffs for logic bugs and races.",
  instructions: "Template instructions: review in multiple passes.",
  thinkingLevel: "high",
  avatarColor: "terracotta",
  policyProfile: "standard",
  memoryScope: "workspace",
  capabilities: ["read_code", "review_diff"],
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
  cp.listAvatarTeams.mockReset();
  cp.createAvatarTeam.mockReset();
  cp.getAvatarTeam.mockReset();
  cp.updateAvatarTeam.mockReset();
  cp.deleteAvatarTeam.mockReset();
  cp.addAvatarTeamMember.mockReset();
  cp.removeAvatarTeamMember.mockReset();
  cp.listAvatarTeamMessages.mockReset();
  cp.postAvatarTeamMessage.mockReset();
  cp.captainListFleet.mockReset();
  cp.captainAct.mockReset();
  cp.listAvatarTasks.mockReset();
  cp.createAvatarTask.mockReset();
  cp.updateAvatarTask.mockReset();
  cp.listAvatarMemories.mockReset();
  cp.createAvatarMemory.mockReset();
  cp.updateAvatarMemory.mockReset();
  cp.deleteAvatarMemory.mockReset();
  cp.listAvatarComputers.mockReset();
  cp.createAvatarComputer.mockReset();
  cp.heartbeatAvatarComputer.mockReset();
  cp.takeoverAvatarComputer.mockReset();
  cp.releaseAvatarComputer.mockReset();
  cp.deleteAvatarComputer.mockReset();
  cp.recordAvatarUsage.mockReset();
  cp.listAutomations.mockReset();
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

  it("lists engineering role templates from the API in the template picker", async () => {
    connect();
    const existing = avatarDto();
    cp.listAvatars.mockResolvedValue({ avatars: [existing], count: 1 });
    cp.listAvatarTemplates.mockResolvedValue({
      templates: [ENGINEER_TEMPLATE, VERIFICATION_TEMPLATE, CODE_REVIEW_TEMPLATE],
    });
    cp.getAvatar.mockResolvedValue(detailOf(existing));
    render(<AvatarsPage transport={new FakeTransport()} session="cli" />);

    await screen.findByTestId("workspace-avatar-roster");
    const templateSelect = screen.getByLabelText("Template") as HTMLSelectElement;
    await waitFor(() =>
      expect(
        within(templateSelect).getByRole("option", { name: "Verification Engineer" }),
      ).toBeTruthy(),
    );
    expect(within(templateSelect).getByRole("option", { name: "Code Review Lead" })).toBeTruthy();
    expect([...templateSelect.options].map((option) => option.value)).toEqual([
      "",
      "engineer",
      "verification-engineer",
      "code-review-lead",
    ]);

    fireEvent.change(templateSelect, { target: { value: "verification-engineer" } });
    const roleInput = screen.getByLabelText("Role") as HTMLInputElement;
    const instructionsInput = screen.getByLabelText("Instructions") as HTMLTextAreaElement;
    expect(roleInput.value).toBe("Formal verification engineer");
    expect(instructionsInput.value).toBe(
      "Template instructions: report unavailable toolchains plainly.",
    );
    expect(screen.getByTestId("avatar-template-description").textContent).toContain(
      "Drafts proofs and counterexamples with honest toolchain states.",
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
    // The two-step confirm is its own state: wait for the warning and the
    // confirm control to be rendered, and let any pending detail read settle,
    // before clicking through it.
    expect(
      await screen.findByText(
        /Delete Dirgha Engineer and its instruction history\?/,
        undefined,
        { timeout: 5_000 },
      ),
    ).toBeTruthy();

    fireEvent.click(
      await screen.findByRole("button", { name: "Confirm delete" }, { timeout: 5_000 }),
    );
    await waitFor(
      () => expect(cp.deleteAvatar).toHaveBeenCalledWith("ws-1", "avt_1"),
      { timeout: 5_000 },
    );
    // The roster is re-read from the control plane after the delete; assert on
    // the live roster node each attempt rather than a captured one.
    await waitFor(
      () => {
        const current = screen.getByTestId("workspace-avatar-roster");
        expect(within(current).queryByText("Dirgha Engineer")).toBeNull();
        expect(within(current).getByText("Arniko Verifier")).toBeTruthy();
      },
      { timeout: 5_000 },
    );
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
    fireEvent.click(screen.getByRole("tab", { name: "Roster" }));
    expect(await screen.findByTestId("workspace-avatar-roster")).toBeTruthy();
  });

  it("moves between view tabs with Arrow/Home/End and roves the tab stop", async () => {
    connect();
    const engineer = avatarDto();
    cp.listAvatars.mockResolvedValue({ avatars: [engineer], count: 1 });
    cp.listAvatarTemplates.mockResolvedValue({ templates: [] });
    cp.getAvatar.mockResolvedValue(detailOf(engineer));
    cp.listAvatarTeams.mockResolvedValue({ teams: [], count: 0 });
    const transport = new FakeTransport();
    transport.tasksBySession.set("cli", [
      task({ id: "task-1", fromSession: "cli", toSession: "ses_a" }),
    ]);
    transport.tasksBySession.set("ses_a", [
      task({ id: "task-1", fromSession: "cli", toSession: "ses_a" }),
    ]);
    render(<AvatarsPage transport={transport} session="cli" />);
    await screen.findByTestId("workspace-avatar-roster");

    const tabs = screen.getAllByRole("tab") as HTMLButtonElement[];
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Roster", "Teams", "Hub", "Local sessions"]);
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([0, -1, -1, -1]);

    tabs[0]!.focus();
    fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: "Teams" }).getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Teams" }));

    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(screen.getByRole("tab", { name: "Local sessions" }).getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Local sessions" }));
    await screen.findByTestId("avatar-roster");

    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: "Roster" }).getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Roster" }));

    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    expect(screen.getByRole("tab", { name: "Local sessions" }).getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Local sessions" }));

    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(screen.getByRole("tab", { name: "Roster" }).getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Roster" }));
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

function approvalRecord(overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    id: "apr_cap_1",
    workspaceId: "ws-1",
    tool: "avatar.captain",
    action: "set_child_model",
    target: "avt_2",
    input: {},
    hostDigest: "a".repeat(64),
    ruleId: null,
    ttlSeconds: 45,
    requestedAt: "2026-12-19T00:00:00.000Z",
    expiresAt: "2026-12-19T00:00:45.000Z",
    status: "pending",
    decidedAt: null,
    decidedBy: null,
    decisionNote: null,
    decisionSignature: null,
    secondsRemaining: 44,
    ...overrides,
  };
}

function teamDto(overrides: Partial<TeamDto> = {}): TeamDto {
  return {
    id: "team_1",
    workspaceId: "ws-1",
    name: "Release Team",
    description: "Ships releases.",
    leadAvatarId: "avt_1",
    memberCount: 1,
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
    ...overrides,
  };
}

function memberDto(
  avatar: AvatarDto,
  memberRole: "captain" | "specialist",
  joinedAt = "2026-12-19T00:00:00.000Z",
): TeamMemberDto {
  return {
    avatarId: avatar.id,
    memberRole,
    joinedAt,
    avatar: {
      id: avatar.id,
      name: avatar.name,
      role: avatar.role,
      status: avatar.status,
      model: avatar.model,
    },
  };
}

function teamMessageDto(overrides: Partial<TeamMessageDto> = {}): TeamMessageDto {
  return {
    id: "tmsg_1",
    teamId: "team_1",
    workspaceId: "ws-1",
    senderAvatarId: null,
    senderUserId: "usr_1",
    content: "@Arniko Verifier please review the release",
    mentions: [{ avatarId: "avt_2", name: "Arniko Verifier" }],
    taskId: "task_9",
    createdAt: "2026-12-19T10:00:00.000Z",
    ...overrides,
  };
}

function teamTaskDto(overrides: Partial<TeamTaskDto> = {}): TeamTaskDto {
  return {
    id: "task_9",
    workspaceId: "ws-1",
    teamId: "team_1",
    avatarId: "avt_2",
    title: "please review the release",
    description: "@Arniko Verifier please review the release",
    status: "queued",
    createdBy: "usr_1",
    creatorType: "user",
    sourceMessageId: "tmsg_1",
    createdAt: "2026-12-19T10:00:00.000Z",
    updatedAt: "2026-12-19T10:00:00.000Z",
    completedAt: null,
    ...overrides,
  };
}

function memoryDto(overrides: Partial<AvatarMemoryDto> = {}): AvatarMemoryDto {
  return {
    id: "mem_1",
    workspaceId: "ws-1",
    agentId: "avt_1",
    scope: "workspace",
    category: "fact",
    content: "Uses terracotta theme",
    sourceThreadId: null,
    pinned: false,
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
    ...overrides,
  };
}

function computerDto(overrides: Partial<AvatarComputerDto> = {}): AvatarComputerDto {
  return {
    id: "cmp_1",
    workspaceId: "ws-1",
    avatarId: "avt_1",
    label: "dev-box",
    kind: "docker",
    status: "offline",
    rootPath: "/workspace/project",
    capabilities: ["node"],
    lastSeenAt: null,
    takeoverBy: null,
    takeoverAt: null,
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
    ...overrides,
  };
}

function automationDto(overrides: Partial<AutomationDto> = {}): AutomationDto {
  return {
    id: "aut_1",
    workspaceId: "ws-1",
    name: "Daily triage",
    prompt: "Triage new issues",
    triggerType: "cron",
    schedule: "0 9 * * *",
    timezone: "UTC",
    enabled: true,
    avatarId: "avt_1",
    createdBy: "usr_1",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    lastRunAt: "2026-12-10T09:00:00.000Z",
    nextRunAt: "2026-12-11T09:00:00.000Z",
    ...overrides,
  };
}

describe("avatars surface — Teams section (connected mode)", () => {
  it("creates a team, adds and removes members, and sends a chat message that delegates a task", async () => {
    connect();
    const engineer = avatarDto({ id: "avt_1", name: "Dirgha Engineer" });
    const verifier = avatarDto({
      id: "avt_2",
      name: "Arniko Verifier",
      role: "Security reviewer",
    });
    cp.listAvatars.mockResolvedValue({ avatars: [engineer, verifier], count: 2 });
    cp.listAvatarTemplates.mockResolvedValue({ templates: [] });
    cp.getAvatar.mockResolvedValue(detailOf(engineer));

    let teamList: TeamDto[] = [];
    let detailState: TeamDetail | null = null;
    const team = teamDto({
      id: "team_1",
      name: "Release Team",
      description: "Ships releases.",
      leadAvatarId: "avt_1",
      memberCount: 1,
    });
    const message = teamMessageDto();
    const delegated = teamTaskDto();

    cp.listAvatarTeams.mockImplementation(async () => ({
      teams: teamList,
      count: teamList.length,
    }));
    cp.createAvatarTeam.mockImplementation(
      async (
        _workspaceId: string,
        input: { name: string; description?: string; leadAvatarId?: string },
      ) => {
        teamList = [{ ...team, name: input.name, description: input.description ?? "" }];
        detailState = {
          team,
          members: [memberDto(engineer, "captain")],
          messages: [],
          tasks: [],
        };
        return team;
      },
    );
    cp.getAvatarTeam.mockImplementation(async () => {
      if (!detailState) throw new Error("team detail missing");
      return {
        ...detailState,
        team: { ...detailState.team, memberCount: detailState.members.length },
      };
    });
    cp.addAvatarTeamMember.mockImplementation(
      async (_workspaceId: string, _teamId: string, input: { avatarId: string }) => {
        if (!detailState) throw new Error("team detail missing");
        const avatar = input.avatarId === "avt_2" ? verifier : engineer;
        const member = memberDto(avatar, "specialist");
        detailState = {
          ...detailState,
          members: [...detailState.members, member],
        };
        return member;
      },
    );
    cp.removeAvatarTeamMember.mockImplementation(
      async (_workspaceId: string, _teamId: string, avatarId: string) => {
        if (!detailState) throw new Error("team detail missing");
        detailState = {
          ...detailState,
          members: detailState.members.filter((member) => member.avatarId !== avatarId),
        };
      },
    );
    cp.postAvatarTeamMessage.mockImplementation(async () => {
      if (!detailState) throw new Error("team detail missing");
      detailState = {
        ...detailState,
        messages: [...detailState.messages, message],
        tasks: [delegated, ...detailState.tasks],
      };
      return { message, delegatedTasks: [delegated] };
    });

    render(<AvatarsPage transport={new FakeTransport()} session="cli" />);
    await screen.findByTestId("workspace-avatar-roster");
    fireEvent.click(screen.getByRole("tab", { name: "Teams" }));

    expect(
      (await screen.findByTestId("avatar-teams-empty")).getAttribute("role"),
    ).toBe("status");
    expect(cp.listAvatarTeams).toHaveBeenCalledWith("ws-1", expect.anything());

    fireEvent.change(screen.getByLabelText("Team name"), {
      target: { value: "Release Team" },
    });
    fireEvent.change(screen.getByLabelText("Description"), {
      target: { value: "Ships releases." },
    });
    fireEvent.change(screen.getByLabelText("Lead Avatar"), {
      target: { value: "avt_1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create team" }));

    await waitFor(() =>
      expect(cp.createAvatarTeam).toHaveBeenCalledWith("ws-1", {
        name: "Release Team",
        description: "Ships releases.",
        leadAvatarId: "avt_1",
      }),
    );
    const detail = await screen.findByTestId("team-detail");
    expect(
      await within(detail).findByRole("heading", { name: "Release Team" }),
    ).toBeTruthy();
    const members = await within(detail).findByTestId("team-members");
    expect(within(members).getByText("Dirgha Engineer")).toBeTruthy();
    expect(within(members).getByText("Captain")).toBeTruthy();

    // Add a member from the loaded Avatars (the lead is already on the team).
    const addSelect = screen.getByLabelText("Avatar to add") as HTMLSelectElement;
    expect(
      within(addSelect)
        .queryByRole("option", { name: "Dirgha Engineer" }),
    ).toBeNull();
    fireEvent.change(addSelect, { target: { value: "avt_2" } });
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    await waitFor(() =>
      expect(cp.addAvatarTeamMember).toHaveBeenCalledWith("ws-1", "team_1", {
        avatarId: "avt_2",
      }),
    );
    await waitFor(() =>
      expect(within(members).getByText("Arniko Verifier")).toBeTruthy(),
    );
    expect(within(members).getByText("Specialist")).toBeTruthy();

    // Chat with an @mention delegates a task and reports the delegated count.
    fireEvent.change(screen.getByLabelText("Message"), {
      target: { value: "@Arniko Verifier please review the release" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect(cp.postAvatarTeamMessage).toHaveBeenCalledWith("ws-1", "team_1", {
        content: "@Arniko Verifier please review the release",
      }),
    );
    const messages = await within(detail).findByTestId("team-messages");
    expect(
      await within(messages).findByText("@Arniko Verifier please review the release"),
    ).toBeTruthy();
    expect(within(messages).getByText("Mentions: @Arniko Verifier")).toBeTruthy();
    const tasks = await within(detail).findByTestId("team-tasks");
    expect(within(tasks).getByText("please review the release")).toBeTruthy();
    expect(within(tasks).getByText("Queued")).toBeTruthy();
    expect(within(tasks).getByText("Assigned to Arniko Verifier")).toBeTruthy();
    expect(screen.getByTestId("team-chat-notice").textContent).toContain("1");

    // Remove the member again.
    fireEvent.click(
      within(members).getByRole("button", { name: "Remove Arniko Verifier" }),
    );
    await waitFor(() =>
      expect(cp.removeAvatarTeamMember).toHaveBeenCalledWith(
        "ws-1",
        "team_1",
        "avt_2",
      ),
    );
    await waitFor(() =>
      expect(within(members).queryByText("Arniko Verifier")).toBeNull(),
    );
    expect(within(members).getByText("Dirgha Engineer")).toBeTruthy();
    expect(cp.updateAvatar).not.toHaveBeenCalled();
  });

  it("lists the Captain fleet and submits an approval-gated action without claiming it applied", async () => {
    connect();
    const engineer = avatarDto({ id: "avt_1", name: "Dirgha Engineer" });
    const verifier = avatarDto({ id: "avt_2", name: "Arniko Verifier" });
    cp.listAvatars.mockResolvedValue({ avatars: [engineer, verifier], count: 2 });
    cp.listAvatarTemplates.mockResolvedValue({ templates: [] });
    cp.getAvatar.mockResolvedValue(detailOf(engineer));
    const team = teamDto({ memberCount: 2, leadAvatarId: "avt_1" });
    cp.listAvatarTeams.mockResolvedValue({ teams: [team], count: 1 });
    cp.getAvatarTeam.mockResolvedValue({
      team,
      members: [memberDto(engineer, "captain"), memberDto(verifier, "specialist")],
      messages: [],
      tasks: [],
    });
    cp.captainListFleet.mockResolvedValue({
      fleet: [
        {
          id: "avt_1",
          name: "Dirgha Engineer",
          role: "Full-stack software engineer",
          status: "idle",
          model: "test/model",
          instructionsVersion: 1,
        },
      ],
    });
    cp.captainAct.mockResolvedValue({
      status: "pending_approval",
      approvalId: "apr_cap_7",
      approval: approvalRecord({ id: "apr_cap_7" }),
    });

    render(<AvatarsPage transport={new FakeTransport()} session="cli" />);
    await screen.findByTestId("workspace-avatar-roster");
    fireEvent.click(screen.getByRole("tab", { name: "Teams" }));
    const detail = await screen.findByTestId("team-detail");
    await within(detail).findByTestId("team-members");

    // Captain actor comes from captains / the team lead; the target excludes
    // the actor so a Captain cannot target its own Avatar.
    const actor = screen.getByLabelText("Captain actor") as HTMLSelectElement;
    expect(actor.value).toBe("avt_1");
    const target = screen.getByLabelText("Target Avatar") as HTMLSelectElement;
    expect(
      within(target).queryByRole("option", { name: "Dirgha Engineer" }),
    ).toBeNull();
    expect(target.value).toBe("avt_2");

    fireEvent.click(screen.getByRole("button", { name: "List fleet" }));
    await waitFor(() =>
      expect(cp.captainListFleet).toHaveBeenCalledWith("ws-1", "team_1", {
        actorAvatarId: "avt_1",
      }),
    );
    const fleet = await screen.findByTestId("captain-fleet");
    expect(within(fleet).getByText("Dirgha Engineer")).toBeTruthy();
    expect(within(fleet).getByText(/test\/model/)).toBeTruthy();

    const getAvatarCallsBefore = cp.getAvatar.mock.calls.length;
    fireEvent.change(screen.getByLabelText("Captain tool"), {
      target: { value: "set_child_instructions" },
    });
    fireEvent.change(screen.getByLabelText("Payload"), {
      target: { value: "Never merge without review." },
    });
    const payload = screen.getByLabelText("Payload") as HTMLInputElement;
    expect(payload.disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Submit Captain action" }));

    await waitFor(() =>
      expect(cp.captainAct).toHaveBeenCalledWith("ws-1", "team_1", {
        actorAvatarId: "avt_1",
        tool: "set_child_instructions",
        targetAvatarId: "avt_2",
        payload: { instructions: "Never merge without review." },
      }),
    );
    const notice = await screen.findByTestId("captain-approval-notice");
    expect(notice.getAttribute("role")).toBe("status");
    expect(notice.textContent).toContain("Pending approval");
    expect(notice.textContent).toContain("apr_cap_7");
    expect(notice.textContent).toContain("has not changed the Avatar");
    // The target Avatar is never patched or re-read as a mutation side effect.
    expect(cp.updateAvatar).not.toHaveBeenCalled();
    expect(cp.getAvatar).toHaveBeenCalledTimes(getAvatarCallsBefore);

    // archive_child takes no payload and sends payload: null.
    fireEvent.change(screen.getByLabelText("Captain tool"), {
      target: { value: "archive_child" },
    });
    expect((screen.getByLabelText("Payload") as HTMLInputElement).disabled).toBe(
      true,
    );
    fireEvent.click(screen.getByRole("button", { name: "Submit Captain action" }));
    await waitFor(() =>
      expect(cp.captainAct).toHaveBeenLastCalledWith("ws-1", "team_1", {
        actorAvatarId: "avt_1",
        tool: "archive_child",
        targetAvatarId: "avt_2",
        payload: null,
      }),
    );
  });

  it("shows an honest hint when the team has no captain or lead", async () => {
    connect();
    const verifier = avatarDto({ id: "avt_2", name: "Arniko Verifier" });
    cp.listAvatars.mockResolvedValue({ avatars: [verifier], count: 1 });
    cp.listAvatarTemplates.mockResolvedValue({ templates: [] });
    cp.getAvatar.mockResolvedValue(detailOf(verifier));
    const team = teamDto({ leadAvatarId: null, memberCount: 1 });
    cp.listAvatarTeams.mockResolvedValue({ teams: [team], count: 1 });
    cp.getAvatarTeam.mockResolvedValue({
      team,
      members: [memberDto(verifier, "specialist")],
      messages: [],
      tasks: [],
    });

    render(<AvatarsPage transport={new FakeTransport()} session="cli" />);
    await screen.findByTestId("workspace-avatar-roster");
    fireEvent.click(screen.getByRole("tab", { name: "Teams" }));
    const hint = await screen.findByTestId("captain-none");
    expect(hint.textContent).toContain(
      "No team member has the captain role or is the team lead",
    );
    expect(screen.queryByLabelText("Captain actor")).toBeNull();
    expect(screen.queryByRole("button", { name: "Submit Captain action" })).toBeNull();
  });

  it("quotes team list and detail failures in role=alert and recovers on retry", async () => {
    connect();
    const engineer = avatarDto();
    cp.listAvatars.mockResolvedValue({ avatars: [engineer], count: 1 });
    cp.listAvatarTemplates.mockResolvedValue({ templates: [] });
    cp.getAvatar.mockResolvedValue(detailOf(engineer));
    const team = teamDto();
    cp.listAvatarTeams
      .mockRejectedValueOnce(new Error("teams offline"))
      .mockResolvedValue({ teams: [team], count: 1 });
    cp.getAvatarTeam
      .mockRejectedValueOnce(new Error("team detail unreachable"))
      .mockResolvedValue({
        team,
        members: [memberDto(engineer, "captain")],
        messages: [],
        tasks: [],
      });

    render(<AvatarsPage transport={new FakeTransport()} session="cli" />);
    await screen.findByTestId("workspace-avatar-roster");
    fireEvent.click(screen.getByRole("tab", { name: "Teams" }));

    const listAlert = await screen.findByTestId("avatar-teams-error");
    expect(listAlert.getAttribute("role")).toBe("alert");
    expect(listAlert.textContent).toContain("teams offline");
    fireEvent.click(within(listAlert).getByRole("button", { name: "Try again" }));

    const detailAlert = await screen.findByTestId("team-detail-error");
    expect(detailAlert.getAttribute("role")).toBe("alert");
    expect(detailAlert.textContent).toContain("team detail unreachable");
    fireEvent.click(within(detailAlert).getByRole("button", { name: "Try again" }));

    const detail = await screen.findByTestId("team-detail");
    const members = await within(detail).findByTestId("team-members");
    expect(within(members).getByText("Dirgha Engineer")).toBeTruthy();
  });
});

describe("avatars surface — Avatar hub (connected mode)", () => {
  it("shows memory with pinned indicator, adds a memory and deletes one", async () => {
    connect();
    const engineer = avatarDto({ id: "avt_1", name: "Dirgha Engineer" });
    cp.listAvatars.mockResolvedValue({ avatars: [engineer], count: 1 });
    cp.listAvatarTemplates.mockResolvedValue({ templates: [] });
    cp.getAvatar.mockResolvedValue(detailOf(engineer));
    const pinnedMemory = memoryDto({
      id: "mem_p",
      content: "Release gate: verify tests before tagging",
      category: "decision",
      pinned: true,
    });
    const plainMemory = memoryDto({
      id: "mem_1",
      content: "Uses terracotta theme",
      category: "fact",
      pinned: false,
    });
    const addedMemory = memoryDto({
      id: "mem_2",
      content: "Always run tests before tagging.",
      category: "decision",
      pinned: false,
    });
    cp.listAvatarMemories.mockResolvedValue({
      memories: [pinnedMemory, plainMemory],
      count: 2,
    });
    cp.listAvatarComputers.mockResolvedValue({ computers: [], count: 0 });
    cp.listAutomations.mockResolvedValue({ automations: [] });
    cp.createAvatarMemory.mockResolvedValue({
      memory: addedMemory,
      created: true,
      traceId: "trc_9",
    });
    cp.deleteAvatarMemory.mockResolvedValue(undefined);

    render(<AvatarsPage transport={new FakeTransport()} session="cli" />);
    await screen.findByTestId("workspace-avatar-roster");
    fireEvent.click(screen.getByRole("tab", { name: "Hub" }));

    const memoryList = await screen.findByTestId("avatar-memory-list");
    expect(cp.listAvatarMemories).toHaveBeenCalledWith(
      "ws-1",
      "avt_1",
      expect.anything(),
    );
    expect(
      within(memoryList).getByText("Release gate: verify tests before tagging"),
    ).toBeTruthy();
    expect(within(memoryList).getByText("Pinned")).toBeTruthy();
    expect(within(memoryList).getByText("Not pinned")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Memory content"), {
      target: { value: "Always run tests before tagging." },
    });
    fireEvent.change(screen.getByLabelText("Category"), {
      target: { value: "decision" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add memory" }));
    await waitFor(() =>
      expect(cp.createAvatarMemory).toHaveBeenCalledWith("ws-1", "avt_1", {
        content: "Always run tests before tagging.",
        category: "decision",
      }),
    );
    expect(
      await within(memoryList).findByText("Always run tests before tagging."),
    ).toBeTruthy();
    const notice = await screen.findByTestId("avatar-memory-notice");
    expect(notice.getAttribute("role")).toBe("status");
    expect(notice.textContent).toContain("Memory added.");

    fireEvent.click(
      within(memoryList).getByRole("button", { name: "Delete memory mem_1" }),
    );
    await waitFor(() =>
      expect(cp.deleteAvatarMemory).toHaveBeenCalledWith("ws-1", "avt_1", "mem_1"),
    );
    await waitFor(() =>
      expect(within(memoryList).queryByText("Uses terracotta theme")).toBeNull(),
    );
    expect(screen.getByTestId("avatar-memory-notice").textContent).toContain(
      "Memory deleted.",
    );
  });

  it("registers a computer and walks heartbeat, takeover, release and delete", async () => {
    connect();
    const engineer = avatarDto({ id: "avt_1", name: "Dirgha Engineer" });
    cp.listAvatars.mockResolvedValue({ avatars: [engineer], count: 1 });
    cp.listAvatarTemplates.mockResolvedValue({ templates: [] });
    cp.getAvatar.mockResolvedValue(detailOf(engineer));
    cp.listAvatarMemories.mockResolvedValue({ memories: [], count: 0 });
    cp.listAvatarComputers.mockResolvedValue({ computers: [], count: 0 });
    cp.listAutomations.mockResolvedValue({ automations: [] });
    const registered = computerDto({
      id: "cmp_1",
      label: "dev-box",
      kind: "docker",
      rootPath: "/workspace/project",
      status: "offline",
      lastSeenAt: null,
      takeoverBy: null,
    });
    cp.createAvatarComputer.mockResolvedValue(registered);
    cp.heartbeatAvatarComputer.mockResolvedValue({
      ...registered,
      status: "ready",
      lastSeenAt: "2026-12-19T10:05:00.000Z",
    });
    cp.takeoverAvatarComputer.mockResolvedValue({
      ...registered,
      status: "takeover",
      lastSeenAt: "2026-12-19T10:05:00.000Z",
      takeoverBy: "usr_1",
      takeoverAt: "2026-12-19T10:06:00.000Z",
    });
    cp.releaseAvatarComputer.mockResolvedValue({
      ...registered,
      status: "ready",
      lastSeenAt: "2026-12-19T10:05:00.000Z",
      takeoverBy: null,
      takeoverAt: null,
    });
    cp.deleteAvatarComputer.mockResolvedValue(undefined);

    render(<AvatarsPage transport={new FakeTransport()} session="cli" />);
    await screen.findByTestId("workspace-avatar-roster");
    fireEvent.click(screen.getByRole("tab", { name: "Hub" }));

    expect(
      (await screen.findByTestId("avatar-computer-empty")).textContent,
    ).toContain("No computers registered for this Avatar yet.");
    expect(cp.listAvatarComputers).toHaveBeenCalledWith(
      "ws-1",
      "avt_1",
      expect.anything(),
    );

    fireEvent.change(screen.getByLabelText("Computer label"), {
      target: { value: "dev-box" },
    });
    fireEvent.change(screen.getByLabelText("Computer kind"), {
      target: { value: "docker" },
    });
    fireEvent.change(screen.getByLabelText("Root path"), {
      target: { value: "/workspace/project" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Register computer" }));
    await waitFor(() =>
      expect(cp.createAvatarComputer).toHaveBeenCalledWith("ws-1", "avt_1", {
        label: "dev-box",
        kind: "docker",
        rootPath: "/workspace/project",
      }),
    );
    const item = await screen.findByTestId("avatar-computer-item-cmp_1");
    expect(within(item).getByText("dev-box")).toBeTruthy();
    expect(within(item).getByText("Docker")).toBeTruthy();
    expect(within(item).getByText("Offline")).toBeTruthy();
    expect(within(item).getByText("Never seen")).toBeTruthy();
    expect(
      within(item).getByText("Root path: /workspace/project"),
    ).toBeTruthy();

    fireEvent.click(within(item).getByRole("button", { name: "Heartbeat ready" }));
    await waitFor(() =>
      expect(cp.heartbeatAvatarComputer).toHaveBeenCalledWith(
        "ws-1",
        "avt_1",
        "cmp_1",
        { status: "ready" },
      ),
    );
    await waitFor(() => expect(within(item).getByText("Ready")).toBeTruthy());
    expect(within(item).queryByText("Never seen")).toBeNull();
    expect(within(item).getByText(/Last seen:/)).toBeTruthy();

    fireEvent.click(within(item).getByRole("button", { name: "Takeover" }));
    await waitFor(() =>
      expect(cp.takeoverAvatarComputer).toHaveBeenCalledWith(
        "ws-1",
        "avt_1",
        "cmp_1",
      ),
    );
    await waitFor(() =>
      expect(within(item).getByText("Taken over by usr_1")).toBeTruthy(),
    );
    expect(within(item).queryByRole("button", { name: "Takeover" })).toBeNull();
    expect(within(item).getByText("Takeover")).toBeTruthy();

    fireEvent.click(within(item).getByRole("button", { name: "Release" }));
    await waitFor(() =>
      expect(cp.releaseAvatarComputer).toHaveBeenCalledWith(
        "ws-1",
        "avt_1",
        "cmp_1",
      ),
    );
    await waitFor(() =>
      expect(within(item).queryByText("Taken over by usr_1")).toBeNull(),
    );
    expect(within(item).getByRole("button", { name: "Takeover" })).toBeTruthy();

    fireEvent.click(
      within(item).getByRole("button", { name: "Delete computer dev-box" }),
    );
    await waitFor(() =>
      expect(cp.deleteAvatarComputer).toHaveBeenCalledWith(
        "ws-1",
        "avt_1",
        "cmp_1",
      ),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("avatar-computer-item-cmp_1")).toBeNull(),
    );
    expect(screen.getByTestId("avatar-computer-empty")).toBeTruthy();
  });

  it("shows only automations bound to the selected Avatar and an honest empty state", async () => {
    connect();
    const engineer = avatarDto({ id: "avt_1", name: "Dirgha Engineer" });
    const verifier = avatarDto({ id: "avt_2", name: "Arniko Verifier" });
    cp.listAvatars.mockResolvedValue({ avatars: [engineer, verifier], count: 2 });
    cp.listAvatarTemplates.mockResolvedValue({ templates: [] });
    cp.getAvatar.mockResolvedValue(detailOf(engineer));
    cp.listAvatarMemories.mockResolvedValue({ memories: [], count: 0 });
    cp.listAvatarComputers.mockResolvedValue({ computers: [], count: 0 });
    cp.listAutomations.mockResolvedValue({
      automations: [
        automationDto({ id: "aut_1", name: "Daily triage", avatarId: "avt_1" }),
        automationDto({
          id: "aut_2",
          name: "Other routine",
          avatarId: "avt_9",
          enabled: false,
        }),
        automationDto({
          id: "aut_3",
          name: "Unbound routine",
          avatarId: null,
          triggerType: "webhook",
          schedule: null,
        }),
      ],
    });

    render(<AvatarsPage transport={new FakeTransport()} session="cli" />);
    await screen.findByTestId("workspace-avatar-roster");
    fireEvent.click(screen.getByRole("tab", { name: "Hub" }));

    const routines = await screen.findByTestId("avatar-routine-list");
    expect(cp.listAutomations).toHaveBeenCalledWith("ws-1", expect.anything());
    expect(within(routines).getByText("Daily triage")).toBeTruthy();
    expect(within(routines).getByText("Enabled")).toBeTruthy();
    expect(within(routines).getByText(/Trigger: cron/)).toBeTruthy();
    expect(within(routines).getByText(/Last run:/)).toBeTruthy();
    expect(within(routines).queryByText("Other routine")).toBeNull();
    expect(within(routines).queryByText("Unbound routine")).toBeNull();

    // Switching the hub's Avatar re-reads that Avatar's sections; the second
    // Avatar has no bound automations and gets an honest empty state.
    fireEvent.change(screen.getByLabelText("Avatar"), {
      target: { value: "avt_2" },
    });
    const empty = await screen.findByTestId("avatar-routine-empty");
    expect(empty.textContent).toContain(
      "No automations are bound to this Avatar.",
    );
    expect(screen.queryByTestId("avatar-routine-list")).toBeNull();
    expect(cp.listAutomations).toHaveBeenCalledTimes(2);
  });

  it("shows section read failures in role=alert and recovers on retry", async () => {
    connect();
    const engineer = avatarDto({ id: "avt_1", name: "Dirgha Engineer" });
    cp.listAvatars.mockResolvedValue({ avatars: [engineer], count: 1 });
    cp.listAvatarTemplates.mockResolvedValue({ templates: [] });
    cp.getAvatar.mockResolvedValue(detailOf(engineer));
    cp.listAvatarMemories
      .mockRejectedValueOnce(new Error("memory unavailable"))
      .mockResolvedValue({ memories: [], count: 0 });
    cp.listAvatarComputers.mockRejectedValue(new Error("computers unavailable"));
    cp.listAutomations
      .mockRejectedValueOnce(new Error("routines unavailable"))
      .mockResolvedValue({ automations: [] });

    render(<AvatarsPage transport={new FakeTransport()} session="cli" />);
    await screen.findByTestId("workspace-avatar-roster");
    fireEvent.click(screen.getByRole("tab", { name: "Hub" }));

    const memoryAlert = await screen.findByTestId("avatar-memory-error");
    expect(memoryAlert.getAttribute("role")).toBe("alert");
    expect(memoryAlert.textContent).toContain("memory unavailable");
    const computerAlert = await screen.findByTestId("avatar-computer-error");
    expect(computerAlert.getAttribute("role")).toBe("alert");
    expect(computerAlert.textContent).toContain("computers unavailable");
    const routineAlert = await screen.findByTestId("avatar-routine-error");
    expect(routineAlert.getAttribute("role")).toBe("alert");
    expect(routineAlert.textContent).toContain("routines unavailable");

    fireEvent.click(within(memoryAlert).getByRole("button", { name: "Try again" }));
    await screen.findByTestId("avatar-memory-empty");
    expect(screen.queryByTestId("avatar-memory-error")).toBeNull();

    fireEvent.click(within(routineAlert).getByRole("button", { name: "Try again" }));
    await screen.findByTestId("avatar-routine-empty");
    expect(screen.queryByTestId("avatar-routine-error")).toBeNull();
    // Computers still fail honestly instead of showing an empty list.
    expect(screen.getByTestId("avatar-computer-error")).toBeTruthy();
    expect(screen.queryByTestId("avatar-computer-empty")).toBeNull();
  });

  it("records usage, updates budget/spent, and states a 409 budget refusal in role=alert", async () => {
    connect();
    const engineer = avatarDto({
      id: "avt_1",
      name: "Dirgha Engineer",
      budgetCents: 2500,
      spentCents: 125,
    });
    cp.listAvatars.mockResolvedValue({ avatars: [engineer], count: 1 });
    cp.listAvatarTemplates.mockResolvedValue({ templates: [] });
    cp.getAvatar.mockResolvedValue(detailOf(engineer));
    cp.listAvatarMemories.mockResolvedValue({ memories: [], count: 0 });
    cp.listAvatarComputers.mockResolvedValue({ computers: [], count: 0 });
    cp.listAutomations.mockResolvedValue({ automations: [] });
    cp.recordAvatarUsage
      .mockResolvedValueOnce({
        avatar: { ...engineer, spentCents: 375 },
      })
      .mockRejectedValueOnce(
        Object.assign(new Error("Avatar budget exceeded"), {
          kind: "conflict",
          status: 409,
        }),
      );

    render(<AvatarsPage transport={new FakeTransport()} session="cli" />);
    await screen.findByTestId("workspace-avatar-roster");
    fireEvent.click(screen.getByRole("tab", { name: "Hub" }));

    const usage = await screen.findByTestId("avatar-usage-section");
    expect(usage.querySelector('[data-field="budget"]')?.textContent).toBe("$25.00");
    expect(usage.querySelector('[data-field="spent"]')?.textContent).toBe("$1.25");

    fireEvent.change(screen.getByLabelText("Amount (cents)"), {
      target: { value: "250" },
    });
    fireEvent.change(screen.getByLabelText("Note"), {
      target: { value: "one run" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Record usage" }));
    await waitFor(() =>
      expect(cp.recordAvatarUsage).toHaveBeenCalledWith("ws-1", "avt_1", {
        cents: 250,
        note: "one run",
      }),
    );
    const notice = await screen.findByTestId("avatar-usage-notice");
    expect(notice.getAttribute("role")).toBe("status");
    expect(notice.textContent).toContain("Recorded $2.50");
    expect(usage.querySelector('[data-field="spent"]')?.textContent).toBe("$3.75");
    expect(usage.querySelector('[data-field="budget"]')?.textContent).toBe("$25.00");

    fireEvent.change(screen.getByLabelText("Amount (cents)"), {
      target: { value: "99999" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Record usage" }));
    const alert = await screen.findByTestId("avatar-usage-error");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("Budget limit reached");
    expect(alert.textContent).toContain("Avatar budget exceeded");
    // The shown spend does not move on a refused charge.
    expect(usage.querySelector('[data-field="spent"]')?.textContent).toBe("$3.75");
  });

  it("shows an honest empty hub when the workspace has no Avatars", async () => {
    connect();
    cp.listAvatars.mockResolvedValue({ avatars: [], count: 0 });
    cp.listAvatarTemplates.mockResolvedValue({ templates: [] });

    render(<AvatarsPage transport={new FakeTransport()} session="cli" />);
    await screen.findByTestId("workspace-avatars-empty");
    fireEvent.click(screen.getByRole("tab", { name: "Hub" }));
    const empty = await screen.findByTestId("avatar-hub-empty");
    expect(empty.getAttribute("role")).toBe("status");
    expect(empty.textContent).toContain("No Avatars in this workspace yet");
    expect(cp.listAvatarMemories).not.toHaveBeenCalled();
    expect(cp.listAvatarComputers).not.toHaveBeenCalled();
    expect(cp.listAutomations).not.toHaveBeenCalled();
  });
});

describe("avatars surface — disconnected view stays workspace-free", () => {
  it("does not render Teams or Hub tabs when the control plane is not connected", async () => {
    const transport = new FakeTransport();
    transport.tasksBySession.set("cli", [
      task({ id: "task-1", fromSession: "cli", toSession: "ses_a", state: "working" }),
    ]);
    transport.tasksBySession.set("ses_a", [
      task({ id: "task-1", fromSession: "cli", toSession: "ses_a", state: "working" }),
    ]);
    render(<AvatarsPage transport={transport} session="cli" />);

    expect(await screen.findByTestId("avatars-disconnected")).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "Teams" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "Hub" })).toBeNull();
    expect(await screen.findByTestId("avatar-roster")).toBeTruthy();
    expect(cp.listAvatarTeams).not.toHaveBeenCalled();
    expect(cp.listAvatarMemories).not.toHaveBeenCalled();
  });
});
