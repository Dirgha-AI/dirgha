import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventStream } from "../../kernel/event-stream.js";
import { runAgentLoop } from "../../kernel/agent-loop.js";
import type { AgentEvent, Message, Provider, ToolExecutor } from "../../kernel/types.js";
import { createSessionStore } from "../../context/session.js";
import { persistModelSwitch, lastSessionModel } from "../../context/model-switch.js";
import {
  resolveRoleModel,
  sanitizeRoleModels,
  validateRoleModels,
  type RoleModelMap,
} from "../role-models.js";
import {
  createStepCostLedger,
  defaultStepCostLedgerPath,
  estimateStepCost,
  normalizeStepCost,
  readStepCosts,
  summarizeStepCosts,
} from "../cost-ledger.js";
import { loadConfig } from "../../cli/config.js";
import { createDefaultSlashRegistry } from "../../cli/slash.js";
import { reviewCommand } from "../../cli/slash/review.js";

function makeProvider(
  id: string,
  options: {
    reply?: string;
    inputTokens?: number;
    outputTokens?: number;
    cachedTokens?: number;
    seenModels?: string[];
    seenMessages?: Message[][];
  } = {},
): Provider {
  const reply = options.reply ?? `reply from ${id}`;
  return {
    id,
    supportsTools: () => true,
    supportsThinking: () => false,
    async *stream(req): AsyncIterable<AgentEvent> {
      options.seenModels?.push(req.model);
      options.seenMessages?.push(req.messages.map((m) => ({ ...m })));
      yield { type: "text_delta", delta: reply };
      yield { type: "text_end" };
      yield {
        type: "usage",
        inputTokens: options.inputTokens ?? 100,
        outputTokens: options.outputTokens ?? 20,
        cachedTokens: options.cachedTokens ?? 0,
      };
    },
  };
}

