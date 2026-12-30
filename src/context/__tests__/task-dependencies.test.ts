/**
 * Task dependencies and throttled reminders.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTask,
  updateTask,
  listTasks,
  deleteTask,
  taskTurnNotices,
  noteTaskToolActivity,
  resetTaskReminderState,
  dependencyError,
} from "../tasks.js";
import { taskCreateTool, taskUpdateTool, taskListTool } from "../../tools/task-manager.js";
import type { ToolContext } from "../../tools/registry.js";

beforeEach(async () => {
  for (const task of await listTasks()) await deleteTask(task.id);
  await resetTaskReminderState();
});

afterEach(async () => {
  for (const task of await listTasks()) await deleteTask(task.id);
  await resetTaskReminderState();
});

function ctx(): ToolContext {
  return {
    cwd: process.cwd(),
    env: {},
    sessionId: "tasks-ctx",
    signal: new AbortController().signal,
    sandbox: null,
    sandboxMode: "off",
  } as unknown as ToolContext;
}

describe("task dependencies", () => {
  it("creates a task with dependencies and rejects unknown ids", async () => {
    const a = await createTask({ title: "first" });
    const b = await createTask({ title: "second", dependsOn: [a.id] });
    expect(b.dependsOn).toEqual([a.id]);
    await expect(createTask({ title: "bad", dependsOn: ["missing"] })).rejects.toThrow(
      /unknown dependency/,
    );
  });

  it("rejects a dependency cycle", async () => {
    const a = await createTask({ title: "a" });
    const b = await createTask({ title: "b", dependsOn: [a.id] });
    await expect(updateTask(a.id, { dependsOn: [b.id] })).rejects.toThrow(/dependency cycle/);
    const tasks = await listTasks();
    expect(tasks.find((t) => t.id === a.id)?.dependsOn).toBeUndefined();
  });

  it("rejects a self dependency", () => {
    const tasks = [{ id: "x", title: "x", status: "pending" as const, created: "", updated: "" }];
    expect(dependencyError(tasks, "x", ["x"])).toMatch(/cannot depend on itself/);
  });

  it("task_update is a no-op when nothing changed", async () => {
    const a = await createTask({ title: "stable" });
    const updatedBefore = a.updated;
    await new Promise((resolve) => setTimeout(resolve, 5));
    const result = await taskUpdateTool.execute({ id: a.id, status: "pending" }, ctx());
    expect(result.isError).toBe(false);
    expect(result.content).toContain("No changes");
    expect((result.metadata as { changed: boolean }).changed).toBe(false);
    const [after] = await listTasks();
    expect(after.updated).toBe(updatedBefore);
  });

  it("task_create and task_update support depends_on and blocks", async () => {
    const a = await taskCreateTool.execute({ title: "parent" }, ctx());
    const aId = (a.metadata as { taskId: string }).taskId;
    const b = await taskCreateTool.execute({ title: "child", depends_on: [aId] }, ctx());
    const bId = (b.metadata as { taskId: string }).taskId;
    expect(b.content).toContain(`depends on ${aId}`);

    const c = await taskCreateTool.execute({ title: "sibling" }, ctx());
    const cId = (c.metadata as { taskId: string }).taskId;
    const blocked = await taskUpdateTool.execute({ id: cId, blocks: [bId] }, ctx());
    expect(blocked.isError).toBe(false);
    const tasks = await listTasks();
    expect(tasks.find((t) => t.id === bId)?.dependsOn?.sort()).toEqual([aId, cId].sort());

    const cycle = await taskUpdateTool.execute({ id: aId, depends_on: [bId] }, ctx());
    expect(cycle.isError).toBe(true);
    expect(cycle.content).toContain("cycle");

    const listed = await taskListTool.execute({}, ctx());
    expect(listed.content).toContain(`depends_on=${aId}`);
  });

  it("applies blocks edits atomically when a later target would create a cycle", async () => {
    const a = await createTask({ title: "a" });
    const b = await createTask({ title: "b" });
    const c = await createTask({ title: "c" });
    await updateTask(a.id, { dependsOn: [b.id] });
    const result = await taskUpdateTool.execute({ id: a.id, blocks: [c.id, b.id] }, ctx());
    expect(result.isError).toBe(true);
    expect(result.content).toContain("cycle");
    const tasks = await listTasks();
    expect(tasks.find((t) => t.id === c.id)?.dependsOn).toBeUndefined();
    expect(tasks.find((t) => t.id === b.id)?.dependsOn).toBeUndefined();
  });
});

describe("task reminders", () => {
  it("reminds after 10 idle turns and throttles to every 10 turns", async () => {
    await createTask({ title: "open work" });
    noteTaskToolActivity();
    for (let turn = 1; turn < 10; turn++) {
      expect(await taskTurnNotices(turn)).toEqual([]);
    }
    const tenth = await taskTurnNotices(10);
    expect(tenth.join("")).toContain("[tasks] 1 open task(s)");
    for (let turn = 11; turn < 20; turn++) {
      expect(await taskTurnNotices(turn)).toEqual([]);
    }
    expect((await taskTurnNotices(20)).join("")).toContain("[tasks]");
  });

  it("nudges for verification after three completed tasks and resets the round", async () => {
    const a = await createTask({ title: "step one" });
    const b = await createTask({ title: "step two" });
    const c = await createTask({ title: "step three" });
    await updateTask(a.id, { status: "done" });
    await updateTask(b.id, { status: "done" });
    await updateTask(c.id, { status: "done" });
    const notices = await taskTurnNotices(1);
    expect(notices.join("")).toMatch(/verification task/);

    // Round reset: three new tasks complete without re-nudging until the
    // next all-done round completes.
    const d = await createTask({ title: "round two a" });
    const e = await createTask({ title: "round two b" });
    noteTaskToolActivity();
    expect(await taskTurnNotices(2)).toEqual([]);
    await updateTask(d.id, { status: "done" });
    await updateTask(e.id, { status: "done" });
    await updateTask(c.id, { status: "done" });
    expect(await taskTurnNotices(3)).toEqual([]);
  });

  it("does not nudge when a completed task is a verification task", async () => {
    const a = await createTask({ title: "implement" });
    const b = await createTask({ title: "write tests" });
    const c = await createTask({ title: "verify build" });
    for (const task of [a, b, c]) await updateTask(task.id, { status: "done" });
    expect(await taskTurnNotices(1)).toEqual([]);
  });

  it("counts idle turns from a fresh process instead of firing immediately", async () => {
    await createTask({ title: "open work" });
    expect(await taskTurnNotices(0)).toEqual([]);
    expect(await taskTurnNotices(5)).toEqual([]);
    expect((await taskTurnNotices(10)).join("")).toContain("[tasks]");
  });

  it("applies a combined depends_on change and new block without a stale-cycle rejection", async () => {
    const a = await createTask({ title: "a" });
    const b = await createTask({ title: "b" });
    const c = await createTask({ title: "c" });
    await updateTask(a.id, { dependsOn: [b.id] });
    const result = await taskUpdateTool.execute({ id: a.id, depends_on: [], blocks: [c.id] }, ctx());
    expect(result.isError).toBe(false);
    const tasks = await listTasks();
    expect(tasks.find((t) => t.id === c.id)?.dependsOn).toEqual([a.id]);
  });

  it("drops references to a deleted task from its dependents", async () => {
    const a = await createTask({ title: "a" });
    const b = await createTask({ title: "b", dependsOn: [a.id] });
    await deleteTask(a.id);
    const tasks = await listTasks();
    expect(tasks.find((t) => t.id === b.id)?.dependsOn).toBeUndefined();
  });

  it("keeps reminder bookkeeping across a process restart", async () => {
    const a = await createTask({ title: "implement" });
    const b = await createTask({ title: "build" });
    const c = await createTask({ title: "ship" });
    for (const task of [a, b, c]) await updateTask(task.id, { status: "done" });
    expect((await taskTurnNotices(1)).join("")).toMatch(/verification task/);

    vi.resetModules();
    const fresh = await import("../tasks.js");
    expect(await fresh.taskTurnNotices(2)).toEqual([]);
    expect(await fresh.taskTurnNotices(12)).toEqual([]);
  });
});
