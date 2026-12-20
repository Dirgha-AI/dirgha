/**
 * Task/agent manager model (DESK-14).
 *
 * One managed task is an agent job attached to an open workspace root. The
 * manager is runner-agnostic: a runner reports tasks for each root and handles
 * spawn/stop/attach, while this module owns the durable local view (grouping
 * by root, status normalisation, merging and per-task persistence).
 *
 * Honesty rules:
 *  - A status the manager does not recognise stays `unknown` with its raw
 *    value preserved; it is never guessed into a terminal column.
 *  - Metadata a runner did not report stays null and renders "Not reported";
 *    nothing invents a worktree, branch, model or token count.
 *  - Corrupt or unavailable persisted state falls back to an empty map rather
 *    than breaking the view.
 */

export const TASK_MANAGER_STORAGE_KEY = "dirgha.desktop.taskManager.v1";

export const TASK_MANAGER_STORAGE_VERSION = 1;

export type ManagedTaskStatus =
  | "queued"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "stopped"
  | "unknown";

export interface TaskRoot {
  id: string;
  /** Absolute workspace root path shown in the group header. */
  path: string;
  /** Display name for the open project/root. */
  name: string;
}

export interface ManagedTask {
  id: string;
  rootId: string;
  rootPath: string;
  title: string;
  prompt?: string;
  status: ManagedTaskStatus;
  /** Raw status from the runner, preserved for unknown values. */
  rawStatus: string;
  worktreePath: string | null;
  branch: string | null;
  model: string | null;
  tokens: number | null;
  lastActivityAt: number | null;
  sessionId: string | null;
  attachedAt: number | null;
  error: string | null;
}

export interface TaskStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const STATUS_MAP: Record<string, ManagedTaskStatus> = {
  submitted: "queued",
  pending: "queued",
  queued: "queued",
  working: "running",
  running: "running",
  "input-required": "waiting",
  waiting: "waiting",
  waiting_approval: "waiting",
  completed: "completed",
  complete: "completed",
  done: "completed",
  failed: "failed",
  error: "failed",
  canceled: "stopped",
  cancelled: "stopped",
  killed: "stopped",
  stopped: "stopped",
};

/** Map a raw runner status; anything unrecognised is `unknown`. */
export function normalizeTaskStatus(rawStatus: string): ManagedTaskStatus {
  return STATUS_MAP[rawStatus.trim().toLowerCase()] ?? "unknown";
}

export function isTerminalTaskStatus(status: ManagedTaskStatus): boolean {
  return status === "completed" || status === "failed" || status === "stopped";
}

export function isStoppableTaskStatus(status: ManagedTaskStatus): boolean {
  return status === "queued" || status === "running" || status === "waiting";
}

export function taskRootsFromProjects(
  projects: ReadonlyArray<{
    id: string;
    displayName: string;
    canonicalPath: string;
  }>,
): TaskRoot[] {
  return projects.map((project) => ({
    id: project.id,
    path: project.canonicalPath,
    name: project.displayName,
  }));
}

/* ------------------------------ persistence ------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

function parsePersistedTask(value: unknown): ManagedTask | null {
  if (!isRecord(value)) return null;
  const id = value["id"];
  const rootId = value["rootId"];
  const rootPath = value["rootPath"];
  const title = value["title"];
  const rawStatus = value["rawStatus"];
  const status = value["status"];
  if (typeof id !== "string" || id.trim().length === 0) return null;
  if (typeof rootId !== "string" || typeof title !== "string") return null;
  if (typeof rootPath !== "string" || typeof rawStatus !== "string") return null;
  if (
    typeof status !== "string" ||
    !(
      [
        "queued",
        "running",
        "waiting",
        "completed",
        "failed",
        "stopped",
        "unknown",
      ] as readonly string[]
    ).includes(status)
  ) {
    return null;
  }
  if (
    !isNullableString(value["worktreePath"]) ||
    !isNullableString(value["branch"]) ||
    !isNullableString(value["model"]) ||
    !isNullableNumber(value["tokens"]) ||
    !isNullableNumber(value["lastActivityAt"]) ||
    !isNullableString(value["sessionId"]) ||
    !isNullableNumber(value["attachedAt"]) ||
    !isNullableString(value["error"])
  ) {
    return null;
  }
  const prompt = value["prompt"];
  if (prompt !== undefined && typeof prompt !== "string") return null;
  return {
    id,
    rootId,
    rootPath,
    title,
    ...(typeof prompt === "string" ? { prompt } : {}),
    status: status as ManagedTaskStatus,
    rawStatus,
    worktreePath: value["worktreePath"] as string | null,
    branch: value["branch"] as string | null,
    model: value["model"] as string | null,
    tokens: value["tokens"] as number | null,
    lastActivityAt: value["lastActivityAt"] as number | null,
    sessionId: value["sessionId"] as string | null,
    attachedAt: value["attachedAt"] as number | null,
    error: value["error"] as string | null,
  };
}

/** LocalStorage when available; unavailable storage is never a crash. */
export function defaultTaskStorage(): TaskStorage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadPersistedTasks(
  storage: TaskStorage | null | undefined,
): ManagedTask[] {
  if (!storage) return [];
  let raw: string | null;
  try {
    raw = storage.getItem(TASK_MANAGER_STORAGE_KEY);
  } catch {
    return [];
  }
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!isRecord(parsed)) return [];
  if (parsed["version"] !== TASK_MANAGER_STORAGE_VERSION) return [];
  const tasks = parsed["tasks"];
  if (!Array.isArray(tasks)) return [];
  const seen = new Set<string>();
  const result: ManagedTask[] = [];
  for (const entry of tasks) {
    const task = parsePersistedTask(entry);
    if (!task || seen.has(task.id)) continue;
    seen.add(task.id);
    result.push(task);
  }
  return result;
}

