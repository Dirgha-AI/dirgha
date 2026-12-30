/**
 * Background shell tools.
 *
 * `shell_bg` starts a detached process group and returns immediately with a
 * task id and an output file; `shell_bg_status` reports state plus an
 * incremental output tail; `shell_bg_stop` kills the whole process group.
 * A task is only `done` once its process group is empty — a backgrounded
 * grandchild keeps it `lingering` until it exits.
 *
 * Completions are surfaced as a state projection (`done && !delivered &&
 * !consumed`) that the agent loop injects at the next turn boundary, so a
 * missed injection self-heals on the next turn. Tasks are capped (32 active)
 * and output files older than the TTL (24 h) are swept at session start.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Tool, ToolContext } from "./registry.js";
import type { ToolResult } from "../kernel/types.js";
import { isSandboxEnabled, policyFromContext, sandboxRefusal } from "../safety/sandbox/policy.js";

export type BgShellState = "running" | "lingering" | "done" | "failed" | "stopped";

export interface BgShellTaskInfo {
  id: string;
  command: string;
  outputFile: string;
  state: BgShellState;
  exitCode: number | null;
  pid: number | undefined;
  startedAt: string;
  finishedAt?: string;
}

interface BgShellTask extends BgShellTaskInfo {
  sessionId: string;
  delivered: boolean;
  consumed: boolean;
  timeoutMs?: number;
  timer?: ReturnType<typeof setTimeout>;
  lingerTimer?: ReturnType<typeof setInterval>;
  child?: ChildProcess;
  readOffset: number;
}

const MAX_BG_SHELLS = 32;
const MAX_TRACKED_TASKS = 256;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const LINGER_POLL_MS = 50;
const LINGER_MAX_WAIT_MS = 5 * 60 * 1000;
const STATUS_TAIL_BYTES = 8_000;

function defaultBaseDir(): string {
  return process.env.DIRGHA_SHELL_BG_DIR || join(homedir(), ".dirgha", "shell-bg");
}

function safeSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
  if (cleaned.length === 0 || /^\.+$/.test(cleaned)) return "session";
  return cleaned;
}

function processGroupAlive(pid: number): boolean {
  if (process.platform === "win32") return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function killGroup(pid: number, signal: NodeJS.Signals): void {
  if (process.platform === "win32") {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    /* already gone */
  }
}

function exitCodeFor(code: number | null, signal: NodeJS.Signals | null): number | null {
  if (typeof code === "number") return code;
  if (signal === "SIGKILL") return 137;
  if (signal === "SIGTERM") return 143;
  return null;
}

function infoOf(task: BgShellTask): BgShellTaskInfo {
  const { id, command, outputFile, state, exitCode, pid, startedAt, finishedAt } = task;
  return { id, command, outputFile, state, exitCode, pid, startedAt, finishedAt };
}

function isTerminal(state: BgShellState): boolean {
  return state === "done" || state === "failed" || state === "stopped";
}

export interface BgShellManagerOptions {
  baseDir?: string;
  maxActive?: number;
  ttlMs?: number;
  lingerPollMs?: number;
  lingerMaxWaitMs?: number;
}

export class BgShellManager {
  private readonly baseDir: string;
  private readonly maxActive: number;
  private readonly ttlMs: number;
  private readonly lingerPollMs: number;
  private readonly lingerMaxWaitMs: number;
  private readonly tasks = new Map<string, BgShellTask>();
  private sweptSessions = new Set<string>();

  constructor(options: BgShellManagerOptions = {}) {
    this.baseDir = options.baseDir ?? defaultBaseDir();
    this.maxActive = options.maxActive ?? MAX_BG_SHELLS;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.lingerPollMs = options.lingerPollMs ?? LINGER_POLL_MS;
    this.lingerMaxWaitMs = options.lingerMaxWaitMs ?? LINGER_MAX_WAIT_MS;
  }

  trackedCount(): number {
    return this.tasks.size;
  }

  activeCount(): number {
    let active = 0;
    for (const task of this.tasks.values()) {
      if (task.state === "running" || task.state === "lingering") active += 1;
    }
    return active;
  }

