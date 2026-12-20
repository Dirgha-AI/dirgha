/**
 * Task/agent manager view (DESK-14).
 *
 * Lists agent tasks across every open workspace root, grouped by root, with
 * status, target worktree/branch, model, token total and last activity. Spawn,
 * stop and attach go through an injectable {@link TaskManagerRunner}; per-task
 * state is persisted locally and merged with the runner's current rows.
 *
 * Honest states: a missing runner value renders "Not reported", an unknown
 * runner status keeps its raw text, load failures keep already-known tasks and
 * quote the error, and an empty root says so instead of inventing rows.
 */

import { ClipboardList, Play, RefreshCw, Square, Paperclip } from "lucide-react";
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

import page from "../management/ManagementWorkspace.module.css";
import {
  defaultTaskStorage,
  formatTokenCount,
  groupTasksByRoot,
  isStoppableTaskStatus,
  loadPersistedTasks,
  mergeManagedTask,
  mergeTaskLists,
  savePersistedTasks,
  upsertTask,
  type ManagedTask,
  type ManagedTaskStatus,
  type TaskRoot,
  type TaskStorage,
} from "./taskManagerModel";
import {
  createDesktopTaskManagerRunner,
  isTaskRunnerCliMissing,
  type TaskAttachment,
  type TaskManagerRunner,
} from "./taskRunner";
import styles from "./TaskManager.module.css";

const STATUS_LABEL: Record<ManagedTaskStatus, string> = {
  queued: "Queued",
  running: "Running",
  waiting: "Waiting for input",
  completed: "Completed",
  failed: "Failed",
  stopped: "Stopped",
  unknown: "Unknown",
};

