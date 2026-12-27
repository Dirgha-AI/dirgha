import { afterEach, describe, expect, it } from "vitest";
import {
  createOutputGuardHandler,
  mergeResumedAssistant,
  parseLiteralToolCalls,
  sanitizeOutputText,
  stripLiteralToolCallFrameworks,
} from "../output-guard.js";
import { runAgentLoop } from "../agent-loop.js";
import { createEventStream } from "../event-stream.js";
import type {
  AgentEvent,
  Message,
  Provider,
  StopReason,
  StreamRequest,
} from "../types.js";
import { MockToolExecutor } from "../../__tests__/fixtures/mock-executor.js";

const assistant = (text: string, thinking?: string): Message => ({
  role: "assistant",
  content: [
    ...(thinking ? [{ type: "thinking" as const, text: thinking }] : []),
    ...(text.length > 0 ? [{ type: "text" as const, text }] : []),
  ],
});

const frame = (name: string, args: Record<string, string>): string => {
  const body = Object.entries(args)
    .map(([k, v]) => `<arg_key>${k}</arg_key><arg_value>${v}</arg_value>`)
    .join("\n");
  return `<tool_call>${name}\n${body}</tool_call>`;
};

describe("output guard pure helpers", () => {
  it("sanitises orphan think tags, encoding damage and 7+ newline runs", () => {
    expect(sanitizeOutputText("hello</think> world")).toBe("hello world");
    expect(sanitizeOutputText("<think>keep</think>ok")).toBe("<think>keep</think>ok");
    expect(sanitizeOutputText("a\n\n\n\n\n\n\nb")).toBe("a\nb");
    expect(sanitizeOutputText("a\n\n\n\n\n\nb")).toBe("a\n\n\n\n\n\nb");
    expect(sanitizeOutputText("bad\uFFFDchar")).toBe("badchar");
  });

  it("parses complete literal tool-call frames and leaves text before them", () => {
    const parsed = parseLiteralToolCalls(
      `I will read the file.\n${frame("fs_read", { path: "src/a.ts" })}`,
    );
    expect(parsed.remainder).toBe("I will read the file.");
    expect(parsed.calls).toHaveLength(1);
    expect(parsed.calls[0]).toMatchObject({
      name: "fs_read",
      args: { path: "src/a.ts" },
      complete: true,
    });
  });

  it("marks truncated frames incomplete and strips frames from text", () => {
    const truncated = parseLiteralToolCalls("<tool_call>fs_read<arg_key>path</arg_key>");
    expect(truncated.calls[0]?.complete).toBe(false);
    expect(stripLiteralToolCallFrameworks(`before ${frame("shell", { command: "ls" })} after`)).toBe(
      "before\nafter",
    );
  });

  it("merges resumed visible text ahead of the continuation", () => {
    const merged = mergeResumedAssistant(
      [assistant("part one ")],
      assistant("part two"),
    );
    const text = (merged.content as Array<{ type: string; text?: string }>)
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("");
    expect(text).toBe("part one part two");
  });
});

