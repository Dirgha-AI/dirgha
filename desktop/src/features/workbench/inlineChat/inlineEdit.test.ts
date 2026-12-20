import { describe, expect, it } from "vitest";

import {
  buildInlineEditPrompt,
  clampSelection,
  editRangeFor,
  extractProposal,
  lineBoundsAt,
} from "./inlineEdit";

describe("lineBoundsAt", () => {
  it("returns the line around an offset, excluding the newline", () => {
    const document = "first\nsecond\nthird";
    expect(lineBoundsAt(document, 8)).toEqual({ start: 6, end: 12 });
    expect(lineBoundsAt(document, 0)).toEqual({ start: 0, end: 5 });
  });

  it("handles the end of the document and empty lines", () => {
    expect(lineBoundsAt("a\n\nb", 2)).toEqual({ start: 2, end: 2 });
    expect(lineBoundsAt("abc", 99)).toEqual({ start: 0, end: 3 });
  });
});

describe("clampSelection", () => {
  it("orders and clamps offsets", () => {
    expect(clampSelection("abcdef", { start: 5, end: 2 })).toEqual({
      start: 2,
      end: 5,
    });
    expect(clampSelection("abc", { start: -4, end: 99 })).toEqual({
      start: 0,
      end: 3,
    });
    expect(clampSelection("abc", null)).toBeNull();
  });
});

describe("editRangeFor", () => {
  it("uses a non-empty selection", () => {
    expect(
      editRangeFor({
        document: "one\ntwo\nthree",
        selection: { start: 4, end: 7 },
        cursor: 4,
      }),
    ).toEqual({ start: 4, end: 7 });
  });

  it("rewrites the current line when only a cursor is set", () => {
    expect(
      editRangeFor({
        document: "one\ntwo\nthree",
        selection: null,
        cursor: 5,
      }),
    ).toEqual({ start: 4, end: 7 });
  });

  it("inserts at the cursor on a blank line", () => {
    expect(
      editRangeFor({
        document: "one\n\ntwo",
        selection: { start: 4, end: 4 },
        cursor: 4,
      }),
    ).toEqual({ start: 4, end: 4 });
  });
});

describe("buildInlineEditPrompt", () => {
  const base = {
    document: "const a = 1;\nconst b = 2;",
    selection: { start: 0, end: 12 },
    cursor: 0,
    filePath: "src/math.ts",
    language: "typescript",
    prompt: "rename a to total",
    selectedText: "const a = 1;",
    editRange: { start: 0, end: 12 },
  };

  it("carries the instruction, the target and the document", () => {
    const prompt = buildInlineEditPrompt(base);
    expect(prompt).toContain("Instruction: rename a to total");
    expect(prompt).toContain("File: src/math.ts (typescript)");
    expect(prompt).toContain("Target range: lines 1-1");
    expect(prompt).toContain("const a = 1;");
    expect(prompt).toContain("1: const a = 1;");
    expect(prompt).toContain("2: const b = 2;");
    expect(prompt).toContain("replacement text only");
  });

  it("windows a very large document around the target", () => {
    const document = Array.from(
      { length: 600 },
      (_, index) => `line ${index + 1} ${"x".repeat(80)}`,
    ).join("\n");
    const prompt = buildInlineEditPrompt({
      ...base,
      document,
      selection: null,
      cursor: 0,
      editRange: { start: 0, end: "line 1".length },
    });
    expect(prompt).toContain("lines 123-600 omitted");
    expect(prompt).toContain("121: line 121");
    expect(prompt).not.toContain("300: line 300");
  });
});

describe("extractProposal", () => {
  it("returns plain text with blank edges trimmed", () => {
    expect(extractProposal("\n\nconst x = 1;\n")).toBe("const x = 1;");
  });

  it("unwraps a fenced block the model added anyway", () => {
    expect(
      extractProposal("Here you go:\n```ts\nconst x = 1;\n```\ntrailing"),
    ).toBe("const x = 1;");
  });

  it("keeps an unclosed fence growing while streaming", () => {
    expect(extractProposal("```ts\nconst x")).toBe("const x");
    expect(extractProposal("```ts\nconst x = 1;\n``")).toBe("const x = 1;\n``");
  });

  it("normalizes CRLF", () => {
    expect(extractProposal("```\r\na\r\nb\r\n```")).toBe("a\nb");
  });
});