const noopExecutor: ToolExecutor = {
  async execute() {
    return { content: "ok", isError: false };
  },
};

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("AV3 mid-task model switching", () => {
  it("switching model between turns preserves transcript and context", async () => {
    const store = createSessionStore(tempDir("dirgha-av3-session-"));
    const session = await store.create("switch-session");
    const events = createEventStream();
    const seenA: Message[][] = [];
    const seenB: Message[][] = [];
    const providerA = makeProvider("alpha", {
      reply: "first answer",
      seenMessages: seenA,
    });
    const providerB = makeProvider("beta", {
      reply: "second answer",
      seenMessages: seenB,
    });

    await session.append({
      type: "message",
      ts: new Date().toISOString(),
      message: { role: "user", content: "first question" },
    });
    const turn1 = await runAgentLoop({
      sessionId: session.id,
      model: "alpha/model-a",
      messages: [
        { role: "system", content: "be helpful" },
        { role: "user", content: "first question" },
      ],
      tools: [],
      maxTurns: 2,
      provider: providerA,
      toolExecutor: noopExecutor,
      events,
      session,
    });

    // Mid-task switch: persist a model_change entry, transcript untouched.
    const switched = await persistModelSwitch(
      session,
      "alpha/model-a",
      "beta/model-b",
    );
    expect(switched).toBe(true);
    expect(await lastSessionModel(session, "fallback/model")).toBe("beta/model-b");

    await session.append({
      type: "message",
      ts: new Date().toISOString(),
      message: { role: "user", content: "second question" },
    });
    const turn2 = await runAgentLoop({
      sessionId: session.id,
      model: "beta/model-b",
      messages: [...turn1.messages, { role: "user", content: "second question" }],
      tools: [],
      maxTurns: 2,
      provider: providerB,
      toolExecutor: noopExecutor,
      events,
      session,
    });

    expect(turn2.stopReason).toBe("end_turn");
    expect(seenA).toHaveLength(1);
    expect(seenB).toHaveLength(1);
    // Provider B receives the full prior transcript plus the new question.
    const sentToB = seenB[0]!;
    expect(sentToB.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(sentToB[1]!.content).toBe("first question");
    expect(JSON.stringify(sentToB[2]!.content)).toContain("first answer");
    expect(sentToB[3]!.content).toBe("second question");

    const entries = await session.replayAll();
    expect(entries.some((e) => e.type === "model_change" && e.from === "alpha/model-a" && e.to === "beta/model-b")).toBe(true);
    const persisted = await session.messages();
    expect(persisted.some((m) => m.role === "assistant")).toBe(true);
    // Both turns remain in the session transcript.
    expect(persisted.filter((m) => m.role === "user").length).toBe(2);
  });

  it("/model accepts a provider/model id outside the price catalogue", async () => {
    const registry = createDefaultSlashRegistry();
    let model = "base/model";
    const ctx = {
      get model() {
        return model;
      },
      setModel(next: string) {
        model = next;
      },
      sessionId: "s1",
      showHelp: () => "",
      compact: async () => "",
      clear: () => {},
      listSessions: async () => "",
      loadSession: async () => "",
      listSkills: async () => "",
      showCost: () => "",
      exit: () => {},
      getToken: () => null,
      setToken: () => {},
      apiBase: () => "",
      upgradeUrl: () => "",
      status: () => {},
      requestKey: () => {},
      getMode: () => "act",
      setMode: () => {},
      getTheme: () => "readable",
      setTheme: () => {},
      getSandbox: () => "off",
      setSandbox: () => {},
      getSession: () => null,
      getSessionStore: () => null,
      getProvider: () => null,
      getSummaryModel: () => "base/model",
    } as never;
    const result = await registry.dispatch("/model acme/custom-model", ctx as never);
    expect(result.handled).toBe(true);
    expect(model).toBe("acme/custom-model");
    expect(result.output).toMatch(/Model set to acme\/custom-model/);
    expect(result.output).toMatch(/unknown/i);
  });
});

describe("AV3 role-model pairs", () => {
  it("resolves per-role models and falls back to the single model", () => {
    const roleModels: RoleModelMap = {
      planner: "plan/model",
      writer: "write/model",
      reviewer: "review/model",
    };
    expect(resolveRoleModel(roleModels, "base/model", "planner")).toEqual({
      role: "planner",
      model: "plan/model",
      source: "role",
    });
    expect(resolveRoleModel(roleModels, "base/model", "writer")).toEqual({
      role: "writer",
      model: "write/model",
      source: "role",
    });
    expect(resolveRoleModel({ writer: "  " }, "base/model", "writer")).toEqual({
      role: "writer",
      model: "base/model",
      source: "fallback",
    });
    expect(resolveRoleModel(undefined, "base/model", "reviewer")).toEqual({
      role: "reviewer",
      model: "base/model",
      source: "fallback",
    });
  });

  it("agent loop routes the writer role through the role model and emits step_cost", async () => {
    const seenBaseModels: string[] = [];
    const seenWriterModels: string[] = [];
    const baseProvider = makeProvider("base", { seenModels: seenBaseModels });
    const writerProvider = makeProvider("writer", { seenModels: seenWriterModels });
    const events = createEventStream();
    const stepCosts: Array<Extract<AgentEvent, { type: "step_cost" }>> = [];
    events.subscribe((ev) => {
      if (ev.type === "step_cost") stepCosts.push(ev);
    });

    const result = await runAgentLoop({
      sessionId: "role-loop",
      model: "base/model",
      messages: [{ role: "user", content: "write it" }],
      tools: [],
      maxTurns: 2,
      provider: baseProvider,
      providerFactory: (modelId) =>
        modelId === "writer/model" ? writerProvider : baseProvider,
      roleModels: { writer: "writer/model", reviewer: "reviewer/model" },
      role: "writer",
      toolExecutor: noopExecutor,
      events,
    });

    expect(result.stopReason).toBe("end_turn");
    expect(seenWriterModels).toEqual(["writer/model"]);
    expect(seenBaseModels).toEqual([]);
    expect(stepCosts).toHaveLength(1);
    expect(stepCosts[0]).toMatchObject({
      role: "writer",
      model: "writer/model",
      provider: "writer",
      inputTokens: 100,
      outputTokens: 20,
    });
  });

  it("agent loop falls back to the single model when a role is unset", async () => {
    const seenBaseModels: string[] = [];
    const baseProvider = makeProvider("base", { seenModels: seenBaseModels });
    const result = await runAgentLoop({
      sessionId: "role-fallback",
      model: "base/model",
      messages: [{ role: "user", content: "hello" }],
      tools: [],
      maxTurns: 2,
      provider: baseProvider,
      roleModels: {},
      role: "writer",
      toolExecutor: noopExecutor,
      events: createEventStream(),
    });
    expect(result.stopReason).toBe("end_turn");
    expect(seenBaseModels).toEqual(["base/model"]);
  });

  it("/review uses the reviewer role model when configured and falls back otherwise", async () => {
    const seen: Array<{ providerId: string; model: string; messageCount: number }> = [];
    const makeReviewProvider = (id: string): Provider => ({
      id,
      supportsTools: () => false,
      supportsThinking: () => false,
      async *stream(req) {
        seen.push({ providerId: id, model: req.model, messageCount: req.messages.length });
        yield { type: "text_delta", delta: "LGTM with one note" };
        yield { type: "text_end" };
        yield { type: "usage", inputTokens: 42, outputTokens: 7, cachedTokens: 0 };
      },
    });
    const sessionId = `review-session-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const baseCtx = {
      model: "base/model",
      sessionId,
      getSession: () => ({
        messages: async () => [
          { role: "user", content: "implement feature" },
          { role: "assistant", content: "done" },
        ],
      }),
      getProviderForModel: (model: string) =>
        makeReviewProvider(model === "reviewer/model" ? "rev-provider" : "base-provider"),
    };

    const withRole = await reviewCommand.execute([], {
      ...baseCtx,
      getRoleModels: () => ({ reviewer: "reviewer/model" }),
    } as never);
    expect(withRole).toContain("Review (reviewer/model, role=reviewer");
    expect(withRole).toContain("LGTM with one note");
    expect(seen.at(-1)).toEqual({ providerId: "rev-provider", model: "reviewer/model", messageCount: 2 });

    const fallback = await reviewCommand.execute([], {
      ...baseCtx,
      getRoleModels: () => ({}),
    } as never);
    expect(fallback).toContain("Review (base/model, role=fallback");
    expect(seen.at(-1)).toEqual({ providerId: "base-provider", model: "base/model", messageCount: 2 });

    // Both calls recorded reviewer-role ledger rows for this session.
    const rows = (await readStepCosts(defaultStepCostLedgerPath())).filter(
      (r) => r.sessionId === sessionId,
    );
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.role === "reviewer")).toBe(true);
    expect(rows.map((r) => r.model)).toEqual(["reviewer/model", "base/model"]);
  });
});

describe("AV3 per-step cost ledger", () => {
  it("prices known/free models and records unknown pricing honestly", async () => {
    const ledger = createStepCostLedger(join(tempDir("dirgha-av3-ledger-"), "ledger.jsonl"));
    const known = await ledger.record({
      sessionId: "sess-1",
      threadId: "thread-1",
      step: 0,
      role: "writer",
      provider: "anthropic",
      model: "claude-opus-4-7",
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      cachedTokens: 0,
    });
    const free = await ledger.record({
      sessionId: "sess-1",
      threadId: "thread-1",
      step: 1,
      role: "planner",
      provider: "nvidia",
      model: "deepseek-ai/deepseek-v4-pro",
      inputTokens: 500_000,
      outputTokens: 100_000,
    });
    const unknown = await ledger.record({
      sessionId: "sess-1",
      avatarId: "avt_1",
      runId: "arun_1",
      step: 2,
      role: "reviewer",
      provider: "acme",
      model: "acme/mystery-model",
      inputTokens: 250_000,
      outputTokens: 50_000,
    });

    expect(known.costUsd).toBeCloseTo(15 + 7.5, 6);
    expect(known.pricing).toBe("known");
    expect(free.costUsd).toBe(0);
    expect(free.pricing).toBe("free");
    expect(unknown.costUsd).toBeNull();
    expect(unknown.pricing).toBe("unknown");

    const summary = await ledger.summary();
    expect(summary.steps).toBe(3);
    expect(summary.inputTokens).toBe(1_750_000);
    expect(summary.outputTokens).toBe(250_000);
    expect(summary.costUsd).toBeCloseTo(22.5, 6);
    expect(summary.pricedSteps).toBe(2);
    expect(summary.unknownCostSteps).toBe(1);
    expect(summary.byRole.writer?.costUsd).toBeCloseTo(22.5, 6);
    expect(summary.byRole.reviewer?.unknownCostSteps).toBe(1);
    expect(summary.byRole.reviewer?.costUsd).toBe(0);
    expect(summary.byModel["acme/mystery-model"]?.unknownCostSteps).toBe(1);

    // Filters reconcile the avatar/run slice and session slice.
    const byRun = await ledger.summary({ runId: "arun_1" });
    expect(byRun.steps).toBe(1);
    expect(byRun.unknownCostSteps).toBe(1);
    const bySession = await ledger.summary({ sessionId: "sess-1" });
    expect(bySession.steps).toBe(3);

    // Stored rows round-trip and totals equal the sum of stored rows.
    const stored = await ledger.read();
    expect(stored).toHaveLength(3);
    const recomputed = summarizeStepCosts(stored);
    expect(recomputed.inputTokens).toBe(summary.inputTokens);
    expect(recomputed.costUsd).toBeCloseTo(summary.costUsd, 6);
    expect(recomputed.unknownCostSteps).toBe(1);
  });

  it("estimateStepCost and normalizeStepCost never report unknown pricing as free", () => {
    expect(estimateStepCost("unknown-provider", "no-such-model", {
      inputTokens: 100,
      outputTokens: 100,
    })).toEqual({ costUsd: null, pricing: "unknown" });
    const rec = normalizeStepCost({
      provider: "unknown-provider",
      model: "no-such-model",
      inputTokens: 100,
      outputTokens: 100,
    });
    expect(rec.costUsd).toBeNull();
    expect(rec.pricing).toBe("unknown");
    expect(rec.role).toBe("writer");
    expect(rec.sessionId).toBeNull();
  });
});

describe("AV3 roleModels config validation", () => {
  it("validateRoleModels accepts known roles and rejects typos/empty values", () => {
    expect(validateRoleModels({ writer: " a/b ", reviewer: "c/d" })).toEqual({
      ok: true,
      roleModels: { writer: "a/b", reviewer: "c/d" },
    });
    expect(validateRoleModels(undefined)).toEqual({ ok: true, roleModels: {} });
    const bad = validateRoleModels({ review: "a/b", planner: "  ", writer: 7 });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.errors.join("\n")).toMatch(/review/);
      expect(bad.errors.join("\n")).toMatch(/planner/);
      expect(bad.errors.join("\n")).toMatch(/writer/);
    }
    expect(validateRoleModels([]).ok).toBe(false);
  });

  it("loadConfig keeps valid roleModels and drops invalid entries", async () => {
    const cwd = tempDir("dirgha-av3-config-");
    mkdirSync(join(cwd, ".dirgha"), { recursive: true });
    writeFileSync(
      join(cwd, ".dirgha", "config.json"),
      JSON.stringify({
        model: "base/model",
        roleModels: {
          writer: "writer/model",
          reviewer: "reviewer/model",
          planner: "",
          bogus: "nope/model",
        },
      }),
      "utf8",
    );
    const config = await loadConfig(cwd);
    expect(config.model).toBe("base/model");
    expect(config.roleModels).toEqual({
      writer: "writer/model",
      reviewer: "reviewer/model",
    });
    expect(sanitizeRoleModels("not-an-object")).toEqual({});
  });
});
