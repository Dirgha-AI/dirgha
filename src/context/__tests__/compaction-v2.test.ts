import { describe, it, expect, vi } from "vitest";
import {
  buildResumeContext,
  digestToolSchema,
  manualCompact,
  maybeCompact,
} from "../compaction.js";
import {
  createProgressLedger,
  renderProgressLedger,
} from "../progress-ledger.js";
import type {
  AgentEvent,
  Message,
  Provider,
  StreamRequest,
  ToolDefinition,
} from "../../kernel/types.js";
import type { Session } from "../session.js";
import { runAgentLoop } from "../../kernel/agent-loop.js";
import { createEventStream } from "../../kernel/event-stream.js";
import { MockToolExecutor } from "../../__tests__/fixtures/mock-executor.js";

const SNAPSHOT = "<state_snapshot><overall_goal>ship MO2</overall_goal></state_snapshot>";

const tools: ToolDefinition[] = [
  {
    name: "fs_write",
    description: "Write a file",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
    },
  },
];

const ledger = createProgressLedger(
  "sess-mo2",
  {
    goal: "Ship MO2 compaction v2",
    constraints: ["Preserve system prompt", "No prose-only summary"],
    decisions: [{ turn: 1, summary: "Store anchor in progress.json" }],
    artifacts: [
      { path: "src/context/progress-ledger.ts", action: "created", turn: 1 },
    ],
    nextStep: "Run targeted tests",
    openQuestions: ["Should CLI compact rewrite JSONL?"],
  },
  "2026-12-19T00:00:00.000Z",
);

function fakeProvider(...replies: Array<string | Error>): Provider & { calls: number } {
  const provider = {
    calls: 0,
    id: "fake",
    supportsTools: () => true,
    supportsThinking: () => false,
    async *stream() {
      const reply = replies[Math.min(provider.calls, replies.length - 1)];
      provider.calls++;
      if (reply instanceof Error) throw reply;
      yield { type: "text_delta", delta: reply } as AgentEvent;
    },
  };
  return provider as unknown as Provider & { calls: number };
}

function history(turns = 6): Message[] {
  const messages: Message[] = [{ role: "system", content: "you are dirgha" }];
  for (let i = 0; i < turns; i++) {
    messages.push({ role: "user", content: `question ${i} `.repeat(12) });
    messages.push({ role: "assistant", content: `answer ${i} `.repeat(12) });
  }
  return messages;
}

const session = () =>
  ({ append: vi.fn().mockResolvedValue(undefined) }) as unknown as Session & {
    append: ReturnType<typeof vi.fn>;
  };

function expectLedgerInvariants(messages: Message[]) {
  const content = messages
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n");
  for (const needle of [
    "Ship MO2 compaction v2",
    "Preserve system prompt",
    "No prose-only summary",
    "Store anchor in progress.json",
    "src/context/progress-ledger.ts",
    "Run targeted tests",
    "Should CLI compact rewrite JSONL?",
  ]) {
    expect(content).toContain(needle);
  }
  expect(content).toContain("<progress_ledger");
}