function statusLabel(task: ManagedTask): string {
  return task.status === "unknown"
    ? `Unknown (${task.rawStatus || "no status"})`
    : STATUS_LABEL[task.status];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatWhen(epochMs: number): string {
  const date = new Date(epochMs);
  return Number.isNaN(date.getTime()) ? String(epochMs) : date.toLocaleString();
}

function isoWhen(epochMs: number): string {
  const date = new Date(epochMs);
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

const NOT_REPORTED = "Not reported";

export interface TaskManagerPageProps {
  /** Open workspace roots; each gets its own group in the list. */
  roots: TaskRoot[];
  /** Injected in tests; the desktop app builds the CLI-backed runner. */
  runner?: TaskManagerRunner;
  /** Injected in tests; defaults to `window.localStorage` when present. */
  storage?: TaskStorage | null;
  /** Called after a successful attach, e.g. to navigate to the agent view. */
  onAttach?: (task: ManagedTask, attachment: TaskAttachment) => void;
}

interface PendingAction {
  id: string;
  kind: "stop" | "attach";
}

export function TaskManagerPage({
  roots,
  runner,
  storage,
  onAttach: onAttachProp,
}: TaskManagerPageProps) {
  const { t } = useTranslation();
  const resolvedRunner = useMemo(
    () => runner ?? createDesktopTaskManagerRunner(),
    [runner],
  );
  const resolvedStorage = useMemo(
    () => (storage === undefined ? defaultTaskStorage() : storage),
    [storage],
  );
  const rootsRef = useRef(roots);
  rootsRef.current = roots;
  const rootKey = roots
    .map((root) => `${root.id}\x00${root.path}\x00${root.name}`)
    .join("\x01");

  const [tasks, setTasks] = useState<ManagedTask[]>(() =>
    loadPersistedTasks(resolvedStorage),
  );
  const tasksRef = useRef(tasks);
  const commit = useCallback(
    (next: ManagedTask[]) => {
      tasksRef.current = next;
      setTasks(next);
      savePersistedTasks(resolvedStorage, next);
    },
    [resolvedStorage],
  );

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<{
    detail: string;
    cliMissing: boolean;
  } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [spawning, setSpawning] = useState(false);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const loadSerial = useRef(0);

  const [rootId, setRootId] = useState(() => roots[0]?.id ?? "");
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [model, setModel] = useState("");

  // Keep the root selector valid when the open root set changes.
  useEffect(() => {
    if (roots.length === 0) {
      if (rootId !== "") setRootId("");
      return;
    }
    if (!roots.some((root) => root.id === rootId)) {
      setRootId(roots[0].id);
    }
  }, [rootId, roots]);

  const refresh = useCallback(async () => {
    const serial = ++loadSerial.current;
    const openRoots = rootsRef.current;
    if (openRoots.length === 0) {
      setLoading(false);
      setLoadError(null);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const batches = await Promise.all(
        openRoots.map(async (root) => {
          const rows = await resolvedRunner.listTasks(root);
          return rows.map((task) => ({
            ...task,
            rootId: task.rootId || root.id,
            rootPath: task.rootPath || root.path,
          }));
        }),
      );
      if (serial !== loadSerial.current) return;
      commit(mergeTaskLists(tasksRef.current, batches.flat()));
    } catch (error) {
      if (serial !== loadSerial.current) return;
      setLoadError({
        detail: errorMessage(error),
        cliMissing: isTaskRunnerCliMissing(error),
      });
    } finally {
      if (serial === loadSerial.current) setLoading(false);
    }
  }, [commit, resolvedRunner]);

  useEffect(() => {
    void refresh();
  }, [refresh, rootKey]);

  const onSubmitSpawn = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      setNotice(null);
      setActionError(null);
      const root = rootsRef.current.find((entry) => entry.id === rootId) ?? rootsRef.current[0];
      const trimmedTitle = title.trim();
      if (!root) {
        setActionError(t("tasks.spawn.noRoot", "Open a workspace root before spawning a task."));
        return;
      }
      if (!trimmedTitle) {
        setActionError(t("tasks.spawn.needTitle", "A task title is required."));
        return;
      }
      setSpawning(true);
      try {
        const spawned = await resolvedRunner.spawnTask({
          root,
          title: trimmedTitle,
          prompt: prompt.trim() || trimmedTitle,
          ...(model.trim() ? { model: model.trim() } : {}),
        });
        const normalized: ManagedTask = {
          ...spawned,
          rootId: spawned.rootId || root.id,
          rootPath: spawned.rootPath || root.path,
          title: spawned.title.trim() || trimmedTitle,
          model: spawned.model ?? (model.trim() || null),
        };
        commit(upsertTask(tasksRef.current, normalized));
        setTitle("");
        setPrompt("");
        setNotice(
          t("tasks.spawn.done", "Spawned {{title}} in {{root}}.", {
            title: normalized.title,
            root: root.name,
          }),
        );
      } catch (error) {
        setActionError(
          t("tasks.spawn.failed", "Spawning failed: {{detail}}", {
            detail: errorMessage(error),
          }),
        );
      } finally {
        setSpawning(false);
      }
    },
    [commit, model, prompt, resolvedRunner, rootId, t, title],
  );

  const onStop = useCallback(
    async (task: ManagedTask) => {
      setNotice(null);
      setActionError(null);
      setPending({ id: task.id, kind: "stop" });
      try {
        const stopped = await resolvedRunner.stopTask(task);
        const normalized = mergeManagedTask(task, {
          ...stopped,
          rootId: stopped.rootId || task.rootId,
          rootPath: stopped.rootPath || task.rootPath,
          title: stopped.title.trim() || task.title,
        });
        commit(upsertTask(tasksRef.current, normalized));
        setNotice(
          t("tasks.stop.done", "Stopped {{title}}.", {
            title: normalized.title,
          }),
        );
      } catch (error) {
        setActionError(
          t("tasks.stop.failed", "Stopping {{title}} failed: {{detail}}", {
            title: task.title,
            detail: errorMessage(error),
          }),
        );
      } finally {
        setPending(null);
      }
    },
    [commit, resolvedRunner, t],
  );

  const handleAttach = useCallback(
    async (task: ManagedTask) => {
      setNotice(null);
      setActionError(null);
      setPending({ id: task.id, kind: "attach" });
      try {
        const attachment = await resolvedRunner.attachTask(task);
        const nextTask: ManagedTask = {
          ...task,
          sessionId: attachment.sessionId || task.sessionId,
          attachedAt: attachment.attachedAt,
        };
        commit(upsertTask(tasksRef.current, nextTask));
        setNotice(
          t("tasks.attach.done", "Attached {{title}} to session {{session}}.", {
            title: task.title,
            session: attachment.sessionId,
          }),
        );
        onAttachProp?.(nextTask, attachment);
      } catch (error) {
        setActionError(
          t("tasks.attach.failed", "Attaching {{title}} failed: {{detail}}", {
            title: task.title,
            detail: errorMessage(error),
          }),
        );
      } finally {
        setPending(null);
      }
    },
    [commit, onAttachProp, resolvedRunner, t],
  );

  const { groups, unassigned } = useMemo(
    () => groupTasksByRoot(roots, tasks),
    [roots, tasks],
  );
  const cliMissing = loadError?.cliMissing ?? false;

  return (
    <section
      className={`${page.page} ${styles.page}`}
      aria-labelledby="tasks-title"
      data-testid="task-manager"
    >
      <header className={page.pageHeader}>
        <div>
          <h1 id="tasks-title">{t("tasks.title", "Task manager")}</h1>
          <p>
            {t(
              "tasks.description",
              "Agent tasks across every open workspace root, grouped by root. Spawn, stop and attach go through one injectable runner, and each task's local state is remembered between visits.",
            )}
          </p>
        </div>
        <div className={page.headerActions}>
          <button
            className={page.secondaryButton}
            type="button"
            onClick={() => void refresh()}
            disabled={loading}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {t("tasks.refresh", "Refresh")}
          </button>
        </div>
      </header>

      <form className={`${page.formCard} ${styles.spawnForm}`} onSubmit={onSubmitSpawn}>
        <header>
          <div>
            <h2>{t("tasks.spawn.title", "Spawn agent task")}</h2>
            <p>
              {t(
                "tasks.spawn.description",
                "Choose an open root, give the task a title, and optionally name a model or prompt. The runner receives the root and opens the task in that workspace.",
              )}
            </p>
          </div>
        </header>
        <div className={page.formGrid}>
          <label htmlFor="tasks-spawn-root">
            {t("tasks.spawn.root", "Root")}
            <select
              id="tasks-spawn-root"
              value={rootId}
              onChange={(event: ChangeEvent<HTMLSelectElement>) =>
                setRootId(event.target.value)
              }
              disabled={roots.length === 0 || spawning}
            >
              {roots.length === 0 ? (
                <option value="">{t("tasks.spawn.noRoots", "No open roots")}</option>
              ) : null}
              {roots.map((root) => (
                <option key={root.id} value={root.id}>
                  {root.name} — {root.path}
                </option>
              ))}
            </select>
          </label>
          <label htmlFor="tasks-spawn-model">
            {t("tasks.spawn.model", "Model")}
            <input
              id="tasks-spawn-model"
              value={model}
              onChange={(event) => setModel(event.target.value)}
              placeholder={t("tasks.spawn.modelPlaceholder", "Default model")}
              disabled={spawning}
              spellCheck={false}
            />
          </label>
          <label htmlFor="tasks-spawn-title" className={page.wideField}>
            {t("tasks.spawn.taskTitle", "Title")}
            <input
              id="tasks-spawn-title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={t("tasks.spawn.titlePlaceholder", "e.g. Fix onboarding copy")}
              disabled={spawning}
            />
          </label>
          <label htmlFor="tasks-spawn-prompt" className={page.wideField}>
            {t("tasks.spawn.prompt", "Prompt")}
            <textarea
              id="tasks-spawn-prompt"
              rows={2}
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder={t(
                "tasks.spawn.promptPlaceholder",
                "What should the agent do? Defaults to the title.",
              )}
              disabled={spawning}
            />
          </label>
        </div>
        <div className={page.formActions}>
          <span>
            {t(
              "tasks.spawn.hint",
              "Spawn uses the configured runner; tests inject a fake runner.",
            )}
          </span>
          <button
            className={page.primaryButton}
            type="submit"
            disabled={spawning || roots.length === 0 || !title.trim()}
          >
            <Play size={14} aria-hidden="true" />
            {spawning
              ? t("tasks.spawn.spawning", "Spawning…")
              : t("tasks.spawn.submit", "Spawn task")}
          </button>
        </div>
      </form>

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
      {loadError ? (
        <div className={page.errorBanner} role="alert">
          <p>
            {cliMissing
              ? t(
                  "tasks.load.cliMissing",
                  "The Dirgha CLI runner is not reachable ({{detail}}). Install @dirgha/code and retry.",
                  { detail: loadError.detail },
                )
              : t("tasks.load.failed", "Tasks could not be refreshed: {{detail}}", {
                  detail: loadError.detail,
                })}
          </p>
          <button
            className={page.secondaryButton}
            type="button"
            onClick={() => void refresh()}
            disabled={loading}
          >
            {t("tasks.retry", "Try again")}
          </button>
        </div>
      ) : null}

      {loading && tasks.length > 0 ? (
        <p className={styles.refreshing} role="status">
          {t("tasks.refreshing", "Refreshing tasks…")}
        </p>
      ) : null}

      {roots.length === 0 ? (
        <div className={page.emptyState} role="status">
          <ClipboardList size={22} strokeWidth={1.6} aria-hidden="true" />
          <h2>{t("tasks.empty.noRootsTitle", "No open workspace roots")}</h2>
          <p>
            {t(
              "tasks.empty.noRootsBody",
              "Open a project folder to group agent tasks by workspace root.",
            )}
          </p>
        </div>
      ) : (
        <div className={styles.rootList}>
          {groups.map((group) => (
            <section
              key={group.root.id}
              className={styles.rootGroup}
              data-root-id={group.root.id}
              aria-labelledby={`task-root-${group.root.id}`}
            >
              <header className={styles.rootHeader}>
                <div>
                  <h2 id={`task-root-${group.root.id}`}>{group.root.name}</h2>
                  <p className={styles.rootPath}>{group.root.path}</p>
                </div>
                <span className={page.badge} data-status={group.tasks.length > 0 ? "running" : "disabled"}>
                  {t("tasks.root.count", "{{count}} tasks", {
                    count: group.tasks.length,
                  })}
                </span>
              </header>
              {group.tasks.length === 0 ? (
                <p className={page.emptyCopy} role="status">
                  {t("tasks.empty.root", "No tasks in this root yet.")}
                </p>
              ) : (
                <div className={styles.taskList}>
                  {group.tasks.map((task) => (
                    <TaskCard
                      key={task.id}
                      task={task}
                      pending={pending}
                      onStop={onStop}
                      onAttach={handleAttach}
                    />
                  ))}
                </div>
              )}
            </section>
          ))}
          {unassigned.length > 0 ? (
            <section
              className={styles.rootGroup}
              data-root-id="__unassigned"
              aria-labelledby="task-root-unassigned"
            >
              <header className={styles.rootHeader}>
                <div>
                  <h2 id="task-root-unassigned">
                    {t("tasks.root.unassigned", "Other roots")}
                  </h2>
                  <p className={styles.rootPath}>
                    {t("tasks.root.unassignedPath", "Root not currently open")}
                  </p>
                </div>
                <span className={page.badge} data-status="disabled">
                  {t("tasks.root.count", "{{count}} tasks", {
                    count: unassigned.length,
                  })}
                </span>
              </header>
              <div className={styles.taskList}>
                {unassigned.map((task) => (
                  <TaskCard
                    key={task.id}
                    task={task}
                    pending={pending}
                    onStop={onStop}
                    onAttach={handleAttach}
                  />
                ))}
              </div>
            </section>
          ) : null}
        </div>
      )}
    </section>
  );
}

