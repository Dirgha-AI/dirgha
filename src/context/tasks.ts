/**
 * tasks.ts — Persistent task/todo store at ~/.dirgha/tasks.json
 *
 * Mirrors the memory/ledger/credentials pattern: atomic tmp+rename JSON.
 * Tasks survive restarts and are visible in the TUI.
 */

import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";

const DIR = () => join(homedir(), ".dirgha");
const FILE = () => join(DIR(), "tasks.json");

export type TaskStatus = "pending" | "in_progress" | "done" | "blocked" | "cancelled";

export interface Task {
  id: string;
  title: string;
  description?: string;
  status: TaskStatus;
  priority?: "low" | "medium" | "high" | "critical";
  progress?: number;        // 0-100 percentage
  project?: string;
  tags?: string[];
  /** IDs of tasks that must finish before this one can proceed. */
  dependsOn?: string[];
  created: string;
  updated: string;
}

interface TaskFile {
  version: 1;
  tasks: Task[];
}

const DEFAULT: TaskFile = { version: 1, tasks: [] };

async function ensureDir(): Promise<void> {
  await mkdir(DIR(), { recursive: true }).catch(() => {});
}

async function readTasks(): Promise<TaskFile> {
  try {
    const raw = await readFile(FILE(), "utf-8");
    return JSON.parse(raw) as TaskFile;
  } catch {
    return DEFAULT;
  }
}

async function writeTasks(mutate: (data: TaskFile) => void): Promise<void> {
  await ensureDir();
  const data = await readTasks();
  const before = JSON.stringify(data);
  mutate(data);
  const after = JSON.stringify(data);
  if (after === before) return;
  const tmp = FILE() + ".tmp." + randomUUID().slice(0, 8);
  await writeFile(tmp, after, "utf-8");
  await rename(tmp, FILE()).catch(() => {});
}

// ── Public API ──────────────────────────────────────────────────────────────

export function taskId(): string {
  return randomUUID().slice(0, 12);
}

export async function listTasks(status?: TaskStatus): Promise<Task[]> {
  const data = await readTasks();
  if (status) return data.tasks.filter((t) => t.status === status);
  return data.tasks;
}

export async function getTask(id: string): Promise<Task | null> {
  const data = await readTasks();
  return data.tasks.find((t) => t.id === id) ?? null;
}

export async function createTask(opts: {
  title: string;
  description?: string;
  priority?: Task["priority"];
  project?: string;
  tags?: string[];
  dependsOn?: string[];
}): Promise<Task> {
  let created: Task | undefined;
  await writeTasks((data) => {
    const dependsOn = normaliseDependsOn(opts.dependsOn);
    if (dependsOn.length > 0) {
      const missing = dependsOn.filter((id) => !data.tasks.some((t) => t.id === id));
      if (missing.length > 0) {
        throw new Error(`unknown dependency id(s): ${missing.join(", ")}`);
      }
    }
    const task: Task = {
      id: taskId(),
      title: opts.title,
      description: opts.description,
      status: "pending",
      priority: opts.priority,
      project: opts.project,
      tags: opts.tags,
      ...(dependsOn.length > 0 ? { dependsOn } : {}),
      created: new Date().toISOString(),
      updated: new Date().toISOString(),
    };
    data.tasks.push(task);
    created = task;
  });
  return created!;
}

function normaliseDependsOn(ids: string[] | undefined): string[] {
  if (!ids) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    if (typeof raw !== "string") continue;
    const id = raw.trim();
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Reject dependency edits that reference unknown tasks, depend on themselves,
 * or close a cycle (DFS over `dependsOn`). Returns an error message or null.
 */
export function dependencyError(
  tasks: Task[],
  taskId: string,
  nextDependsOn: string[],
): string | null {
  if (nextDependsOn.includes(taskId)) {
    return `task ${taskId} cannot depend on itself`;
  }
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const missing = nextDependsOn.filter((id) => !byId.has(id));
  if (missing.length > 0) return `unknown dependency id(s): ${missing.join(", ")}`;
  for (const dep of nextDependsOn) {
    const stack = [dep];
    const visited = new Set<string>();
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (current === taskId) {
        return `dependency cycle: ${taskId} -> ${dep} -> … -> ${taskId}`;
      }
      if (visited.has(current)) continue;
      visited.add(current);
      for (const next of byId.get(current)?.dependsOn ?? []) stack.push(next);
    }
  }
  return null;
}

/** IDs of tasks that list `id` in their dependsOn (reverse edges). */
export function blockedByTask(tasks: Task[], id: string): string[] {
  return tasks.filter((t) => t.dependsOn?.includes(id)).map((t) => t.id);
}

export async function updateTask(
  id: string,
  changes: Partial<Pick<Task, "status" | "progress" | "title" | "description" | "priority" | "project" | "tags" | "dependsOn">>,
): Promise<Task | null> {
  let updated: Task | null = null;
  await writeTasks((data) => {
    const task = data.tasks.find((t) => t.id === id);
    if (!task) return;
    if (changes.dependsOn !== undefined) {
      const next = normaliseDependsOn(changes.dependsOn);
      const error = dependencyError(data.tasks, id, next);
      if (error) throw new Error(error);
      changes = { ...changes, dependsOn: next };
    }
    Object.assign(task, changes, { updated: new Date().toISOString() });
    if (task.progress !== undefined) task.progress = Math.max(0, Math.min(100, task.progress));
    updated = task;
  });
  return updated;
}

