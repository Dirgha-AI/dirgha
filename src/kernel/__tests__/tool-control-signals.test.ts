import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { runAgentLoop } from "../agent-loop.js";
import { createEventStream } from "../event-stream.js";
import type { AgentEvent, ToolExecutor, ToolResult } from "../types.js";
import { MockProvider } from "../../__tests__/fixtures/mock-provider.js";

function session() {
  return {
    sessionId: randomUUID(),
    model: "mock-model",
    messages: [{ role: "user" as const, content: "test prompt" }],
    tools: [],
    maxTurns: 4,
    events: createEventStream(),
  };
}

function collect(events: ReturnType<typeof createEventStream>): AgentEvent[] {
  const collected: AgentEvent[] = [];
  events.subscribe((event) => collected.push(event));
  return collected;
}

function executorReturning(result: ToolResult): ToolExecutor {
  return {
    async execute() {
      return result;
    },
  };
}

describe("tool control signals", () => {
  it("suspends on question and resumes with the answer", async () => {
    const state = session();
    const events = collect(state.events);
    const asked: Array<{ question: string; options: readonly string[] }> = [];
    let releaseAnswer!: (answer: string) => void;
    let markAsked!: () => void;
    const answerReady = new Promise<void>((resolve) => {
      markAsked = resolve;
    });
    const answer = new Promise<string>((resolve) => {
      releaseAnswer = resolve;
    });

    const run = runAgentLoop({
      ...state,
      provider: new MockProvider([
        { type: "tool_use", name: "ask_user", input: { question: "Which database?" } },
        { type: "text", content: "used Postgres" },
      ]),
      toolExecutor: executorReturning({
        content: "Which database?",
        isError: false,
        metadata: {
          signal: "question",
          question: "Which database?",
          options: ["Postgres", "SQLite"],
        },
      }),
      askQuestion: async (question, options) => {
        asked.push({ question, options });
        markAsked();
        return answer;
      },
    });

    await Promise.race([
      answerReady,
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("question handler was not called")), 250);
      }),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(asked).toEqual([
      { question: "Which database?", options: ["Postgres", "SQLite"] },
    ]);
    expect(events.filter((event) => event.type === "turn_start")).toHaveLength(1);
    expect(events.some((event) => event.type === "turn_end")).toBe(false);

    releaseAnswer("Postgres");
    const result = await run;

    expect(result.stopReason).toBe("end_turn");
    expect(result.turnCount).toBe(2);
    expect(JSON.stringify(result.messages)).toContain("The user answered: Postgres");
  });

  it("stops resumably when a question has no interactive handler", async () => {
    const state = session();
    const events = collect(state.events);

    const result = await runAgentLoop({
      ...state,
      provider: new MockProvider([
        { type: "tool_use", name: "ask_user", input: { question: "Which database?" } },
        { type: "text", content: "should not continue" },
      ]),
      toolExecutor: executorReturning({
        content: "Which database?",
        isError: false,
        metadata: { signal: "question", question: "Which database?" },
      }),
    });

    expect(result.stopReason).toBe("loop");
    expect(result.turnCount).toBe(1);
    expect(result.stopDetail).toMatchObject({ loopPattern: "question_unanswered" });
    expect(result.checkpoint).toMatchObject({ resumable: true, trigger: "question_unanswered" });
    expect(events).toContainEqual(
      expect.objectContaining({ type: "error", message: expect.stringContaining("no interactive answer handler") }),
    );
    expect(JSON.stringify(result.messages)).not.toContain("should not continue");
  });

  it("stops on doom_loop with a resumable loop error", async () => {
    const state = session();
    const events = collect(state.events);

    const result = await runAgentLoop({
      ...state,
      provider: new MockProvider([
        { type: "tool_use", name: "shell", input: { command: "same command" } },
        { type: "text", content: "should not continue" },
      ]),
      toolExecutor: executorReturning({
        content: "[doom_loop] identical action repeated",
        isError: true,
        metadata: { signal: "doom_loop", reason: "identical action repeated" },
      }),
    });

    expect(result.stopReason).toBe("loop");
    expect(result.turnCount).toBe(1);
    expect(result.stopDetail).toMatchObject({
      loopPattern: "doom_loop",
      trigger: "doom_loop",
      reason: "identical action repeated",
    });
    expect(result.checkpoint).toMatchObject({ resumable: true, trigger: "doom_loop" });
    expect(result.escalation).toMatchObject({ resumable: true, kind: "loop", trigger: "doom_loop" });
    expect(events).toContainEqual(
      expect.objectContaining({ type: "loop_detected", pattern: "doom_loop" }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: "error", message: expect.stringContaining("identical action repeated") }),
    );
    expect(JSON.stringify(result.messages)).not.toContain("should not continue");
  });
});
