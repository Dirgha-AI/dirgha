/**
 * Multi-agent board (dirgha W92) — a read-only view over existing fleet and
 * agent worktrees.
 *
 * This component is a UI/read-model only. It visualises agents grouped by
 * project/worktree in status columns, and it blocks unsafe auto-merge by
 * construction: there is no merge control anywhere on the board, and the
 * only review affordance is a navigation to the existing Changes/Review
 * surface (`onOpenReview`). No new RPC methods are introduced; selection
 * reads recent events through the existing mailbox transport
 * ({@link AgentPanelTransport.listInbox} / `listTasks`) and nothing else.
 *
 * Status honesty: a raw status that has no honest board column renders in
 * `unknown`, never guessed into another column. `canceled`, `lost`, `idle`
 * and any unrecognised string stay unknown with their raw text preserved.
 * Missing project/worktree/changed-file data renders as unknown/omitted —
 * the board never invents a worktree path or a diff count.
 *
 * Worktree conflicts: two or more agents naming the same non-empty worktree
 * path show a blocking warning (role="alert"). The board still performs no
 * merge; the warning tells the reader to resolve in Changes.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type {
  AgentPanelTransport,
  AgentTaskSummary,
  InboxMessage,
} from "./agentPanelTransport";
import page from "../management/ManagementWorkspace.module.css";
import styles from "./AgentPanel.module.css";

export type BoardColumnId =
  | "queued"
  | "running"
  | "waiting"
  | "complete"
  | "failed"
  | "unknown";

export const BOARD_COLUMNS: ReadonlyArray<{
  id: BoardColumnId;
  defaultLabel: string;
}> = [
  { id: "queued", defaultLabel: "Queued" },
  { id: "running", defaultLabel: "Running" },
  { id: "waiting", defaultLabel: "Waiting" },
  { id: "complete", defaultLabel: "Complete" },
  { id: "failed", defaultLabel: "Failed" },
  { id: "unknown", defaultLabel: "Unknown" },
];

/**
 * One agent as the board displays it: a read-model row. Project, worktree
 * path, branch and changed-file count are shown only when a fleet
 * read-model supplied them; `null`/absent renders unknown/omitted.
 */
export interface BoardAgent {
  id: string;
  /** Agent session id; the existing agent detail and event read key. */
  sessionId: string;
  /** Human-readable current task (usually the task id from the mailbox). */
  currentTask: string | null;
  currentTaskId?: string | null;
  /** Raw status as reported; mapped to a column without guessing. */
  rawStatus: string;
  project?: string | null;
  worktreePath?: string | null;
  branch?: string | null;
  changedFileCount?: number | null;
}

export interface MultiAgentBoardProps {
  /** Existing transport; only read methods are ever called. */
  transport: AgentPanelTransport;
  /** Anchor mailbox session whose tasks identify agents when `agents` is omitted. */
  session: string;
  /**
   * Explicit read-model. When omitted, agents are derived from the anchor
   * session's tasks/inbox (project/worktree unknown).
   */
  agents?: BoardAgent[];
  /** Navigate to the existing agent detail surface. */
  onOpenAgent?: (sessionId: string) => void;
  /** Navigate to the existing Changes/Review surface. Never merges. */
  onOpenReview?: (agent: BoardAgent) => void;
}

const COLUMN_MAP: Record<string, BoardColumnId> = {
  queued: "queued",
  pending: "queued",
  submitted: "queued",
  running: "running",
  working: "running",
  waiting: "waiting",
  waiting_approval: "waiting",
  "input-required": "waiting",
  completed: "complete",
  complete: "complete",
  failed: "failed",
};

/** Map a raw status to a board column; anything unrecognised is unknown. */
export function boardColumnForStatus(rawStatus: string): BoardColumnId {
  return COLUMN_MAP[rawStatus.trim().toLowerCase()] ?? "unknown";
}