describe("output guard handler decisions", () => {
  it("rebuilds a complete literal tool-call frame without spending retry budget", () => {
    const guard = createOutputGuardHandler();
    const decision = guard(
      assistant(`Reading now.\n${frame("fs_read", { path: "a.ts" })}`),
      { stopReason: "tool_use", messageLength: 2 },
    );
    expect(decision.retry).toBe(false);
    expect(decision.tag).toBe("toollike-rebuild");
    const parts = decision.message?.content as Array<Record<string, unknown>>;
    expect(parts.some((p) => p.type === "text" && p.text === "Reading now.")).toBe(true);
    expect(parts.find((p) => p.type === "tool_use")).toMatchObject({
      name: "fs_read",
      input: { path: "a.ts" },
    });
  });

  it("retries unparseable tool-like output, then strips on an identical repeat", () => {
    const guard = createOutputGuardHandler();
    const bad = assistant("I will run it: [Tool call: shell]");
    const first = guard(bad, { stopReason: "end_turn", messageLength: 2 });
    expect(first.retry).toBe(true);
    expect(first.tag).toBe("toollike-guided");
    expect(first.retryHint).toContain("structured tool call");

    const second = guard(bad, { stopReason: "end_turn", messageLength: 2 });
    expect(second.retry).toBe(false);
    expect(second.tag).toBe("toollike-similar-stripped");
  });

  it("strips bare literal frames once the toollike budget is spent", () => {
    const guard = createOutputGuardHandler({ budgets: { toollike: 1 } });
    const first = guard(assistant("x <tool_call>broken"), {
      stopReason: "tool_use",
      messageLength: 2,
    });
    expect(first.retry).toBe(true);
    const second = guard(assistant("y <tool_call>broken"), {
      stopReason: "tool_use",
      messageLength: 2,
    });
    expect(second.retry).toBe(false);
    expect(second.tag).toBe("toollike-stripped");
    expect(JSON.stringify(second.message?.content)).not.toContain("tool_call");
  });

  it("guides a premature action stop once, then accepts", () => {
    const guard = createOutputGuardHandler();
    const premature = assistant("Let me check the file:");
    const first = guard(premature, { stopReason: "end_turn", messageLength: 2 });
    expect(first.retry).toBe(true);
    expect(first.tag).toBe("premature-guided");
    expect(first.retryHint).toContain("announced an action");
    const second = guard(premature, { stopReason: "end_turn", messageLength: 2 });
    expect(second.retry).toBe(false);
    expect(second.tag).toBe("premature-exhausted");
  });

  it("walks think-only empty output through guided, silent and placeholder", () => {
    const guard = createOutputGuardHandler();
    const empty = assistant("", "thinking only");
    const first = guard(empty, { stopReason: "end_turn", messageLength: 2 });
    expect(first).toMatchObject({ retry: true, tag: "think-only-guided" });
    const second = guard(empty, { stopReason: "end_turn", messageLength: 2 });
    expect(second).toMatchObject({ retry: true, tag: "think-only-silent" });
    const third = guard(empty, { stopReason: "end_turn", messageLength: 2 });
    expect(third.retry).toBe(false);
    expect(third.tag).toBe("think-only-placeholder");
    expect(JSON.stringify(third.message?.content)).toContain("(no content)");
  });

  it("resumes a length-truncated response with keepThinking and accepts after budget", () => {
    const guard = createOutputGuardHandler();
    const truncated = assistant("partial answer", "some reasoning");
    const first = guard(truncated, { stopReason: "max_tokens", messageLength: 2 });
    expect(first).toMatchObject({ retry: true, tag: "length-resume", keepThinking: true });
    expect(first.retryHint).toContain("Resume directly");
    const second = guard(truncated, { stopReason: "max_tokens", messageLength: 2 });
    expect(second).toMatchObject({ retry: true, tag: "length-resume" });
    const third = guard(truncated, { stopReason: "max_tokens", messageLength: 2 });
    expect(third.retry).toBe(false);
    expect(third.tag).toBe("length-exhausted");
  });

  it("drops runaway thinking on a thinking-only length stop and requests a thinking-off attempt", () => {
    const guard = createOutputGuardHandler();
    const thinkingOnly = assistant("", "runaway reasoning");
    const first = guard(thinkingOnly, { stopReason: "max_tokens", messageLength: 2 });
    expect(first).toMatchObject({ retry: true, tag: "length-thinking-only" });
    expect(first.keepThinking).toBeUndefined();
    const second = guard(thinkingOnly, { stopReason: "max_tokens", messageLength: 2 });
    expect(second).toMatchObject({ retry: true, tag: "length-thinking-only" });
    const third = guard(thinkingOnly, { stopReason: "max_tokens", messageLength: 2 });
    expect(third).toMatchObject({ retry: true, tag: "length-thinking-off", thinkingOff: true });
    const fourth = guard(thinkingOnly, { stopReason: "max_tokens", messageLength: 2 });
    expect(fourth.retry).toBe(false);
    expect(fourth.tag).toBe("length-exhausted-placeholder");
    expect(JSON.stringify(fourth.message?.content)).toContain("(no content)");
  });

  it("detects repeated lines and repeated character runs", () => {
    const guard = createOutputGuardHandler();
    const repeated = assistant(Array.from({ length: 12 }, () => "same line here").join("\n"));
    const lineDecision = guard(repeated, { stopReason: "end_turn", messageLength: 2 });
    expect(lineDecision).toMatchObject({ retry: true, tag: "line-r2-silent" });

    const guard2 = createOutputGuardHandler();
    const chars: Message = {
      role: "assistant",
      content: [
        { type: "text", text: `ok ${"*".repeat(60)}` },
        { type: "tool_use", id: "t1", name: "fs_read", input: { path: "a" } },
      ],
    };
    const charDecision = guard2(chars, { stopReason: "tool_use", messageLength: 2 });
    expect(charDecision).toMatchObject({ retry: true, tag: "repeat-char-guided" });

    const guard3 = createOutputGuardHandler();
    const unitRun = assistant(`ok ${"*".repeat(120)}`);
    const unitDecision = guard3(unitRun, { stopReason: "end_turn", messageLength: 2 });
    expect(unitDecision).toMatchObject({ retry: true, tag: "unit-run-silent" });
  });

  it("observe-only mode reports the hit without retrying or sanitising", () => {
    const guard = createOutputGuardHandler({ observe: true });
    const decision = guard(assistant("Let me check the file:</think>"), {
      stopReason: "end_turn",
      messageLength: 2,
    });
    expect(decision.retry).toBe(false);
    expect(decision.sanitized).toBe(false);
    expect(decision.message).toBeUndefined();
    expect(decision.tag).toBe("premature-guided");
  });

  it("ignores error and aborted stop reasons", () => {
    const guard = createOutputGuardHandler();
    for (const stopReason of ["error", "aborted"] as StopReason[]) {
      const decision = guard(assistant("anything"), { stopReason, messageLength: 2 });
      expect(decision).toMatchObject({ retry: false, tag: "accept", sanitized: false });
    }
  });

  it("resets per-turn budgets when the history length changes", () => {
    const guard = createOutputGuardHandler();
    const premature = assistant("Let me check the file:");
    expect(guard(premature, { stopReason: "end_turn", messageLength: 2 }).retry).toBe(true);
    expect(guard(premature, { stopReason: "end_turn", messageLength: 2 }).retry).toBe(false);
    // New turn (history grew) gets a fresh budget.
    expect(guard(premature, { stopReason: "end_turn", messageLength: 4 }).retry).toBe(true);
  });
});

