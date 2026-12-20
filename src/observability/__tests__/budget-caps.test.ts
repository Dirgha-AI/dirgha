/**
 * DI10 — hard budget caps, checkpoints/escalation, offline span emission.
 *
 * Fake usage crosses each cap; the loop must stop at the cap with a named
 * reason and issue no further provider or tool call.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { runAgentLoop } from "../../kernel/agent-loop.js";
import { createEventStream } from "../../kernel/event-stream.js";
import { SessionStore } from "../../context/session.js";
import type {
  AgentEvent,
  Provider,
  StreamRequest,
  ToolCall,
  ToolResult,
  ToolExecutor,
} from "../../kernel/types.js";
import { createCostLedger } from "../ledger.js";
import {
  InMemorySpanExporter,
  attributesToMap,
  createTracer,
} from "../tracer.js";

interface ScriptStep {
  tool?: { name: string; input: Record<string, unknown>; id?: string };
  text?: string;
  usage: { inputTokens: number; outputTokens: number; cachedTokens?: number };
}

class UsageProvider implements Provider {
  readonly id = "anthropic";
  calls = 0;
  private readonly steps: ScriptStep[];

  constructor(steps: ScriptStep[]) {
    this.steps = steps;
  }

  supportsTools(): boolean {
    return true;
  }
  supportsThinking(): boolean {
    return false;
  }

  async *stream(_req: StreamRequest): AsyncIterable<AgentEvent> {
    const step = this.steps[this.calls];
    this.calls += 1;
    if (!step) {
      yield { type: "text_start" };
      yield { type: "text_end" };
      yield { type: "usage", inputTokens: 0, outputTokens: 0 };
      return;
    }
    if (step.tool) {
      const id = step.tool.id ?? `call-${this.calls}`;
      const inputJson = JSON.stringify(step.tool.input);
      yield { type: "toolcall_start", id, name: step.tool.name };
      yield { type: "toolcall_delta", id, deltaJson: inputJson };
      yield { type: "toolcall_end", id, input: step.tool.input };
    } else {
      yield { type: "text_start" };
      if (step.text) yield { type: "text_delta", delta: step.text };
      yield { type: "text_end" };
    }
    yield {
      type: "usage",
      inputTokens: step.usage.inputTokens,
      outputTokens: step.usage.outputTokens,
      ...(step.usage.cachedTokens !== undefined
        ? { cachedTokens: step.usage.cachedTokens }
        : {}),
    };
  }
}

class RecordingExecutor implements ToolExecutor {
  readonly calls: ToolCall[] = [];

  async execute(call: ToolCall): Promise<ToolResult> {
    this.calls.push(call);
    return { content: "ok", isError: false };
  }
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function baseConfig(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: randomUUID(),
    model: "claude-opus-4-7",
    messages: [{ role: "user" as const, content: "go" }],
    tools: [],
    maxTurns: 10,
    events: createEventStream(),
    ...overrides,
  };
}

function collect(events: ReturnType<typeof createEventStream>): AgentEvent[] {
  const out: AgentEvent[] = [];
  events.subscribe((ev) => out.push(ev));
  return out;
}

describe("hard budget caps", () => {
  it("kills a run at the token cap before any tool call or next provider request", async () => {
    const provider = new UsageProvider([
      {
        tool: { name: "fs_read", input: { path: "a" } },
        usage: { inputTokens: 60, outputTokens: 60 },
      },
      { text: "should never be requested", usage: { inputTokens: 1, outputTokens: 1 } },
    ]);
    const executor = new RecordingExecutor();
    const sessionId = randomUUID();
    const dir = mkdtempSync(join(tmpdir(), "dirgha-budget-"));
    tempDirs.push(dir);
    const session = await new SessionStore(dir).create(sessionId);
    const audits: Array<Record<string, unknown>> = [];
    const cfg = baseConfig({
      sessionId,
      provider,
      toolExecutor: executor,
      session,
      budget: { maxTokens: 100 },
      auditSink: (entry: Record<string, unknown>) => {
        audits.push(entry);
      },
    });
    const events = collect(cfg.events);

    const result = await runAgentLoop(cfg);
    session.close();

    expect(result.stopReason).toBe("budget");
    expect(result.budgetExceeded?.cap).toBe("max_tokens");
    expect(result.budgetExceeded?.limit).toBe(100);
    expect(result.budgetExceeded?.used).toBe(120);
    expect(provider.calls).toBe(1);
    expect(executor.calls).toHaveLength(0);
    expect(events.some((e) => e.type === "error" && e.reason === "budget")).toBe(true);

    // Escalation/audit entry.
    expect(audits).toHaveLength(1);
    expect(audits[0]?.kind).toBe("escalation");
    expect(audits[0]?.reason).toBe("budget_cap");
    expect(audits[0]?.cap).toBe("max_tokens");

    // Checkpoint/progress persisted on the session.
    const entries = await session.replayAll();
    const marker = entries.find(
      (e) => e.type === "system" && e.event === "budget_exceeded",
    );
    expect(marker).toBeDefined();
    if (marker && marker.type === "system") {
      expect((marker.data as { cap?: string }).cap).toBe("max_tokens");
    }
  });

  it("kills before the next provider request once the tool-call cap is reached", async () => {
    const provider = new UsageProvider([
      {
        tool: { name: "fs_read", input: { path: "a" }, id: "t1" },
        usage: { inputTokens: 1, outputTokens: 1 },
      },
      {
        tool: { name: "fs_read", input: { path: "b" }, id: "t2" },
        usage: { inputTokens: 1, outputTokens: 1 },
      },
    ]);
    const executor = new RecordingExecutor();
    const audits: Array<Record<string, unknown>> = [];
    const cfg = baseConfig({
      provider,
      toolExecutor: executor,
      budget: { maxToolCalls: 1 },
      auditSink: (entry: Record<string, unknown>) => audits.push(entry),
    });

    const result = await runAgentLoop(cfg);

    expect(result.stopReason).toBe("budget");
    expect(result.budgetExceeded?.cap).toBe("max_tool_calls");
    expect(provider.calls).toBe(1);
    expect(executor.calls).toHaveLength(1);
    expect(audits[0]?.cap).toBe("max_tool_calls");
  });

  it("kills at the sandbox-call cap without a second sandbox tool call", async () => {
    const provider = new UsageProvider([
      {
        tool: { name: "shell", input: { command: "echo 1" }, id: "s1" },
        usage: { inputTokens: 1, outputTokens: 1 },
      },
      {
        tool: { name: "shell", input: { command: "echo 2" }, id: "s2" },
        usage: { inputTokens: 1, outputTokens: 1 },
      },
    ]);
    const executor = new RecordingExecutor();
    const cfg = baseConfig({
      provider,
      toolExecutor: executor,
      budget: { maxSandboxCalls: 1 },
      auditSink: () => {},
    });

    const result = await runAgentLoop(cfg);

    expect(result.stopReason).toBe("budget");
    expect(result.budgetExceeded?.cap).toBe("max_sandbox_calls");
    expect(provider.calls).toBe(1);
    expect(executor.calls.filter((c) => c.name === "shell")).toHaveLength(1);
  });

  it("kills at the cost cap using the cost calculator", async () => {
    const provider = new UsageProvider([
      {
        tool: { name: "fs_read", input: { path: "a" } },
        usage: { inputTokens: 10, outputTokens: 10 },
      },
    ]);
    const executor = new RecordingExecutor();
    const cfg = baseConfig({
      provider,
      toolExecutor: executor,
      costCalculator: () => 1,
      budget: { maxCostUsd: 0.5 },
      auditSink: () => {},
    });

    const result = await runAgentLoop(cfg);

    expect(result.stopReason).toBe("budget");
    expect(result.budgetExceeded?.cap).toBe("max_cost_usd");
    expect(provider.calls).toBe(1);
    expect(executor.calls).toHaveLength(0);
  });

  it("records a ledger entry for the turn even when the cap stops the run", async () => {
    const provider = new UsageProvider([
      {
        tool: { name: "fs_read", input: { path: "a" } },
        usage: { inputTokens: 60, outputTokens: 60 },
      },
    ]);
    const ledger = createCostLedger();
    const cfg = baseConfig({
      provider,
      toolExecutor: new RecordingExecutor(),
      budget: { maxTokens: 100 },
      ledger,
      auditSink: () => {},
    });

    const result = await runAgentLoop(cfg);
    expect(result.stopReason).toBe("budget");
    const entries = ledger.entries();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.inputTokens).toBe(60);
    expect(entries[0]?.outputTokens).toBe(60);
    expect(entries[0]?.costStatus).toBe("estimated");
  });
});

describe("offline OTel-compatible spans", () => {
  it("emits run/turn/provider/tool spans with ids, attrs and timing", async () => {
    const provider = new UsageProvider([
      {
        tool: { name: "fs_read", input: { path: "a" }, id: "t1" },
        usage: { inputTokens: 7, outputTokens: 3 },
      },
      { text: "done", usage: { inputTokens: 2, outputTokens: 4 } },
    ]);
    const exporter = new InMemorySpanExporter();
    const tracer = createTracer({ exporters: [exporter], traceId: "a".repeat(32) });
    const cfg = baseConfig({
      provider,
      toolExecutor: new RecordingExecutor(),
      tracer,
      auditSink: () => {},
    });

    const result = await runAgentLoop(cfg);
    expect(result.stopReason).toBe("end_turn");

    const spans = exporter.spans;
    const byName = (name: string) => spans.filter((s) => s.name === name);
    expect(byName("dirgha.run")).toHaveLength(1);
    expect(byName("dirgha.turn")).toHaveLength(2);
    expect(byName("dirgha.provider.request")).toHaveLength(2);
    expect(byName("dirgha.tool")).toHaveLength(1);

    const run = byName("dirgha.run")[0]!;
    expect(run.traceId).toBe("a".repeat(32));
    expect(run.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(run.parentSpanId).toBeUndefined();
    const runAttrs = attributesToMap(run.attributes);
    expect(runAttrs["gen_ai.system"]).toBe("anthropic");
    expect(runAttrs["gen_ai.request.model"]).toBe("claude-opus-4-7");
    expect(runAttrs["gen_ai.usage.input_tokens"]).toBe(9);
    expect(runAttrs["gen_ai.usage.output_tokens"]).toBe(7);
    expect(runAttrs["dirgha.stop_reason"]).toBe("end_turn");

    const turn = byName("dirgha.turn")[0]!;
    expect(turn.parentSpanId).toBe(run.spanId);
    const providerSpan = byName("dirgha.provider.request")[0]!;
    expect(providerSpan.parentSpanId).toBe(turn.spanId);
    const providerAttrs = attributesToMap(providerSpan.attributes);
    expect(providerAttrs["gen_ai.operation.name"]).toBe("chat");
    expect(providerAttrs["gen_ai.usage.input_tokens"]).toBe(7);
    expect(providerAttrs["gen_ai.usage.output_tokens"]).toBe(3);

    const tool = byName("dirgha.tool")[0]!;
    expect(tool.parentSpanId).toBe(run.spanId);
    const toolAttrs = attributesToMap(tool.attributes);
    expect(toolAttrs["gen_ai.tool.name"]).toBe("fs_read");
    expect(toolAttrs["gen_ai.operation.name"]).toBe("execute_tool");
    expect(toolAttrs["dirgha.tool.is_error"]).toBe(false);

    for (const span of spans) {
      expect(span.traceId).toBe("a".repeat(32));
      expect(span.startTimeUnixNano).toMatch(/^\d+$/);
      expect(span.endTimeUnixNano).toMatch(/^\d+$/);
      expect(BigInt(span.endTimeUnixNano)).toBeGreaterThanOrEqual(
        BigInt(span.startTimeUnixNano),
      );
      expect(span.status.code).toBe("STATUS_CODE_OK");
    }
  });
});