  /** Remove output files older than the TTL. Called once per session start. */
  sweep(now = Date.now()): number {
    let removed = 0;
    if (!existsSync(this.baseDir)) return 0;
    for (const entry of readdirSync(this.baseDir)) {
      const sessionDir = join(this.baseDir, entry);
      let stat;
      try {
        stat = statSync(sessionDir);
      } catch {
        continue;
      }
      if (!stat.isDirectory()) continue;
      for (const file of readdirSync(sessionDir)) {
        const path = join(sessionDir, file);
        try {
          const fileStat = statSync(path);
          if (now - fileStat.mtimeMs > this.ttlMs) {
            rmSync(path, { force: true });
            removed += 1;
          }
        } catch {
          /* skip unreadable entries */
        }
      }
      try {
        if (readdirSync(sessionDir).length === 0) rmSync(sessionDir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
    return removed;
  }

  start(options: {
    sessionId: string;
    command: string;
    cwd: string;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
  }): BgShellTaskInfo {
    if (!this.sweptSessions.has(options.sessionId)) {
      this.sweptSessions.add(options.sessionId);
      try {
        this.sweep();
      } catch {
        /* TTL sweep must never block a spawn */
      }
    }
    if (this.activeCount() >= this.maxActive) {
      throw new Error(
        `background shell limit reached (${this.maxActive} active); wait for one to finish or stop it with shell_bg_stop`,
      );
    }
    const dir = join(this.baseDir, safeSegment(options.sessionId));
    mkdirSync(dir, { recursive: true });
    const id = `bg-${randomUUID().slice(0, 8)}`;
    const outputFile = join(dir, `${id}.log`);
    const fd = openSync(outputFile, "a");
    let child: ChildProcess;
    try {
      const cwd = resolve(options.cwd);
      if (process.platform === "win32") {
        child = spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", options.command], {
          cwd,
          detached: true,
          stdio: ["ignore", fd, fd],
          windowsHide: true,
          ...(options.env !== undefined ? { env: options.env } : {}),
        });
      } else {
        child = spawn("/bin/sh", ["-c", options.command], {
          cwd,
          detached: true,
          stdio: ["ignore", fd, fd],
          ...(options.env !== undefined ? { env: options.env } : {}),
        });
      }
    } finally {
      closeSync(fd);
    }
    child.unref();
    const task: BgShellTask = {
      id,
      sessionId: options.sessionId,
      command: options.command,
      outputFile,
      state: "running",
      exitCode: null,
      pid: child.pid,
      startedAt: new Date().toISOString(),
      delivered: false,
      consumed: false,
      readOffset: 0,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      child,
    };
    this.tasks.set(id, task);
    if (task.timeoutMs && task.timeoutMs > 0 && task.pid !== undefined) {
      task.timer = setTimeout(() => {
        if (!task.pid) return;
        task.state = "stopped";
        killGroup(task.pid, "SIGKILL");
      }, task.timeoutMs);
      task.timer.unref?.();
    }
    child.on("exit", (code, signal) => {
      if (task.timer) clearTimeout(task.timer);
      task.exitCode = task.exitCode ?? exitCodeFor(code, signal);
      if (task.state === "stopped") {
        this.finalize(task);
        return;
      }
      if (task.pid !== undefined && processGroupAlive(task.pid)) {
        task.state = "lingering";
        const started = Date.now();
        task.lingerTimer = setInterval(() => {
          if (task.pid === undefined || !processGroupAlive(task.pid)) {
            if (task.lingerTimer) clearInterval(task.lingerTimer);
            task.lingerTimer = undefined;
            if (task.state !== "stopped") {
              task.state = task.exitCode === 0 ? "done" : "failed";
            }
            this.finalize(task);
          } else if (Date.now() - started > this.lingerMaxWaitMs) {
            // Stop waiting on a runaway grandchild: kill the group so the
            // concurrency slot is released instead of lingering forever.
            if (task.lingerTimer) clearInterval(task.lingerTimer);
            task.lingerTimer = undefined;
            if (task.pid !== undefined) killGroup(task.pid, "SIGKILL");
            task.state = "stopped";
            this.finalize(task);
          }
        }, this.lingerPollMs);
        task.lingerTimer.unref?.();
        return;
      }
      task.state = task.exitCode === 0 ? "done" : "failed";
      this.finalize(task);
    });
    child.on("error", () => {
      task.state = "failed";
      task.exitCode = task.exitCode ?? 127;
      this.finalize(task);
    });
    return infoOf(task);
  }

  private finalize(task: BgShellTask): void {
    if (task.timer) clearTimeout(task.timer);
    if (task.lingerTimer) clearInterval(task.lingerTimer);
    task.timer = undefined;
    task.lingerTimer = undefined;
    task.finishedAt = task.finishedAt ?? new Date().toISOString();
    this.prune();
  }

  /** Drop the oldest already-delivered terminal tasks so a long session
   * cannot leak the task map for its whole lifetime. */
  private prune(): void {
    const excess = this.tasks.size - MAX_TRACKED_TASKS;
    if (excess <= 0) return;
    const removable = [...this.tasks.values()]
      .filter(
        (task) =>
          task.state !== "running" &&
          task.state !== "lingering" &&
          (task.consumed || task.delivered),
      )
      .sort((a, b) => (a.finishedAt ?? "").localeCompare(b.finishedAt ?? ""));
    for (const task of removable.slice(0, excess)) this.tasks.delete(task.id);
  }

  private taskFor(sessionId: string, taskId: string): BgShellTask {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`unknown background shell task: ${taskId}`);
    if (task.sessionId !== sessionId) {
      throw new Error(`background shell task ${taskId} belongs to another session`);
    }
    return task;
  }

