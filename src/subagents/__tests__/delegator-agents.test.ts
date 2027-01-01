/**
 * Named agents, per-agent tool policy, the `subagent` launch permission and
 * the nesting cap of the delegator (parity rows A-01, A-04, A-05, A-08, A-09).
 */
import { afterEach, describe, expect, it } from "vitest";
import { createDefaultGuardFixture, type DefaultGuardFixture } from "../../__tests__/fixtures/guard-default-entrypoint.js";
import { createToolRegistry, type Tool } from "../../tools/registry.js";
import { builtInTools } from "../../tools/index.js";
import type { AgentEvent, Provider, StreamRequest } from "../../kernel/types.js";
import type { CustomAgentDefinition } from "../../agents/definitions.js";
import { DEFAULT_SUBAGENT_DEPTH, SubagentDelegator, subagentDepth } from "../delegator.js";

class RecordingProvider implements Provider {
  readonly id = "recording";
  readonly calls: string[][] = [];

  supportsTools(): boolean {
    return true;
  }

  supportsThinking(): boolean {
    return false;
  }

  async *stream(req: StreamRequest): AsyncIterable<AgentEvent> {
    this.calls.push((req.tools ?? []).map((tool) => tool.name));
    yield { type: "text_start" };
    yield { type: "text_delta", delta: "done" };
    yield { type: "text_end" };
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}

const fixtures: DefaultGuardFixture[] = [];

afterEach(() => {
  while (fixtures.length > 0) fixtures.pop()!.restore();
});

function setup(extra?: { definitions?: CustomAgentDefinition[]; parentSessionId?: string; maxDepth?: number }) {
  const fixture = createDefaultGuardFixture();
  fixtures.push(fixture);
  const provider = new RecordingProvider();
  const registry = createToolRegistry(builtInTools);
  const custom: Tool = {
    name: "net_fetch",
    description: "test-only tool outside the default subagent set",
    inputSchema: { type: "object", properties: {} },
    execute: async () => ({ content: "ok", isError: false }),
  };
  registry.register(custom);
  const taskTool: Tool = {
    name: "task",
    description: "test-only task tool so general and explore can be compared",
    inputSchema: { type: "object", properties: {} },
    execute: async () => ({ content: "ok", isError: false }),
  };
  registry.register(taskTool);
  const delegator = new SubagentDelegator({
    registry,
    provider,
    defaultModel: "mock/model",
    cwd: fixture.cwd,
    parentSessionId: extra?.parentSessionId ?? "root-agent-test",
    agentDefinitions: extra?.definitions ?? [],
    ...(extra?.maxDepth !== undefined ? { maxDepth: extra.maxDepth } : {}),
  });
  return { provider, delegator };
}

describe("named subagent launch", () => {
  it("resolves the built-in explore agent and withholds write tools and task", async () => {
    const { provider, delegator } = setup();
    const result = await delegator.delegate({ prompt: "look around", agent: "explore" });
    expect(result.stopReason).not.toBe("error");
    const tools = provider.calls[0] ?? [];
    expect(tools).toContain("fs_read");
    expect(tools).not.toContain("shell");
    expect(tools).not.toContain("fs_write");
    expect(tools).not.toContain("task");
  });

  it("resolves the built-in general agent with task available", async () => {
    const { provider, delegator } = setup();
    await delegator.delegate({ prompt: "do the task", agent: "general" });
    expect(provider.calls[0]).toContain("task");
  });

  it("refuses an unknown agent name", async () => {
    const { delegator } = setup();
    await expect(delegator.delegate({ prompt: "x", agent: "nope" })).rejects.toThrow(/unknown agent/);
  });

  it("refuses a primary-only agent as a subagent", async () => {
    const { delegator } = setup();
    await expect(delegator.delegate({ prompt: "x", agent: "build" })).rejects.toThrow(/mode primary/);
  });

  it("uses a custom definition's tools, model, prompt and steps", async () => {
    const definition: CustomAgentDefinition = {
      name: "reviewer",
      description: "Read-only review",
      model: "mock/reviewer-model",
      tools: { allow: ["fs_read", "search_grep"], deny: [] },
      steps: 4,
      prompt: "REVIEWER PROMPT",
      path: "/repo/.dirgha/agents/reviewer.md",
      source: "project",
    };
    const { provider, delegator } = setup({ definitions: [definition] });
    const result = await delegator.delegate({ prompt: "review it", agent: "reviewer" });
    expect(result.stopReason).not.toBe("error");
    expect(provider.calls[0]?.sort()).toEqual(["fs_read", "search_grep"]);
  });

  it("a model-supplied toolAllowlist can only narrow the agent's tools", async () => {
    const { provider, delegator } = setup();
    await delegator.delegate({ prompt: "go", agent: "explore", toolAllowlist: ["fs_read", "shell"] });
    const tools = provider.calls[0] ?? [];
    expect(tools).toEqual(["fs_read"]);
  });

  it("a model-supplied toolAllowlist cannot add a tool outside the default set", async () => {
    const { provider, delegator } = setup();
    await delegator.delegate({ prompt: "go", toolAllowlist: ["net_fetch", "fs_read"] });
    const tools = provider.calls[0] ?? [];
    expect(tools).toContain("fs_read");
    expect(tools).not.toContain("net_fetch");
  });

  it("does not hand the child a tool the agent's permissions deny", async () => {
    const definition: CustomAgentDefinition = {
      name: "cautious",
      description: "No shell",
      tools: { allow: ["fs_read", "shell"], deny: [] },
      permissions: { shell: "deny" },
      prompt: "CAUTIOUS PROMPT",
      path: "/repo/.dirgha/agents/cautious.md",
      source: "project",
    };
    const { provider, delegator } = setup({ definitions: [definition] });
    await delegator.delegate({ prompt: "go", agent: "cautious" });
    expect(provider.calls[0]).toEqual(["fs_read"]);
  });

  it("the subagent permission denies launching one agent id", async () => {
    const { delegator } = setup();
    await expect(
      delegator.delegate({
        prompt: "go",
        agent: "explore",
        launcherPermissions: { "subagent.explore": "deny" },
      }),
    ).rejects.toThrow(/subagent permission denies launching/);
  });

  it("the subagent permission allows a non-listed id by default", async () => {
    const { delegator } = setup();
    const result = await delegator.delegate({
      prompt: "go",
      agent: "explore",
      launcherPermissions: { "subagent.general": "deny" },
    });
    expect(result.stopReason).not.toBe("error");
  });
});

describe("subagent nesting depth", () => {
  it("counts the -sub- segments of a session id", () => {
    expect(subagentDepth("root")).toBe(0);
    expect(subagentDepth("root-sub-abc12345")).toBe(1);
    expect(subagentDepth("root-sub-abc12345-sub-def67890")).toBe(2);
    expect(DEFAULT_SUBAGENT_DEPTH).toBe(2);
  });

  it("allows a grandchild and refuses the next level", async () => {
    const allowed = setup({ parentSessionId: "root-sub-abc12345" });
    await expect(allowed.delegator.delegate({ prompt: "deeper" })).resolves.toMatchObject({
      stopReason: expect.anything(),
    });

    const refused = setup({ parentSessionId: "root-sub-abc12345-sub-def67890" });
    await expect(refused.delegator.delegate({ prompt: "too deep" })).rejects.toThrow(/depth limit/);
  });

  it("honours an explicit maxDepth", async () => {
    const { delegator } = setup({ parentSessionId: "root-sub-abc12345", maxDepth: 1 });
    await expect(delegator.delegate({ prompt: "deeper" })).rejects.toThrow(/depth limit/);
  });
});
