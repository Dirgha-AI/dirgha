/**
 * Agent bridge wiring: the durable runner is opt-in, the shell tool uses an
 * injected runner when present, and the tool executor threads it through.
 * The default path (no runner) is untouched.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NoopSandbox } from "../../safety/sandbox/noop.js";
import { createToolExecutor } from "../../tools/exec.js";
import { createToolRegistry, type ToolContext } from "../../tools/registry.js";
import { shellTool } from "../../tools/shell.js";
import {
  DURABLE_RUNNER_ENV,
  durableRunnerEnabled,
  getAgentRunner,
  resetAgentRunnerForTests,
  runCommandThroughRunner,
} from "../agent-bridge.js";
import type {
  Runner,
  RunnerCancelResult,
  RunnerCapabilities,
  RunnerEvent,
  RunnerRunInfo,
  RunnerStreamOptions,
  RunnerSubmitRequest,
  RunnerSubmitResult,
} from "../iface.js";

const tmpDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-bridge-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  resetAgentRunnerForTests();
});

class FakeRunner implements Runner {
  readonly submitted: RunnerSubmitRequest[] = [];
  readonly events: RunnerEvent[] = [
    { runId: "run_fake", runKey: "k", seq: 1, type: "run.queued", at: "t", attempt: 1 },
    {
      runId: "run_fake",
      runKey: "k",
      seq: 2,
      type: "run.output",
      at: "t",
      attempt: 1,
      data: { stream: "stdout", text: "hi" },
    },
    {
      runId: "run_fake",
      runKey: "k",
      seq: 3,
      type: "run.succeeded",
      at: "t",
      attempt: 1,
      data: { exitCode: 0 },
    },
  ];

  capabilities(): RunnerCapabilities {
    return {
      adapter: "fake",
      isolationTier: "none",
      platform: process.platform,
      streaming: true,
      cancel: true,
      durable: true,
      fileMaterialization: true,
      worktreeMaterialization: true,
      snapshot: false,
      network: "allow",
      secrets: false,
      maxConcurrency: null,
    };
  }

  async submit(req: RunnerSubmitRequest): Promise<RunnerSubmitResult> {
    this.submitted.push(req);
    return { runId: "run_fake", runKey: req.runKey, deduped: false, status: "queued" };
  }

  async status(): Promise<RunnerRunInfo> {
    return {
      runId: "run_fake",
      runKey: "k",
      status: "succeeded",
      attempt: 1,
      maxAttempts: 1,
      checkpointSeq: 0,
      checkpoint: undefined,
      workspaceId: "default",
      createdAt: "t",
      updatedAt: "t",
    };
  }

  async *stream(_runId: string, _opts?: RunnerStreamOptions): AsyncIterable<RunnerEvent> {
    yield* this.events;
  }

  async cancel(): Promise<RunnerCancelResult> {
    return { cancelled: true, status: "cancelled" };
  }
}

function ctx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    cwd: tempDir(),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    sessionId: "session",
    signal: new AbortController().signal,
    sandbox: null,
    sandboxMode: "off",
    autoApprove: true,
    ...overrides,
  };
}

describe("durable runner flag", () => {
  it("is off unless DIRGHA_DURABLE_RUNNER=1", () => {
    expect(durableRunnerEnabled({})).toBe(false);
    expect(durableRunnerEnabled({ [DURABLE_RUNNER_ENV]: "true" })).toBe(false);
    expect(durableRunnerEnabled({ [DURABLE_RUNNER_ENV]: "1" })).toBe(true);
  });
});

describe("runCommandThroughRunner", () => {
  it("submits once and summarizes streamed events", async () => {
    const runner = new FakeRunner();
    const result = await runCommandThroughRunner(runner, {
      command: ["/bin/sh", "-c", "echo hi"],
      cwd: "/tmp",
      env: { PATH: "/bin" },
      runKey: "key-1",
    });
    expect(runner.submitted).toHaveLength(1);
    expect(runner.submitted[0].runKey).toBe("key-1");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("hi");
    expect(result.status).toBe("succeeded");
  });
});

describe("shell tool consumer", () => {
  it("routes through an injected runner and formats the result", async () => {
    const runner = new FakeRunner();
    const result = await shellTool.execute({ command: "echo hi" }, ctx({ runner }));
    expect(runner.submitted).toHaveLength(1);
    expect(runner.submitted[0].command).toContain("echo hi");
    expect(result.isError).toBe(false);
    expect(result.content).toContain("[runner: durable/succeeded]");
    expect(result.content).toContain("STDOUT:\nhi");
    expect((result.data as { runId?: string }).runId).toBe("run_fake");
  });

  it("keeps the existing path when no runner is present", async () => {
    // No runner: the tool spawns directly. A trivial command proves the
    // branch still works without the runner.
    const result = await shellTool.execute(
      { command: "printf direct" },
      ctx({ sandbox: null, sandboxMode: "off" }),
    );
    expect(result.isError).toBe(false);
    expect(result.content).toContain("direct");
  });
});

describe("tool executor wiring", () => {
  it("threads an injected runner into the tool context", async () => {
    const runner = new FakeRunner();
    const registry = createToolRegistry();
    registry.register(shellTool);
    const executor = createToolExecutor({
      registry,
      cwd: tempDir(),
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      sessionId: "session",
      autoApprove: true,
      runner,
    });
    const result = await executor.execute(
      { id: "call-1", name: "shell", input: { command: "echo hi" } },
      new AbortController().signal,
    );
    expect(runner.submitted).toHaveLength(1);
    expect(result.content).toContain("[runner: durable/succeeded]");
  });
});

describe("getAgentRunner", () => {
  it("runs a command end-to-end through the file journal and in-process adapter", async () => {
    const workspaceRoot = tempDir();
    const runner = await getAgentRunner({
      workspaceRoot,
      env: {},
      sandbox: new NoopSandbox(),
      maxConcurrent: 1,
    });
    const result = await runCommandThroughRunner(runner, {
      command: ["/bin/sh", "-c", "printf hi"],
      cwd: workspaceRoot,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      runKey: "bridge-e2e",
    });
    expect(result.status).toBe("succeeded");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("hi");
    await runner.close?.();
  });
});