// ── Agent-loop integration ──────────────────────────────────────────────────

type ScriptedTurn = {
  events: AgentEvent[];
};

function scriptedProvider(turns: ScriptedTurn[]): Provider & { requests: StreamRequest[] } {
  const provider = {
    id: "scripted",
    requests: [] as StreamRequest[],
    supportsTools: () => true,
    supportsThinking: () => true,
    async *stream(req: StreamRequest): AsyncIterable<AgentEvent> {
      provider.requests.push(req);
      const turn = turns[Math.min(provider.requests.length - 1, turns.length - 1)];
      for (const ev of turn?.events ?? []) yield ev;
    },
  };
  return provider as Provider & { requests: StreamRequest[] };
}

function textTurn(text: string, stopReason: StopReason = "end_turn", thinking?: string): ScriptedTurn {
  return {
    events: [
      ...(thinking
        ? ([{ type: "thinking_start" }, { type: "thinking_delta", delta: thinking }, { type: "thinking_end" }] as AgentEvent[])
        : []),
      { type: "text_start" },
      ...(text.length > 0 ? ([{ type: "text_delta", delta: text }] as AgentEvent[]) : []),
      { type: "text_end" },
      { type: "usage", inputTokens: 10, outputTokens: 5 },
      { type: "stop_reason", reason: stopReason },
    ],
  };
}