/** Worktree paths shared by more than one agent (exact, non-empty only). */
export function findWorktreeConflicts(agents: BoardAgent[]): Set<string> {
  const counts = new Map<string, number>();
  for (const agent of agents) {
    const path = agent.worktreePath?.trim() ?? "";
    if (path) counts.set(path, (counts.get(path) ?? 0) + 1);
  }
  const conflicts = new Set<string>();
  for (const [path, count] of counts) {
    if (count > 1) conflicts.add(path);
  }
  return conflicts;
}

export interface BoardGroup {
  key: string;
  index: number;
  project: string | null;
  worktreePath: string | null;
  agents: BoardAgent[];
  hasConflict: boolean;
  conflictPath: string | null;
}

/** Group agents by project + worktree path, preserving first appearance. */
export function groupBoardAgents(agents: BoardAgent[]): BoardGroup[] {
  const conflicts = findWorktreeConflicts(agents);
  const groups = new Map<string, BoardGroup>();
  for (const agent of agents) {
    const project = agent.project ?? null;
    const worktreePath = agent.worktreePath ?? null;
    const key = `${project ?? ""}|${worktreePath ?? ""}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        index: groups.size,
        project,
        worktreePath,
        agents: [],
        hasConflict: false,
        conflictPath: null,
      };
      groups.set(key, group);
    }
    group.agents.push(agent);
  }
  for (const group of groups.values()) {
    if (group.worktreePath && conflicts.has(group.worktreePath)) {
      group.hasConflict = true;
      group.conflictPath = group.worktreePath;
    }
  }
  return [...groups.values()];
}

/**
 * Derive board agents from the anchor session's mailbox tasks/inbox.
 * The agent session is the non-anchor side of each row; the current task
 * is the most recently updated task for that session. Project, worktree
 * and changed-file counts are unavailable here and stay null (unknown).
 */
export function buildAgentsFromTasks(
  tasks: AgentTaskSummary[],
  messages: InboxMessage[],
  anchorSession: string,
): BoardAgent[] {
  const order: string[] = [];
  const bySession = new Map<string, AgentTaskSummary[]>();
  const ensure = (sessionId: string): AgentTaskSummary[] => {
    let rows = bySession.get(sessionId);
    if (rows === undefined) {
      rows = [];
      bySession.set(sessionId, rows);
      order.push(sessionId);
    }
    return rows;
  };
  const otherSide = (from: string, to: string): string => {
    if (from !== anchorSession) return from;
    if (to !== anchorSession) return to;
    return anchorSession;
  };
  for (const task of tasks) {
    ensure(otherSide(task.fromSession, task.toSession)).push(task);
  }
  for (const message of messages) {
    ensure(otherSide(message.fromSession, message.toSession));
  }
  return order.map((sessionId) => {
    const rows = bySession.get(sessionId) ?? [];
    const latest =
      [...rows].sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
    return {
      id: sessionId,
      sessionId,
      currentTask: latest ? latest.id : null,
      currentTaskId: latest ? latest.id : null,
      rawStatus: latest ? latest.state : "unknown",
      project: null,
      worktreePath: null,
      branch: null,
      changedFileCount: null,
    };
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatTime(epochMs: number): string {
  return new Date(epochMs).toLocaleString();
}

function isoTime(epochMs: number): string {
  return new Date(epochMs).toISOString();
}

type SummaryState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; messages: InboxMessage[]; tasks: AgentTaskSummary[] }
  | { status: "error"; error: unknown };

export function MultiAgentBoard({
  transport,
  session,
  agents: agentsProp,
  onOpenAgent,
  onOpenReview,
}: MultiAgentBoardProps) {
  const { t } = useTranslation();
  const derive = agentsProp === undefined;
  const [derivedAgents, setDerivedAgents] = useState<BoardAgent[] | null>(
    null,
  );
  const [loadError, setLoadError] = useState<unknown>(null);
  const [loading, setLoading] = useState(derive);
  const [attempt, setAttempt] = useState(0);
  const loadSerial = useRef(0);

  useEffect(() => {
    if (!derive) return;
    const serial = ++loadSerial.current;
    setLoading(true);
    setLoadError(null);
    void (async () => {
      try {
        const [tasks, messages] = await Promise.all([
          transport.listTasks(session),
          transport.listInbox(session),
        ]);
        if (loadSerial.current !== serial) return;
        setDerivedAgents(buildAgentsFromTasks(tasks, messages, session));
      } catch (error) {
        if (loadSerial.current !== serial) return;
        setDerivedAgents(null);
        setLoadError(error);
      } finally {
        if (loadSerial.current === serial) setLoading(false);
      }
    })();
    return () => {
      loadSerial.current += 1;
    };
  }, [derive, transport, session, attempt]);

  const agents = agentsProp ?? derivedAgents ?? [];
  const groups = useMemo(() => groupBoardAgents(agents), [agents]);
  const conflictPaths = useMemo(
    () => findWorktreeConflicts(agents),
    [agents],
  );

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = useMemo(
    () =>
      (selectedId === null
        ? null
        : (agents.find((agent) => agent.id === selectedId) ?? null)),
    [agents, selectedId],
  );
  const selectedSessionId = selected?.sessionId ?? null;
  const [summary, setSummary] = useState<SummaryState>({ status: "idle" });
  const [summaryAttempt, setSummaryAttempt] = useState(0);

  useEffect(() => {
    if (selected === null || selectedSessionId === null) {
      setSummary({ status: "idle" });
      return;
    }
    let cancelled = false;
    setSummary({ status: "loading" });
    void (async () => {
      try {
        const [messages, tasks] = await Promise.all([
          transport.listInbox(selectedSessionId),
          transport.listTasks(selectedSessionId),
        ]);
        if (!cancelled) setSummary({ status: "ready", messages, tasks });
      } catch (error) {
        if (!cancelled) setSummary({ status: "error", error });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [transport, selected, selectedSessionId, summaryAttempt]);

  const unknownLabel = t("board.unknown", "Unknown");

  return (
    <div data-testid="multi-agent-board">
      <p className={page.note}>
        {t(
          "board.note",
          "Read-only board over existing agents and worktrees. Review navigates to Changes; nothing here merges, sends, or changes a task.",
        )}
      </p>

      {loading ? (
        <p role="status">
          {t("board.loading", "Loading agents…")}
        </p>
      ) : loadError !== null ? (
        <div className={styles.emptyState} role="alert">
          <h2>
            {t("board.error.title", "Agents could not be read")}
          </h2>
          <p>
            {t(
              "board.error.body",
              "The read failed and no agents are shown instead of the exact failure. Nothing was replaced with an empty list.",
            )}
          </p>
          <p className={styles.errorDetail}>{errorMessage(loadError)}</p>
          <button
            className={page.secondaryButton}
            type="button"
            onClick={() => setAttempt((value) => value + 1)}
          >
            {t("board.retry", "Try again")}
          </button>
        </div>
      ) : agents.length === 0 ? (
        <div className={styles.emptyState}>
          <h2>{t("board.empty.title", "No agents found")}</h2>
          <p>
            {t(
              "board.empty.body",
              "No agent tasks or messages were found for this session yet. Agents appear here once their mailbox carries a task or message.",
            )}
          </p>
        </div>
      ) : (
        groups.map((group) => (
          <section
            key={group.key}
            className={styles.section}
            aria-labelledby={`board-group-title-${group.index}`}
          >
            <header className={page.sectionHeader}>
              <div>
                <h2 id={`board-group-title-${group.index}`}>
                  {group.project ??
                    t("board.group.projectUnknown", "Unknown project")}
                </h2>
                <p>
                  <code>
                    {group.worktreePath ??
                      t("board.group.worktreeUnknown", "Unknown worktree")}
                  </code>
                </p>
              </div>
              <span>
                {group.agents.length}
              </span>
            </header>
            {group.hasConflict && group.conflictPath ? (
              <p className={page.errorBanner} role="alert">
                {t(
                  "board.conflict.body",
                  "Conflicting worktrees: more than one agent names {{path}}. Merging is blocked — review in Changes to resolve it.",
                  { path: group.conflictPath },
                )}
              </p>
            ) : null}
            <div
              style={{
                display: "grid",
                gridTemplateColumns:
                  "repeat(auto-fit, minmax(190px, 1fr))",
                gap: 12,
                marginTop: 12,
              }}
            >
              {BOARD_COLUMNS.map((column) => {
                const columnAgents = group.agents.filter(
                  (agent) =>
                    boardColumnForStatus(agent.rawStatus) === column.id,
                );
                return (
                  <section
                    key={column.id}
                    data-column={column.id}
                    aria-labelledby={`board-col-${group.index}-${column.id}`}
                  >
                    <header className={page.sectionHeader}>
                      <h3 id={`board-col-${group.index}-${column.id}`}>
                        {t(`board.column.${column.id}`, column.defaultLabel)}
                      </h3>
                      <span>{columnAgents.length}</span>
                    </header>
                    {columnAgents.length === 0 ? (
                      <p className={page.note}>
                        {t("board.column.empty", "No agents here.")}
                      </p>
                    ) : (
                      <ul className={styles.taskList}>
                        {columnAgents.map((agent) => (
                          <AgentCard
                            key={agent.id}
                            agent={agent}
                            column={column.id}
                            selected={agent.id === selectedId}
                            conflicted={
                              agent.worktreePath !== null &&
                              agent.worktreePath !== undefined &&
                              conflictPaths.has(agent.worktreePath)
                            }
                            unknownLabel={unknownLabel}
                            onSelect={() =>
                              setSelectedId(
                                agent.id === selectedId ? null : agent.id,
                              )
                            }
                            onOpenAgent={onOpenAgent}
                            onOpenReview={onOpenReview}
                          />
                        ))}
                      </ul>
                    )}
                  </section>
                );
              })}
            </div>
          </section>
        ))
      )}

      {selected !== null ? (
        <AgentSummary
          agent={selected}
          conflicted={
            selected.worktreePath !== null &&
            selected.worktreePath !== undefined &&
            conflictPaths.has(selected.worktreePath)
          }
          summary={summary}
          unknownLabel={unknownLabel}
          onRetrySummary={() => setSummaryAttempt((value) => value + 1)}
          onOpenAgent={onOpenAgent}
          onOpenReview={onOpenReview}
        />
      ) : null}
    </div>
  );
}

interface AgentCardProps {
  agent: BoardAgent;
  column: BoardColumnId;
  selected: boolean;
  conflicted: boolean;
  unknownLabel: string;
  onSelect(): void;
  onOpenAgent?: (sessionId: string) => void;
  onOpenReview?: (agent: BoardAgent) => void;
}

function AgentCard({
  agent,
  column,
  selected,
  conflicted,
  unknownLabel,
  onSelect,
  onOpenAgent,
  onOpenReview,
}: AgentCardProps) {
  const { t } = useTranslation();
  const columnLabel = t(
    `board.column.${column}`,
    BOARD_COLUMNS.find((entry) => entry.id === column)?.defaultLabel ??
      column,
  );
  const chipState =
    column === "complete"
      ? "completed"
      : column === "running"
        ? "working"
        : column === "waiting"
          ? "input-required"
          : column === "queued"
            ? "submitted"
            : column === "failed"
              ? "failed"
              : "unknown";
  return (
    <li className={styles.taskCard} data-agent-id={agent.id}>
      <div className={styles.taskHead}>
        <strong>{agent.sessionId}</strong>
        <span className={styles.chip} data-state={chipState}>
          {columnLabel}
        </span>
        {conflicted ? (
          <span className={styles.chip} data-state="failed">
            {t("board.conflict.badge", "Worktree conflict")}
          </span>
        ) : null}
      </div>
      <p className={styles.meta}>
        <span>
          {t("board.agent.task", "Current task: {{task}}", {
            task: agent.currentTask ?? unknownLabel,
          })}
        </span>
        <span>
          {t("board.agent.status", "Status: {{status}}", {
            status: agent.rawStatus,
          })}
        </span>
      </p>
      <p className={styles.meta}>
        <span>
          {t("board.agent.worktree", "Worktree: {{path}}", {
            path: agent.worktreePath ?? unknownLabel,
          })}
        </span>
        {typeof agent.changedFileCount === "number" &&
        Number.isFinite(agent.changedFileCount) ? (
          <span data-testid={`changed-files-${agent.id}`}>
            {t("board.agent.changedFiles", "{{count}} changed files", {
              count: agent.changedFileCount,
            })}
          </span>
        ) : null}
      </p>
      <div className={styles.transitionRow}>
        <button
          type="button"
          aria-pressed={selected}
          aria-label={t(
            "board.agent.selectLabel",
            "Select agent {{session}} for summary",
            { session: agent.sessionId },
          )}
          onClick={onSelect}
        >
          {selected
            ? t("board.agent.selected", "Selected")
            : t("board.agent.select", "Select")}
        </button>
        {onOpenAgent ? (
          <button
            type="button"
            aria-label={t(
              "board.agent.openDetailLabel",
              "Open agent detail for {{session}}",
              { session: agent.sessionId },
            )}
            onClick={() => onOpenAgent(agent.sessionId)}
          >
            {t("board.agent.openDetail", "Open agent detail")}
          </button>
        ) : null}
        {onOpenReview ? (
          <button
            type="button"
            aria-label={t(
              "board.reviewLabel",
              "Review agent {{session}} in Changes",
              { session: agent.sessionId },
            )}
            onClick={() => onOpenReview(agent)}
          >
            {t("board.review", "Review in Changes")}
          </button>
        ) : null}
      </div>
    </li>
  );
}

interface AgentSummaryProps {
  agent: BoardAgent;
  conflicted: boolean;
  summary: SummaryState;
  unknownLabel: string;
  onRetrySummary(): void;
  onOpenAgent?: (sessionId: string) => void;
  onOpenReview?: (agent: BoardAgent) => void;
}

function AgentSummary({
  agent,
  conflicted,
  summary,
  unknownLabel,
  onRetrySummary,
  onOpenAgent,
  onOpenReview,
}: AgentSummaryProps) {
  const { t } = useTranslation();
  const column = boardColumnForStatus(agent.rawStatus);
  return (
    <section
      className={page.formCard}
      aria-labelledby="board-summary-title"
      data-testid="board-summary"
    >
      <header>
        <div>
          <h2 id="board-summary-title">
            {t("board.summary.title", "Agent summary — {{session}}", {
              session: agent.sessionId,
            })}
          </h2>
          <p className={page.cardDescription}>
            {t(
              "board.summary.readOnly",
              "Read-only summary from the existing mailbox transport. No task is changed from here.",
            )}
          </p>
        </div>
        <span className={styles.chip} data-state={column}>
          {t(
            `board.column.${column}`,
            BOARD_COLUMNS.find((entry) => entry.id === column)
              ?.defaultLabel ?? column,
          )}
        </span>
      </header>
      <p className={styles.meta}>
        <span>
          {t("board.agent.task", "Current task: {{task}}", {
            task: agent.currentTask ?? unknownLabel,
          })}
        </span>
        <span>
          {t("board.agent.status", "Status: {{status}}", {
            status: agent.rawStatus,
          })}
        </span>
        <span>
          {t("board.agent.worktree", "Worktree: {{path}}", {
            path: agent.worktreePath ?? unknownLabel,
          })}
        </span>
        {typeof agent.changedFileCount === "number" &&
        Number.isFinite(agent.changedFileCount) ? (
          <span>
            {t("board.agent.changedFiles", "{{count}} changed files", {
              count: agent.changedFileCount,
            })}
          </span>
        ) : null}
      </p>
      {conflicted ? (
        <p className={page.errorBanner} role="alert">
          {t(
            "board.conflict.body",
            "Conflicting worktrees: more than one agent names {{path}}. Merging is blocked — review in Changes to resolve it.",
            { path: agent.worktreePath ?? unknownLabel },
          )}
        </p>
      ) : null}
      {summary.status === "loading" ? (
        <p role="status">
          {t("board.summary.loading", "Loading summary…")}
        </p>
      ) : summary.status === "error" ? (
        <div className={styles.emptyState} role="alert">
          <h2>{t("board.summary.errorTitle", "Summary could not be read")}</h2>
          <p className={styles.errorDetail}>
            {errorMessage(summary.error)}
          </p>
          <button
            className={page.secondaryButton}
            type="button"
            onClick={onRetrySummary}
          >
            {t("board.retry", "Try again")}
          </button>
        </div>
      ) : summary.status === "ready" ? (
        <>
          <SummaryEvents messages={summary.messages} />
          <SummaryTasks tasks={summary.tasks} />
          <p className={page.note}>
            {t(
              "board.summary.artifactsNote",
              "The existing mailbox transport carries messages and tasks only — there is no separate artifact feed to show here.",
            )}
          </p>
        </>
      ) : null}
      <div className={page.formActions}>
        {onOpenAgent ? (
          <button
            className={page.secondaryButton}
            type="button"
            onClick={() => onOpenAgent(agent.sessionId)}
          >
            {t("board.agent.openDetail", "Open agent detail")}
          </button>
        ) : null}
        {onOpenReview ? (
          <button
            className={page.primaryButton}
            type="button"
            aria-label={t(
              "board.reviewLabel",
              "Review agent {{session}} in Changes",
              { session: agent.sessionId },
            )}
            onClick={() => onOpenReview(agent)}
          >
            {t("board.review", "Review in Changes")}
          </button>
        ) : null}
      </div>
    </section>
  );
}

function SummaryEvents({ messages }: { messages: InboxMessage[] }) {
  const { t } = useTranslation();
  const ordered = [...messages].sort((a, b) => b.createdAt - a.createdAt);
  return (
    <div className={styles.section}>
      <header className={page.sectionHeader}>
        <h3>{t("board.summary.events", "Recent events")}</h3>
        <span>{ordered.length}</span>
      </header>
      {ordered.length === 0 ? (
        <p className={page.note}>
          {t("board.summary.emptyEvents", "No recent events for this agent.")}
        </p>
      ) : (
        <ul className={styles.messageList}>
          {ordered.map((message) => (
            <li key={message.id} className={styles.messageCard}>
              <div className={styles.messageHead}>
                <strong>{message.fromSession}</strong>
                <time dateTime={isoTime(message.createdAt)}>
                  {formatTime(message.createdAt)}
                </time>
              </div>
              {/* Text child only: React escapes it, so markup stays inert. */}
              <p className={styles.messageBody}>{message.body}</p>
              <p className={styles.meta}>
                <code>{message.id}</code>
              </p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function SummaryTasks({ tasks }: { tasks: AgentTaskSummary[] }) {
  const { t } = useTranslation();
  const ordered = [...tasks].sort((a, b) => b.updatedAt - a.updatedAt);
  return (
    <div className={styles.section}>
      <header className={page.sectionHeader}>
        <h3>{t("board.summary.tasks", "Recent tasks")}</h3>
        <span>{ordered.length}</span>
      </header>
      {ordered.length === 0 ? (
        <p className={page.note}>
          {t("board.summary.emptyTasks", "No recent tasks for this agent.")}
        </p>
      ) : (
        <ul className={styles.taskList}>
          {ordered.map((task) => (
            <li key={task.id} className={styles.taskCard}>
              <div className={styles.taskHead}>
                <strong>{task.id}</strong>
                <span className={styles.chip} data-state={task.state}>
                  {task.state}
                </span>
              </div>
              <p className={styles.meta}>
                <span>
                  {task.fromSession} → {task.toSession}
                </span>
                <span>{formatTime(task.updatedAt)}</span>
              </p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
