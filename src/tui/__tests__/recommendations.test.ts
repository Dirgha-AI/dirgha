import { describe, expect, it } from "vitest";
import type { Message } from "../../kernel/types.js";
import {
  deriveTurnFacts,
  formatRecommendationLines,
  recommendNextSteps,
} from "../recommendations.js";

function toolUse(id: string, name: string, input: unknown): Message {
  return { role: "assistant", content: [{ type: "tool_use", id, name, input }] };
}

function toolResult(id: string, content: string, isError = false): Message {
  return {
    role: "tool",
    content: [{ type: "tool_result", toolUseId: id, content, isError }],
  };
}

const write = toolUse("t1", "fs_edit", { file_path: "/repo/src/a.ts" });
const writeOk = toolResult("t1", "edited");
const runTests = toolUse("t2", "shell", { command: "npx vitest run src/a.test.ts" });
const testsPass = toolResult("t2", "Tests  4 passed (4)");
const testsFail = toolResult("t2", "Tests  2 failed | 2 passed", true);
const commit = toolUse("t3", "git", { command: "git commit -m 'fix: a'" });
const commitOk = toolResult("t3", "committed");

describe("deriveTurnFacts", () => {
  it("reads tool names, errors, changed files and test/commit commands", () => {
    const facts = deriveTurnFacts([
      { role: "user", content: "fix the bug" },
      write,
      writeOk,
      runTests,
      testsFail,
      commit,
      commitOk,
    ]);
    expect(facts.filesTouched).toEqual(["/repo/src/a.ts"]);
    expect(facts.testsRun).toBe(true);
    expect(facts.testsFailed).toBe(true);
    expect(facts.committed).toBe(true);
    expect(facts.toolCalls).toEqual([
      { name: "fs_edit", isError: false },
      { name: "shell", isError: true },
      { name: "git", isError: false },
    ]);
  });

  it("is empty for a text-only turn", () => {
    const facts = deriveTurnFacts([
      { role: "assistant", content: [{ type: "text", text: "all done" }] },
    ]);
    expect(facts).toEqual({
      toolCalls: [],
      filesTouched: [],
      testsRun: false,
      testsFailed: false,
      committed: false,
      assistantText: "all done",
    });
  });
});

describe("recommendNextSteps", () => {
  it("suggests running tests and reviewing the diff after edits", () => {
    const recs = recommendNextSteps(deriveTurnFacts([write, writeOk]));
    expect(recs.map((r) => r.id)).toEqual(["run-tests", "review-diff"]);
  });

  it("prioritises fixing failing tests", () => {
    const recs = recommendNextSteps(
      deriveTurnFacts([write, writeOk, runTests, testsFail]),
    );
    expect(recs[0]?.id).toBe("fix-tests");
    expect(recs.map((r) => r.id)).toContain("inspect-error");
  });

  it("suggests committing once tests pass", () => {
    const recs = recommendNextSteps(
      deriveTurnFacts([write, writeOk, runTests, testsPass]),
    );
    expect(recs.map((r) => r.id)).toEqual(["commit", "review-diff"]);
  });

  it("suggests a summary after a commit", () => {
    const recs = recommendNextSteps(deriveTurnFacts([commit, commitOk]));
    expect(recs.map((r) => r.id)).toEqual(["summarize"]);
  });

  it("falls back to Continue for a plain response and stays empty otherwise", () => {
    expect(
      recommendNextSteps(deriveTurnFacts([{ role: "assistant", content: "done" }])).map(
        (r) => r.id,
      ),
    ).toEqual(["continue"]);
    expect(recommendNextSteps(deriveTurnFacts([]))).toEqual([]);
  });

  it("is deterministic and capped at three cards", () => {
    const facts = deriveTurnFacts([
      write,
      writeOk,
      runTests,
      testsFail,
      toolUse("t4", "shell", { command: "ls" }),
      toolResult("t4", "boom", true),
    ]);
    const first = recommendNextSteps(facts);
    const second = recommendNextSteps(facts);
    expect(first).toEqual(second);
    expect(first.length).toBeLessThanOrEqual(3);
    // Same facts object → stable ids, prompts and reasons.
    expect(first.map((r) => `${r.id}:${r.label}:${r.reason}`)).toEqual(
      second.map((r) => `${r.id}:${r.label}:${r.reason}`),
    );
  });

  it("formats lines with the selected marker", () => {
    const recs = recommendNextSteps(deriveTurnFacts([write, writeOk]));
    const lines = formatRecommendationLines(recs, 1);
    expect(lines[0]?.startsWith("  1.")).toBe(true);
    expect(lines[1]?.startsWith("▸ 2.")).toBe(true);
  });
});