export function savePersistedTasks(
  storage: TaskStorage | null | undefined,
  tasks: readonly ManagedTask[],
): void {
  if (!storage) return;
  try {
    storage.setItem(
      TASK_MANAGER_STORAGE_KEY,
      JSON.stringify({
        version: TASK_MANAGER_STORAGE_VERSION,
        tasks: [...tasks],
      }),
    );
  } catch {
    // Quota or denied storage: the in-memory view still works.
  }
}

/* --------------------------------- merge --------------------------------- */

/**
 * Merge one runner row over an existing row. Non-null runner metadata wins;
 * local metadata (title/model/worktree recorded at spawn) survives when the
 * runner did not report that field.
 */
export function mergeManagedTask(
  existing: ManagedTask | undefined,
  incoming: ManagedTask,
): ManagedTask {
  if (!existing) return incoming;
  return {
    id: incoming.id,
    rootId: incoming.rootId || existing.rootId,
    rootPath: incoming.rootPath || existing.rootPath,
    // The local title is chosen at spawn; a CLI row cannot rename it away.
    title: existing.title.trim() || incoming.title,
    prompt: incoming.prompt ?? existing.prompt,
    status: incoming.status,
    rawStatus: incoming.rawStatus,
    worktreePath: incoming.worktreePath ?? existing.worktreePath,
    branch: incoming.branch ?? existing.branch,
    model: incoming.model ?? existing.model,
    tokens: incoming.tokens ?? existing.tokens,
    lastActivityAt: incoming.lastActivityAt ?? existing.lastActivityAt,
    sessionId: incoming.sessionId ?? existing.sessionId,
    attachedAt: incoming.attachedAt ?? existing.attachedAt,
    error: incoming.error ?? existing.error,
  };
}

/**
 * Merge the runner's current rows into the persisted row set. Existing rows
 * not reported by the runner are kept so stopped/spawned per-task state
 * survives a replay; incoming rows win for status and reported metadata.
 */
export function mergeTaskLists(
  existing: readonly ManagedTask[],
  incoming: readonly ManagedTask[],
): ManagedTask[] {
  const byId = new Map<string, ManagedTask>();
  for (const task of existing) byId.set(task.id, task);
  for (const task of incoming) {
    byId.set(task.id, mergeManagedTask(byId.get(task.id), task));
  }
  return [...byId.values()];
}

export function upsertTask(
  tasks: readonly ManagedTask[],
  task: ManagedTask,
): ManagedTask[] {
  const index = tasks.findIndex((entry) => entry.id === task.id);
  if (index === -1) return [...tasks, task];
  const next = [...tasks];
  next[index] = mergeManagedTask(tasks[index], task);
  return next;
}

/* -------------------------------- groups --------------------------------- */

export interface TaskRootGroup {
  root: TaskRoot;
  tasks: ManagedTask[];
}

function activityScore(task: ManagedTask): number {
  return task.lastActivityAt ?? -1;
}

function sortGroupTasks(tasks: readonly ManagedTask[]): ManagedTask[] {
  return [...tasks].sort((left, right) => {
    const byActivity = activityScore(right) - activityScore(left);
    if (byActivity !== 0) return byActivity;
    return left.title.localeCompare(right.title) || left.id.localeCompare(right.id);
  });
}

/**
 * Group tasks by their open workspace root, preserving root order. Tasks that
 * name a root not in the open list are returned in `unassigned` so nothing is
 * silently dropped.
 */
export function groupTasksByRoot(
  roots: readonly TaskRoot[],
  tasks: readonly ManagedTask[],
): { groups: TaskRootGroup[]; unassigned: ManagedTask[] } {
  const byRoot = new Map<string, ManagedTask[]>();
  for (const root of roots) byRoot.set(root.id, []);
  const unassigned: ManagedTask[] = [];
  for (const task of tasks) {
    const bucket = byRoot.get(task.rootId);
    if (bucket) bucket.push(task);
    else unassigned.push(task);
  }
  const groups = roots.map((root) => ({
    root,
    tasks: sortGroupTasks(byRoot.get(root.id) ?? []),
  }));
  return { groups, unassigned: sortGroupTasks(unassigned) };
}

/** Human-readable token total; `null` is rendered by the caller as unknown. */
export function formatTokenCount(tokens: number): string {
  return Math.max(0, Math.round(tokens)).toLocaleString("en-US");
}
