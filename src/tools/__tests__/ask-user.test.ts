import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createAskUserTool } from "../ask-user.js";
import type { ToolContext } from "../registry.js";

const ctx = {} as ToolContext;
const dirs: string[] = [];

async function recordPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-ask-"));
  dirs.push(dir);
  return join(dir, "questions.jsonl");
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("ask_user tool", () => {
  it("asks the question, returns the answer and records it", async () => {
    const path = await recordPath();
    const ask = vi.fn(async () => "Postgres");
    const tool = createAskUserTool({ ask, recordPath: path });

    const result = await tool.execute(
      { question: "Which database?", options: ["Postgres", "SQLite"] },
      ctx,
    );

    expect(ask).toHaveBeenCalledWith("Which database?", ["Postgres", "SQLite"]);
    expect(result.isError).toBe(false);
    expect(result.content).toContain("Postgres");
    const recorded = JSON.parse((await readFile(path, "utf8")).trim()) as {
      question: string;
      options: string[];
      answer: string;
      askedAt: string;
    };
    expect(recorded.question).toBe("Which database?");
    expect(recorded.options).toEqual(["Postgres", "SQLite"]);
    expect(recorded.answer).toBe("Postgres");
    expect(Number.isNaN(Date.parse(recorded.askedAt))).toBe(false);
  });

  it("reports an error and records nothing when no answer is given", async () => {
    const path = await recordPath();
    const tool = createAskUserTool({ ask: async () => null, recordPath: path });

    const result = await tool.execute({ question: "Proceed?" }, ctx);

    expect(result.isError).toBe(true);
    expect(result.content).toContain("No answer");
    await expect(readFile(path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects an empty question", async () => {
    const tool = createAskUserTool({ ask: async () => "x" });
    const result = await tool.execute({ question: "  " }, ctx);
    expect(result.isError).toBe(true);
  });
});
