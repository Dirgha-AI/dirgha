/**
 * Agent panel (dirgha-M20, polling added in dirgha-M25) — the mailbox gets a
 * face that does not go stale.
 *
 * A read-mostly management page over the M14/M19 inter-session mailbox:
 * inbox for one session, its tasks in every lifecycle state, a send form,
 * and task transitions. All data comes through {@link AgentPanelTransport};
 * this component owns presentation and the truthful states only:
 *
 *  - loading, empty inbox / empty task list (designed, never a blank void),
 *  - CLI missing → a named state with the exact install command,
 *  - malformed CLI output → an error quoting the parse failure — a failed
 *    read is never rendered as an empty list,
 *  - CLI refusal (non-zero exit) → the CLI's own words, quoted.
 *
 * M25 adds bounded polling over the same transport (see `agentAutoRefresh.ts`
 * for the interval/backoff/pause semantics). A background refresh merges by
 * id so the list never remounts under the reader's scroll position, never
 * touches the in-progress send draft, and announces only the count delta in
 * an `aria-live` region — never the whole list again. The error banner keeps
 * the last successful refresh visible, so staleness is stated, not implied.
 *
 * Message bodies are rendered as React text children only. React escapes
 * text nodes; nothing here uses `dangerouslySetInnerHTML`, so a `<script>`
 * payload in a body is inert by construction (and a test proves it).
 */

import { Inbox, ListChecks, RefreshCw, Send } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from "react";
import { useTranslation } from "react-i18next";

import {
  AgentCliMalformedError,
  AgentCliMissingError,
  TERMINAL_TASK_STATES,
  type AgentPanelTransport,
  type AgentTaskSummary,
  type InboxMessage,
  type TaskState,
  type TaskTransitionVerb,
} from "./agentPanelTransport";
import {
  REFRESH_INTERVAL_OPTIONS,
  countNewById,
  isRefreshInterval,
  mergeById,
  readRefreshInterval,
  useAgentAutoRefresh,
  writeRefreshInterval,
  type RefreshIntervalMs,
} from "./agentAutoRefresh";
import { createDesktopAgentTransport } from "./desktopAgentTransport";
import type { ControlPlanePendingApprovalsState } from "../controlplane/useControlPlane";
import type { Thread, Turn, WorkflowRun } from "../../generated/app-server";
import page from "../management/ManagementWorkspace.module.css";
import styles from "./AgentPanel.module.css";

const TASK_STATE_LABEL: Record<TaskState, string> = {
  submitted: "Submitted",
  working: "Working",
  "input-required": "Input required",
  completed: "Completed",
  failed: "Failed",
  canceled: "Canceled",
};

const TRANSITIONS: Array<{ verb: TaskTransitionVerb; label: string }> = [
  { verb: "working", label: "Working" },
  { verb: "input-required", label: "Input required" },
  { verb: "complete", label: "Complete" },
  { verb: "fail", label: "Fail" },
  { verb: "cancel", label: "Cancel" },
];

export const AGENT_CLI_INSTALL_COMMAND = "npm install -g @dirgha/code";

function formatTime(epochMs: number): string {
  return new Date(epochMs).toLocaleString();
}

