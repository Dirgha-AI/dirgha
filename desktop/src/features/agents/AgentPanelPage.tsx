/**
 * Agent panel (dirgha-M20) — the mailbox gets a face.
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
import { createDesktopAgentTransport } from "./desktopAgentTransport";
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

interface AgentPanelPageProps {
  /** Injected in tests; the desktop app builds the CLI transport. */
  transport?: AgentPanelTransport;
  /** Session whose inbox/tasks are shown first. Defaults to the CLI's `cli`. */
  initialSession?: string;
}

export function AgentPanelPage({
  transport,
  initialSession = "cli",
}: AgentPanelPageProps) {
  const { t } = useTranslation();
  const resolvedTransport = useMemo(
    () => transport ?? createDesktopAgentTransport(),
    [transport],
  );

  const [sessionInput, setSessionInput] = useState(initialSession);
  const [session, setSession] = useState(initialSession);
  const [reloadTick, setReloadTick] = useState(0);
  const [messages, setMessages] = useState<InboxMessage[] | null>(null);
  const [tasks, setTasks] = useState<AgentTaskSummary[] | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const loadSerial = useRef(0);

  const [toSession, setToSession] = useState("");
  const [fromSession, setFromSession] = useState(initialSession);
  const [body, setBody] = useState("");
  const [asTask, setAsTask] = useState(false);
  const [sending, setSending] = useState(false);
  const [transitioningId, setTransitioningId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const serial = ++loadSerial.current;
    setLoading(true);
    try {
      const [inbox, taskList] = await Promise.all([
        resolvedTransport.listInbox(session),
        resolvedTransport.listTasks(session),
      ]);
      if (loadSerial.current !== serial) return;
      setMessages(inbox);
      setTasks(taskList);
      setLoadError(null);
    } catch (error) {
      if (loadSerial.current !== serial) return;
      setMessages(null);
      setTasks(null);
      setLoadError(error);
    } finally {
      if (loadSerial.current === serial) setLoading(false);
    }
  }, [resolvedTransport, session]);

  useEffect(() => {
    void load();
  }, [load, reloadTick]);

  const refresh = useCallback(() => {
    setSession(sessionInput.trim());
    setReloadTick((tick) => tick + 1);
  }, [sessionInput]);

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
        await load();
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
    [asTask, body, fromSession, load, resolvedTransport, t, toSession],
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
        await load();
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
    [load, resolvedTransport, session, t],
  );

  const missingCli = loadError instanceof AgentCliMissingError;
  const malformed = loadError instanceof AgentCliMalformedError;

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
              "Durable messages and tasks between local Dirgha sessions, read from the same mailbox the CLI uses. Refresh to re-read it; there is no live push.",
            )}
          </p>
        </div>
        <div className={page.headerActions}>
          <button
            className={page.secondaryButton}
            type="button"
            onClick={refresh}
            disabled={loading}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {t("agents.refresh", "Refresh")}
          </button>
        </div>
      </header>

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
                refresh();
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
            onClick={refresh}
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
