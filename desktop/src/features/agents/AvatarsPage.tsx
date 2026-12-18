/**
 * Avatars surface (desktop, Wave 1) — a roster, selected-Avatar detail and the
 * read-only team board, built from real desktop data only.
 *
 * Desktop has no live RPC for the control-plane `/avatars` API yet, so this
 * page never invents Avatar rows and never pretends to be connected to it. It
 * derives the roster from the existing mailbox transport the rest of the
 * agents area already uses (the anchor session's tasks and inbox) and states
 * plainly in a banner that full Avatar management connects through the
 * workspace control-plane API in a later wave.
 *
 * Honesty rules:
 *  - The mailbox transport carries no role, instructions or worktree fields;
 *    those render as Unknown / omitted and are never filled with guesses.
 *  - A session with no task has status `unknown`; an unrecognised state is
 *    never guessed into another bucket, on this page or on the board.
 *  - A failed read is quoted in `role="alert"` with a retry button, never
 *    rendered as an empty roster. A genuinely empty mailbox shows a designed
 *    `role="status"` empty state.
 *  - Message bodies render as React text children only; nothing here uses
 *    `dangerouslySetInnerHTML`.
 *  - The team board is the existing read-only MultiAgentBoard: there is no
 *    merge control anywhere on this page.
 */

import { RefreshCw, Users } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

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

export function AvatarsPage({
  transport,
  session = "cli",
  onOpenReview,
  embedded = false,
}: AvatarsPageProps) {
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
  }, [attempt, resolvedTransport, session]);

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
            {t(
              "avatars.description",
              "Your workspace's AI teammates, derived from this session's real mailbox tasks and messages. Select an Avatar to see its status, current task and inbox activity.",
            )}
          </p>
        </div>
        <div className={page.headerActions}>
          <span className={page.note}>
            {t("avatars.session", "Mailbox session: {{session}}", {
              session,
            })}
          </span>
          <button
            className={page.secondaryButton}
            type="button"
            onClick={onRefresh}
            disabled={rosterState.kind === "loading"}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {t("avatars.refresh", "Refresh")}
          </button>
        </div>
      </header>

      <p className={styles.roadmapBanner} data-testid="avatars-roadmap-banner">
        {t(
          "avatars.roadmap",
          "This desktop view reads the local mailbox transport — the teammate data available in Desktop today. Full Avatar management (instructions, teams, memory and budgets) connects through the workspace control-plane API in a later wave; nothing here creates, edits, merges or deletes.",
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
    </section>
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