function isoTime(epochMs: number): string {
  return new Date(epochMs).toISOString();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One failed/interrupted run already loaded in the workbench, ready to list. */
export interface FailedRunEntry {
  id: string;
  kind: "turn" | "workflow";
  threadId: string;
  threadTitle: string;
  status: "failed" | "interrupted";
  detail: string;
  /** ISO time used for newest-first ordering and display; may be empty. */
  sortTime: string;
}

function promptDetail(prompt: string): string {
  const firstLine =
    prompt
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  return firstLine.length > 160 ? `${firstLine.slice(0, 160)}…` : firstLine;
}

/**
 * The typed failure signals the workbench already holds: turns marked
 * `failed`/`interrupted` and workflow runs marked `failed`. Both lists in
 * `WorkspaceState` belong to the Session loaded in the workbench (they are
 * cleared on a Session switch), so this derivation is honestly scoped to
 * that Session — it never claims other Sessions were scanned.
 */
export function failedRunEntries({
  threads = [],
  turns = [],
  workflows = [],
}: {
  threads?: Thread[];
  turns?: Turn[];
  workflows?: WorkflowRun[];
}): FailedRunEntry[] {
  const titleByThreadId = new Map(threads.map((thread) => [thread.id, thread.title]));
  const entries: FailedRunEntry[] = [];
  for (const turn of turns) {
    if (turn.status !== "failed" && turn.status !== "interrupted") continue;
    entries.push({
      id: turn.id,
      kind: "turn",
      threadId: turn.threadId,
      threadTitle: titleByThreadId.get(turn.threadId) ?? turn.threadId,
      status: turn.status,
      detail: turn.errorMessage?.trim() || promptDetail(turn.prompt) || turn.id,
      sortTime: turn.completedAt ?? turn.startedAt ?? "",
    });
  }
  for (const workflow of workflows) {
    if (workflow.status !== "failed") continue;
    entries.push({
      id: workflow.id,
      kind: "workflow",
      threadId: workflow.threadId,
      threadTitle: titleByThreadId.get(workflow.threadId) ?? workflow.threadId,
      status: "failed",
      detail:
        workflow.errorMessage?.trim() ||
        workflow.currentStage?.replaceAll("_", " ") ||
        workflow.id,
      sortTime: workflow.completedAt ?? workflow.updatedAt ?? "",
    });
  }
  return entries.sort(
    (left, right) =>
      right.sortTime.localeCompare(left.sortTime) || right.id.localeCompare(left.id),
  );
}

function formatIsoTime(value: string): string {
  if (!value) return "";
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? "" : new Date(parsed).toLocaleString();
}

interface AgentPanelPageProps {
  /** Injected in tests; the desktop app builds the CLI transport. */
  transport?: AgentPanelTransport;
  /** Session whose inbox/tasks are shown first. Defaults to the CLI's `cli`. */
  initialSession?: string;
  /**
   * Pending control-plane approvals from the App-level hook (one shared
   * session/subscription with the sidebar badge). Omitted means the signal
   * is not wired here, which the approvals section reports as unavailable —
   * never as an empty queue.
   */
  controlPlaneApprovals?: ControlPlanePendingApprovalsState;
  /** Jump to the Control plane destination (its Approvals tab is the default). */
  onOpenControlPlaneApprovals?: () => void;
  /** The workbench's loaded threads/turns/workflows, for the failed-runs list. */
  threads?: Thread[];
  turns?: Turn[];
  workflows?: WorkflowRun[];
  selectedThreadId?: string | null;
  /** Open a Session in the workbench (the existing thread surface). */
  onOpenThread?: (threadId: string) => void;
}

export function AgentPanelPage({
  transport,
  initialSession = "cli",
  controlPlaneApprovals,
  onOpenControlPlaneApprovals,
  threads,
  turns,
  workflows,
  selectedThreadId,
  onOpenThread,
}: AgentPanelPageProps) {
  const { t } = useTranslation();
  const resolvedTransport = useMemo(
    () => transport ?? createDesktopAgentTransport(),
    [transport],
  );

  const [sessionInput, setSessionInput] = useState(initialSession);
  const [session, setSession] = useState(initialSession);
  const [messages, setMessages] = useState<InboxMessage[] | null>(null);
  const [tasks, setTasks] = useState<AgentTaskSummary[] | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [refreshError, setRefreshError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [announcement, setAnnouncement] = useState<string | null>(null);
  const [refreshIntervalMs, setRefreshIntervalMs] = useState<RefreshIntervalMs>(
    readRefreshInterval,
  );
  const loadSerial = useRef(0);
  // The merge must see the list that is on screen, not a closed-over render
  // value, so the latest lists live in refs next to their state.
  const messagesRef = useRef<InboxMessage[] | null>(null);
  const tasksRef = useRef<AgentTaskSummary[] | null>(null);

  const [toSession, setToSession] = useState("");
  const [fromSession, setFromSession] = useState(initialSession);
  const [body, setBody] = useState("");
  const [asTask, setAsTask] = useState(false);
  const [sending, setSending] = useState(false);
  const [transitioningId, setTransitioningId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  /** One `aria-live` sentence for the ids that are new in this batch only. */
  const announceDelta = useCallback(
    (newMessages: number, newTasks: number) => {
      const parts: string[] = [];
      if (newMessages === 1) {
        parts.push(t("agents.refresh.oneNewMessage", "1 new message"));
      } else if (newMessages > 1) {
        parts.push(
          t("agents.refresh.newMessages", "{{count}} new messages", {
            count: newMessages,
          }),
        );
      }
      if (newTasks === 1) {
        parts.push(t("agents.refresh.oneNewTask", "1 new task"));
      } else if (newTasks > 1) {
        parts.push(
          t("agents.refresh.newTasks", "{{count}} new tasks", {
            count: newTasks,
          }),
        );
      }
      if (parts.length > 0) setAnnouncement(parts.join(", "));
    },
    [t],
  );

  /**
   * One read of the transport. `initial` replaces the lists and owns the fatal
   * error state; a background read merges by id and reports a failure in the
   * banner while keeping the last good data visible. Rejects on failure so
   * the auto-refresh controller can apply backoff.
   */
  const runRead = useCallback(
    async ({ initial }: { initial: boolean }): Promise<void> => {
      const serial = ++loadSerial.current;
      if (initial) {
        setLoading(true);
        messagesRef.current = null;
        tasksRef.current = null;
        setMessages(null);
        setTasks(null);
        setLoadError(null);
        setRefreshError(null);
      }
      try {
        const [inbox, taskList] = await Promise.all([
          resolvedTransport.listInbox(session),
          resolvedTransport.listTasks(session),
        ]);
        if (loadSerial.current !== serial) return;
        const previousMessages = messagesRef.current;
        const previousTasks = tasksRef.current;
        const nextMessages = mergeById(previousMessages, inbox);
        const nextTasks = mergeById(previousTasks, taskList);
        messagesRef.current = nextMessages;
        tasksRef.current = nextTasks;
        setMessages(nextMessages);
        setTasks(nextTasks);
        setLoadError(null);
        setRefreshError(null);
        if (!initial) {
          announceDelta(
            countNewById(previousMessages, nextMessages),
            countNewById(previousTasks, nextTasks),
          );
        }
      } catch (error) {
        if (loadSerial.current === serial) {
          const hadData =
            messagesRef.current !== null || tasksRef.current !== null;
          if (initial || !hadData) {
            messagesRef.current = null;
            tasksRef.current = null;
            setMessages(null);
            setTasks(null);
            setLoadError(error);
          } else {
            setRefreshError(error);
          }
        }
        throw error;
      } finally {
        if (loadSerial.current === serial) setLoading(false);
      }
    },
    [announceDelta, resolvedTransport, session],
  );

  const { refresh, lastSuccessAt } = useAgentAutoRefresh({
    intervalMs: refreshIntervalMs,
    run: runRead,
  });

  // First read on mount and on every session switch. Poll ticks, manual
  // refreshes and post-send reloads all go through the same controller; a
  // switch forces its read past an in-flight one, whose answer the serial
  // guard above then discards.
  useEffect(() => {
    void refresh({ initial: true, force: true });
  }, [refresh, session, resolvedTransport]);

  const onRefresh = useCallback(() => {
    const next = sessionInput.trim();
    if (next !== session) {
      // The session-switch effect performs the first read for the new value.
      setSession(next);
      return;
    }
    void refresh();
  }, [refresh, session, sessionInput]);

  const onRefreshIntervalChange = useCallback(
    (event: ChangeEvent<HTMLSelectElement>) => {
      const value = Number(event.target.value);
      if (!isRefreshInterval(value)) return;
      setRefreshIntervalMs(value);
      writeRefreshInterval(value);
    },
    [],
  );

  const onSend = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      setSending(true);
      setNotice(null);
      setActionError(null);
      try {
        if (asTask) {
          const task = await resolvedTransport.createTask({
            from: fromSession.trim(),
            to: toSession.trim(),
            body,
          });
          setNotice(
            t("agents.send.taskCreated", "Created task {{id}} (submitted).", {
              id: task.id,
            }),
          );
        } else {
          const sent = await resolvedTransport.sendMessage({
            from: fromSession.trim(),
            to: toSession.trim(),
            body,
          });
          setNotice(
            t("agents.send.sent", "Sent {{id}} to {{to}}.", {
              id: sent.id,
              to: sent.to,
            }),
          );
        }
        setBody("");
        await refresh();
      } catch (error) {
        setActionError(
          t("agents.send.failed", "The CLI refused: {{detail}}", {
            detail: errorMessage(error),
          }),
        );
      } finally {
        setSending(false);
      }
    },
    [asTask, body, fromSession, refresh, resolvedTransport, t, toSession],
  );

  const onTransition = useCallback(
    async (task: AgentTaskSummary, verb: TaskTransitionVerb) => {
      setTransitioningId(task.id);
      setNotice(null);
      setActionError(null);
      try {
        const updated = await resolvedTransport.taskTransition({
          id: task.id,
          verb,
          actor: session,
        });
        setNotice(
          t("agents.transition.done", "Task {{id}} is now {{state}}.", {
            id: updated.id,
            state: updated.state,
          }),
        );
        await refresh();
      } catch (error) {
        setActionError(
          t("agents.transition.failed", "The CLI refused: {{detail}}", {
            detail: errorMessage(error),
          }),
        );
      } finally {
        setTransitioningId(null);
      }
    },
    [refresh, resolvedTransport, session, t],
  );

  const missingCli = loadError instanceof AgentCliMissingError;
  const malformed = loadError instanceof AgentCliMalformedError;
  const lastRefreshLabel =
    lastSuccessAt === null
      ? t("agents.refresh.never", "not yet")
      : formatTime(lastSuccessAt);

  return (
    <section
      className={`${page.page} ${styles.panel}`}
      aria-labelledby="agents-title"
    >
      <header className={page.pageHeader}>
        <div>
          <h1 id="agents-title">{t("agents.title", "Agent inbox")}</h1>
          <p>
            {t(
              "agents.description",
              "Durable messages and tasks between local Dirgha sessions, read from the same mailbox the CLI uses. The panel re-reads it on a timer while this window is visible; there is no live push.",
            )}
          </p>
        </div>
        <div className={page.headerActions}>
          <button
            className={page.secondaryButton}
            type="button"
            onClick={onRefresh}
            disabled={loading}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {t("agents.refresh", "Refresh")}
          </button>
        </div>
      </header>

      {/* Only the delta of one batch is announced here; the lists below are
          never re-announced wholesale. */}
      <p className={styles.visuallyHidden} aria-live="polite">
        {announcement ?? ""}
      </p>

      <div className={styles.sessionBar}>
        <label htmlFor="agent-panel-session">
          {t("agents.session", "Session")}
          <input
            id="agent-panel-session"
            value={sessionInput}
            onChange={(event) => setSessionInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                onRefresh();
              }
            }}
            spellCheck={false}
          />
        </label>
        <span className={page.note}>
          {t(
            "agents.sessionHint",
            "The session whose inbox and tasks are shown. Send and transitions act as this session.",
          )}
        </span>
        <label htmlFor="agent-panel-refresh-interval">
          {t("agents.refresh.interval", "Refresh every")}
          <select
            id="agent-panel-refresh-interval"
            value={refreshIntervalMs}
            onChange={onRefreshIntervalChange}
          >
            {REFRESH_INTERVAL_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {option === 0
                  ? t("agents.refresh.off", "Off")
                  : t("agents.refresh.seconds", "{{count}} seconds", {
                      count: option / 1000,
                    })}
              </option>
            ))}
          </select>
        </label>
        <span className={page.note}>
          {refreshIntervalMs === 0
            ? t(
                "agents.refresh.statusOff",
                "Auto-refresh is off; data can be stale until you refresh. Last successful refresh: {{time}}.",
                { time: lastRefreshLabel },
              )
            : t(
                "agents.refresh.status",
                "Refreshes every {{seconds}} s while this window is visible; data can be up to one interval old. Last successful refresh: {{time}}.",
                { seconds: refreshIntervalMs / 1000, time: lastRefreshLabel },
              )}
        </span>
      </div>

      {notice ? (
        <p className={page.successBanner} role="status">
          {notice}
        </p>
      ) : null}
      {actionError ? (
        <p className={page.errorBanner} role="alert">
          {actionError}
        </p>
      ) : null}
      {refreshError ? (
        <p className={page.errorBanner} role="alert">
          {t(
            "agents.refresh.failed",
            "The last refresh failed ({{detail}}). The inbox and tasks below are from the last successful refresh at {{time}}.",
            {
              detail: errorMessage(refreshError),
              time: lastRefreshLabel,
            },
          )}
        </p>
      ) : null}

      {/* Needs-you signals live outside the mailbox read below: a missing or
          unreadable CLI mailbox must not hide a pending approval, and the
          failed-run list comes from workbench state, not the CLI. */}
      <NeedsYouSection
        controlPlaneApprovals={controlPlaneApprovals}
        onOpenControlPlaneApprovals={onOpenControlPlaneApprovals}
        failedRuns={failedRunEntries({ threads, turns, workflows })}
        hasSelectedThread={Boolean(selectedThreadId)}
        selectedThreadTitle={
          threads?.find((thread) => thread.id === selectedThreadId)?.title ?? null
        }
        onOpenThread={onOpenThread}
      />

      {loading && messages === null && loadError === null ? (
        <p role="status">
          {t("agents.loading", "Loading agent inbox…")}
        </p>
      ) : missingCli ? (
        <div className={styles.emptyState}>
          <Inbox size={22} strokeWidth={1.6} aria-hidden="true" />
          <h2>{t("agents.missing.title", "The Dirgha CLI is not reachable")}</h2>
          <p>
            {t(
              "agents.missing.body",
              "This panel reads the local mailbox through the `dirgha` CLI. Install it, make sure `dirgha` is on PATH, then refresh:",
            )}
          </p>
          <code className={styles.installCommand}>
            {AGENT_CLI_INSTALL_COMMAND}
          </code>
          <p className={styles.errorDetail}>{errorMessage(loadError)}</p>
        </div>
      ) : loadError !== null ? (
        <div className={styles.emptyState} role="alert">
          <Inbox size={22} strokeWidth={1.6} aria-hidden="true" />
          <h2>
            {malformed
              ? t("agents.malformed.title", "The CLI output could not be read")
              : t("agents.failed.title", "The CLI did not answer as expected")}
          </h2>
          <p>
            {malformed
              ? t(
                  "agents.malformed.body",
                  "Nothing was substituted for the unreadable answer — the inbox and tasks below are shown only when the CLI output parses.",
                )
              : t(
                  "agents.failed.body",
                  "The last read failed. The exact CLI words are quoted here; nothing was replaced with an empty list.",
                )}
          </p>
          <p className={styles.errorDetail}>{errorMessage(loadError)}</p>
          <button
            className={page.secondaryButton}
            type="button"
            onClick={() => void refresh({ initial: true })}
            disabled={loading}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {t("agents.retry", "Try again")}
          </button>
        </div>
      ) : (
        <>
          <SendForm
            toSession={toSession}
            onToSessionChange={setToSession}
            fromSession={fromSession}
            onFromSessionChange={setFromSession}
            body={body}
            onBodyChange={setBody}
            asTask={asTask}
            onAsTaskChange={setAsTask}
            sending={sending}
            onSubmit={onSend}
          />
          <InboxSection messages={messages ?? []} />
          <TasksSection
            tasks={tasks ?? []}
            transitioningId={transitioningId}
            onTransition={(task, verb) => void onTransition(task, verb)}
          />
        </>
      )}
    </section>
  );
}

