/**
 * Deterministic tests for the MO6 goal-loop slice:
 *   - loop/no-progress detection within configurable N steps
 *   - token/time/step/tool-call caps stop cleanly with a checkpoint
 *   - stall/cap escalation is emitted and state stays resumable
 *   - goal loop wrapper persists state and maps stops to goal status
 */

import { describe, it, expect } from "vitest";
import { runAgentLoop, type AgentLoopConfig } from "../agent-loop.js";
import { runGoalLoop, type GoalLoopState } from "../goal-loop.js";
import { createEventStream } from "../event-stream.js";
import type {
  AgentEvent,
  Message,
  Provider,
  StreamRequest,
  ToolExecutor,
  ToolResult,
} from "../types.js";
import type { Session, SessionEntry } from "../../context/session.js";
import { MockProvider, type ScriptStep } from "../../__tests__/fixtures/mock-provider.js";
import { MockToolExecutor } from "../../__tests__/fixtures/mock-executor.js";

class FakeSession implements Session {
  readonly id: string;
  readonly path = "/tmp/fake-session.jsonl";
  entries: SessionEntry[] = [];
  snapshots: Message[][] = [];

  constructor(id = "test-session") {
    this.id = id;
  }

  async append(entry: SessionEntry): Promise<void> {
    this.entries.push(entry);
  }

  async *replay(): AsyncIterable<SessionEntry> {
    for (const entry of this.entries) yield entry;
  }

  async replayAll(): Promise<SessionEntry[]> {
    return [...this.entries];
  }

  async messages(): Promise<Message[]> {
    return [];
  }

  async getCompactionThreshold(): Promise<string | null> {
    return null;
  }

  async reconcile(): Promise<void> {}

  async writeSnapshot(messages: Message[]): Promise<void> {
    this.snapshots.push([...messages]);
  }

  close(): void {}
}

function collect(events: ReturnType<typeof createEventStream>): AgentEvent[] {
  const out: AgentEvent[] = [];
  events.subscribe((ev) => {
    out.push(ev);
  });
  return out;
}

function repeatedToolScript(count: number, input: Record<string, unknown> = { cmd: "ls" }): ScriptStep[] {
  return Array.from({ length: count }, () => ({
    type: "tool_use" as const,
    name: "shell",
    input,
  }));
}

function baseConfig(provider: Provider, executor: ToolExecutor, session: FakeSession): AgentLoopConfig {
  const events = createEventStream();
  return {
    sessionId: session.id,
    model: "mock-model",
    messages: [{ role: "user", content: "do the task" }],
    tools: [],
    maxTurns: 20,
    provider,
    toolExecutor: executor,
    events,
    session,
  };
}

