import { describe, expect, it } from "vitest";
import { createTaskTool } from "../task.js";
import type { SubagentDelegator, SubagentRequest } from "../../subagents/delegator.js";
import type { ToolContext } from "../registry.js";

describe("task tool", () => {
  it("offers a named agent parameter in its schema", () => {
    const tool = createTaskTool({} as unknown as SubagentDelegator);
    const properties = (tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
    expect(properties["agent"]).toMatchObject({ type: "string" });
  });

  it("passes the named agent through to the delegator", async () => {
    const calls: SubagentRequest[] = [];
    const delegator = {
      delegate: async (req: SubagentRequest) => {
        calls.push(req);
        return {
          output: "found it",
          usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0, costUsd: 0 },
          transcript: [],
          stopReason: "end_turn",
          sessionId: "child-1",
        };
      },
    } as unknown as SubagentDelegator;
    const tool = createTaskTool(delegator);
    const result = await tool.execute({ prompt: "look around", agent: "explore" }, {} as ToolContext);
    expect(result.isError).toBe(false);
    expect(result.content).toBe("found it");
    expect(calls[0]).toMatchObject({ prompt: "look around", agent: "explore" });
  });
});
