import { describe, expect, it } from "vitest";
import { createTaskTool } from "../task.js";
import type { SubagentDelegator, SubagentRequest } from "../../subagents/delegator.js";
import type { ToolContext } from "../registry.js";
import { clearSubagentReports, drainSubagentReports } from "../../subagents/reports.js";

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

  it("returns immediately for a background run and queues the report for the parent", async () => {
    clearSubagentReports();
    let release: (value: unknown) => void = () => {};
    const delegator = {
      delegate: (req: SubagentRequest) => {
        expect(req.background).toBeUndefined();
        return new Promise((resolve) => {
          release = () =>
            resolve({
              output: "the queue is empty",
              usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0, costUsd: 0 },
              transcript: [],
              stopReason: "end_turn",
              sessionId: "child-bg",
            });
        });
      },
    } as unknown as SubagentDelegator;
    const tool = createTaskTool(delegator);
    const ctx = { sessionId: "parent-1" } as ToolContext;

    const result = await tool.execute({ prompt: "check the queue", background: true }, ctx);
    expect(result.isError).toBe(false);
    expect(result.content).toContain("background");
    expect(drainSubagentReports("parent-1")).toEqual([]);

    release(undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const reports = drainSubagentReports("parent-1");
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("child-bg");
    expect(reports[0]).toContain("check the queue");
    expect(reports[0]).toContain("the queue is empty");
    expect(drainSubagentReports("parent-1")).toEqual([]);
  });

  it("queues an error report when a background launch fails", async () => {
    clearSubagentReports();
    const delegator = {
      delegate: async () => {
        throw new Error("subagent depth limit reached (2)");
      },
    } as unknown as SubagentDelegator;
    const tool = createTaskTool(delegator);

    await tool.execute({ prompt: "go deeper", background: true, agent: "explore" }, {
      sessionId: "parent-2",
    } as ToolContext);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const reports = drainSubagentReports("parent-2");
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("explore");
    expect(reports[0]).toContain("subagent depth limit reached");
  });
});