describe("MO6 loop and no-progress detection", () => {
  it("trips repeated_tool_call within configured N steps and emits escalation", async () => {
    const session = new FakeSession("loop-repeat");
    const provider = new MockProvider(repeatedToolScript(10));
    const executor = new MockToolExecutor({ shell: "ok" });
    const cfg = baseConfig(provider, executor, session);
    const events = collect(cfg.events);
    const escalated: string[] = [];

    const result = await runAgentLoop({
      ...cfg,
      // Exercise the legacy loop guard on its own; the cross-turn repeat
      // guard owns duplicate blocking by default (see repeat-guard tests).
      repeatGuard: "off",
      loopGuard: { maxRepeatedToolCalls: 3 },
      onEscalation: (artifact) => {
        escalated.push(artifact.kind);
      },
    });

    expect(result.stopReason).toBe("loop");
    expect(result.stopDetail?.loopPattern).toBe("repeated_tool_call");
    expect(result.toolCallCount).toBe(3);
    expect(executor.calls).toHaveLength(3);

    const loopEvent = events.find((ev) => ev.type === "loop_detected");
    expect(loopEvent).toMatchObject({
      type: "loop_detected",
      pattern: "repeated_tool_call",
      turnCount: 3,
    });
    const escalationEvent = events.find((ev) => ev.type === "escalation");
    expect(escalationEvent).toBeDefined();
    if (escalationEvent?.type === "escalation") {
      expect(escalationEvent.artifact.kind).toBe("loop");
      expect(escalationEvent.artifact.resumable).toBe(true);
      expect(escalationEvent.artifact.checkpointId).toBe(result.checkpoint?.checkpointId);
    }
    expect(escalated).toEqual(["loop"]);

    // Checkpoint persisted through the session and resumable transcript kept.
    expect(result.checkpoint?.schema).toBe("dirgha.goal-checkpoint/1");
    expect(result.checkpoint?.progress.toolCallCount).toBe(3);
    expect(session.snapshots).toHaveLength(1);
    expect(session.entries.some((e) => e.type === "system" && e.event === "goal_checkpoint")).toBe(true);
    expect(session.entries.some((e) => e.type === "system" && e.event === "escalation")).toBe(true);
    const last = result.messages[result.messages.length - 1];
    expect(last.role).toBe("user");
    expect(Array.isArray(last.content) && last.content.some((p) => p.type === "tool_result")).toBe(true);
  });

  it("trips repeated_error across different tool calls", async () => {
    const session = new FakeSession("loop-error");
    const provider = new MockProvider([
      { type: "tool_use", name: "shell", input: { cmd: "one" } },
      { type: "tool_use", name: "fs_write", input: { path: "two" } },
      { type: "text", content: "done" },
    ]);
    let calls = 0;
    const executor: ToolExecutor = {
      async execute(): Promise<ToolResult> {
        calls += 1;
        return { content: "permission denied: blocked path", isError: true };
      },
    };
    const cfg = baseConfig(provider, executor, session);
    const events = collect(cfg.events);

    const result = await runAgentLoop({
      ...cfg,
      loopGuard: {
        maxIdenticalErrors: 2,
        maxIdenticalRefusals: 5,
        maxIdenticalContentRepeats: 5,
        maxNoProgressTurns: 10,
      },
    });

    expect(result.stopReason).toBe("loop");
    expect(result.stopDetail?.loopPattern).toBe("repeated_error");
    expect(calls).toBe(2);
    expect(events.some((ev) => ev.type === "loop_detected" && ev.pattern === "repeated_error")).toBe(true);
  });

  it("trips no_progress_turns and emits a stall escalation", async () => {
    const session = new FakeSession("loop-noprogress");
    const provider = new MockProvider(
      Array.from({ length: 6 }, (_, i) => ({
        type: "tool_use" as const,
        name: `tool_${i}`,
        input: { attempt: i },
      })),
    );
    let calls = 0;
    const executor: ToolExecutor = {
      async execute(): Promise<ToolResult> {
        calls += 1;
        // Different error text each time so repeated_error does not fire.
        return { content: `distinct failure #${calls}`, isError: true };
      },
    };
    const cfg = baseConfig(provider, executor, session);
    const events = collect(cfg.events);

    const result = await runAgentLoop({
      ...cfg,
      loopGuard: {
        maxNoProgressTurns: 3,
        maxTurnsWithoutProgress: 10,
        maxIdenticalErrors: 10,
        maxIdenticalContentRepeats: 10,
      },
    });

    expect(result.stopReason).toBe("loop");
    expect(result.stopDetail?.loopPattern).toBe("no_progress_turns");
    expect(calls).toBe(3);
    const escalation = events.find((ev) => ev.type === "escalation");
    expect(escalation?.type).toBe("escalation");
    if (escalation?.type === "escalation") {
      expect(escalation.artifact.kind).toBe("stall");
      expect(escalation.artifact.trigger).toBe("no_progress_turns");
    }
  });

  it("does not abort a test-fix-retest loop under default thresholds", async () => {
    const session = new FakeSession("loop-retest");
    const provider = new MockProvider([
      { type: "tool_use", name: "shell", input: { command: "node --test" } },
      { type: "tool_use", name: "fs_edit", input: { path: "a.js", oldString: "x", newString: "y" } },
      { type: "tool_use", name: "shell", input: { command: "node --test" } },
      { type: "tool_use", name: "fs_edit", input: { path: "a.js", oldString: "x", newString: "y" } },
      { type: "tool_use", name: "shell", input: { command: "node --test" } },
      { type: "text", content: "done" },
    ]);
    let failures = 0;
    const executor: ToolExecutor = {
      async execute(call): Promise<ToolResult> {
        if (call.name === "shell") {
          failures += 1;
          return {
            content: `failure #${failures}: assertion ${failures} failed`,
            isError: true,
          };
        }
        return { content: "ok", isError: false };
      },
    };
    const cfg = baseConfig(provider, executor, session);
    const result = await runAgentLoop(cfg);
    expect(result.stopReason).toBe("end_turn");
    expect(failures).toBe(3);
  });

  it("still aborts a true loop with no progress at the default threshold", async () => {
    const session = new FakeSession("loop-true-noprogress");
    const provider = new MockProvider(
      Array.from({ length: 10 }, (_, i) => ({
        type: "tool_use" as const,
        name: `tool_${i}`,
        input: { attempt: i },
      })),
    );
    let calls = 0;
    const executor: ToolExecutor = {
      async execute(): Promise<ToolResult> {
        calls += 1;
        // Distinct tool/args/error text each turn so only no_progress_turns can fire.
        return { content: `distinct failure #${calls}`, isError: true };
      },
    };
    const cfg = baseConfig(provider, executor, session);
    const result = await runAgentLoop(cfg);
    expect(result.stopReason).toBe("loop");
    expect(result.stopDetail?.loopPattern).toBe("no_progress_turns");
    expect(result.toolCallCount).toBe(6);
  });

  it("aborts a repeated failing call at the default refusal threshold even with progress between runs", async () => {
    const session = new FakeSession("loop-true-refusal");
    const steps: ScriptStep[] = [];
    for (let i = 0; i < 8; i++) {
      steps.push({ type: "tool_use", name: "shell", input: { command: "npm test" } });
      steps.push({ type: "tool_use", name: "fs_read", input: { path: "notes.txt" } });
    }
    steps.push({ type: "text", content: "done" });
    const provider = new MockProvider(steps);
    let failures = 0;
    const executor: ToolExecutor = {
      async execute(call): Promise<ToolResult> {
        if (call.name === "shell") {
          failures += 1;
          return { content: `failure #${failures}`, isError: true };
        }
        return { content: "ok", isError: false };
      },
    };
    const cfg = baseConfig(provider, executor, session);
    const result = await runAgentLoop({ ...cfg, repeatGuard: "off" });
    expect(result.stopReason).toBe("loop");
    expect(result.stopDetail?.loopPattern).toBe("repeated_refusal");
    expect(failures).toBe(6);
  });

  it("trips output_stagnation on identical assistant turns", async () => {
    const session = new FakeSession("loop-stagnation");
    const provider = new MockProvider(
      Array.from({ length: 6 }, () => ({
        type: "tool_use" as const,
        id: "same-id",
        name: "shell",
        input: { cmd: "ls" },
      })),
    );
    const executor = new MockToolExecutor({ shell: "ok" });
    const cfg = baseConfig(provider, executor, session);
    const events = collect(cfg.events);

    const result = await runAgentLoop({
      ...cfg,
      loopGuard: { maxTurnsWithoutProgress: 3, maxRepeatedToolCalls: 10 },
    });

    expect(result.stopReason).toBe("loop");
    expect(result.stopDetail?.loopPattern).toBe("output_stagnation");
    const escalation = events.find((ev) => ev.type === "escalation");
    expect(escalation?.type === "escalation" && escalation.artifact.kind).toBe("stall");
  });
});

