import { describe, expect, it } from "vitest";

import {
  formatTokenCount,
  groupTasksByRoot,
  TASK_MANAGER_STORAGE_KEY,
  isStoppableTaskStatus,
  isTerminalTaskStatus,
  loadPersistedTasks,
  mergeManagedTask,
  mergeTaskLists,
  normalizeTaskStatus,
  savePersistedTasks,
  taskRootsFromProjects,
  upsertTask,
  type ManagedTask,
  type TaskRoot,
  type TaskStorage,
} from "./taskManagerModel";

const roots: TaskRoot[] = [
  { id: "root-a", name: "Repo A", path: "/work/a" },
  { id: "root-b", name: "Repo B", path: "/work/b" },
];

function memoryStorage(initial: Record<string, string> = {}): TaskStorage & {
  data: Map<string, string>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
  };
}

function task(overrides: Partial<ManagedTask> = {}): ManagedTask {
  return {
    id: "task-1",
    rootId: "root-a",
    rootPath: "/work/a",
    title: "Fix tests",
    status: "running",
    rawStatus: "working",
    worktreePath: "/work/a/.worktrees/task-1",
    branch: "task/1",
    model: "model-a",
    tokens: 1234,
    lastActivityAt: 1_700_000_000_000,
    sessionId: "sess-1",
    attachedAt: null,
    error: null,
    ...overrides,
  };
}

describe("task status normalisation", () => {
  it("maps known lifecycle states and preserves unknown ones honestly", () => {
    expect(normalizeTaskStatus("submitted")).toBe("queued");
    expect(normalizeTaskStatus("working")).toBe("running");
    expect(normalizeTaskStatus("input-required")).toBe("waiting");
    expect(normalizeTaskStatus("completed")).toBe("completed");
    expect(normalizeTaskStatus("failed")).toBe("failed");
    expect(normalizeTaskStatus("canceled")).toBe("stopped");
    expect(normalizeTaskStatus("  RUNNING ")).toBe("running");
    expect(normalizeTaskStatus("mystery")).toBe("unknown");
  });

  it("separates terminal, stoppable and unknown statuses", () => {
    expect(isTerminalTaskStatus("completed")).toBe(true);
    expect(isTerminalTaskStatus("failed")).toBe(true);
    expect(isTerminalTaskStatus("stopped")).toBe(true);
    expect(isTerminalTaskStatus("running")).toBe(false);
    expect(isStoppableTaskStatus("queued")).toBe(true);
    expect(isStoppableTaskStatus("running")).toBe(true);
    expect(isStoppableTaskStatus("waiting")).toBe(true);
    expect(isStoppableTaskStatus("stopped")).toBe(false);
    expect(isStoppableTaskStatus("unknown")).toBe(false);
  });
});

describe("grouping by root", () => {
  it("preserves root order, sorts tasks by activity and surfaces unassigned", () => {
    const { groups, unassigned } = groupTasksByRoot(roots, [
      task({ id: "old", rootId: "root-a", title: "Old", lastActivityAt: 10 }),
      task({ id: "new", rootId: "root-a", title: "New", lastActivityAt: 20 }),
      task({ id: "orphan", rootId: "root-gone", rootPath: "/gone", title: "Orphan" }),
    ]);
    expect(groups.map((group) => group.root.id)).toEqual(["root-a", "root-b"]);
    expect(groups[0].tasks.map((entry) => entry.id)).toEqual(["new", "old"]);
    expect(groups[1].tasks).toEqual([]);
    expect(unassigned.map((entry) => entry.id)).toEqual(["orphan"]);
  });

  it("maps projects to roots with their canonical path", () => {
    expect(
      taskRootsFromProjects([
        { id: "p1", displayName: "Dirgha", canonicalPath: "/repo" },
      ]),
    ).toEqual([{ id: "p1", name: "Dirgha", path: "/repo" }]);
  });

  it("formats token totals", () => {
    expect(formatTokenCount(1234)).toBe("1,234");
    expect(formatTokenCount(0)).toBe("0");
  });
});

describe("per-task persistence", () => {
  it("round-trips tasks and rejects corrupt or wrong-version data", () => {
    const storage = memoryStorage();
    savePersistedTasks(storage, [task(), task({ id: "task-2", rootId: "root-b" })]);
    expect(loadPersistedTasks(storage)).toHaveLength(2);
    expect(loadPersistedTasks(storage)[0].tokens).toBe(1234);

    storage.setItem(TASK_MANAGER_STORAGE_KEY, "{not json");
    expect(loadPersistedTasks(storage)).toEqual([]);

    storage.setItem(
      TASK_MANAGER_STORAGE_KEY,
      JSON.stringify({ version: 99, tasks: [task()] }),
    );
    expect(loadPersistedTasks(storage)).toEqual([]);

    storage.setItem(
      TASK_MANAGER_STORAGE_KEY,
      JSON.stringify({ version: 1, tasks: [{ id: "bad" }, task()] }),
    );
    expect(loadPersistedTasks(storage).map((entry) => entry.id)).toEqual(["task-1"]);

    expect(loadPersistedTasks(null)).toEqual([]);
  });

  it("keeps local metadata when incoming runner rows omit it", () => {
    const existing = task({ title: "Local title" });
    const incoming = task({
      title: "Task task-1",
      status: "running",
      rawStatus: "working",
      worktreePath: null,
      branch: null,
      model: null,
      tokens: null,
      lastActivityAt: 1_700_000_100_000,
      attachedAt: null,
      error: null,
      prompt: undefined,
    });
    const merged = mergeManagedTask(existing, incoming);
    expect(merged.title).toBe("Local title");
    expect(merged.worktreePath).toBe("/work/a/.worktrees/task-1");
    expect(merged.branch).toBe("task/1");
    expect(merged.model).toBe("model-a");
    expect(merged.tokens).toBe(1234);
    expect(merged.lastActivityAt).toBe(1_700_000_100_000);
  });

  it("merges runner rows over persisted rows and keeps unknown local rows", () => {
    const existing = task({ id: "local-only", rootId: "root-b" });
    const merged = mergeTaskLists([existing, task()], [
      task({ id: "task-1", status: "stopped", rawStatus: "canceled" }),
      task({ id: "task-3", rootId: "root-b", title: "New" }),
    ]);
    expect(merged.map((entry) => entry.id).sort()).toEqual([
      "local-only",
      "task-1",
      "task-3",
    ]);
    expect(merged.find((entry) => entry.id === "task-1")?.status).toBe("stopped");
  });

  it("upserts by id without duplicating rows", () => {
    const next = upsertTask([task()], task({ id: "task-1", status: "stopped" }));
    expect(next).toHaveLength(1);
    expect(next[0].status).toBe("stopped");
    expect(upsertTask(next, task({ id: "task-2" }))).toHaveLength(2);
  });
});