  /** Read a task's state without consuming its output or notification. */
  peek(sessionId: string, taskId: string): BgShellTaskInfo {
    return infoOf(this.taskFor(sessionId, taskId));
  }

  status(
    sessionId: string,
    taskId: string,
    options: { consume?: boolean; tailBytes?: number } = {},
  ): { info: BgShellTaskInfo; output: string; nextOffset: number; consumed: boolean } {
    const task = this.taskFor(sessionId, taskId);
    const bytes = options.tailBytes ?? STATUS_TAIL_BYTES;
    let raw = "";
    try {
      raw = readFileSync(task.outputFile, "utf8");
    } catch {
      raw = "";
    }
    // Incremental read: return what arrived since the last status call, capping
    // to the newest `bytes` characters; the next call starts at the file end.
    const start = Math.min(task.readOffset, raw.length);
    let tail = raw.slice(start);
    if (tail.length > bytes) tail = tail.slice(tail.length - bytes);
    task.readOffset = raw.length;
    let consumed = false;
    if (isTerminal(task.state) && options.consume !== false) {
      task.consumed = true;
      consumed = true;
    }
    return {
      info: infoOf(task),
      output: tail,
      nextOffset: task.readOffset,
      consumed,
    };
  }

  stop(sessionId: string, taskId: string): BgShellTaskInfo {
    const task = this.taskFor(sessionId, taskId);
    if (isTerminal(task.state) || task.pid === undefined) return infoOf(task);
    task.state = "stopped";
    killGroup(task.pid, "SIGKILL");
    if (task.timer) clearTimeout(task.timer);
    task.timer = undefined;
    task.exitCode = task.exitCode ?? 137;
    return infoOf(task);
  }

  /**
   * Completion notifications as a state projection: terminal, not yet
   * delivered and not already consumed by shell_bg_status.
   */
  drainNotifications(sessionId: string): string[] {
    const out: string[] = [];
    for (const task of this.tasks.values()) {
      if (task.sessionId !== sessionId) continue;
      if (!isTerminal(task.state) || task.delivered || task.consumed) continue;
      task.delivered = true;
      const statusLine =
        task.state === "done" ? "exited 0" : task.state === "stopped" ? "was stopped" : `exited ${task.exitCode ?? "nonzero"}`;
      out.push(
        `[background-shell] ${task.id} ${statusLine}: \`${task.command}\`. ` +
          `Read output with shell_bg_status (file: ${task.outputFile}).`,
      );
    }
    return out;
  }

  reset(): void {
    for (const task of this.tasks.values()) {
      if (task.timer) clearTimeout(task.timer);
      if (task.lingerTimer) clearInterval(task.lingerTimer);
      if (
        (task.state === "running" || task.state === "lingering") &&
        task.pid !== undefined
      ) {
        killGroup(task.pid, "SIGKILL");
      }
    }
    this.tasks.clear();
    this.sweptSessions.clear();
  }
}

export const defaultBgShellManager = new BgShellManager();

export function drainBackgroundShellNotifications(sessionId: string): string[] {
  return defaultBgShellManager.drainNotifications(sessionId);
}

