/**
 * task-manager.ts — Persistent task/todo tools for the agent.
 *
 * The agent can create, update, list, and delete tasks. Each task has
 * a title, status (pending/in_progress/done/blocked/cancelled), progress
 * percentage, priority, project, and tags. Stored in ~/.dirgha/tasks.json.
 *
 * The TUI's TaskIndicator reads the same file so the user sees live status.
 */

import type { Tool, ToolContext } from "./registry.js";
import type { ToolResult } from "../kernel/types.js";
import {
  createTask,
  updateTask,
  updateTasksBatch,
  listTasks,
  deleteTask,
  getTask,
  dependencyError,
  blockedByTask,
  noteTaskToolActivity,
  taskSummary,
  type TaskStatus,
} from "../context/tasks.js";

const VALID_STATUS: TaskStatus[] = ["pending", "in_progress", "done", "blocked", "cancelled"];

export const taskCreateTool: Tool = {
  name: "task_create",
  description: "Create a new persistent task. The task appears in the TUI task panel. Use this for multi-step goals that need tracking.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", description: "Short task title (required)." },
      description: { type: "string", description: "Optional longer description." },
      priority: { type: "string", enum: ["low", "medium", "high", "critical"], description: "Default: medium." },
      project: { type: "string", description: "Project name for grouping." },
      tags: { type: "array", items: { type: "string" }, description: "Optional tags." },
      depends_on: {
        type: "array",
        items: { type: "string" },
        description: "IDs of tasks that must finish before this one can proceed.",
      },
    },
    required: ["title"],
  },
  async execute(rawInput: unknown, _ctx: ToolContext): Promise<ToolResult> {
    const input = rawInput as {
      title: string;
      description?: string;
      priority?: string;
      project?: string;
      tags?: string[];
      depends_on?: string[];
    };
    noteTaskToolActivity();
    try {
      const task = await createTask({
        title: input.title,
        description: input.description,
        priority: (input.priority as any) ?? "medium",
        project: input.project,
        tags: input.tags,
        ...(Array.isArray(input.depends_on) ? { dependsOn: input.depends_on } : {}),
      });
      const depsNote =
        task.dependsOn && task.dependsOn.length > 0
          ? ` (depends on ${task.dependsOn.join(", ")})`
          : "";
      return {
        isError: false,
        content: `✅ Task created: ${task.id} — "${task.title}"${depsNote}`,
        metadata: { taskId: task.id, task },
      };
    } catch (error) {
      return {
        isError: true,
        content: `❌ ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  },
};

export const taskUpdateTool: Tool = {
  name: "task_update",
  description: "Update a task's status, progress, or other fields. Use this when you make progress on a tracked task.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Task ID (required)." },
      status: { type: "string", enum: VALID_STATUS, description: "New status." },
      progress: { type: "integer", minimum: 0, maximum: 100, description: "Progress percentage 0-100." },
      title: { type: "string" },
      description: { type: "string" },
      depends_on: {
        type: "array",
        items: { type: "string" },
        description: "Replace this task's dependency list (cycle-checked).",
      },
      blocks: {
        type: "array",
        items: { type: "string" },
        description: "Task IDs that should depend on this task.",
      },
    },
    required: ["id"],
  },
  async execute(rawInput: unknown, _ctx: ToolContext): Promise<ToolResult> {
    const input = rawInput as {
      id: string;
      status?: string;
      progress?: number;
      title?: string;
      description?: string;
      depends_on?: string[];
      blocks?: string[];
    };
    noteTaskToolActivity();
    const current = await getTask(input.id);
    if (!current) return { content: `❌ Task "${input.id}" not found.`, isError: true };

    const changes: Record<string, unknown> = {};
    if (input.status !== undefined && input.status !== current.status) changes.status = input.status;
    if (input.progress !== undefined && input.progress !== current.progress) {
      changes.progress = input.progress;
    }
    if (input.title !== undefined && input.title !== current.title) changes.title = input.title;
    if (input.description !== undefined && input.description !== current.description) {
      changes.description = input.description;
    }
    if (Array.isArray(input.depends_on)) {
      const sameDeps =
        JSON.stringify([...input.depends_on].sort()) ===
        JSON.stringify([...(current.dependsOn ?? [])].sort());
      if (!sameDeps) changes.dependsOn = input.depends_on;
    }

    const blockChanges: Array<{ id: string; dependsOn: string[] }> = [];
    if (Array.isArray(input.blocks) && input.blocks.length > 0) {
      const all = await listTasks();
      for (const targetId of input.blocks) {
        const target = all.find((t) => t.id === targetId);
        if (!target) {
          return { content: `❌ Task "${targetId}" not found.`, isError: true };
        }
        if (target.id === input.id) {
          return { content: `❌ A task cannot block itself.`, isError: true };
        }
        const nextDeps = Array.from(new Set([...(target.dependsOn ?? []), input.id]));
        const error = dependencyError(all, target.id, nextDeps);
        if (error) return { content: `❌ ${error}`, isError: true };
        if (nextDeps.length !== (target.dependsOn ?? []).length) {
          blockChanges.push({ id: target.id, dependsOn: nextDeps });
        }
      }
    }

    if (Object.keys(changes).length === 0 && blockChanges.length === 0) {
      return {
        isError: false,
        content: `No changes for task ${input.id}: already ${current.status}` +
          (current.progress !== undefined ? ` (${current.progress}%)` : ""),
        metadata: { task: current, changed: false },
      };
    }

    try {
      const batch: Array<{ id: string; changes: Record<string, unknown> }> = [];
      if (Object.keys(changes).length > 0) batch.push({ id: input.id, changes });
      for (const block of blockChanges) {
        batch.push({ id: block.id, changes: { dependsOn: block.dependsOn } });
      }
      await updateTasksBatch(batch as Parameters<typeof updateTasksBatch>[0]);
    } catch (error) {
      return {
        isError: true,
        content: `❌ ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const updated = await getTask(input.id);
    if (!updated) return { content: `❌ Task "${input.id}" not found.`, isError: true };
    return {
      isError: false,
      content:
        `✅ Task ${updated.id}: ${updated.status}${updated.progress !== undefined ? ` (${updated.progress}%)` : ""}` +
        (updated.dependsOn && updated.dependsOn.length > 0
          ? ` (depends on ${updated.dependsOn.join(", ")})`
          : ""),
      metadata: { task: updated, changed: true, ...(blockChanges.length > 0 ? { blocked: blockChanges.map((b) => b.id) } : {}) },
    };
  },
};

export const taskListTool: Tool = {
  name: "task_list",
  description: "List all tasks, optionally filtered by status.",
  inputSchema: {
    type: "object",
    properties: {
      status: { type: "string", enum: VALID_STATUS, description: "Filter by status." },
    },
  },
  async execute(rawInput: unknown, _ctx: ToolContext): Promise<ToolResult> {
    const input = rawInput as { status?: string };
    noteTaskToolActivity();
    const all = await listTasks();
    const tasks = input.status ? all.filter((t) => t.status === input.status) : all;
    if (tasks.length === 0) return { isError: false, content: "No tasks found." };
    const lines = tasks.map((t) => {
      const icon = t.status === "done" ? "✅" : t.status === "in_progress" ? "🔄" : t.status === "blocked" ? "🚫" : t.status === "cancelled" ? "❌" : "⏳";
      const pct = t.progress !== undefined ? ` ${t.progress}%` : "";
      const deps = t.dependsOn && t.dependsOn.length > 0 ? ` depends_on=${t.dependsOn.join(",")}` : "";
      const blocks = blockedByTask(all, t.id);
      const blocksNote = blocks.length > 0 ? ` blocks=${blocks.join(",")}` : "";
      return `${icon} [${t.id}] ${t.title}${pct} (${t.status})${deps}${blocksNote}`;
    });
    return { isError: false, content: `Tasks (${tasks.length}):\n${lines.join("\n")}` };
  },
};

export const taskDeleteTool: Tool = {
  name: "task_delete",
  description: "Delete a task permanently.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Task ID to delete." },
    },
    required: ["id"],
  },
  async execute(rawInput: unknown, _ctx: ToolContext): Promise<ToolResult> {
    const input = rawInput as { id: string };
    noteTaskToolActivity();
    const ok = await deleteTask(input.id);
    return { isError: !ok, content: ok ? `✅ Task "${input.id}" deleted.` : `❌ Task "${input.id}" not found.` };
  },
};

export const taskSummaryTool: Tool = {
  name: "task_summary",
  description: "Get a summary of all tasks (counts by status).",
  inputSchema: { type: "object", properties: {} },
  async execute(_rawInput: unknown, _ctx: ToolContext): Promise<ToolResult> {
    noteTaskToolActivity();
    const s = await taskSummary();
    return {
      isError: false,
      content: `Tasks: ${s.total} total · ${s.pending} pending · ${s.inProgress} in progress · ${s.done} done · ${s.blocked} blocked`,
      metadata: s,
    };
  },
};