describe("compaction v2 invariants", () => {
  it("preserves system prompt, tool schema digest, and anchored ledger at threshold", async () => {
    const messages = history(6);
    const provider = fakeProvider(SNAPSHOT);
    const s = session();
    const toolsBefore = JSON.parse(JSON.stringify(tools));
    const digest = digestToolSchema(tools);

    const result = await maybeCompact(
      messages,
      {
        triggerTokens: 50,
        preserveLastTurns: 2,
        summarizer: provider,
        summaryModel: "gpt-5.4",
        tools,
        ledger,
      },
      s,
    );

    expect(result.compacted).toBe(true);
    expect(result.trigger).toBe("threshold");
    expect(result.tokensBefore).toBeGreaterThan(result.tokensAfter);
    expect(result.tokensSaved).toBe(result.tokensBefore - result.tokensAfter);
    expect(result.messages[0]).toEqual(messages[0]);
    expect(result.toolSchemaDigest).toBe(digest);
    expect(tools).toEqual(toolsBefore);
    expectLedgerInvariants(result.messages);
    expect(String(result.messages[1].content)).toContain(SNAPSHOT);
    expect(String(result.messages[1].content)).toContain(
      renderProgressLedger(ledger),
    );
    expect(s.append).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "compaction",
        trigger: "threshold",
        tokensBefore: result.tokensBefore,
        tokensAfter: result.tokensAfter,
        toolSchemaDigest: digest,
        ledger,
      }),
    );
  });

  it("uses the same contract for overflow compaction", async () => {
    const provider = fakeProvider(SNAPSHOT);
    const result = await maybeCompact(history(5), {
      triggerTokens: 10,
      preserveLastTurns: 2,
      summarizer: provider,
      summaryModel: "gpt-5.4",
      tools,
      ledger,
      mode: "overflow",
    });
    expect(result.compacted).toBe(true);
    expect(result.trigger).toBe("overflow");
    expect(result.messages[0]).toEqual({ role: "system", content: "you are dirgha" });
    expect(result.toolSchemaDigest).toBe(digestToolSchema(tools));
    expectLedgerInvariants(result.messages);
  });

  it("manualCompact forces compaction below threshold with the same contract", async () => {
    const provider = fakeProvider(SNAPSHOT);
    const s = session();
    const result = await manualCompact(
      history(3),
      {
        triggerTokens: 10_000_000,
        preserveLastTurns: 2,
        summarizer: provider,
        summaryModel: "gpt-5.4",
        tools,
        ledger,
      },
      s,
    );
    expect(result.compacted).toBe(true);
    expect(result.trigger).toBe("manual");
    expect(result.messages[0]).toEqual({ role: "system", content: "you are dirgha" });
    expect(result.toolSchemaDigest).toBe(digestToolSchema(tools));
    expectLedgerInvariants(result.messages);
    expect(s.append).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "compaction",
        trigger: "manual",
        ledger,
      }),
    );
  });

  it("fallback still injects the anchored ledger (no prose-only summary)", async () => {
    const provider = fakeProvider(new Error("provider down"));
    const result = await maybeCompact(history(4), {
      triggerTokens: 50,
      preserveLastTurns: 2,
      summarizer: provider,
      summaryModel: "gpt-5.4",
      tools,
      ledger,
    });
    expect(result.compacted).toBe(false);
    expect(result.ledger).toEqual(ledger);
    expect(result.messages[0]).toEqual({ role: "system", content: "you are dirgha" });
    expect(result.toolSchemaDigest).toBe(digestToolSchema(tools));
    expectLedgerInvariants(result.messages);
  });

  it("derives a structured ledger when caller supplies none", async () => {
    const provider = fakeProvider(SNAPSHOT);
    const messages: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "Goal: derived task\nMust keep anchor" },
      { role: "assistant", content: "Decision: use ledger\nNext: verify" },
      { role: "user", content: "question ".repeat(20) },
      { role: "assistant", content: "answer ".repeat(20) },
      { role: "user", content: "final ".repeat(20) },
    ];
    const result = await maybeCompact(messages, {
      triggerTokens: 10,
      preserveLastTurns: 2,
      summarizer: provider,
      summaryModel: "gpt-5.4",
    });
    expect(result.compacted).toBe(true);
    expect(result.ledger).toBeDefined();
    expect(result.ledger!.goal).toBe("derived task");
    expect(String(result.messages[1].content)).toContain("derived task");
    expect(String(result.messages[1].content)).toContain("Must keep anchor");
    expect(String(result.messages[1].content)).toContain("use ledger");
  });
});

describe("fresh-agent resume from summary + ledger alone", () => {
  it("resumes a fixture task with preserved invariants and tool schema", async () => {
    const messages = history(6);
    const compacted = await maybeCompact(messages, {
      triggerTokens: 50,
      preserveLastTurns: 2,
      summarizer: fakeProvider(SNAPSHOT),
      summaryModel: "gpt-5.4",
      tools,
      ledger,
    });
    expect(compacted.compacted).toBe(true);

    // Fresh agent: no access to the original transcript, only summary +
    // anchored ledger + system prompt + tool schema.
    const resume = buildResumeContext({
      systemPrompt: "you are dirgha",
      summary: compacted.summary!,
      ledger: compacted.ledger!,
      tools,
    });
    expect(resume.toolSchemaDigest).toBe(compacted.toolSchemaDigest);
    expectLedgerInvariants(resume.messages);

    const seen: StreamRequest[] = [];
    const provider: Provider = {
      id: "capture",
      supportsTools: () => true,
      supportsThinking: () => false,
      async *stream(req: StreamRequest): AsyncIterable<AgentEvent> {
        seen.push(req);
        yield { type: "text_start" };
        yield { type: "text_delta", delta: "resumed from summary + ledger" };
        yield { type: "text_end" };
        yield { type: "usage", inputTokens: 3, outputTokens: 4 };
      },
    };
    const result = await runAgentLoop({
      sessionId: "sess-mo2",
      model: "mock-model",
      messages: resume.messages,
      tools,
      maxTurns: 2,
      provider,
      toolExecutor: new MockToolExecutor(),
      events: createEventStream(),
    });
    expect(result.stopReason).toBe("end_turn");
    expect(seen).toHaveLength(1);
    expect(seen[0].tools).toEqual(tools);
    expect(seen[0].messages[0]).toEqual({ role: "system", content: "you are dirgha" });
    const sent = JSON.stringify(seen[0].messages);
    expect(sent).toContain(SNAPSHOT);
    expect(sent).toContain("Ship MO2 compaction v2");
    expect(sent).toContain("Preserve system prompt");
    expect(sent).toContain("Store anchor in progress.json");
    expect(sent).toContain("src/context/progress-ledger.ts");
    expect(sent).toContain("Run targeted tests");
  });
});
