/**
 * Avatars surface (desktop, Wave 2) — workspace Avatars from the real
 * control-plane Avatar API when a connection is usable, with the Wave 1 local
 * mailbox roster kept as an honest fallback and secondary "Local sessions" view.
 *
 * Connected mode (control plane ready + a workspace in identity):
 *  - roster and detail come from `listAvatars` / `getAvatar` (real DTOs only:
 *    name, role, status, model, instructions + version, budget/spent);
 *  - template-based or custom creation via `createAvatar` + `listAvatarTemplates`
 *    (templates are non-fatal: a failure leaves custom creation working);
 *  - edit instructions (`updateAvatar` + refresh), pause/resume, and a two-step
 *    delete, with version history from the real instruction versions.
 *
 * Disconnected / unusable connection: the page states plainly that workspace
 * Avatars connect through the control plane, and renders the local mailbox
 * sessions view below, derived from the anchor session's real tasks and inbox.
 *
 * Honesty rules:
 *  - No fake Avatar rows, no invented numbers, no merge control anywhere.
 *  - A failed read is quoted in `role="alert"` with a retry button, never
 *    rendered as an empty roster. A genuinely empty list shows `role="status"`.
 *  - The local mailbox transport carries no role, instructions or worktree
 *    fields; those render as Unknown / omitted and are never filled with guesses.
 *  - Message bodies and instructions render as React text children only;
 *    nothing here uses `dangerouslySetInnerHTML`.
 */

import { Pause, Play, RefreshCw, Save, Trash2, Users } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";

import { nextTabIndex } from "../../components/rovingTabs";
import {
  AgentCliMissingError,
  TERMINAL_TASK_STATES,
  type AgentPanelTransport,
  type AgentTaskSummary,
  type InboxMessage,
  type TaskState,
} from "./agentPanelTransport";
import { createDesktopAgentTransport } from "./desktopAgentTransport";
import { MultiAgentBoard, type BoardAgent } from "./MultiAgentBoard";
import { AvatarHub } from "./AvatarHub";
import { AvatarTeamsSection } from "./AvatarTeamsSection";
import { ControlPlaneClient, targetOf } from "../controlplane/controlPlaneClient";
import type {
  AvatarDetail,
  AvatarDto,
  AvatarStatus as WorkspaceAvatarStatus,
  AvatarTemplateDto,
  CreateAvatarRequest,
} from "../controlplane/controlPlaneContract";
import {
  connectionUsable,
  loadConnection,
} from "../controlplane/controlPlaneConnection";
import { useControlPlaneSession } from "../controlplane/useControlPlane";
import type { ConnectionPhase } from "../controlplane/useControlPlane";
import page from "../management/ManagementWorkspace.module.css";
import panelStyles from "./AgentPanel.module.css";
import styles from "./AvatarsPage.module.css";

const CLI_INSTALL_COMMAND = "npm install -g @dirgha/code";

export type AvatarStatus = TaskState | "unknown";

const STATUS_LABEL: Record<AvatarStatus, string> = {
  submitted: "Submitted",
  working: "Working",
  "input-required": "Input required",
  completed: "Completed",
  failed: "Failed",
  canceled: "Canceled",
  unknown: "Unknown",
};

/**
 * One roster row as the mailbox transport can honestly describe it today.
 * `role` and `instructions` are typed nullable on purpose: the transport has
 * no such fields, so they stay null until a richer transport supplies them.
 */
export interface AvatarRosterEntry {
  id: string;
  sessionId: string;
  role: string | null;
  instructions: string | null;
  /** Latest task state involving this session, or `unknown` with no tasks. */
  status: AvatarStatus;
  latestTask: AgentTaskSummary | null;
  /** Most recently updated non-terminal task, or null when none is open. */
  currentTask: AgentTaskSummary | null;
  tasks: AgentTaskSummary[];
  messages: InboxMessage[];
  lastActivityAt: number | null;
  boardAgent: BoardAgent;
}

/**
 * Derive the teammate roster from the anchor session's real mailbox data.
 * Every non-anchor session named on either side of a task or message becomes
 * one roster row; the anchor session is the reader and is not listed as its
 * own teammate. Order follows first appearance (tasks, then messages).
 */
export function buildAvatarRoster(
  tasks: AgentTaskSummary[],
  messages: InboxMessage[],
  anchorSession: string,
): AvatarRosterEntry[] {
  const order: string[] = [];
  const seen = new Set<string>();
  const note = (sessionId: string): void => {
    const id = sessionId.trim();
    if (!id || id === anchorSession || seen.has(id)) return;
    seen.add(id);
    order.push(id);
  };
  for (const task of tasks) {
    note(task.fromSession);
    note(task.toSession);
  }
  for (const message of messages) {
    note(message.fromSession);
    note(message.toSession);
  }

  return order.map((sessionId) => {
    const involvedTasks = tasks
      .filter(
        (task) =>
          task.fromSession === sessionId || task.toSession === sessionId,
      )
      .sort(
        (a, b) =>
          b.updatedAt - a.updatedAt ||
          b.createdAt - a.createdAt ||
          a.id.localeCompare(b.id),
      );
    const involvedMessages = messages
      .filter(
        (message) =>
          message.fromSession === sessionId ||
          message.toSession === sessionId,
      )
      .sort(
        (a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id),
      );
    const latestTask = involvedTasks[0] ?? null;
    const currentTask =
      involvedTasks.find((task) => !TERMINAL_TASK_STATES.has(task.state)) ??
      null;
    const latestMessageAt = involvedMessages[0]?.createdAt ?? null;
    const lastActivityAt =
      latestTask === null && latestMessageAt === null
        ? null
        : Math.max(
            latestTask?.updatedAt ?? Number.NEGATIVE_INFINITY,
            latestMessageAt ?? Number.NEGATIVE_INFINITY,
          );
    const status: AvatarStatus = latestTask ? latestTask.state : "unknown";
    return {
      id: sessionId,
      sessionId,
      role: null,
      instructions: null,
      status,
      latestTask,
      currentTask,
      tasks: involvedTasks,
      messages: involvedMessages,
      lastActivityAt,
      boardAgent: {
        id: sessionId,
        sessionId,
        currentTask: latestTask ? latestTask.id : null,
        currentTaskId: latestTask ? latestTask.id : null,
        rawStatus: status,
        project: null,
        worktreePath: null,
        branch: null,
        changedFileCount: null,
      },
    };
  });
}

function formatTime(epochMs: number): string {
  return new Date(epochMs).toLocaleString();
}

