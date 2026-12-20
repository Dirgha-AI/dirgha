import { describe, expect, it } from "vitest";

import { applySuggestedEdit, offsetAt } from "./applyEdit";

describe("applySuggestedEdit", () => {
  it("replaces an identifier range on a single line", () => {
    const content = "const newName = 1;\nreturn oldName + 1;";
    expect(
      applySuggestedEdit(content, {
        startLine: 2,
        startColumn: 8,
        endLine: 2,
        endColumn: 15,
        oldText: "oldName",
        newText: "newName",
      }),
    ).toBe("const newName = 1;\nreturn newName + 1;");
  });

  it("inserts at an empty range and handles multi-line ranges", () => {
    expect(
      applySuggestedEdit("one\ntwo", {
        startLine: 2,
        startColumn: 1,
        endLine: 2,
        endColumn: 1,
        oldText: "",
        newText: "inserted\n",
      }),
    ).toBe("one\ninserted\ntwo");
    expect(
      applySuggestedEdit("a\nb\nc\nd", {
        startLine: 2,
        startColumn: 1,
        endLine: 3,
        endColumn: 2,
        oldText: "b\nc",
        newText: "bc",
      }),
    ).toBe("a\nbc\nd");
  });

  it("clamps out-of-range coordinates instead of throwing", () => {
    expect(offsetAt("short", 99, 99)).toBe(5);
    expect(
      applySuggestedEdit("line", {
        startLine: 99,
        startColumn: 99,
        endLine: 99,
        endColumn: 99,
        oldText: "",
        newText: "!",
      }),
    ).toBe("line!");
  });
});