// ── Task reminders (throttled) ──────────────────────────────────────────────

export const TASK_REMINDER_INTERVAL_TURNS = 10;
const VERIFY_TASK_RE = /verify|verification|test|audit|check/i;

interface ReminderState {
  currentTurn: number;
  lastTaskToolTurn: number;
  lastReminderTurn: number;
  seenDone: Set<string>;
  completedSinceReset: number;
  verifySeen: boolean;
  verifyNudged: boolean;
}

const reminderState: ReminderState = {
  currentTurn: 0,
  lastTaskToolTurn: Number.NEGATIVE_INFINITY,
  lastReminderTurn: Number.NEGATIVE_INFINITY,
  seenDone: new Set(),
  completedSinceReset: 0,
  verifySeen: false,
  verifyNudged: false,
};

/** Record that the agent just used a task tool, resetting the reminder clock. */
export function noteTaskToolActivity(): void {
  reminderState.lastTaskToolTurn = reminderState.currentTurn;
}

export function resetTaskReminderState(): void {
  reminderState.currentTurn = 0;
  reminderState.lastTaskToolTurn = Number.NEGATIVE_INFINITY;
  reminderState.lastReminderTurn = Number.NEGATIVE_INFINITY;
  reminderState.seenDone.clear();
  reminderState.completedSinceReset = 0;
  reminderState.verifySeen = false;
  reminderState.verifyNudged = false;
}

/**
 * Per-turn task notices: a throttled reminder when open tasks have gone
 * untouched for 10 turns, a verification nudge when >= 3 tasks completed in a
 * round without a verification task, and an all-done round reset.
 */
export async function taskTurnNotices(turnIndex: number): Promise<string[]> {
  reminderState.currentTurn = turnIndex;
  let tasks: Task[];
  try {
    tasks = await listTasks();
  } catch {
    return [];
  }
  const notices: string[] = [];
  for (const task of tasks) {
    if (task.status === "done" && !reminderState.seenDone.has(task.id)) {
      reminderState.seenDone.add(task.id);
      reminderState.completedSinceReset += 1;
      if (VERIFY_TASK_RE.test(`${task.title} ${(task.tags ?? []).join(" ")}`)) {
        reminderState.verifySeen = true;
      }
    }
  }
  const open = tasks.filter(
    (t) => t.status === "pending" || t.status === "in_progress" || t.status === "blocked",
  );
  if (tasks.length > 0 && open.length === 0) {
    if (
      reminderState.completedSinceReset >= 3 &&
      !reminderState.verifySeen &&
      !reminderState.verifyNudged
    ) {
      notices.push(
        "[tasks] All tracked tasks are done, but none of them was a verification task. " +
          "Run the tests or add a verify task before reporting completion.",
      );
      reminderState.verifyNudged = true;
    }
    // All-done round reset: the next batch of tasks starts a fresh round.
    // Keep seenDone so already-done tasks are not recounted in the new round.
    reminderState.completedSinceReset = 0;
    reminderState.verifySeen = false;
    reminderState.verifyNudged = false;
    reminderState.lastReminderTurn = Number.NEGATIVE_INFINITY;
    return notices;
  }
  const idle = reminderState.currentTurn - reminderState.lastTaskToolTurn;
  if (
    open.length > 0 &&
    idle >= TASK_REMINDER_INTERVAL_TURNS &&
    reminderState.currentTurn - reminderState.lastReminderTurn >= TASK_REMINDER_INTERVAL_TURNS
  ) {
    const summary = open
      .slice(0, 5)
      .map((t) => `${t.id} ${t.title} (${t.status})`)
      .join("; ");
    notices.push(
      `[tasks] ${open.length} open task(s) untouched for ${idle} turns: ${summary}. ` +
        "Update task status with task_update so the plan stays current.",
    );
    reminderState.lastReminderTurn = reminderState.currentTurn;
  }
  return notices;
}

export async function deleteTask(id: string): Promise<boolean> {
  let found = false;
  await writeTasks((data) => {
    const idx = data.tasks.findIndex((t) => t.id === id);
    if (idx === -1) return;
    data.tasks.splice(idx, 1);
    found = true;
  });
  return found;
}

/** Return summary counts for the TUI */
export async function taskSummary(): Promise<{
  total: number;
  pending: number;
  inProgress: number;
  done: number;
  blocked: number;
}> {
  const data = await readTasks();
  const tasks = data.tasks;
  return {
    total: tasks.length,
    pending: tasks.filter((t) => t.status === "pending").length,
    inProgress: tasks.filter((t) => t.status === "in_progress").length,
    done: tasks.filter((t) => t.status === "done").length,
    blocked: tasks.filter((t) => t.status === "blocked").length,
  };
}