function isoTime(epochMs: number): string {
  return new Date(epochMs).toISOString();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Decorative roster badge: the first two characters of the real session id. */
function initialsOf(sessionId: string): string {
  const stripped = sessionId.replace(/^ses_/i, "");
  const source = stripped.length > 0 ? stripped : sessionId;
  return source.slice(0, 2).toUpperCase();
}

type RosterState =
  | { kind: "loading" }
  | { kind: "ready"; avatars: AvatarRosterEntry[] }
  | { kind: "error"; error: unknown };

type DetailState =
  | { kind: "idle" }
  | { kind: "loading" }
  | {
      kind: "ready";
      sessionId: string;
      messages: InboxMessage[];
      tasks: AgentTaskSummary[];
    }
  | { kind: "error"; sessionId: string; error: unknown };

export interface AvatarsPageProps {
  /** Injected in tests; the desktop app builds the CLI transport. */
  transport?: AgentPanelTransport;
  /** Anchor mailbox session whose tasks/inbox identify teammates. */
  session?: string;
  /**
   * Forwarded to the team board's "Review in Changes" navigation. Never
   * performs a merge; hosts wire it to the Changes surface.
   */
  onOpenReview?: (agent: BoardAgent) => void;
  /**
   * True when mounted inside AgentPanelPage's tab strip: skips the outer
   * management page frame and uses an h2 heading under the tab strip.
   */
  embedded?: boolean;
}

function formatCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function formatIsoTime(value: string): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

const WORKSPACE_STATUS_LABEL: Record<WorkspaceAvatarStatus, string> = {
  idle: "Idle",
  working: "Working",
  paused: "Paused",
  archived: "Archived",
};

function initialsOfName(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0]?.[0] ?? ""}${words[1]?.[0] ?? ""}`.toUpperCase();
  }
  return (words[0] ?? "").slice(0, 2).toUpperCase();
}

export function AvatarsPage({
  transport,
  session = "cli",
  onOpenReview,
  embedded = false,
}: AvatarsPageProps) {
  const { t } = useTranslation();
  const [connection] = useState(loadConnection);
  const usable = connectionUsable(connection);
  const cpSession = useControlPlaneSession(connection);
  const workspaces = cpSession.identity?.workspaces ?? [];
  const workspaceId = useMemo(() => {
    if (workspaces.length === 0) return null;
    const wanted = workspaces.find((workspace) => workspace.id === connection.workspaceId);
    return (wanted ?? workspaces[0]).id;
  }, [workspaces, connection.workspaceId]);
  const workspaceName =
    workspaces.find((workspace) => workspace.id === workspaceId)?.name ?? workspaceId ?? "";
  const client = useMemo(() => {
    if (!usable || cpSession.phase !== "ready" || !workspaceId) return null;
    return new ControlPlaneClient(targetOf(connection));
    // The connection fields cover base address, auth mode and token.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    connection.baseUrl,
    connection.authMode,
    connection.token,
    usable,
    cpSession.phase,
    workspaceId,
  ]);

  const connected =
    usable && cpSession.phase === "ready" && workspaceId !== null && client !== null;
  const [refreshToken, setRefreshToken] = useState(0);

  const titleText = t("avatars.title", "Avatars");
  const rootClassName = embedded
    ? `${styles.avatars} ${styles.embedded}`
    : `${page.page} ${styles.avatars}`;

  return (
    <section className={rootClassName} aria-labelledby="avatars-title">
      <header className={styles.pageHeader}>
        <div>
          {embedded ? (
            <h2 id="avatars-title" className={styles.title}>
              {titleText}
            </h2>
          ) : (
            <h1 id="avatars-title" className={styles.title}>
              {titleText}
            </h1>
          )}
          <p className={styles.description}>
            {connected
              ? t(
                  "avatars.description.connected",
                  "Workspace Avatars from your control plane: roster, instructions and version history, template-based creation, pause or resume, plus Teams and an Avatar hub for memory, computers, routines and usage. Only values the API returned are shown.",
                )
              : t(
                  "avatars.description",
                  "Workspace Avatars connect through the control plane; the local mailbox sessions below come from this desktop's real mailbox tasks and messages.",
                )}
          </p>
        </div>
        <div className={page.headerActions}>
          <span className={page.note}>
            {connected
              ? t("avatars.workspace", "Workspace: {{workspace}}", {
                  workspace: workspaceName,
                })
              : t("avatars.session", "Mailbox session: {{session}}", {
                  session,
                })}
          </span>
          <button
            className={page.secondaryButton}
            type="button"
            onClick={() => setRefreshToken((value) => value + 1)}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {t("avatars.refresh", "Refresh")}
          </button>
        </div>
      </header>

      {connected ? (
        <ConnectedAvatarsView
          client={client}
          workspaceId={workspaceId}
          transport={transport}
          session={session}
          onOpenReview={onOpenReview}
          refreshToken={refreshToken}
        />
      ) : (
        <>
          <ConnectionStateNotice
            usable={usable}
            phase={cpSession.phase}
            error={cpSession.error}
            hasWorkspaces={workspaces.length > 0}
            onRetry={cpSession.refresh}
          />
          <section className={styles.localSection} aria-labelledby="avatars-local-title">
            <header className={page.sectionHeader}>
              <div>
                <h2 id="avatars-local-title">
                  {t("avatars.local.title", "Local sessions")}
                </h2>
                <p>
                  {t(
                    "avatars.local.hintOffline",
                    "Workspace Avatars are not connected, so this view shows the local mailbox sessions it can read today. Full workspace Avatar management connects through the control-plane connection above.",
                  )}
                </p>
              </div>
            </header>
            <LocalSessionsView
              transport={transport}
              session={session}
              onOpenReview={onOpenReview}
              refreshToken={refreshToken}
            />
          </section>
        </>
      )}
    </section>
  );
}

function ConnectionStateNotice({
  usable,
  phase,
  error,
  hasWorkspaces,
  onRetry,
}: {
  usable: boolean;
  phase: ConnectionPhase;
  error: unknown;
  hasWorkspaces: boolean;
  onRetry(): void;
}) {
  const { t } = useTranslation();
  const disconnectedBody = t(
    "avatars.disconnected.body",
    "Workspace Avatars connect through the control plane. Add the control plane address and token in Connection settings to list, create, edit, pause or resume Avatars. Until then, the local mailbox sessions below are shown from real desktop data — no workspace Avatars are invented here.",
  );

  if (!usable) {
    return (
      <div className={styles.connectionNotice} data-testid="avatars-disconnected">
        <h2>
          {t(
            "avatars.disconnected.title",
            "Workspace Avatars need the control-plane connection",
          )}
        </h2>
        <p>{disconnectedBody}</p>
      </div>
    );
  }

  if (phase === "connecting") {
    return (
      <p
        className={styles.connectionNotice}
        role="status"
        data-testid="avatars-connecting"
      >
        {t("avatars.connecting", "Connecting to the control plane…")}
      </p>
    );
  }

  if (phase === "ready" && !hasWorkspaces) {
    return (
      <div className={styles.connectionNotice} data-testid="avatars-no-workspace">
        <h2>
          {t("avatars.noWorkspace.title", "No workspace on this connection")}
        </h2>
        <p>
          {t(
            "avatars.noWorkspace.body",
            "The control plane answered, but this account belongs to no workspace. Join or create a workspace, or switch accounts in Connection settings, then try again. The local mailbox sessions below remain available.",
          )}
        </p>
      </div>
    );
  }

  if (phase === "unreachable" || phase === "unauthorized" || phase === "error") {
    return (
      <div
        className={`${styles.connectionNotice} ${styles.connectionError}`}
        role="alert"
        data-testid="avatars-connection-error"
      >
        <h2>
          {phase === "unauthorized"
            ? t(
                "avatars.connectionUnauthorized.title",
                "The control plane refused this session",
              )
            : t("avatars.connectionError.title", "The control plane is not reachable")}
        </h2>
        <p>
          {t(
            "avatars.connectionError.body",
            "Workspace Avatars are not shown while the connection is unavailable. Check the control plane address and token in Connection settings, then try again. The local mailbox sessions below remain available.",
          )}
        </p>
        {error ? (
          <p className={panelStyles.errorDetail}>{errorMessage(error)}</p>
        ) : null}
        <button className={page.secondaryButton} type="button" onClick={onRetry}>
          <RefreshCw size={14} aria-hidden="true" />
          {t("avatars.retry", "Try again")}
        </button>
      </div>
    );
  }

  // Any other non-ready phase (for example "unconfigured" while usable):
  // state the guidance honestly instead of rendering workspace rows.
  return (
    <div className={styles.connectionNotice} data-testid="avatars-disconnected">
      <h2>
        {t(
          "avatars.disconnected.title",
          "Workspace Avatars need the control-plane connection",
        )}
      </h2>
      <p>{disconnectedBody}</p>
    </div>
  );
}

type ConnectedTab = "roster" | "teams" | "hub" | "local";

function ConnectedAvatarsView({
  client,
  workspaceId,
  transport,
  session,
  onOpenReview,
  refreshToken,
}: {
  client: ControlPlaneClient;
  workspaceId: string;
  transport?: AgentPanelTransport;
  session: string;
  onOpenReview?: (agent: BoardAgent) => void;
  refreshToken: number;
}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<ConnectedTab>("roster");
  const [avatars, setAvatars] = useState<AvatarDto[] | null>(null);
  const [rosterLoading, setRosterLoading] = useState(true);
  const [rosterError, setRosterError] = useState<string | null>(null);
  const [templates, setTemplates] = useState<AvatarTemplateDto[]>([]);
  const [templatesError, setTemplatesError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [rosterReload, setRosterReload] = useState(0);

  // Roster + templates shared by Roster, Teams and Hub. Templates are a
  // convenience for the create form: a failed template read is stated in the
  // form and never hides the roster.
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setRosterLoading(true);
    setRosterError(null);
    void client
      .listAvatars(workspaceId, controller.signal)
      .then((result) => {
        if (cancelled) return;
        setAvatars(result.avatars);
        setRosterError(null);
      })
      .catch((failure: unknown) => {
        if (cancelled) return;
        setAvatars(null);
        setRosterError(errorMessage(failure));
      })
      .finally(() => {
        if (!cancelled) setRosterLoading(false);
      });
    void client
      .listAvatarTemplates(workspaceId, controller.signal)
      .then((result) => {
        if (cancelled) return;
        setTemplates(result.templates);
        setTemplatesError(null);
      })
      .catch((failure: unknown) => {
        if (cancelled) return;
        setTemplates([]);
        setTemplatesError(errorMessage(failure));
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [client, workspaceId, rosterReload, refreshToken]);

  const selected = useMemo(() => {
    if (!avatars || avatars.length === 0) return null;
    return avatars.find((avatar) => avatar.id === selectedId) ?? avatars[0] ?? null;
  }, [avatars, selectedId]);

  const reloadRoster = (): void => setRosterReload((value) => value + 1);

  const tabs: Array<{ key: ConnectedTab; label: string }> = [
    { key: "roster", label: t("avatars.view.roster", "Roster") },
    { key: "teams", label: t("avatars.view.teams", "Teams") },
    { key: "hub", label: t("avatars.view.hub", "Hub") },
    { key: "local", label: t("avatars.view.local", "Local sessions") },
  ];

  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const next = nextTabIndex(event.key, index, tabs.length);
    if (next === null) return;
    const target = tabs[next];
    if (!target) return;
    event.preventDefault();
    setTab(target.key);
    tabRefs.current[next]?.focus();
  };

  return (
    <>
      <div
        className={`${panelStyles.transitionRow} ${styles.viewTabs}`}
        role="tablist"
        aria-label={t("avatars.view.label", "Avatar views")}
      >
        {tabs.map((entry, index) => (
          <button
            key={entry.key}
            ref={(node) => {
              tabRefs.current[index] = node;
            }}
            id={`avatars-tab-${entry.key}`}
            type="button"
            role="tab"
            aria-selected={tab === entry.key}
            aria-controls={`avatars-panel-${entry.key}`}
            tabIndex={tab === entry.key ? 0 : -1}
            className={styles.viewTab}
            onClick={() => setTab(entry.key)}
            onKeyDown={(event) => onTabKeyDown(event, index)}
          >
            {entry.label}
          </button>
        ))}
      </div>
      {tabs.map((entry) => (
        <div
          key={entry.key}
          id={`avatars-panel-${entry.key}`}
          role="tabpanel"
          aria-labelledby={`avatars-tab-${entry.key}`}
          hidden={tab !== entry.key}
        >
          {tab !== entry.key ? null : entry.key === "roster" ? (
            <WorkspaceAvatarsView
              client={client}
              workspaceId={workspaceId}
              avatars={avatars}
              rosterLoading={rosterLoading}
              rosterError={rosterError}
              templates={templates}
              templatesError={templatesError}
              selected={selected}
              onSelect={setSelectedId}
              reloadRoster={reloadRoster}
              reloadVersion={rosterReload}
              refreshToken={refreshToken}
            />
          ) : entry.key === "teams" ? (
            <AvatarTeamsSection
              client={client}
              workspaceId={workspaceId}
              avatars={avatars}
              avatarsLoading={rosterLoading}
              avatarsError={rosterError}
              onRetryAvatars={reloadRoster}
              refreshToken={refreshToken}
            />
          ) : entry.key === "hub" ? (
            <AvatarHub
              client={client}
              workspaceId={workspaceId}
              avatars={avatars}
              selected={selected}
              loading={rosterLoading}
              error={rosterError}
              onRetry={reloadRoster}
              onSelect={setSelectedId}
              refreshToken={refreshToken}
            />
          ) : (
            <section
              className={styles.localSection}
              aria-labelledby="avatars-local-title"
            >
              <header className={page.sectionHeader}>
                <div>
                  <h2 id="avatars-local-title">
                    {t("avatars.local.title", "Local sessions")}
                  </h2>
                  <p>
                    {t(
                      "avatars.local.hint",
                      "Mailbox sessions read from this desktop's local agent transport. They are separate from workspace Avatars and stay available offline.",
                    )}
                  </p>
                </div>
              </header>
              <LocalSessionsView
                transport={transport}
                session={session}
                onOpenReview={onOpenReview}
                refreshToken={refreshToken}
              />
            </section>
          )}
        </div>
      ))}
    </>
  );
}

function WorkspaceAvatarsView({
  client,
  workspaceId,
  avatars,
  rosterLoading,
  rosterError,
  templates,
  templatesError,
  selected,
  onSelect,
  reloadRoster,
  reloadVersion,
  refreshToken,
}: {
  client: ControlPlaneClient;
  workspaceId: string;
  avatars: AvatarDto[] | null;
  rosterLoading: boolean;
  rosterError: string | null;
  templates: AvatarTemplateDto[];
  templatesError: string | null;
  selected: AvatarDto | null;
  onSelect(avatarId: string | null): void;
  reloadRoster(): void;
  reloadVersion: number;
  refreshToken: number;
}) {
  const { t } = useTranslation();
  const [detailReload, setDetailReload] = useState(0);
  const selectedAvatarId = selected?.id ?? null;

  const [detail, setDetail] = useState<AvatarDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<
    "pause" | "resume" | "instructions" | "delete" | "history" | null
  >(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [draftInstructions, setDraftInstructions] = useState("");

  // Detail + instruction version history for the selected Avatar.
  useEffect(() => {
    if (!selectedAvatarId) {
      setDetail(null);
      setDetailError(null);
      setDetailLoading(false);
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    setDetailLoading(true);
    setDetailError(null);
    void client
      .getAvatar(workspaceId, selectedAvatarId, controller.signal)
      .then((result) => {
        if (cancelled) return;
        setDetail(result);
      })
      .catch((failure: unknown) => {
        if (cancelled) return;
        setDetail(null);
        setDetailError(errorMessage(failure));
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [client, workspaceId, selectedAvatarId, detailReload, reloadVersion, refreshToken]);

  const currentDetail =
    detail && detail.avatar.id === selectedAvatarId ? detail : null;
  const avatar: AvatarDto | null = currentDetail?.avatar ?? selected;

  useEffect(() => {
    setDraftInstructions(avatar?.instructions ?? "");
  }, [avatar?.id, avatar?.instructions]);

  // A pending delete confirmation belongs to the Avatar it was opened on: a
  // late detail or instruction read must not close it under the pointer.
  useEffect(() => {
    setConfirmingDelete(false);
  }, [avatar?.id]);

  // Create form state.
  const [templateId, setTemplateId] = useState("");
  const [name, setName] = useState("");
  const [model, setModel] = useState("");
  const [role, setRole] = useState("");
  const [instructions, setInstructions] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const selectedTemplate =
    templates.find((template) => template.id === templateId) ?? null;

  const onTemplateChange = (value: string) => {
    setTemplateId(value);
    setCreateError(null);
    const next = templates.find((template) => template.id === value);
    if (next) {
      setRole(next.role);
      setInstructions(next.instructions);
      setName((current) => (current.trim().length === 0 ? next.name : current));
    } else {
      setRole("");
      setInstructions("");
    }
  };

  const canCreate =
    !creating &&
    name.trim().length > 0 &&
    model.trim().length > 0 &&
    (selectedTemplate
      ? instructions.trim().length > 0
      : role.trim().length > 0 && instructions.trim().length > 0);

  const onCreate = async (event: FormEvent) => {
    event.preventDefault();
    if (!canCreate) return;
    setCreating(true);
    setCreateError(null);
    setNotice(null);
    setActionError(null);
    try {
      const body: CreateAvatarRequest = selectedTemplate
        ? {
            templateId: selectedTemplate.id,
            name: name.trim(),
            model: model.trim(),
            ...(instructions.trim() !== selectedTemplate.instructions.trim()
              ? { instructions: instructions.trim() }
              : {}),
          }
        : {
            name: name.trim(),
            model: model.trim(),
            role: role.trim(),
            instructions: instructions.trim(),
          };
      const created = await client.createAvatar(workspaceId, body);
      onSelect(created.id);
      setName("");
      setModel("");
      setRole("");
      setInstructions("");
      setTemplateId("");
      setNotice(t("avatars.create.success", "Created {{name}}.", { name: created.name }));
      reloadRoster();
    } catch (failure) {
      setCreateError(errorMessage(failure));
    } finally {
      setCreating(false);
    }
  };

  const onSaveInstructions = async () => {
    if (!avatar) return;
    const next = draftInstructions.trim();
    if (!next) {
      setActionError(t("avatars.edit.empty", "Instructions cannot be empty."));
      return;
    }
    setBusyAction("instructions");
    setNotice(null);
    setActionError(null);
    try {
      const updated = await client.updateAvatar(workspaceId, avatar.id, {
        instructions: next,
      });
      setDraftInstructions(updated.instructions);
      setNotice(
        t("avatars.edit.saved", "Instructions saved as version {{version}}.", {
          version: updated.instructionsVersion,
        }),
      );
      reloadRoster();
      setDetailReload((value) => value + 1);
    } catch (failure) {
      setActionError(errorMessage(failure));
    } finally {
      setBusyAction(null);
    }
  };

  const onTogglePause = async () => {
    if (!avatar) return;
    const nextStatus: WorkspaceAvatarStatus = avatar.status === "paused" ? "idle" : "paused";
    setBusyAction(nextStatus === "paused" ? "pause" : "resume");
    setNotice(null);
    setActionError(null);
    try {
      const updated = await client.updateAvatar(workspaceId, avatar.id, {
        status: nextStatus,
      });
      setNotice(
        nextStatus === "paused"
          ? t("avatars.pause.success", "{{name}} is paused.", { name: updated.name })
          : t("avatars.resume.success", "{{name}} resumed and is idle.", {
              name: updated.name,
            }),
      );
      reloadRoster();
      setDetailReload((value) => value + 1);
    } catch (failure) {
      setActionError(errorMessage(failure));
    } finally {
      setBusyAction(null);
    }
  };

  const onDelete = async () => {
    if (!avatar) return;
    const deletedName = avatar.name;
    setBusyAction("delete");
    setNotice(null);
    setActionError(null);
    try {
      await client.deleteAvatar(workspaceId, avatar.id);
      setConfirmingDelete(false);
      onSelect(null);
      setDetail(null);
      setNotice(t("avatars.delete.success", "Deleted {{name}}.", { name: deletedName }));
      reloadRoster();
    } catch (failure) {
      setActionError(errorMessage(failure));
    } finally {
      setBusyAction(null);
    }
  };

  const onRefreshHistory = async () => {
    if (!avatar) return;
    const avatarId = avatar.id;
    setBusyAction("history");
    setActionError(null);
    try {
      const result = await client.listAvatarVersions(workspaceId, avatarId);
      setDetail((current) =>
        current && current.avatar.id === avatarId
          ? { ...current, versions: result.versions }
          : current,
      );
    } catch (failure) {
      setActionError(errorMessage(failure));
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className={styles.workspaceView} data-testid="workspace-avatars">
      {notice ? (
        <p
          className={page.successBanner}
          role="status"
          data-testid="workspace-avatar-notice"
        >
          {notice}
        </p>
      ) : null}
      {actionError ? (
        <p
          className={page.errorBanner}
          role="alert"
          data-testid="workspace-avatar-action-error"
        >
          {actionError}
        </p>
      ) : null}

      {rosterLoading && avatars === null ? (
        <p
          className={styles.loadingState}
          role="status"
          data-testid="workspace-avatars-loading"
        >
          {t("avatars.workspaceLoading", "Loading workspace Avatars…")}
        </p>
      ) : rosterError ? (
        <div
          className={panelStyles.emptyState}
          role="alert"
          data-testid="workspace-avatars-error"
        >
          <Users size={22} strokeWidth={1.6} aria-hidden="true" />
          <h2>
            {t("avatars.workspaceError.title", "Workspace Avatars could not be read")}
          </h2>
          <p>
            {t(
              "avatars.workspaceError.body",
              "The last control-plane read failed and no Avatars are shown instead of an empty roster. The exact error is quoted here.",
            )}
          </p>
          <p className={panelStyles.errorDetail}>{rosterError}</p>
          <button
            className={page.secondaryButton}
            type="button"
            onClick={() => reloadRoster()}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {t("avatars.retry", "Try again")}
          </button>
        </div>
      ) : avatars && avatars.length === 0 ? (
        <div
          className={panelStyles.emptyState}
          role="status"
          data-testid="workspace-avatars-empty"
        >
          <Users size={22} strokeWidth={1.6} aria-hidden="true" />
          <h2>{t("avatars.workspaceEmpty.title", "No Avatars in this workspace yet")}</h2>
          <p>
            {t(
              "avatars.workspaceEmpty.body",
              "The control plane returned an empty roster. Use the create form below to add the first Avatar from a template or as a custom Avatar.",
            )}
          </p>
        </div>
      ) : avatars ? (
        <div className={styles.layout}>
          <section className={styles.rosterPane} aria-labelledby="workspace-roster-title">
            <header className={page.sectionHeader}>
              <div>
                <h2 id="workspace-roster-title">{t("avatars.roster.title", "Roster")}</h2>
                <p>
                  {t(
                    "avatars.workspaceRoster.hint",
                    "Workspace Avatars from the control plane. Select one to inspect its instructions, budget and version history.",
                  )}
                </p>
              </div>
              <span>{avatars.length}</span>
            </header>
            <ul
              className={styles.rosterList}
              aria-label={t("avatars.roster.label", "Avatar roster")}
              data-testid="workspace-avatar-roster"
            >
              {avatars.map((entry) => {
                const isSelected = entry.id === avatar?.id;
                const statusText = t(
                  `avatars.workspaceState.${entry.status}`,
                  WORKSPACE_STATUS_LABEL[entry.status],
                );
                return (
                  <li key={entry.id}>
                    <button
                      type="button"
                      className={styles.rosterItem}
                      aria-pressed={isSelected}
                      onClick={() => {
                        onSelect(entry.id);
                        setNotice(null);
                        setActionError(null);
                      }}
                    >
                      <span className={styles.avatarBadge} aria-hidden="true">
                        {initialsOfName(entry.name)}
                      </span>
                      <span className={styles.rosterMain}>
                        <strong>{entry.name}</strong>
                        <span className={styles.rosterMeta}>
                          {t("avatars.roster.role", "Role: {{role}}", {
                            role: entry.role || "—",
                          })}
                        </span>
                        <span className={styles.rosterMeta}>
                          {t("avatars.workspaceRoster.model", "Model: {{model}}", {
                            model: entry.model || "—",
                          })}
                        </span>
                        <span className={styles.rosterMeta}>
                          {t("avatars.workspaceRoster.version", "Instructions: v{{version}}", {
                            version: entry.instructionsVersion,
                          })}
                        </span>
                      </span>
                      <span
                        className={`${panelStyles.chip} ${styles.avatarStatusChip}`}
                        data-state={entry.status}
                      >
                        {statusText}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>

          <section
            className={styles.detailPane}
            aria-labelledby="workspace-avatar-title"
            data-testid="workspace-avatar-detail"
          >
            {avatar ? (
              <>
                <header className={page.sectionHeader}>
                  <div>
                    <p className={page.eyebrow}>
                      {t("avatars.detail.eyebrow", "Selected Avatar")}
                    </p>
                    <h2 id="workspace-avatar-title">{avatar.name}</h2>
                  </div>
                  <span
                    className={`${panelStyles.chip} ${styles.avatarStatusChip}`}
                    data-state={avatar.status}
                  >
                    {t(
                      `avatars.workspaceState.${avatar.status}`,
                      WORKSPACE_STATUS_LABEL[avatar.status],
                    )}
                  </span>
                </header>

                <dl className={`${page.metadata} ${styles.detailMeta}`}>
                  <div>
                    <dt>{t("avatars.detail.role", "Role")}</dt>
                    <dd data-field="role">{avatar.role || "—"}</dd>
                  </div>
                  <div>
                    <dt>{t("avatars.detail.status", "Status")}</dt>
                    <dd data-field="status">
                      {t(
                        `avatars.workspaceState.${avatar.status}`,
                        WORKSPACE_STATUS_LABEL[avatar.status],
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt>{t("avatars.workspaceDetail.model", "Model")}</dt>
                    <dd data-field="model">
                      <code>{avatar.model || "—"}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>{t("avatars.workspaceDetail.template", "Template")}</dt>
                    <dd data-field="template">{avatar.templateId ?? "Custom"}</dd>
                  </div>
                  <div>
                    <dt>
                      {t("avatars.workspaceDetail.instructionsVersion", "Instructions version")}
                    </dt>
                    <dd data-field="instructions-version">v{avatar.instructionsVersion}</dd>
                  </div>
                  <div>
                    <dt>{t("avatars.workspaceDetail.budget", "Budget")}</dt>
                    <dd data-field="budget">
                      {avatar.budgetCents > 0
                        ? formatCents(avatar.budgetCents)
                        : t("avatars.workspaceDetail.noCap", "No cap set")}
                    </dd>
                  </div>
                  <div>
                    <dt>{t("avatars.workspaceDetail.spent", "Spent")}</dt>
                    <dd data-field="spent">{formatCents(avatar.spentCents)}</dd>
                  </div>
                  <div>
                    <dt>{t("avatars.workspaceDetail.lastActive", "Last active")}</dt>
                    <dd data-field="last-active">
                      {avatar.lastActiveAt
                        ? formatIsoTime(avatar.lastActiveAt)
                        : t("avatars.workspaceDetail.never", "Never")}
                    </dd>
                  </div>
                </dl>

                <div className={styles.instructionsSection}>
                  <header className={page.sectionHeader}>
                    <div>
                      <h3>{t("avatars.detail.instructions", "Instructions")}</h3>
                      <p>
                        {t(
                          "avatars.edit.hint",
                          "Version {{version}}. Every saved change adds a version to the history below.",
                          { version: avatar.instructionsVersion },
                        )}
                      </p>
                    </div>
                  </header>
                  <p className={styles.instructionsText} data-field="instructions">
                    {avatar.instructions || "—"}
                  </p>
                  <label className={styles.editField} htmlFor="avatar-edit-instructions">
                    {t("avatars.edit.label", "Edit instructions")}
                    <textarea
                      id="avatar-edit-instructions"
                      value={draftInstructions}
                      onChange={(event) => setDraftInstructions(event.target.value)}
                      rows={5}
                      spellCheck={false}
                    />
                  </label>
                  <div className={styles.detailActions}>
                    <button
                      className={page.primaryButton}
                      type="button"
                      onClick={() => void onSaveInstructions()}
                      disabled={
                        busyAction !== null ||
                        draftInstructions.trim().length === 0 ||
                        draftInstructions.trim() === avatar.instructions.trim()
                      }
                    >
                      <Save size={14} aria-hidden="true" />
                      {busyAction === "instructions"
                        ? t("avatars.edit.saving", "Saving…")
                        : t("avatars.edit.save", "Save instructions")}
                    </button>
                    {avatar.status === "paused" ? (
                      <button
                        className={page.secondaryButton}
                        type="button"
                        onClick={() => void onTogglePause()}
                        disabled={busyAction !== null}
                      >
                        <Play size={14} aria-hidden="true" />
                        {busyAction === "resume"
                          ? t("avatars.resuming", "Resuming…")
                          : t("avatars.resume", "Resume")}
                      </button>
                    ) : (
                      <button
                        className={page.secondaryButton}
                        type="button"
                        onClick={() => void onTogglePause()}
                        disabled={busyAction !== null || avatar.status === "archived"}
                      >
                        <Pause size={14} aria-hidden="true" />
                        {busyAction === "pause"
                          ? t("avatars.pausing", "Pausing…")
                          : t("avatars.pause", "Pause")}
                      </button>
                    )}
                    {confirmingDelete ? (
                      <>
                        <button
                          className={styles.dangerButton}
                          type="button"
                          onClick={() => void onDelete()}
                          disabled={busyAction !== null}
                        >
                          <Trash2 size={14} aria-hidden="true" />
                          {busyAction === "delete"
                            ? t("avatars.deleting", "Deleting…")
                            : t("avatars.delete.confirm", "Confirm delete")}
                        </button>
                        <button
                          className={page.secondaryButton}
                          type="button"
                          onClick={() => setConfirmingDelete(false)}
                          disabled={busyAction === "delete"}
                        >
                          {t("avatars.cancel", "Cancel")}
                        </button>
                      </>
                    ) : (
                      <button
                        className={styles.dangerButton}
                        type="button"
                        onClick={() => setConfirmingDelete(true)}
                        disabled={busyAction !== null}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                        {t("avatars.delete.button", "Delete Avatar")}
                      </button>
                    )}
                  </div>
                  {confirmingDelete ? (
                    <p className={page.note}>
                      {t(
                        "avatars.delete.warning",
                        "Delete {{name}} and its instruction history? This cannot be undone.",
                        { name: avatar.name },
                      )}
                    </p>
                  ) : null}
                </div>

                <section
                  className={styles.historySection}
                  aria-labelledby="workspace-avatar-history-title"
                >
                  <header className={page.sectionHeader}>
                    <div>
                      <h3 id="workspace-avatar-history-title">
                        {t("avatars.history.title", "Instruction history")}
                      </h3>
                      <p>
                        {t(
                          "avatars.history.hint",
                          "Every saved instruction change, newest first, as the control plane records it.",
                        )}
                      </p>
                    </div>
                    <button
                      className={page.secondaryButton}
                      type="button"
                      onClick={() => void onRefreshHistory()}
                      disabled={busyAction !== null}
                    >
                      <RefreshCw size={14} aria-hidden="true" />
                      {t("avatars.history.refresh", "Refresh history")}
                    </button>
                  </header>
                  {detailError ? (
                    <div
                      className={panelStyles.emptyState}
                      role="alert"
                      data-testid="workspace-avatar-detail-error"
                    >
                      <h3 className={styles.detailErrorHeading}>
                        {t(
                          "avatars.history.errorTitle",
                          "Avatar detail could not be read",
                        )}
                      </h3>
                      <p className={panelStyles.errorDetail}>{detailError}</p>
                      <button
                        className={page.secondaryButton}
                        type="button"
                        onClick={() => setDetailReload((value) => value + 1)}
                      >
                        {t("avatars.retry", "Try again")}
                      </button>
                    </div>
                  ) : detailLoading && !currentDetail ? (
                    <p role="status" data-testid="workspace-avatar-detail-loading">
                      {t("avatars.history.loading", "Loading version history…")}
                    </p>
                  ) : currentDetail && currentDetail.versions.length === 0 ? (
                    <p className={page.note}>
                      {t(
                        "avatars.history.empty",
                        "No instruction versions are recorded for this Avatar.",
                      )}
                    </p>
                  ) : currentDetail ? (
                    <ol className={styles.versionList} data-testid="avatar-versions">
                      {currentDetail.versions.map((version) => (
                        <li
                          key={version.id}
                          className={styles.versionItem}
                          data-version={version.version}
                        >
                          <div className={styles.versionHead}>
                            <strong>
                              {t("avatars.history.version", "Version {{version}}", {
                                version: version.version,
                              })}
                            </strong>
                            <time dateTime={version.createdAt}>
                              {formatIsoTime(version.createdAt)}
                            </time>
                          </div>
                          <p className={styles.versionText}>{version.instructions}</p>
                          <p className={panelStyles.meta}>
                            <span>
                              {version.changedBy
                                ? t("avatars.history.changedBy", "Changed by {{who}}", {
                                    who: version.changedBy,
                                  })
                                : t(
                                    "avatars.history.changedByUnknown",
                                    "Changed by not recorded",
                                  )}
                            </span>
                            {version.changeNote ? (
                              <span>
                                {t("avatars.history.note", "Note: {{note}}", {
                                  note: version.changeNote,
                                })}
                              </span>
                            ) : null}
                          </p>
                        </li>
                      ))}
                    </ol>
                  ) : null}
                </section>
              </>
            ) : null}
          </section>
        </div>
      ) : null}

      <form
        className={`${page.formCard} ${styles.createForm}`}
        onSubmit={(event) => void onCreate(event)}
        data-testid="avatar-create-form"
      >
        <header>
          <div>
            <h2>{t("avatars.create.title", "Create Avatar")}</h2>
            <p className={page.cardDescription}>
              {t(
                "avatars.create.hint",
                "Start from a built-in template or define a custom Avatar. Name and model are required; a template supplies role and policy, and its instructions can be edited before creating.",
              )}
            </p>
          </div>
        </header>
        {templatesError ? (
          <p className={page.note} data-testid="avatar-templates-error">
            {t(
              "avatars.create.templatesError",
              "Templates could not be loaded ({{detail}}). Custom Avatar creation still works.",
              { detail: templatesError },
            )}
          </p>
        ) : null}
        <div className={page.formGrid}>
          <label htmlFor="avatar-create-template">
            {t("avatars.create.template", "Template")}
            <select
              id="avatar-create-template"
              value={selectedTemplate ? templateId : ""}
              onChange={(event) => onTemplateChange(event.target.value)}
            >
              <option value="">{t("avatars.create.custom", "Custom Avatar")}</option>
              {templates.map((template) => (
                <option key={template.id} value={template.id}>
                  {template.name}
                </option>
              ))}
            </select>
          </label>
          <label htmlFor="avatar-create-name">
            {t("avatars.create.name", "Name")}
            <input
              id="avatar-create-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={
                selectedTemplate ? selectedTemplate.name : t("avatars.create.namePlaceholder", "Release Captain")
              }
              spellCheck={false}
            />
          </label>
          <label htmlFor="avatar-create-model">
            {t("avatars.create.model", "Model")}
            <input
              id="avatar-create-model"
              value={model}
              onChange={(event) => setModel(event.target.value)}
              placeholder="provider/model"
              spellCheck={false}
            />
          </label>
          <label htmlFor="avatar-create-role">
            {t("avatars.create.role", "Role")}
            <input
              id="avatar-create-role"
              value={role}
              onChange={(event) => setRole(event.target.value)}
              disabled={selectedTemplate !== null}
              spellCheck={false}
            />
          </label>
          {selectedTemplate ? (
            <p
              className={`${page.note} ${page.wideField}`}
              data-testid="avatar-template-description"
            >
              {selectedTemplate.description}{" "}
              {t(
                "avatars.create.templateRoleNote",
                "Role and policy come from this template; instructions below start from it and can be edited before creating.",
              )}
            </p>
          ) : null}
          <label className={page.wideField} htmlFor="avatar-create-instructions">
            {t("avatars.create.instructions", "Instructions")}
            <textarea
              id="avatar-create-instructions"
              value={instructions}
              onChange={(event) => setInstructions(event.target.value)}
              rows={5}
              spellCheck={false}
            />
          </label>
        </div>
        {createError ? (
          <p
            className={page.errorBanner}
            role="alert"
            data-testid="avatar-create-error"
          >
            {createError}
          </p>
        ) : null}
        <div className={page.formActions}>
          <button className={page.primaryButton} type="submit" disabled={!canCreate}>
            {creating
              ? t("avatars.create.submitting", "Creating…")
              : t("avatars.create.submit", "Create Avatar")}
          </button>
        </div>
      </form>
    </div>
  );
}

function LocalSessionsView({
  transport,
  session,
  onOpenReview,
  refreshToken,
}: {
  transport?: AgentPanelTransport;
  session: string;
  onOpenReview?: (agent: BoardAgent) => void;
  refreshToken: number;
}) {
  const { t } = useTranslation();
  const resolvedTransport = useMemo(
    () => transport ?? createDesktopAgentTransport(),
    [transport],
  );

  const [attempt, setAttempt] = useState(0);
  const [rosterState, setRosterState] = useState<RosterState>({
    kind: "loading",
  });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailAttempt, setDetailAttempt] = useState(0);
  const [detailState, setDetailState] = useState<DetailState>({
    kind: "idle",
  });

  // Roster read: the anchor session's real mailbox is the only teammate source
  // available in Desktop today.
  useEffect(() => {
    let cancelled = false;
    setRosterState({ kind: "loading" });
    void (async () => {
      try {
        const [messages, tasks] = await Promise.all([
          resolvedTransport.listInbox(session),
          resolvedTransport.listTasks(session),
        ]);
        if (cancelled) return;
        setRosterState({
          kind: "ready",
          avatars: buildAvatarRoster(tasks, messages, session),
        });
      } catch (error) {
        if (!cancelled) setRosterState({ kind: "error", error });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [attempt, refreshToken, resolvedTransport, session]);

  const selected = useMemo(() => {
    if (rosterState.kind !== "ready" || rosterState.avatars.length === 0) {
      return null;
    }
    return (
      rosterState.avatars.find((avatar) => avatar.id === selectedId) ??
      rosterState.avatars[0]
    );
  }, [rosterState, selectedId]);

  const selectedSessionId = selected?.sessionId ?? null;

  // Detail read: the selected Avatar's own inbox and task list, through the
  // same transport methods the panel already uses.
  useEffect(() => {
    if (selectedSessionId === null) {
      setDetailState({ kind: "idle" });
      return;
    }
    let cancelled = false;
    setDetailState({ kind: "loading" });
    void (async () => {
      try {
        const [messages, tasks] = await Promise.all([
          resolvedTransport.listInbox(selectedSessionId),
          resolvedTransport.listTasks(selectedSessionId),
        ]);
        if (!cancelled) {
          setDetailState({
            kind: "ready",
            sessionId: selectedSessionId,
            messages,
            tasks,
          });
        }
      } catch (error) {
        if (!cancelled) {
          setDetailState({
            kind: "error",
            sessionId: selectedSessionId,
            error,
          });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [attempt, detailAttempt, resolvedTransport, selectedSessionId]);

  // Ignore a detail answer that belongs to the previously selected Avatar for
  // the one render before the effect above starts the new read.
  const detail: DetailState =
    selected === null
      ? { kind: "idle" }
      : detailState.kind === "ready" &&
          detailState.sessionId === selected.sessionId
        ? detailState
        : detailState.kind === "error" &&
            detailState.sessionId === selected.sessionId
          ? detailState
          : { kind: "loading" };

  const boardAgents = useMemo(
    () =>
      rosterState.kind === "ready"
        ? rosterState.avatars.map((avatar) => avatar.boardAgent)
        : [],
    [rosterState],
  );

  const onRefresh = () => {
    setRosterState({ kind: "loading" });
    setAttempt((value) => value + 1);
  };

  const rosterMissingCli =
    rosterState.kind === "error" &&
    rosterState.error instanceof AgentCliMissingError;
  const unknownLabel = t("avatars.unknown", "Unknown");

  return (
    <>
      <p className={styles.roadmapBanner} data-testid="avatars-roadmap-banner">
        {t(
          "avatars.roadmap",
          "This local view reads the desktop mailbox transport — the teammate data available without a control plane. Workspace Avatar management (instructions, teams, memory and budgets) connects through the workspace control-plane API when a connection is configured; nothing here creates, edits, merges or deletes.",
        )}
      </p>

      {rosterState.kind === "loading" ? (
        <p className={styles.loadingState} role="status">
          {t("avatars.loading", "Loading Avatars…")}
        </p>
      ) : rosterState.kind === "error" ? (
        <div className={panelStyles.emptyState} role="alert">
          <Users size={22} strokeWidth={1.6} aria-hidden="true" />
          <h2>
            {rosterMissingCli
              ? t(
                  "avatars.missingCli.title",
                  "The Dirgha CLI is not reachable",
                )
              : t("avatars.error.title", "Avatars could not be read")}
          </h2>
          <p>
            {rosterMissingCli
              ? t(
                  "avatars.missingCli.body",
                  "This view reads the local mailbox through the `dirgha` CLI. Install it, make sure `dirgha` is on PATH, then try again:",
                )
              : t(
                  "avatars.error.body",
                  "The last read failed and no Avatars are shown instead of an empty roster. The exact error is quoted here.",
                )}
          </p>
          {rosterMissingCli ? (
            <code className={panelStyles.installCommand}>
              {CLI_INSTALL_COMMAND}
            </code>
          ) : null}
          <p className={panelStyles.errorDetail}>
            {errorMessage(rosterState.error)}
          </p>
          <button
            className={page.secondaryButton}
            type="button"
            onClick={onRefresh}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {t("avatars.retry", "Try again")}
          </button>
        </div>
      ) : rosterState.avatars.length === 0 ? (
        <div
          className={panelStyles.emptyState}
          role="status"
          data-testid="avatars-empty"
        >
          <Users size={22} strokeWidth={1.6} aria-hidden="true" />
          <h2>{t("avatars.empty.title", "No Avatars in this mailbox yet")}</h2>
          <p>
            {t(
              "avatars.empty.body",
              "Avatars appear here once this session's mailbox carries a task or message with another session. Refresh after agent activity, or switch the mailbox session in the Inbox tab.",
            )}
          </p>
        </div>
      ) : (
        <>
          <div className={styles.layout}>
            <section
              className={styles.rosterPane}
              aria-labelledby="avatars-roster-title"
            >
              <header className={page.sectionHeader}>
                <div>
                  <h2 id="avatars-roster-title">
                    {t("avatars.roster.title", "Roster")}
                  </h2>
                  <p>
                    {t(
                      "avatars.roster.hint",
                      "One row per session this mailbox has exchanged tasks or messages with. Roles are not reported by the transport and stay Unknown.",
                    )}
                  </p>
                </div>
                <span>{rosterState.avatars.length}</span>
              </header>
              <ul
                className={styles.rosterList}
                aria-label={t("avatars.roster.label", "Avatar roster")}
                data-testid="avatar-roster"
              >
                {rosterState.avatars.map((avatar) => {
                  const isSelected = avatar.id === selected?.id;
                  return (
                    <li key={avatar.id}>
                      <button
                        type="button"
                        className={styles.rosterItem}
                        aria-pressed={isSelected}
                        onClick={() => setSelectedId(avatar.id)}
                      >
                        <span
                          className={styles.avatarBadge}
                          aria-hidden="true"
                        >
                          {initialsOf(avatar.sessionId)}
                        </span>
                        <span className={styles.rosterMain}>
                          <strong>{avatar.sessionId}</strong>
                          <span className={styles.rosterMeta}>
                            {t("avatars.roster.role", "Role: {{role}}", {
                              role: avatar.role ?? unknownLabel,
                            })}
                          </span>
                          <span className={styles.rosterMeta}>
                            {avatar.currentTask
                              ? t(
                                  "avatars.roster.currentTask",
                                  "Current task: {{task}}",
                                  { task: avatar.currentTask.id },
                                )
                              : t(
                                  "avatars.roster.noCurrentTask",
                                  "Current task: None",
                                )}
                          </span>
                          {avatar.lastActivityAt !== null ? (
                            <span className={styles.rosterMeta}>
                              {t(
                                "avatars.roster.lastActivity",
                                "Last activity: {{time}}",
                                { time: formatTime(avatar.lastActivityAt) },
                              )}
                            </span>
                          ) : null}
                        </span>
                        <span
                          className={panelStyles.chip}
                          data-state={avatar.status}
                        >
                          {t(
                            `avatars.state.${avatar.status}`,
                            STATUS_LABEL[avatar.status],
                          )}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>

            <section
              className={styles.detailPane}
              aria-labelledby="avatar-detail-title"
              data-testid="avatar-detail"
            >
              {selected ? (
                <AvatarDetail
                  avatar={selected}
                  detail={detail}
                  unknownLabel={unknownLabel}
                  onRetry={() => setDetailAttempt((value) => value + 1)}
                />
              ) : null}
            </section>
          </div>

          <section
            className={styles.boardSection}
            aria-labelledby="avatars-board-title"
          >
            <header className={page.sectionHeader}>
              <div>
                <h2 id="avatars-board-title">
                  {t("avatars.board.title", "Team board")}
                </h2>
                <p>
                  {t(
                    "avatars.board.hint",
                    "Read-only board over the same sessions, grouped by worktree. Statuses the transport does not recognise stay Unknown, and there is no merge control here.",
                  )}
                </p>
              </div>
            </header>
            <MultiAgentBoard
              transport={resolvedTransport}
              session={session}
              agents={boardAgents}
              onOpenAgent={(sessionId) => setSelectedId(sessionId)}
              onOpenReview={onOpenReview}
            />
          </section>
        </>
      )}
    </>
  );
}

function AvatarDetail({
  avatar,
  detail,
  unknownLabel,
  onRetry,
}: {
  avatar: AvatarRosterEntry;
  detail: DetailState;
  unknownLabel: string;
  onRetry(): void;
}) {
  const { t } = useTranslation();
  const statusLabel = t(
    `avatars.state.${avatar.status}`,
    STATUS_LABEL[avatar.status],
  );
  return (
    <>
      <header className={page.sectionHeader}>
        <div>
          <p className={page.eyebrow}>
            {t("avatars.detail.eyebrow", "Selected Avatar")}
          </p>
          <h2 id="avatar-detail-title">{avatar.sessionId}</h2>
        </div>
        <span className={panelStyles.chip} data-state={avatar.status}>
          {statusLabel}
        </span>
      </header>

      <dl className={`${page.metadata} ${styles.detailMeta}`}>
        <div>
          <dt>{t("avatars.detail.role", "Role")}</dt>
          <dd data-field="role">{avatar.role ?? unknownLabel}</dd>
        </div>
        <div>
          <dt>{t("avatars.detail.status", "Status")}</dt>
          <dd data-field="status">{statusLabel}</dd>
        </div>
        <div>
          <dt>{t("avatars.detail.currentTask", "Current task")}</dt>
          <dd data-field="current-task">
            {avatar.currentTask ? (
              <>
                <code>{avatar.currentTask.id}</code>{" "}
                <span
                  className={panelStyles.chip}
                  data-state={avatar.currentTask.state}
                >
                  {t(
                    `avatars.state.${avatar.currentTask.state}`,
                    STATUS_LABEL[avatar.currentTask.state],
                  )}
                </span>
              </>
            ) : avatar.latestTask ? (
              t(
                "avatars.detail.noActiveTask",
                "No active task — latest task {{id}} is {{state}}",
                { id: avatar.latestTask.id, state: avatar.latestTask.state },
              )
            ) : (
              t("avatars.detail.noTask", "No task on record")
            )}
          </dd>
        </div>
        <div>
          <dt>{t("avatars.detail.owner", "Owner")}</dt>
          <dd data-field="owner">
            {avatar.currentTask
              ? t(
                  "avatars.detail.ownerValue",
                  "Requested by {{from}}; assigned to {{to}}",
                  {
                    from: avatar.currentTask.fromSession,
                    to: avatar.currentTask.toSession,
                  },
                )
              : unknownLabel}
          </dd>
        </div>
        <div>
          <dt>{t("avatars.detail.lastActivity", "Last activity")}</dt>
          <dd data-field="last-activity">
            {avatar.lastActivityAt !== null ? (
              <time dateTime={isoTime(avatar.lastActivityAt)}>
                {formatTime(avatar.lastActivityAt)}
              </time>
            ) : (
              t("avatars.detail.noActivity", "No activity recorded")
            )}
          </dd>
        </div>
        <div>
          <dt>{t("avatars.detail.instructions", "Instructions")}</dt>
          <dd data-field="instructions">{avatar.instructions ?? unknownLabel}</dd>
        </div>
      </dl>

      <p className={page.note}>
        {t(
          "avatars.detail.transportNote",
          "Role and instructions are not carried by the mailbox transport; they stay Unknown until the control-plane Avatar API is wired in.",
        )}
      </p>

      {detail.kind === "loading" ? (
        <div className={styles.activitySection}>
          <p role="status">
            {t("avatars.detail.loading", "Loading Avatar activity…")}
          </p>
        </div>
      ) : detail.kind === "error" ? (
        <div
          className={`${styles.activitySection} ${panelStyles.emptyState}`}
          role="alert"
        >
          <h3 className={styles.detailErrorHeading}>
            {t(
              "avatars.detail.errorTitle",
              "Avatar activity could not be read",
            )}
          </h3>
          <p className={panelStyles.errorDetail}>
            {errorMessage(detail.error)}
          </p>
          <button
            className={page.secondaryButton}
            type="button"
            onClick={onRetry}
          >
            {t("avatars.retry", "Try again")}
          </button>
        </div>
      ) : detail.kind === "ready" ? (
        <>
          <AvatarActivity messages={detail.messages} />
          <AvatarTasks tasks={detail.tasks} />
        </>
      ) : null}
    </>
  );
}

function AvatarActivity({ messages }: { messages: InboxMessage[] }) {
  const { t } = useTranslation();
  const ordered = [...messages].sort(
    (a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id),
  );
  return (
    <section
      className={styles.activitySection}
      aria-labelledby="avatar-activity-title"
    >
      <header className={page.sectionHeader}>
        <div>
          <h3 id="avatar-activity-title">
            {t("avatars.activity.title", "Inbox activity")}
          </h3>
          <p>
            {t(
              "avatars.activity.hint",
              "Messages in this Avatar's mailbox, newest first.",
            )}
          </p>
        </div>
        <span>{ordered.length}</span>
      </header>
      {ordered.length === 0 ? (
        <p className={page.note}>
          {t("avatars.activity.empty", "No messages for this Avatar yet.")}
        </p>
      ) : (
        <ul className={panelStyles.messageList}>
          {ordered.map((message) => (
            <li key={message.id} className={panelStyles.messageCard}>
              <div className={panelStyles.messageHead}>
                <strong>
                  {t("avatars.inbox.route", "{{from}} → {{to}}", {
                    from: message.fromSession,
                    to: message.toSession,
                  })}
                </strong>
                <time dateTime={isoTime(message.createdAt)}>
                  {formatTime(message.createdAt)}
                </time>
              </div>
              {/* Text child only: React escapes markup in bodies. */}
              <p className={panelStyles.messageBody}>{message.body}</p>
              <p className={panelStyles.meta}>
                <code>{message.id}</code>
                <span>
                  {t("avatars.activity.attempt", "Attempt {{count}}", {
                    count: message.attempt,
                  })}
                </span>
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function AvatarTasks({ tasks }: { tasks: AgentTaskSummary[] }) {
  const { t } = useTranslation();
  const ordered = [...tasks].sort(
    (a, b) =>
      b.updatedAt - a.updatedAt ||
      b.createdAt - a.createdAt ||
      a.id.localeCompare(b.id),
  );
  return (
    <section
      className={styles.activitySection}
      aria-labelledby="avatar-tasks-title"
    >
      <header className={page.sectionHeader}>
        <div>
          <h3 id="avatar-tasks-title">{t("avatars.tasks.title", "Tasks")}</h3>
          <p>
            {t(
              "avatars.tasks.hint",
              "Tasks this Avatar sent or received, newest update first.",
            )}
          </p>
        </div>
        <span>{ordered.length}</span>
      </header>
      {ordered.length === 0 ? (
        <p className={page.note}>
          {t("avatars.tasks.empty", "No tasks for this Avatar yet.")}
        </p>
      ) : (
        <ul className={panelStyles.taskList}>
          {ordered.map((task) => (
            <li key={task.id} className={panelStyles.taskCard}>
              <div className={panelStyles.taskHead}>
                <strong>
                  <code>{task.id}</code>
                </strong>
                <span className={panelStyles.chip} data-state={task.state}>
                  {t(
                    `avatars.state.${task.state}`,
                    STATUS_LABEL[task.state],
                  )}
                </span>
              </div>
              <p className={panelStyles.meta}>
                <span>
                  {t("avatars.tasks.route", "{{from}} → {{to}}", {
                    from: task.fromSession,
                    to: task.toSession,
                  })}
                </span>
                <span>
                  {t("avatars.tasks.updated", "Updated {{time}}", {
                    time: formatTime(task.updatedAt),
                  })}
                </span>
                {task.skillId ? (
                  <span>
                    {t("avatars.tasks.skill", "Skill {{skill}}", {
                      skill: task.skillId,
                    })}
                  </span>
                ) : null}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
