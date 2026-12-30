/**
 * Background shell tools.
 *
 * Covers detached spawn, process-group lingering, incremental status tail,
 * completion notification projection, stop, concurrency cap and TTL sweep.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BgShellManager, shellBgStatusTool, shellBgStopTool, shellBgTool } from "../shell-bg.js";
import type { ToolContext } from "../registry.js";

const dirs: string[] = [];
const managers: BgShellManager[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "shell-bg-test-"));
  dirs.push(dir);
  return dir;
}

function manager(overrides: { maxActive?: number; ttlMs?: number } = {}): BgShellManager {
  const m = new BgShellManager({ baseDir: tempDir(), ...overrides });
  managers.push(m);
  return m;
}

async function waitFor(
  predicate: () => boolean,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function ctx(sessionId = "bg-session"): ToolContext {
  return {
    cwd: process.cwd(),
    env: {},
    sessionId,
    signal: new AbortController().signal,
    sandbox: null,
    sandboxMode: "off",
  } as unknown as ToolContext;
}

afterEach(() => {
  while (managers.length > 0) managers.pop()!.reset();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe("BgShellManager", () => {
  it("runs a command detached and reports done with the output file", async () => {
    const m = manager();
    const started = m.start({ sessionId: "s1", command: "printf 'hello-bg'", cwd: process.cwd() });
    expect(started.state).toBe("running");
    await waitFor(() => m.peek("s1", started.id).state === "done", "task done");
    const status = m.status("s1", started.id);
    expect(status.info.exitCode).toBe(0);
    expect(status.output).toContain("hello-bg");
    expect(existsSync(started.outputFile)).toBe(true);
  });

  it("returns incremental output between status calls", async () => {
    const m = manager();
    const started = m.start({
      sessionId: "s1",
      command: "printf 'first'; sleep 0.15; printf 'second'",
      cwd: process.cwd(),
    });
    await waitFor(
      () => existsSync(started.outputFile) && readFileSync(started.outputFile, "utf8").includes("first"),
      "first chunk",
    );
    const mid = m.status("s1", started.id);
    expect(mid.output).toContain("first");
    await waitFor(() => m.peek("s1", started.id).state === "done", "task done");
    const rest = m.status("s1", started.id);
    expect(rest.output).toContain("second");
    expect(rest.output).not.toContain("first");
  });

  it("stays lingering while a backgrounded grandchild is still in the process group", async () => {
    const m = manager();
    const started = m.start({
      sessionId: "s1",
      command: "(sleep 0.5) & echo parent-done",
      cwd: process.cwd(),
    });
    await waitFor(() => m.status("s1", started.id).info.state === "lingering", "lingering state");
    await waitFor(() => m.status("s1", started.id).info.state === "done", "group exit");
    expect(m.status("s1", started.id).info.exitCode).toBe(0);
  });

  it("stops the whole process group", async () => {
    const m = manager();
    const started = m.start({ sessionId: "s1", command: "sleep 30", cwd: process.cwd() });
    expect(m.status("s1", started.id).info.state).toBe("running");
    const stopped = m.stop("s1", started.id);
    expect(stopped.state).toBe("stopped");
    await waitFor(() => m.status("s1", started.id).info.state === "stopped", "stopped state");
    expect(m.activeCount()).toBe(0);
  });

  it("enforces the concurrency cap", async () => {
    const m = manager({ maxActive: 1 });
    const first = m.start({ sessionId: "s1", command: "sleep 5", cwd: process.cwd() });
    expect(() =>
      m.start({ sessionId: "s1", command: "echo over-cap", cwd: process.cwd() }),
    ).toThrow(/limit reached/);
    m.stop("s1", first.id);
  });

  it("delivers a completion notification once and consumes it on status", async () => {
    const m = manager();
    const started = m.start({ sessionId: "s1", command: "printf 'done'", cwd: process.cwd() });
    await waitFor(() => m.status("s1", started.id).info.state === "done", "task done");
    // status() already consumed the terminal task, so no duplicate notice.
    expect(m.drainNotifications("s1")).toEqual([]);

    const second = m.start({ sessionId: "s1", command: "printf 'again'", cwd: process.cwd() });
    await waitFor(() => {
      const notices = m.drainNotifications("s1");
      return notices.some((notice) => notice.includes(second.id));
    }, "completion notification");
    expect(m.drainNotifications("s1")).toEqual([]);
  });

  it("sweeps output files older than the TTL at first spawn", () => {
    const base = tempDir();
    const sessionDir = join(base, "old-session");
    mkdirSync(sessionDir, { recursive: true });
    const oldFile = join(sessionDir, "bg-old.log");
    const freshFile = join(sessionDir, "bg-fresh.log");
    writeFileSync(oldFile, "old");
    writeFileSync(freshFile, "fresh");
    const stale = new Date(Date.now() - 48 * 60 * 60 * 1000);
    utimesSync(oldFile, stale, stale);

    const m = new BgShellManager({ baseDir: base, ttlMs: 24 * 60 * 60 * 1000 });
    managers.push(m);
    expect(m.sweep()).toBe(1);
    expect(readdirSync(sessionDir)).toEqual(["bg-fresh.log"]);

    const started = m.start({ sessionId: "sweep-session", command: "printf ok", cwd: process.cwd() });
    expect(existsSync(started.outputFile)).toBe(true);
  });
});

describe("shell_bg tool surface", () => {
  it("starts, inspects and stops a task through the tool calls", async () => {
    const base = tempDir();
    vi.stubEnv("DIRGHA_SHELL_BG_DIR", base);
    const start = await import("../shell-bg.js");
    const started = await start.shellBgTool.execute(
      { command: "printf 'tool-output'" },
      ctx("tool-session"),
    );
    expect(started.isError).toBe(false);
    const taskId = (started.metadata as { taskId: string }).taskId;
    await waitFor(
      () => start.defaultBgShellManager.status("tool-session", taskId).info.state === "done",
      "tool task done",
    );
    const status = await shellBgStatusTool.execute({ task_id: taskId }, ctx("tool-session"));
    expect(status.isError).toBe(false);
    expect(status.content).toContain("state=done");
    expect(status.content).toContain("tool-output");

    const sleeping = await start.shellBgTool.execute(
      { command: "sleep 30" },
      ctx("tool-session"),
    );
    const sleepId = (sleeping.metadata as { taskId: string }).taskId;
    const stopped = await shellBgStopTool.execute({ task_id: sleepId }, ctx("tool-session"));
    expect(stopped.isError).toBe(false);
    expect(stopped.content).toContain("state=stopped");
    start.defaultBgShellManager.reset();
  });
});

describe("shell_bg resource bounds", () => {
  it("refuses to start when a sandbox policy is enabled", async () => {
    const sandboxed = { ...ctx(), sandboxMode: "strict" } as unknown as ToolContext;
    const result = await shellBgTool.execute({ command: "echo hi" }, sandboxed);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/refused/i);
  });

  it("prunes delivered terminal tasks once the tracked cap is passed", async () => {
    const m = manager({ maxActive: 40 });
    for (let batch = 0; batch < 14; batch += 1) {
      for (let i = 0; i < 20; i += 1) {
        m.start({ sessionId: "bg-prune", command: "true", cwd: process.cwd() });
      }
      await waitFor(() => m.activeCount() === 0, "batch to finish", 15_000);
      m.drainNotifications("bg-prune");
    }
    expect(m.trackedCount()).toBeLessThanOrEqual(256);
  });
});

describe("shell_bg linger bound", () => {
  it("stops waiting on a lingering group once the linger cap elapses", async () => {
    const m = new BgShellManager({ baseDir: tempDir(), lingerPollMs: 10, lingerMaxWaitMs: 40 } as never);
    m.start({
      sessionId: "bg-linger",
      command: "sleep 30 & echo started",
      cwd: process.cwd(),
    });
    await waitFor(() => m.activeCount() === 0, "lingering task to be reaped", 5_000);
    const [notice] = m.drainNotifications("bg-linger");
    expect(notice).toContain("stopped");
  });
});

describe("shell_bg stop on a lingering task", () => {
  it("keeps a stopped lingering task stopped once its group exits", async () => {
    const m = manager();
    const started = m.start({
      sessionId: "bg-linger-stop",
      command: "sleep 5 & echo started",
      cwd: process.cwd(),
    });
    await waitFor(() => m.peek("bg-linger-stop", started.id).state === "lingering", "linger", 5_000);
    m.stop("bg-linger-stop", started.id);
    await waitFor(() => m.activeCount() === 0, "stopped task to settle", 5_000);
    expect(m.peek("bg-linger-stop", started.id).state).toBe("stopped");
    const notice = m.drainNotifications("bg-linger-stop").join("");
    expect(notice).toContain("was stopped");
  });
});