interface NeedsYouSectionProps {
  controlPlaneApprovals?: ControlPlanePendingApprovalsState;
  onOpenControlPlaneApprovals?: () => void;
  failedRuns: FailedRunEntry[];
  hasSelectedThread: boolean;
  selectedThreadTitle?: string | null;
  onOpenThread?: (threadId: string) => void;
}

function NeedsYouSection({
  controlPlaneApprovals,
  onOpenControlPlaneApprovals,
  failedRuns,
  hasSelectedThread,
  selectedThreadTitle,
  onOpenThread,
}: NeedsYouSectionProps) {
  const { t } = useTranslation();
  return (
    <section className={styles.section} aria-labelledby="agents-needs-title">
      <header className={page.sectionHeader}>
        <div>
          <h2 id="agents-needs-title">{t("agents.needs.title", "Needs you")}</h2>
          <p>
            {t(
              "agents.needs.hint",
              "Control-plane approvals waiting for a decision, and failed runs in the Session loaded in the workbench. Review and decide where the work already lives — this page only points there.",
            )}
          </p>
        </div>
      </header>
      <ApprovalsNeedsSection
        signal={controlPlaneApprovals}
        onOpenControlPlane={onOpenControlPlaneApprovals}
      />
      <FailedRunsNeedsSection
        entries={failedRuns}
        hasSelectedThread={hasSelectedThread}
        selectedThreadTitle={selectedThreadTitle}
        onOpenThread={onOpenThread}
      />
    </section>
  );
}