function TaskCard({
  task,
  pending,
  onStop,
  onAttach,
}: {
  task: ManagedTask;
  pending: PendingAction | null;
  onStop: (task: ManagedTask) => Promise<void>;
  onAttach: (task: ManagedTask) => Promise<void>;
}) {
  const { t } = useTranslation();
  const busy = pending?.id === task.id;
  const stopping = busy && pending?.kind === "stop";
  const attaching = busy && pending?.kind === "attach";
  const stoppable = isStoppableTaskStatus(task.status);
  return (
    <article
      className={styles.taskCard}
      data-task-id={task.id}
      data-status={task.status}
    >
      <header className={styles.taskHeader}>
        <div className={styles.taskTitle}>
          <strong>{task.title}</strong>
          <span className={styles.taskId}>{task.id}</span>
        </div>
        <span
          className={`${page.badge} ${styles.statusBadge}`}
          data-status={task.status}
        >
          {statusLabel(task)}
        </span>
        {task.attachedAt !== null ? (
          <span className={page.badge} data-status="completed">
            {t("tasks.attached", "Attached")}
          </span>
        ) : null}
      </header>

      <dl className={styles.meta}>
        <div>
          <dt>{t("tasks.field.worktree", "Worktree")}</dt>
          <dd data-field="worktree">{task.worktreePath ?? NOT_REPORTED}</dd>
        </div>
        <div>
          <dt>{t("tasks.field.branch", "Branch")}</dt>
          <dd data-field="branch">{task.branch ?? NOT_REPORTED}</dd>
        </div>
        <div>
          <dt>{t("tasks.field.model", "Model")}</dt>
          <dd data-field="model">{task.model ?? NOT_REPORTED}</dd>
        </div>
        <div>
          <dt>{t("tasks.field.tokens", "Tokens")}</dt>
          <dd data-field="tokens">
            {task.tokens === null ? NOT_REPORTED : formatTokenCount(task.tokens)}
          </dd>
        </div>
        <div>
          <dt>{t("tasks.field.lastActivity", "Last activity")}</dt>
          <dd data-field="last-activity">
            {task.lastActivityAt === null ? (
              NOT_REPORTED
            ) : (
              <time dateTime={isoWhen(task.lastActivityAt)}>
                {formatWhen(task.lastActivityAt)}
              </time>
            )}
          </dd>
        </div>
        {task.sessionId ? (
          <div>
            <dt>{t("tasks.field.session", "Session")}</dt>
            <dd data-field="session">{task.sessionId}</dd>
          </div>
        ) : null}
      </dl>

      {task.error ? (
        <p className={styles.taskError} role="status">
          {task.error}
        </p>
      ) : null}

      <div className={page.cardActions}>
        <button
          className={page.secondaryButton}
          type="button"
          onClick={() => void onStop(task)}
          disabled={!stoppable || busy}
          aria-label={t("tasks.action.stopLabel", "Stop {{title}}", {
            title: task.title,
          })}
        >
          <Square size={13} aria-hidden="true" />
          {stopping ? t("tasks.action.stopping", "Stopping…") : t("tasks.action.stop", "Stop")}
        </button>
        <button
          className={page.secondaryButton}
          type="button"
          onClick={() => void onAttach(task)}
          disabled={busy}
          aria-label={t("tasks.action.attachLabel", "Attach {{title}}", {
            title: task.title,
          })}
        >
          <Paperclip size={13} aria-hidden="true" />
          {attaching
            ? t("tasks.action.attaching", "Attaching…")
            : task.attachedAt !== null
              ? t("tasks.action.reattach", "Re-attach")
              : t("tasks.action.attach", "Attach")}
        </button>
      </div>
    </article>
  );
}