describe("MO6 caps stop cleanly with checkpoint and escalation", () => {
  it("stops at the tool-call budget cap", async () => {
    const session = new FakeSession("cap-tools");
    const provider = new MockProvider(repeatedToolScript(6));
    const executor = new MockToolExecutor({ shell: "ok" });
    const cfg = baseConfig(provider, executor, session);
    const events = collect(cfg.events);

    const result = await runAgentLoop({ ...cfg, budget: { maxToolCalls: 2 } });

    expect(result.stopReason).toBe("budget");
    expect(result.stopDetail?.cap).toBe("tool_calls");
    expect(result.toolCallCount).toBe(2);
    expect(executor.calls).toHaveLength(2);
    const budgetEvent = events.find((ev) => ev.type === "budget_exceeded");
    expect(budgetEvent).toMatchObject({
      type: "budget_exceeded",
      cap: "tool_calls",
      limit: 2,
      actual: 2,
    });
    expect(result.checkpoint?.reason).toBe("budget");
    expect(result.checkpoint?.trigger).toBe("tool_calls");
    expect(result.escalation?.kind).toBe("cap");
    expect(session.snapshots).toHaveLength(1);
    expect(session.entries.some((e) => e.type === "system" && e.event === "goal_checkpoint")).toBe(true);
    expect(session.entries.some((e) => e.type === "system" && e.event === "escalation")).toBe(true);
    const last = result.messages[result.messages.length - 1];
    expect(last.role).toBe("user");
    expect(Array.isArray(last.content) && last.content.some((p) => p.type === "tool_result")).toBe(true);
  });

  it("stops at the token budget cap before executing pending tools", async () => {
    const session = new FakeSession("cap-tokens");
    const provider = new MockProvider(repeatedToolScript(6));
    const executor = new MockToolExecutor({ shell: "ok" });
    const cfg = baseConfig(provider, executor, session);
    const events = collect(cfg.events);

    const result = await runAgentLoop({ ...cfg, budget: { maxTokens: 2 } });

    expect(result.stopReason).toBe("budget");
    expect(result.stopDetail?.cap).toBe("tokens");
    expect(result.usage.inputTokens + result.usage.outputTokens).toBe(2);
    expect(executor.calls).toHaveLength(0);
    expect(result.escalation?.kind).toBe("cap");
    expect(result.checkpoint?.trigger).toBe("tokens");
    expect(events.some((ev) => ev.type === "budget_exceeded" && ev.cap === "tokens")).toBe(true);
    // Synthetic budget tool result keeps history structurally valid.
    const last = result.messages[result.messages.length - 1];
    expect(last.role).toBe("user");
    if (Array.isArray(last.content)) {
      const part = last.content.find((p) => p.type === "tool_result");
      expect(part && "content" in part ? part.content : "").toContain("[BUDGET]");
    }
  });

  it("stops at the step budget cap", async () => {
    const session = new FakeSession("cap-steps");
    const provider = new MockProvider(repeatedToolScript(6));
    const executor = new MockToolExecutor({ shell: "ok" });
    const cfg = baseConfig(provider, executor, session);

    const result = await runAgentLoop({ ...cfg, budget: { maxSteps: 2 } });

    expect(result.stopReason).toBe("budget");
    expect(result.stopDetail?.cap).toBe("steps");
    expect(result.stepCount).toBe(2);
    expect(result.turnCount).toBe(2);
    expect(executor.calls).toHaveLength(1);
    expect(result.escalation?.kind).toBe("cap");
    expect(session.snapshots).toHaveLength(1);
  });

  it("stops at the wall-clock time cap using an injected fake clock", async () => {
    const session = new FakeSession("cap-time");
    let now = 10_000;
    const baseProvider = new MockProvider(repeatedToolScript(6));
    const provider: Provider = {
      id: baseProvider.id,
      supportsTools: (m) => baseProvider.supportsTools(m),
      supportsThinking: (m) => baseProvider.supportsThinking(m),
      async *stream(req: StreamRequest) {
        now += 100;
        yield* baseProvider.stream(req);
      },
    };
    const executor = new MockToolExecutor({ shell: "ok" });
    const cfg = baseConfig(provider, executor, session);
    const events = collect(cfg.events);

    const result = await runAgentLoop({
      ...cfg,
      clock: () => now,
      budget: { maxWallClockMs: 50 },
    });

    expect(result.stopReason).toBe("budget");
    expect(result.stopDetail?.cap).toBe("time");
    expect(result.checkpoint?.trigger).toBe("time");
    expect(result.escalation?.kind).toBe("cap");
    expect(executor.calls).toHaveLength(0);
    const budgetEvent = events.find((ev) => ev.type === "budget_exceeded");
    expect(budgetEvent).toMatchObject({ cap: "time", limit: 50, actual: 100 });
  });
});

