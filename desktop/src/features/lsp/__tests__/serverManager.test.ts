import { describe, expect, it } from "vitest";

import {
  LspServerManager,
  type LspScheduler,
} from "../serverManager";
import { LspUnavailableError } from "../protocol";
import { createDefaultLspRegistry } from "../registry";
import {
  FakeLspServer,
  type FakeServerProcess,
} from "./fakeLspServer";

const flush = async (): Promise<void> => {
  for (let index = 0; index < 10; index += 1) {
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
  }
};

class ManualScheduler implements LspScheduler {
  now = 0;
  private seq = 0;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();
  readonly delays: number[] = [];

  setTimeout(callback: () => void, ms: number): unknown {
    this.seq += 1;
    this.delays.push(ms);
    this.timers.set(this.seq, { at: this.now + ms, fn: callback });
    return this.seq;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  pending(): number {
    return this.timers.size;
  }

  async runNext(): Promise<void> {
    const earliest = [...this.timers.entries()].sort(
      (left, right) => left[1].at - right[1].at,
    )[0];
    if (!earliest) return;
    this.timers.delete(earliest[0]);
    this.now = earliest[1].at;
    earliest[1].fn();
    await flush();
  }

  async runAll(maxSteps = 12): Promise<void> {
    for (let step = 0; step < maxSteps && this.timers.size > 0; step += 1) {
      await this.runNext();
    }
  }
}

function createManager(
  server: FakeLspServer,
  options: {
    workspaceRoot?: string;
    maxRestarts?: number;
    backoffMs?: number;
    maxBackoffMs?: number;
    scheduler?: LspScheduler;
  } = {},
) {
  return new LspServerManager({
    registry: createDefaultLspRegistry(),
    adapter: server,
    workspaceRoot: options.workspaceRoot ?? "/ws",
    maxRestarts: options.maxRestarts ?? 2,
    backoffMs: options.backoffMs ?? 100,
    maxBackoffMs: options.maxBackoffMs ?? 400,
    scheduler: options.scheduler,
  });
}

describe("LspServerManager", () => {
  it("spawns the configured server argv-only at the workspace root", async () => {
    const server = new FakeLspServer();
    const manager = createManager(server);
    const client = await manager.ensureClient("typescript");
    expect(server.specs).toHaveLength(1);
    expect(server.specs[0]).toEqual({
      command: "typescript-language-server",
      args: ["--stdio"],
      cwd: "/ws",
      env: undefined,
    });
    expect(manager.getState()).toMatchObject({ status: "ready", languageId: "typescript" });
    expect(manager.getState().capabilities).toMatchObject({
      definitionProvider: true,
    });
    // A second request reuses the live client.
    await manager.ensureClient("typescript");
    expect(server.specs).toHaveLength(1);
    expect(client.isInitialized).toBe(true);
    await manager.stop();
    expect(manager.getState()).toMatchObject({ status: "idle" });
  });

  it("refuses unconfigured languages without spawning anything", async () => {
    const server = new FakeLspServer();
    const manager = createManager(server);
    await expect(manager.ensureClient("plaintext")).rejects.toBeInstanceOf(
      LspUnavailableError,
    );
    expect(server.specs).toHaveLength(0);
    expect(manager.getState()).toMatchObject({
      status: "unavailable",
      languageId: "plaintext",
    });
    expect(manager.getState().reason).toContain(
      'No LSP server is configured for "plaintext"',
    );
  });

  it("refuses to run without a workspace root", async () => {
    const server = new FakeLspServer();
    const manager = createManager(server, { workspaceRoot: "  " });
    await expect(manager.ensureClient("typescript")).rejects.toBeInstanceOf(
      LspUnavailableError,
    );
    expect(manager.getState().reason).toContain(
      "No workspace root is available for LSP.",
    );
    expect(server.specs).toHaveLength(0);
  });

  it("reports a failed spawn as unavailable without retrying", async () => {
    const server = new FakeLspServer({
      spawnError: new Error("command not found: unknown-server"),
    });
    const scheduler = new ManualScheduler();
    const manager = createManager(server, { scheduler });
    await expect(manager.ensureClient("typescript")).rejects.toBeInstanceOf(
      LspUnavailableError,
    );
    expect(manager.getState()).toMatchObject({ status: "unavailable" });
    expect(manager.getState().reason).toContain("command not found");
    expect(scheduler.pending()).toBe(0);
  });

  it("reports a failed initialize as unavailable", async () => {
    const server = new FakeLspServer({
      handlers: {
        initialize: () => {
          throw new Error("server misconfigured");
        },
      },
    });
    const scheduler = new ManualScheduler();
    const manager = createManager(server, { scheduler });
    await expect(manager.ensureClient("typescript")).rejects.toBeInstanceOf(
      LspUnavailableError,
    );
    expect(manager.getState()).toMatchObject({ status: "unavailable" });
    expect(manager.getState().reason).toContain("server misconfigured");
    expect(scheduler.pending()).toBe(0);
  });

  it("restarts a crashed server with bounded exponential backoff", async () => {
    const server = new FakeLspServer();
    const scheduler = new ManualScheduler();
    const manager = createManager(server, {
      scheduler,
      backoffMs: 100,
      maxBackoffMs: 400,
      maxRestarts: 2,
    });
    await manager.ensureClient("typescript");
    const first = server.latest as FakeServerProcess;

    first.crash();
    expect(manager.getState()).toMatchObject({ status: "restarting" });
    expect(manager.getState().reason).toContain("crashed");
    await scheduler.runNext();
    expect(manager.getState()).toMatchObject({ status: "ready" });
    expect(server.specs).toHaveLength(2);

    (server.latest as FakeServerProcess).crash();
    await scheduler.runNext();
    expect(manager.getState()).toMatchObject({ status: "ready" });
    expect(server.specs).toHaveLength(3);

    // Budget exhausted: the third crash lands on an explicit unavailable
    // state and no further restart is scheduled.
    (server.latest as FakeServerProcess).crash();
    expect(manager.getState()).toMatchObject({ status: "unavailable" });
    expect(manager.getState().reason).toContain("LSP unavailable after 2 restart attempt(s)");
    expect(scheduler.pending()).toBe(0);
    // Backoff stayed bounded: 100ms then 200ms.
    expect(scheduler.delays).toEqual([100, 200]);
  });

  it("closes the old server when the language changes", async () => {
    const server = new FakeLspServer();
    const manager = createManager(server);
    await manager.ensureClient("typescript");
    const first = server.latest as FakeServerProcess;
    await manager.ensureClient("python");
    expect(server.specs).toHaveLength(2);
    expect(server.specs[1]).toMatchObject({
      command: "pyright-langserver",
      cwd: "/ws",
    });
    expect(manager.getState()).toMatchObject({
      status: "ready",
      languageId: "python",
    });
    expect(first.exited).toBe(true);
    expect(first.notifications.some((n) => n.method === "exit")).toBe(true);
    await manager.stop();
  });
});