function ApprovalsNeedsSection({
  signal,
  onOpenControlPlane,
}: {
  signal?: ControlPlanePendingApprovalsState;
  onOpenControlPlane?: () => void;
}) {
  const { t } = useTranslation();
  const approvals = signal?.approvals ?? [];
  const known = signal?.known ?? false;
  const loading = signal?.loading ?? false;
  return (
    <div className={styles.needsSubsection}>
      <header className={page.sectionHeader}>
        <div>
          <h3 id="agents-approvals-title">
            {t("agents.approvals.title", "Approvals waiting")}
          </h3>
          <p>
            {t(
              "agents.approvals.hint",
              "Pending control-plane approvals from the shared queue. Deciding happens on the Control plane page.",
            )}
          </p>
        </div>
        {known ? <span>{approvals.length}</span> : null}
      </header>
      {loading ? (
        <p role="status">{t("agents.approvals.loading", "Loading pending approvals…")}</p>
      ) : !known ? (
        <div className={styles.needsEmpty}>
          <p className={styles.needsEmptyTitle}>
            {t("agents.approvals.unavailableTitle", "Approvals unavailable")}
          </p>
          <p>
            {t(
              "agents.approvals.unavailableBody",
              "The control plane is not connected here, so pending approvals cannot be listed. This is not an empty queue — connect on the Control plane page to see them.",
            )}
          </p>
          {signal?.error ? (
            <p className={styles.errorDetail}>{signal.error.message}</p>
          ) : null}
          {onOpenControlPlane ? (
            <div className={styles.transitionRow}>
              <button type="button" onClick={onOpenControlPlane}>
                {t("agents.approvals.openControlPlane", "Open Control plane")}
              </button>
            </div>
          ) : null}
        </div>
      ) : approvals.length === 0 ? (
        <div className={styles.needsEmpty}>
          <p className={styles.needsEmptyTitle}>
            {t("agents.approvals.emptyTitle", "No approvals waiting")}
          </p>
          <p>
            {t(
              "agents.approvals.emptyBody",
              "The control-plane queue is connected and nothing is pending right now.",
            )}
          </p>
        </div>
      ) : (
        <ul className={styles.messageList} aria-labelledby="agents-approvals-title">
          {approvals.map((approval) => {
            const requested = formatIsoTime(approval.requestedAt);
            const expires = formatIsoTime(approval.expiresAt);
            const detail = approval.target?.trim() || approval.action;
            return (
              <li key={approval.id} className={styles.messageCard}>
                <div className={styles.messageHead}>
                  <strong>{approval.tool}</strong>
                  <span className={styles.chip} data-state="pending">
                    {t("agents.approvals.pending", "Pending")}
                  </span>
                  {requested ? (
                    <time dateTime={approval.requestedAt}>
                      {t("agents.approvals.requested", "Requested {{time}}", {
                        time: requested,
                      })}
                    </time>
                  ) : null}
                </div>
                {/* Text children only, as with mailbox bodies above. */}
                <p className={styles.messageBody}>{detail}</p>
                <p className={styles.meta}>
                  {approval.action ? <span>{approval.action}</span> : null}
                  <code>{approval.id}</code>
                  {expires ? (
                    <span>
                      {t("agents.approvals.expires", "Expires {{time}}", {
                        time: expires,
                      })}
                    </span>
                  ) : null}
                </p>
                {onOpenControlPlane ? (
                  <div className={styles.transitionRow}>
                    <button
                      type="button"
                      aria-label={t(
                        "agents.approvals.reviewLabel",
                        "Review approval {{tool}} in Control plane",
                        { tool: approval.tool },
                      )}
                      onClick={onOpenControlPlane}
                    >
                      {t("agents.approvals.review", "Review in Control plane")}
                    </button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function FailedRunsNeedsSection({
  entries,
  hasSelectedThread,
  selectedThreadTitle,
  onOpenThread,
}: {
  entries: FailedRunEntry[];
  hasSelectedThread: boolean;
  selectedThreadTitle?: string | null;
  onOpenThread?: (threadId: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className={styles.needsSubsection}>
      <header className={page.sectionHeader}>
        <div>
          <h3 id="agents-failed-title">{t("agents.failedRuns.title", "Failed runs")}</h3>
          <p>
            {selectedThreadTitle
              ? t(
                  "agents.failedRuns.hintSelected",
                  "Failed or interrupted turns and failed workflow runs in {{title}}, the Session loaded in the workbench. Other Sessions are not scanned here.",
                  { title: selectedThreadTitle },
                )
              : t(
                  "agents.failedRuns.hintUnselected",
                  "Failed or interrupted turns and failed workflow runs in the Session loaded in the workbench. Other Sessions are not scanned here.",
                )}
          </p>
        </div>
        <span>{entries.length}</span>
      </header>
      {entries.length === 0 ? (
        <div className={styles.needsEmpty}>
          <p className={styles.needsEmptyTitle}>
            {hasSelectedThread
              ? t("agents.failedRuns.emptyTitle", "No failed runs in this Session")
              : t("agents.failedRuns.noSessionTitle", "No Session is loaded")}
          </p>
          <p>
            {hasSelectedThread
              ? t(
                  "agents.failedRuns.emptyBody",
                  "No loaded turn is marked failed or interrupted, and no loaded workflow run failed.",
                )
              : t(
                  "agents.failedRuns.noSessionBody",
                  "Open a Session in the workbench first. This section only reads the loaded Session's turns and workflow runs, so it cannot say other Sessions have no failures.",
                )}
          </p>
        </div>
      ) : (
        <ul className={styles.messageList} aria-labelledby="agents-failed-title">
          {entries.map((entry) => {
            const when = formatIsoTime(entry.sortTime);
            return (
              <li key={`${entry.kind}:${entry.id}`} className={styles.messageCard}>
                <div className={styles.messageHead}>
                  <strong>{entry.threadTitle}</strong>
                  <span className={styles.chip}>
                    {t(`agents.failedRuns.kind.${entry.kind}`, entry.kind)}
                  </span>
                  <span className={styles.chip} data-state={entry.status}>
                    {t(
                      `agents.failedRuns.status.${entry.status}`,
                      entry.status === "failed" ? "Failed" : "Interrupted",
                    )}
                  </span>
                  {when ? <time dateTime={entry.sortTime}>{when}</time> : null}
                </div>
                <p className={styles.messageBody}>{entry.detail}</p>
                <p className={styles.meta}>
                  <code>{entry.id}</code>
                </p>
                {onOpenThread ? (
                  <div className={styles.transitionRow}>
                    <button
                      type="button"
                      aria-label={t(
                        "agents.failedRuns.openLabel",
                        "Open Session {{title}} run {{id}}",
                        { title: entry.threadTitle, id: entry.id },
                      )}
                      onClick={() => onOpenThread(entry.threadId)}
                    >
                      {t("agents.failedRuns.open", "Open Session")}
                    </button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

interface SendFormProps {
  toSession: string;
  onToSessionChange(value: string): void;
  fromSession: string;
  onFromSessionChange(value: string): void;
  body: string;
  onBodyChange(value: string): void;
  asTask: boolean;
  onAsTaskChange(value: boolean): void;
  sending: boolean;
  onSubmit(event: FormEvent): void;
}

function SendForm(props: SendFormProps) {
  const { t } = useTranslation();
  const canSend =
    !props.sending &&
    props.toSession.trim().length > 0 &&
    props.fromSession.trim().length > 0 &&
    props.body.trim().length > 0;
  return (
    <form className={page.formCard} onSubmit={props.onSubmit}>
      <header>
        <div>
          <h2>{t("agents.send.title", "Send a message")}</h2>
          <p className={page.cardDescription}>
            {t(
              "agents.send.hint",
              "Delivered durably to the target session's mailbox. As a task, the message also opens a task in the submitted state.",
            )}
          </p>
        </div>
      </header>
      <div className={page.formGrid}>
        <label>
          {t("agents.send.target", "Target session")}
          <input
            value={props.toSession}
            onChange={(event) => props.onToSessionChange(event.target.value)}
            placeholder="ses_…"
            spellCheck={false}
          />
        </label>
        <label>
          {t("agents.send.from", "From session")}
          <input
            value={props.fromSession}
            onChange={(event) => props.onFromSessionChange(event.target.value)}
            spellCheck={false}
          />
        </label>
        <label className={page.wideField}>
          {t("agents.send.message", "Message")}
          <textarea
            value={props.body}
            onChange={(event) => props.onBodyChange(event.target.value)}
            rows={3}
          />
        </label>
        <label className={`${page.checkboxField} ${page.wideField}`}>
          <input
            type="checkbox"
            checked={props.asTask}
            onChange={(event) => props.onAsTaskChange(event.target.checked)}
          />
          {t(
            "agents.send.asTask",
            "Create as a task instead of a plain message",
          )}
        </label>
      </div>
      <div className={page.formActions}>
        <button className={page.primaryButton} type="submit" disabled={!canSend}>
          <Send size={14} aria-hidden="true" />
          {props.asTask
            ? t("agents.send.createTask", "Create task")
            : t("agents.send.submit", "Send message")}
        </button>
      </div>
    </form>
  );
}

const READ_STATE_LABEL: Record<"read" | "delivered" | "undelivered", string> = {
  read: "Read",
  delivered: "Delivered",
  undelivered: "Undelivered",
};

function readStateOf(message: InboxMessage): "read" | "delivered" | "undelivered" {
  if (message.readAt !== null) return "read";
  if (message.deliveredAt !== null) return "delivered";
  return "undelivered";
}

function InboxSection({ messages }: { messages: InboxMessage[] }) {
  const { t } = useTranslation();
  return (
    <section className={styles.section} aria-labelledby="agents-inbox-title">
      <header className={page.sectionHeader}>
        <div>
          <h2 id="agents-inbox-title">
            {t("agents.inbox.title", "Inbox")}
          </h2>
          <p>
            {t(
              "agents.inbox.hint",
              "Oldest first, including delivered mail so read state is visible.",
            )}
          </p>
        </div>
        <span>{messages.length}</span>
      </header>
      {messages.length === 0 ? (
        <div className={styles.emptyState}>
          <Inbox size={22} strokeWidth={1.6} aria-hidden="true" />
          <h2>{t("agents.inbox.emptyTitle", "No mail for this session yet")}</h2>
          <p>
            {t(
              "agents.inbox.emptyBody",
              "When another session sends to this one, the message lands here and survives restarts. Send one with the form above or from the CLI: dirgha agent send <session> \"…\"",
            )}
          </p>
        </div>
      ) : (
        <ul className={styles.messageList}>
          {messages.map((message) => {
            const readState = readStateOf(message);
            return (
              <li key={message.id} className={styles.messageCard}>
                <div className={styles.messageHead}>
                  <strong>
                    {t("agents.inbox.from", "From {{session}}", {
                      session: message.fromSession,
                    })}
                  </strong>
                  <span className={styles.chip} data-state={readState}>
                    {t(`agents.state.${readState}`, READ_STATE_LABEL[readState])}
                  </span>
                  <time dateTime={isoTime(message.createdAt)}>
                    {formatTime(message.createdAt)}
                  </time>
                </div>
                {/* Text child only: React escapes it, so markup in a body
                    can never become live DOM. */}
                <p className={styles.messageBody}>{message.body}</p>
                <p className={styles.meta}>
                  <span>
                    {t("agents.inbox.to", "To {{session}}", {
                      session: message.toSession,
                    })}
                  </span>
                  <code>{message.id}</code>
                  <span>
                    {t("agents.inbox.attempt", "Attempt {{count}}", {
                      count: message.attempt,
                    })}
                  </span>
                </p>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function TasksSection({
  tasks,
  transitioningId,
  onTransition,
}: {
  tasks: AgentTaskSummary[];
  transitioningId: string | null;
  onTransition(task: AgentTaskSummary, verb: TaskTransitionVerb): void;
}) {
  const { t } = useTranslation();
  return (
    <section className={styles.section} aria-labelledby="agents-tasks-title">
      <header className={page.sectionHeader}>
        <div>
          <h2 id="agents-tasks-title">{t("agents.tasks.title", "Tasks")}</h2>
          <p>
            {t(
              "agents.tasks.hint",
              "Tasks addressed to or sent by this session, in lifecycle order. A transition the lifecycle forbids is refused by name.",
            )}
          </p>
        </div>
        <span>{tasks.length}</span>
      </header>
      {tasks.length === 0 ? (
        <div className={styles.emptyState}>
          <ListChecks size={22} strokeWidth={1.6} aria-hidden="true" />
          <h2>{t("agents.tasks.emptyTitle", "No tasks for this session yet")}</h2>
          <p>
            {t(
              "agents.tasks.emptyBody",
              "Create one by sending a message as a task above, or from the CLI: dirgha agent task create <session> \"…\"",
            )}
          </p>
        </div>
      ) : (
        <ul className={styles.taskList}>
          {tasks.map((task) => {
            const terminal = TERMINAL_TASK_STATES.has(task.state);
            const expired =
              !terminal &&
              task.expiresAt !== null &&
              task.expiresAt <= Date.now();
            return (
              <li key={task.id} className={styles.taskCard}>
                <div className={styles.taskHead}>
                  <strong>
                    {t("agents.tasks.route", "{{from}} → {{to}}", {
                      from: task.fromSession,
                      to: task.toSession,
                    })}
                  </strong>
                  <span className={styles.chip} data-state={task.state}>
                    {t(`agents.state.${task.state}`, TASK_STATE_LABEL[task.state])}
                  </span>
                  <span className={styles.expiry} data-expired={expired || undefined}>
                    {task.expiresAt === null
                      ? t("agents.tasks.noExpiry", "No expiry")
                      : `${t("agents.tasks.expires", "Expires")} ${formatTime(task.expiresAt)}${expired ? ` — ${t("agents.tasks.expired", "overdue")}` : ""}`}
                  </span>
                </div>
                <p className={styles.meta}>
                  <code>{task.id}</code>
                  <span>
                    {t("agents.tasks.created", "Created {{time}}", {
                      time: formatTime(task.createdAt),
                    })}
                  </span>
                  {task.skillId ? (
                    <span>
                      {t("agents.tasks.skill", "Skill {{skill}}", {
                        skill: task.skillId,
                      })}
                    </span>
                  ) : null}
                  <span>
                    {t("agents.tasks.attempt", "Attempt {{count}}", {
                      count: task.attempt,
                    })}
                  </span>
                </p>
                {terminal ? (
                  <p className={styles.meta}>
                    {t(
                      "agents.tasks.terminal",
                      "Finished — no further transitions.",
                    )}
                  </p>
                ) : (
                  <div className={styles.transitionRow}>
                    {TRANSITIONS.map((transition) => (
                      <button
                        key={transition.verb}
                        type="button"
                        disabled={transitioningId === task.id}
                        aria-label={t(
                          "agents.transition.label",
                          "Mark task {{id}} as {{state}}",
                          { id: task.id, state: transition.label },
                        )}
                        onClick={() => onTransition(task, transition.verb)}
                      >
                        {transition.label}
                      </button>
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
