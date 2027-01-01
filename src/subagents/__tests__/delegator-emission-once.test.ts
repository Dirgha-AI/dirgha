/**
 * Regression: a delegated subagent turn is persisted once.
 *
 * The kernel loop owns assistant-message and tool-result appends when it is
 * given a session. The delegator used to re-append every returned message
 * afterwards, so each subagent's child session carried two copies of the
 * prompt, the assistant tool call, the tool result and the final answer.
 */
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createDefaultGuardFixture,
  type DefaultGuardFixture,
} from "../../__tests__/fixtures/guard-default-entrypoint.js";
import { MockProvider } from "../../__tests__/fixtures/mock-provider.js";
import { createToolRegistry } from "../../tools/registry.js";
import { builtInTools } from "../../tools/index.js";
import { SubagentDelegator } from "../delegator.js";

interface PersistedEntry {
  type: string;
  message?: {
    role: string;
    content: unknown;
  };
}

const fixtures: DefaultGuardFixture[] = [];

afterEach(() => {
  while (fixtures.length > 0) fixtures.pop()!.restore();
});

function messageEntries(home: string, sessionId: string): PersistedEntry[] {
  const raw = readFileSync(
    join(home, ".dirgha", "sessions", `${sessionId}.jsonl`),
    "utf8",
  );
  return raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as PersistedEntry)
    .filter((entry) => entry.type === "message" && entry.message !== undefined);
}

function blocksOfType(content: unknown, type: string): Array<Record<string, unknown>> {
  if (!Array.isArray(content)) return [];
  return content.filter(
    (block): block is Record<string, unknown> =>
      typeof block === "object" &&
      block !== null &&
      (block as { type?: unknown }).type === type,
  );
}

describe("subagent delegation emission", () => {
  it("writes each assistant message and tool call once to the child session", async () => {
    const fixture = createDefaultGuardFixture();
    fixtures.push(fixture);
    const provider = new MockProvider([
      {
        type: "tool_use",
        name: "fs_read",
        input: { path: "notes.txt" },
        id: "call-once",
      },
      { type: "text", content: "delegated answer" },
    ]);
    const delegator = new SubagentDelegator({
      registry: createToolRegistry(builtInTools),
      provider,
      defaultModel: "mock/model",
      cwd: fixture.cwd,
      parentSessionId: "parent-emission-once",
    });

    const result = await delegator.delegate({ prompt: "read notes once" });
    expect(result.stopReason).not.toBe("error");
    // Let any fire-and-forget session appends reach the JSONL before reading.
    await new Promise((resolve) => setTimeout(resolve, 150));

    const messages = messageEntries(fixture.home, result.sessionId).map(
      (entry) => entry.message!,
    );
    // prompt, assistant(tool_use), tool_result, final assistant text
    expect(messages).toHaveLength(4);
    expect(messages.filter((m) => m.role === "assistant")).toHaveLength(2);
    const toolResults = messages.flatMap((m) => blocksOfType(m.content, "tool_result"));
    expect(toolResults).toHaveLength(1);
    const toolUses = messages.flatMap((m) => blocksOfType(m.content, "tool_use"));
    expect(toolUses).toHaveLength(1);
    expect(toolUses[0]!["id"]).toBe("call-once");
    const textBlocks = messages.flatMap((m) => blocksOfType(m.content, "text"));
    expect(textBlocks.filter((b) => b["text"] === "delegated answer")).toHaveLength(1);
    expect(
      messages.filter((m) => typeof m.content === "string" && m.content === "read notes once"),
    ).toHaveLength(1);
  });
});