function collectEvents() {
  const events = createEventStream();
  const seen: AgentEvent[] = [];
  events.subscribe((ev) => {
    seen.push(ev);
  });
  return { events, seen };
}

const savedObserve = process.env.DIRGHA_OUTPUT_GUARD_OBSERVE;
const savedDisable = process.env.DIRGHA_DISABLE_OUTPUT_GUARD;

afterEach(() => {
  if (savedObserve === undefined) delete process.env.DIRGHA_OUTPUT_GUARD_OBSERVE;
  else process.env.DIRGHA_OUTPUT_GUARD_OBSERVE = savedObserve;
  if (savedDisable === undefined) delete process.env.DIRGHA_DISABLE_OUTPUT_GUARD;
  else process.env.DIRGHA_DISABLE_OUTPUT_GUARD = savedDisable;
});

describe("agent loop output-anomaly guard", () => {
  it("rebuilds a literal tool-call frame and executes the tool", async () => {
    const provider = scriptedProvider([
      {
        events: [
          { type: "text_start" },
          { type: "text_delta", delta: `Reading now.\n${frame("fs_read", { path: "a.txt" })}` },
          { type: "text_end" },
          { type: "usage", inputTokens: 10, outputTokens: 5 },
          { type: "stop_reason", reason: "tool_use" },
        ],
      },
      textTurn("done"),
    ]);
    const executor = new MockToolExecutor({ fs_read: "file body" });
    const { events, seen } = collectEvents();
    const result = await runAgentLoop({
      sessionId: "sess-guard-rebuild",
      model: "mock",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "read a.txt" },
      ],
      tools: [],
      maxTurns: 4,
      provider,
      toolExecutor: executor,
      events,
    });
    expect(result.stopReason).toBe("end_turn");
    expect(executor.calls).toHaveLength(1);
    expect(executor.calls[0]).toMatchObject({ name: "fs_read", input: { path: "a.txt" } });
    expect(result.outputAnomalies?.[0]).toMatchObject({
      tag: "toollike-rebuild",
      action: "rebuild",
      retry: false,
    });
    expect(seen.some((e) => e.type === "output_anomaly" && e.tag === "toollike-rebuild")).toBe(true);
    // The rebuilt assistant message carries the structured tool call in history.
    const assistantMsg = result.messages.find(
      (m) => m.role === "assistant" && Array.isArray(m.content) && m.content.some((p) => p.type === "tool_use"),
    );
    expect(assistantMsg).toBeDefined();
  });

  it("retries a premature stop with a hint and commits only the accepted message", async () => {
    const provider = scriptedProvider([
      textTurn("Let me check the file:"),
      textTurn("The file is fine."),
    ]);
    const { events, seen } = collectEvents();
    const result = await runAgentLoop({
      sessionId: "sess-guard-premature",
      model: "mock",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "check the file" },
      ],
      tools: [],
      maxTurns: 3,
      provider,
      toolExecutor: new MockToolExecutor(),
      events,
    });
    expect(result.stopReason).toBe("end_turn");
    expect(provider.requests).toHaveLength(2);
    const retryRequest = JSON.stringify(provider.requests[1]?.messages ?? []);
    expect(retryRequest).toContain("announced an action");
    expect(retryRequest).toContain("Let me check the file:");
    // The discarded attempt never enters durable history.
    const assistantTexts = result.messages
      .filter((m) => m.role === "assistant")
      .map((m) => JSON.stringify(m.content));
    expect(assistantTexts.some((t) => t.includes("Let me check the file:"))).toBe(false);
    expect(assistantTexts.some((t) => t.includes("The file is fine."))).toBe(true);
    expect(result.outputAnomalies).toHaveLength(1);
    expect(result.outputAnomalies?.[0]).toMatchObject({
      tag: "premature-guided",
      action: "retry",
      retry: true,
    });
    expect(seen.some((e) => e.type === "output_anomaly" && e.retry === true)).toBe(true);
  });

  it("continues a length-truncated response and merges the visible text", async () => {
    const provider = scriptedProvider([
      textTurn("part one ", "max_tokens", "some reasoning"),
      textTurn("part two", "end_turn"),
    ]);
    const { events } = collectEvents();
    const result = await runAgentLoop({
      sessionId: "sess-guard-length",
      model: "mock",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "write a long answer" },
      ],
      tools: [],
      maxTurns: 3,
      provider,
      toolExecutor: new MockToolExecutor(),
      events,
    });
    expect(result.stopReason).toBe("end_turn");
    expect(provider.requests).toHaveLength(2);
    const retryRequest = JSON.stringify(provider.requests[1]?.messages ?? []);
    expect(retryRequest).toContain("Resume directly");
    expect(retryRequest).toContain("part one");
    const finalAssistant = [...result.messages].reverse().find((m) => m.role === "assistant");
    const finalText = JSON.stringify(finalAssistant?.content);
    expect(finalText).toContain("part one");
    expect(finalText).toContain("part two");
    expect(result.outputAnomalies?.[0]).toMatchObject({
      tag: "length-resume",
      action: "retry",
      stopReason: "max_tokens",
    });
  });

  it("sanitises text in place and records the decision", async () => {
    const provider = scriptedProvider([
      textTurn("hello</think>\n\n\n\n\n\n\n\nworld"),
    ]);
    const { events } = collectEvents();
    const result = await runAgentLoop({
      sessionId: "sess-guard-sanitize",
      model: "mock",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "say hello" },
      ],
      tools: [],
      maxTurns: 2,
      provider,
      toolExecutor: new MockToolExecutor(),
      events,
    });
    expect(provider.requests).toHaveLength(1);
    const finalAssistant = [...result.messages].reverse().find((m) => m.role === "assistant");
    expect(JSON.stringify(finalAssistant?.content)).toContain("hello\\nworld");
    expect(result.outputAnomalies?.[0]).toMatchObject({
      tag: "accept",
      sanitized: true,
    });
  });

  it("observe-only mode does not retry or sanitise", async () => {
    process.env.DIRGHA_OUTPUT_GUARD_OBSERVE = "1";
    const provider = scriptedProvider([textTurn("Let me check the file:")]);
    const { events } = collectEvents();
    const result = await runAgentLoop({
      sessionId: "sess-guard-observe",
      model: "mock",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "check" },
      ],
      tools: [],
      maxTurns: 2,
      provider,
      toolExecutor: new MockToolExecutor(),
      events,
    });
    expect(provider.requests).toHaveLength(1);
    expect(result.outputAnomalies?.[0]).toMatchObject({
      tag: "premature-guided",
      retry: false,
    });
    const finalAssistant = [...result.messages].reverse().find((m) => m.role === "assistant");
    expect(JSON.stringify(finalAssistant?.content)).toContain("Let me check the file:");
  });

  it("can be disabled per run with outputGuard: false", async () => {
    const provider = scriptedProvider([textTurn("Let me check the file:")]);
    const { events } = collectEvents();
    const result = await runAgentLoop({
      sessionId: "sess-guard-off",
      model: "mock",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "check" },
      ],
      tools: [],
      maxTurns: 2,
      provider,
      toolExecutor: new MockToolExecutor(),
      events,
      outputGuard: false,
    });
    expect(provider.requests).toHaveLength(1);
    expect(result.outputAnomalies).toBeUndefined();
  });
});
