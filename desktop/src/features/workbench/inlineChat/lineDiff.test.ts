import { describe, expect, it } from "vitest";

import { diffLines, MAX_LCS_CELLS, replaceRange } from "./lineDiff";

const kinds = (before: string, after: string) =>
  diffLines(before, after).lines.map((line) => `${line.kind}:${line.text}`);

describe("diffLines", () => {
  it("marks a replaced line as removed then added, keeping the rest as context", () => {
    const diff = diffLines("one\ntwo\nthree", "one\nTWO\nthree");
    expect(diff.lines.map((line) => line.kind)).toEqual([
      "context",
      "removed",
      "added",
      "context",
    ]);
    expect(diff.added).toBe(1);
    expect(diff.removed).toBe(1);
    expect(diff.truncated).toBe(false);
  });

  it("numbers old and new lines independently", () => {
    const diff = diffLines("a\nb\nc", "a\nc");
    expect(diff.lines).toEqual([
      { kind: "context", text: "a", oldLine: 1, newLine: 1 },
      { kind: "removed", text: "b", oldLine: 2, newLine: null },
      { kind: "context", text: "c", oldLine: 3, newLine: 2 },
    ]);
  });

  it("treats an empty original as a pure insertion", () => {
    const diff = diffLines("", "new\nlines");
    expect(diff.lines.map((line) => line.kind)).toEqual(["added", "added"]);
    expect(diff.added).toBe(2);
    expect(diff.removed).toBe(0);
  });

  it("treats an empty proposal as a pure deletion", () => {
    const diff = diffLines("old\nlines", "");
    expect(diff.lines.map((line) => line.kind)).toEqual(["removed", "removed"]);
    expect(diff.removed).toBe(2);
  });

  it("keeps a long common prefix and suffix as context around a small edit", () => {
    const before = Array.from({ length: 60 }, (_, index) => `line ${index}`).join("\n");
    const after = before.replace("line 30", "line 30 edited");
    const diff = diffLines(before, after);
    expect(diff.lines.filter((line) => line.kind === "context")).toHaveLength(59);
    expect(diff.added).toBe(1);
    expect(diff.removed).toBe(1);
  });

  it("truncates the preview but keeps the full counts", () => {
    const before = Array.from({ length: 40 }, (_, index) => `old ${index}`).join("\n");
    const after = Array.from({ length: 40 }, (_, index) => `new ${index}`).join("\n");
    const diff = diffLines(before, after, 10);
    expect(diff.lines).toHaveLength(10);
    expect(diff.truncated).toBe(true);
    expect(diff.added).toBe(40);
    expect(diff.removed).toBe(40);
  });

  it("degrades to a block replacement for pathologically large inputs", () => {
    const side = Math.ceil(Math.sqrt(MAX_LCS_CELLS)) + 1;
    const before = Array.from({ length: side }, (_, index) => `a${index}`).join("\n");
    const after = Array.from({ length: side }, (_, index) => `b${index}`).join("\n");
    const diff = diffLines(before, after, 1_000_000);
    expect(diff.removed).toBe(side);
    expect(diff.added).toBe(side);
    expect(diff.lines[0].kind).toBe("removed");
    expect(diff.lines[diff.lines.length - 1].kind).toBe("added");
  });

  it("is stable when both sides are identical", () => {
    const text = "same\nlines\nhere";
    const diff = diffLines(text, text);
    expect(diff.added).toBe(0);
    expect(diff.removed).toBe(0);
    expect(diff.lines.every((line) => line.kind === "context")).toBe(true);
  });
});

describe("replaceRange", () => {
  it("replaces an exclusive range", () => {
    expect(replaceRange("hello world", 6, 11, "there")).toBe("hello there");
  });

  it("inserts at a collapsed range", () => {
    expect(replaceRange("ab", 1, 1, "-")).toBe("a-b");
  });
});