export const shellBgTool: Tool = {
  name: "shell_bg",
  description:
    "Start a shell command in the background (detached process group) and return immediately with a task id and output file. Use shell_bg_status to read output and shell_bg_stop to kill it. A completion notice arrives at the next turn boundary.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "Shell command to run in the background." },
      cwd: { type: "string", description: "Working directory (defaults to the session cwd)." },
      timeoutMs: {
        type: "integer",
        minimum: 1000,
        description: "Optional hard timeout; on expiry the process group is SIGKILLed.",
      },
    },
    required: ["command"],
  },
  requiresApproval: () => true,
  async execute(rawInput: unknown, ctx: ToolContext): Promise<ToolResult> {
    const input = (rawInput ?? {}) as { command?: unknown; cwd?: unknown; timeoutMs?: unknown };
    if (typeof input.command !== "string" || input.command.trim().length === 0) {
      return { content: "command must be a non-empty string", isError: true };
    }
    const cwd = typeof input.cwd === "string" ? resolve(ctx.cwd, input.cwd) : ctx.cwd;
    try {
      const policy = policyFromContext(ctx);
      if (isSandboxEnabled(policy)) {
        return { content: sandboxRefusal(policy, ctx.sandbox), isError: true };
      }
      const info = defaultBgShellManager.start({
        sessionId: ctx.sessionId,
        command: input.command,
        cwd,
        env: ctx.env,
        ...(typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
          ? { timeoutMs: Math.floor(input.timeoutMs) }
          : {}),
      });
      return {
        content:
          `Started background shell ${info.id} (pid ${info.pid ?? "unknown"}).\n` +
          `Output file: ${info.outputFile}\n` +
          `Check with shell_bg_status {"task_id":"${info.id}"}.`,
        isError: false,
        metadata: { taskId: info.id, pid: info.pid, outputFile: info.outputFile, state: info.state },
      };
    } catch (error) {
      return {
        content: error instanceof Error ? error.message : String(error),
        isError: true,
      };
    }
  },
};

export const shellBgStatusTool: Tool = {
  name: "shell_bg_status",
  description:
    "Report a background shell task's state (running, lingering, done, failed, stopped) plus an incremental output tail. Consumes the completion notification for a terminal task.",
  inputSchema: {
    type: "object",
    properties: {
      task_id: { type: "string" },
      tailBytes: { type: "integer", minimum: 1, maximum: 200000 },
    },
    required: ["task_id"],
  },
  async execute(rawInput: unknown, ctx: ToolContext): Promise<ToolResult> {
    const input = (rawInput ?? {}) as { task_id?: unknown; tailBytes?: unknown };
    if (typeof input.task_id !== "string" || input.task_id.length === 0) {
      return { content: "task_id is required", isError: true };
    }
    try {
      const status = defaultBgShellManager.status(ctx.sessionId, input.task_id, {
        ...(typeof input.tailBytes === "number" && Number.isFinite(input.tailBytes)
          ? { tailBytes: Math.floor(input.tailBytes) }
          : {}),
      });
      const { info, output, nextOffset } = status;
      const header =
        `task ${info.id}: state=${info.state}` +
        (info.exitCode !== null ? ` exitCode=${info.exitCode}` : "") +
        ` command=${JSON.stringify(info.command)}\n` +
        `output file: ${info.outputFile} (offset ${nextOffset})\n`;
      return {
        content: `${header}--- output ---\n${output.length > 0 ? output : "(no new output)"}`,
        isError: false,
        metadata: {
          taskId: info.id,
          state: info.state,
          exitCode: info.exitCode,
          outputFile: info.outputFile,
          nextOffset,
          consumed: status.consumed === true ? true : undefined,
        },
      };
    } catch (error) {
      return { content: error instanceof Error ? error.message : String(error), isError: true };
    }
  },
};

export const shellBgStopTool: Tool = {
  name: "shell_bg_stop",
  description: "Stop a background shell task by killing its whole process group.",
  inputSchema: {
    type: "object",
    properties: { task_id: { type: "string" } },
    required: ["task_id"],
  },
  requiresApproval: () => true,
  async execute(rawInput: unknown, ctx: ToolContext): Promise<ToolResult> {
    const input = (rawInput ?? {}) as { task_id?: unknown };
    if (typeof input.task_id !== "string" || input.task_id.length === 0) {
      return { content: "task_id is required", isError: true };
    }
    try {
      const info = defaultBgShellManager.stop(ctx.sessionId, input.task_id);
      return {
        content: `task ${info.id}: state=${info.state} exitCode=${info.exitCode ?? "unknown"}`,
        isError: false,
        metadata: { taskId: info.id, state: info.state, exitCode: info.exitCode },
      };
    } catch (error) {
      return { content: error instanceof Error ? error.message : String(error), isError: true };
    }
  },
};