describe("MO6 goal loop wrapper", () => {
  it("completes when the goal check passes and persists goal state", async () => {
    const session = new FakeSession("goal-complete");
    const events = createEventStream();
    const states: GoalLoopState[] = [];

    const out = await runGoalLoop({
      sessionId: session.id,
      objective: "finish the task",
      model: "mock-model",
      tools: [],
      maxTurns: 3,
      provider: new MockProvider([{ type: "text", content: "finished" }]),
      toolExecutor: new MockToolExecutor(),
      events,
      session,
      check: async () => ({ passed: true }),
      onGoalState: (state) => {
        states.push({ ...state });
      },
    });

    expect(out.state.status).toBe("complete");
    expect(out.state.continuations).toBe(1);
    expect(out.result.stopReason).toBe("end_turn");
    expect(states.length).toBeGreaterThanOrEqual(2);
    expect(
      session.entries.some(
        (e) =>
          e.type === "system" &&
          e.event === "goal_state" &&
          (e.data as { status?: string } | undefined)?.status === "complete",
      ),
    ).toBe(true);
  });

  it("maps a cap stop to budget_limited and keeps checkpoint/escalation resumable", async () => {
    const session = new FakeSession("goal-budget");
    const events = createEventStream();
    const collected = collect(events);

    const out = await runGoalLoop({
      sessionId: session.id,
      objective: "do capped work",
      model: "mock-model",
      tools: [],
      maxTurns: 5,
      provider: new MockProvider(repeatedToolScript(6)),
      toolExecutor: new MockToolExecutor({ shell: "ok" }),
      events,
      session,
      budget: { maxToolCalls: 1 },
      check: async () => ({ passed: false, reason: "not done" }),
    });

    expect(out.state.status).toBe("budget_limited");
    expect(out.result.stopReason).toBe("budget");
    expect(out.state.escalation?.kind).toBe("cap");
    expect(out.state.checkpointId).toBeDefined();
    expect(collected.some((ev) => ev.type === "escalation")).toBe(true);
    expect(session.entries.some((e) => e.type === "system" && e.event === "escalation")).toBe(true);

    // Resume from persisted state with a larger budget; the check then passes.
    const resumed = await runGoalLoop({
      sessionId: session.id,
      objective: "do capped work",
      model: "mock-model",
      tools: [],
      maxTurns: 5,
      provider: new MockProvider([{ type: "text", content: "now done" }]),
      toolExecutor: new MockToolExecutor(),
      events: createEventStream(),
      session,
      initialMessages: out.messages,
      resumeState: out.state,
      budget: { maxToolCalls: 5 },
      check: async () => ({ passed: true }),
    });

    expect(resumed.state.status).toBe("complete");
    expect(resumed.state.goalId).toBe(out.state.goalId);
    expect(resumed.state.continuations).toBeGreaterThan(out.state.continuations);
  });

  it("escalates a goal that stalls across continuations", async () => {
    const session = new FakeSession("goal-stall");
    const events = createEventStream();
    const collected = collect(events);

    const out = await runGoalLoop({
      sessionId: session.id,
      objective: "never finishes",
      model: "mock-model",
      tools: [],
      maxTurns: 3,
      provider: new MockProvider([
        { type: "text", content: "still thinking" },
        { type: "text", content: "still thinking" },
        { type: "text", content: "still thinking" },
      ]),
      toolExecutor: new MockToolExecutor(),
      events,
      session,
      maxContinuations: 5,
      stallLimit: 2,
      check: async () => ({ passed: false, reason: "tests still failing" }),
    });

    expect(out.state.status).toBe("blocked");
    expect(out.state.continuations).toBe(2);
    expect(out.state.stalledContinuations).toBe(2);
    const escalation = collected.find((ev) => ev.type === "escalation");
    expect(escalation?.type).toBe("escalation");
    if (escalation?.type === "escalation") {
      expect(escalation.artifact.kind).toBe("stall");
      expect(escalation.artifact.trigger).toBe("no_progress_continuations");
      expect(escalation.artifact.reason).toContain("tests still failing");
    }
    expect(out.state.escalation?.kind).toBe("stall");
    expect(session.snapshots).toHaveLength(1);
  });
});
