import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createLifecycleHookRunner,
  normalizeHookDefinitions,
  resolveHookFailurePolicy,
  type HookDefinition,
  type HooksConfig,
} from "../lifecycle.js";
import { buildAgentHooksFromConfig } from "../config-bridge.js";
import { runAgentLoop } from "../../kernel/agent-loop.js";
import { createEventStream } from "../../kernel/event-stream.js";
import { MockProvider } from "../../__tests__/fixtures/mock-provider.js";
import { MockToolExecutor } from "../../__tests__/fixtures/mock-executor.js";
import { DEFAULT_CONFIG, type DirghaConfig } from "../../cli/config.js";
import { randomUUID } from "node:crypto";

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, "fixtures");
const okFixture = join(fixtures, "hook-ok.mjs");
const failFixture = join(fixtures, "hook-fail.mjs");
const timeoutFixture = join(fixtures, "hook-timeout.mjs");
const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-hooks-"));
  roots.push(dir);
  return dir;
}

function cmd(script: string, log?: string): string {
  return `${process.execPath} ${script}${log ? ` ${log}` : ""}`;
}

function readLines(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe("lifecycle hook config normalization and policy", () => {
  it("flattens canonical and legacy event keys with bounded timeouts", () => {
    const defs = normalizeHookDefinitions({
      session_start: [{ command: "a", timeout: 250 }],
      session_end: [{ command: "b" }],
      turn_end: [{ command: "c" }],
      pre_tool: [{ command: "d", timeoutMs: 9_000_000 }],
      post_tool: [{ command: "e", timeout: -1 }],
      before_turn: [{ command: "legacy-turn" }],
      after_turn: [{ command: "legacy-after-turn" }],
      before_tool_call: [{ command: "legacy-before-tool", matcher: "^shell$" }],
      after_tool_call: [{ command: "legacy-after-tool" }],
      failurePolicy: "warn",
    });
    const bySource = Object.fromEntries(
      defs.map((d) => [d.sourceEvent, d]),
    );
    expect(bySource.session_start.timeoutMs).toBe(250);
    expect(bySource.session_end.timeoutMs).toBe(10_000);
    expect(bySource.turn_end.event).toBe("turn_end");
    expect(bySource.after_turn.event).toBe("turn_end");
    expect(bySource.pre_tool.timeoutMs).toBe(300_000);
    expect(bySource.post_tool.timeoutMs).toBe(10_000);
    expect(bySource.before_tool_call.event).toBe("pre_tool");
    expect(bySource.before_tool_call.matcher).toBe("^shell$");
    expect(bySource.after_tool_call.event).toBe("post_tool");
    expect(bySource.before_turn.event).toBe("turn_start");
    // Empty/invalid commands are dropped.
    expect(
      normalizeHookDefinitions({ pre_tool: [{ command: "   " }] }),
    ).toEqual([]);
  });

  it("resolves failure policy deterministically per profile/event/override", () => {
    expect(
      resolveHookFailurePolicy({ event: "pre_tool", profile: "developer" }),
    ).toBe("fail_closed");
    expect(
      resolveHookFailurePolicy({ event: "post_tool", profile: "developer" }),
    ).toBe("warn");
    expect(
      resolveHookFailurePolicy({
        event: "post_tool",
        profile: "developer",
        configPolicy: "fail_closed",
      }),
    ).toBe("fail_closed");
    expect(
      resolveHookFailurePolicy({
        event: "post_tool",
        profile: "developer",
        configPolicy: "fail_closed",
        entryPolicy: "ignore",
      }),
    ).toBe("ignore");
    for (const profile of ["safe-dev", "team", "enterprise", "robotics"] as const) {
      expect(
        resolveHookFailurePolicy({
          event: "post_tool",
          profile,
          entryPolicy: "ignore",
        }),
      ).toBe("fail_closed");
    }
  });
});

describe("lifecycle hook invocation", () => {
  it("runs a successful pre_tool hook with JSON stdin and audits it", async () => {
    const log = join(tempDir(), "ok.log");
    const audits: Array<Record<string, unknown>> = [];
    const runner = createLifecycleHookRunner({
      hooks: { pre_tool: [{ command: cmd(okFixture, log), timeout: 5_000 }] },
      profile: "developer",
      sessionId: "sess-ok",
      audit: (entry) => {
        audits.push(entry);
      },
    });
    const outcome = await runner.preTool({
      id: "call-1",
      name: "shell",
      input: { cmd: "echo hi" },
    });
    expect(outcome.blocked).toBe(false);
    expect(outcome.results).toHaveLength(1);
    expect(outcome.results[0].ok).toBe(true);
    expect(outcome.results[0].exitCode).toBe(0);

    const payloads = readLines(log);
    expect(payloads).toHaveLength(1);
    expect(payloads[0].event).toBe("pre_tool");
    expect(payloads[0].call).toMatchObject({
      id: "call-1",
      name: "shell",
      input: { cmd: "echo hi" },
    });
    await runner.flush();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      kind: "hook",
      actor: "sess-ok",
      event: "pre_tool",
      outcome: "ok",
      exitCode: 0,
      policy: "fail_closed",
    });
  });

  it("fails closed on a non-zero pre_tool hook and records audit", async () => {
    const log = join(tempDir(), "fail.log");
    const audits: Array<Record<string, unknown>> = [];
    const logs: string[] = [];
    const runner = createLifecycleHookRunner({
      hooks: { pre_tool: [{ command: cmd(failFixture, log) }] },
      profile: "developer",
      sessionId: "sess-fail",
      audit: (entry) => {
        audits.push(entry);
      },
      onLog: (line) => logs.push(line),
    });
    const outcome = await runner.preTool({
      id: "call-2",
      name: "fs_write",
      input: { path: "x" },
    });
    expect(outcome.blocked).toBe(true);
    expect(outcome.reason).toContain("exit 7");
    expect(outcome.reason).toContain("fixture hook failure boom");
    expect(outcome.results[0].timedOut).toBe(false);
    expect(outcome.results[0].exitCode).toBe(7);
    expect(logs.join("\n")).toContain("policy=fail_closed");
    expect(runner.failClosedViolations).toHaveLength(1);
    expect(readLines(log)[0].event).toBe("pre_tool");
    await runner.flush();
    expect(audits[0]).toMatchObject({
      kind: "hook",
      event: "pre_tool",
      outcome: "blocked",
      exitCode: 7,
      policy: "fail_closed",
    });
  });

  it("times out a hanging hook deterministically with exit 124", async () => {
    const audits: Array<Record<string, unknown>> = [];
    const runner = createLifecycleHookRunner({
      hooks: {
        pre_tool: [{ command: cmd(timeoutFixture), timeout: 120 }],
      },
      profile: "developer",
      sessionId: "sess-timeout",
      audit: (entry) => {
        audits.push(entry);
      },
    });
    const started = Date.now();
    const outcome = await runner.preTool({
      id: "call-3",
      name: "shell",
      input: { cmd: "sleep 60" },
    });
    const elapsed = Date.now() - started;
    expect(outcome.blocked).toBe(true);
    expect(outcome.results[0].timedOut).toBe(true);
    expect(outcome.results[0].exitCode).toBe(124);
    expect(outcome.reason).toContain("timeout");
    expect(elapsed).toBeLessThan(3_000);
    await runner.flush();
    expect(audits[0]).toMatchObject({
      kind: "hook",
      event: "pre_tool",
      outcome: "blocked",
      timedOut: true,
      exitCode: 124,
    });
  });

  it("warns (does not block) on developer post_tool failure, but strict profiles fail closed", async () => {
    const warnLogs: string[] = [];
    const warnRunner = createLifecycleHookRunner({
      hooks: { post_tool: [{ command: cmd(failFixture) }] },
      profile: "developer",
      sessionId: "sess-warn",
      onLog: (line) => warnLogs.push(line),
    });
    const warned = await warnRunner.postTool(
      { id: "c1", name: "shell", input: {} },
      { content: "ok" },
    );
    expect(warned.blocked).toBe(false);
    expect(warnLogs.join("\n")).toContain("policy=warn");

    const strictRunner = createLifecycleHookRunner({
      hooks: {
        post_tool: [
          { command: cmd(failFixture), onFailure: "ignore" },
        ],
      },
      profile: "team",
      sessionId: "sess-strict",
    });
    const blocked = await strictRunner.postTool(
      { id: "c2", name: "shell", input: {} },
      { content: "ok" },
    );
    expect(blocked.blocked).toBe(true);
    expect(strictRunner.failClosedViolations).toHaveLength(1);
  });

  it("blocks session_start under fail-closed and respects tool matchers", async () => {
    const log = join(tempDir(), "matcher.log");
    const runner = createLifecycleHookRunner({
      hooks: {
        session_start: [{ command: cmd(failFixture) }],
        pre_tool: [
          { command: cmd(okFixture, log), matcher: "^shell$" },
        ],
      },
      profile: "developer",
      sessionId: "sess-matcher",
    });
    const start = await runner.sessionStart({ cwd: "/tmp" });
    expect(start.blocked).toBe(true);

    const readOutcome = await runner.preTool({
      id: "r1",
      name: "fs_read",
      input: {},
    });
    expect(readOutcome.results).toHaveLength(0);
    const shellOutcome = await runner.preTool({
      id: "s1",
      name: "shell",
      input: {},
    });
    expect(shellOutcome.results).toHaveLength(1);
    expect(readLines(log)).toHaveLength(1);
  });

  it("wires pre_tool/turn_end hooks through buildAgentHooksFromConfig into the agent loop", async () => {
    const log = join(tempDir(), "bridge-ok.log");
    const failLog = join(tempDir(), "bridge-fail.log");
    const config: DirghaConfig = {
      ...structuredClone(DEFAULT_CONFIG),
      hooks: {
        pre_tool: [{ command: cmd(failFixture, failLog) }],
        turn_end: [{ command: cmd(okFixture, log) }],
      },
    };
    const audits: Array<Record<string, unknown>> = [];
    const hooks = buildAgentHooksFromConfig(config, {
      sessionId: "sess-bridge",
      audit: (entry) => {
        audits.push(entry);
      },
    });
    expect(hooks?.beforeToolCall).toBeDefined();
    expect(hooks?.afterTurn).toBeDefined();

    const provider = new MockProvider([
      { type: "tool_use", name: "shell", input: { cmd: "echo nope" } },
      { type: "text", content: "recovered" },
    ]);
    const executor = new MockToolExecutor({ shell: "should not run" });
    const events = createEventStream();
    const collected: Array<{ type: string; isError?: boolean; output?: string }> = [];
    events.subscribe((ev) => {
      if (ev.type === "tool_exec_end") {
        collected.push({
          type: ev.type,
          isError: ev.isError,
          output: ev.output,
        });
      }
    });

    const result = await runAgentLoop({
      sessionId: randomUUID(),
      model: "mock-model",
      messages: [{ role: "user", content: "run shell" }],
      tools: [],
      maxTurns: 4,
      provider,
      toolExecutor: executor,
      events,
      hooks,
    });

    expect(result.stopReason).toBe("end_turn");
    expect(executor.callCountFor("shell")).toBe(0);
    expect(collected).toHaveLength(1);
    expect(collected[0].isError).toBe(true);
    expect(collected[0].output).toContain("hook pre_tool failed");
    expect(collected[0].output).toContain("fixture hook failure boom");
    expect(readLines(failLog)[0].event).toBe("pre_tool");

    const turnLogs = readLines(log);
    expect(turnLogs.length).toBeGreaterThanOrEqual(1);
    expect(turnLogs[0].event).toBe("turn_end");
    // turn_end failure policy default is warn, so audit records ok/warned.
    expect(audits.some((a) => a.event === "turn_end")).toBe(true);
  });
});
