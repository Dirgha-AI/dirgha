import { describe, expect, it } from "vitest";

import { diffLines, diffStats } from "./fileDiff";

describe("diffLines", () => {
  it("pairs a modified line as one change row with line numbers on both sides", () => {
    const rows = diffLines("one\ntwo\nthree\n", "one\nTWO\nthree\n");
    expect(rows).toEqual([
      { kind: "equal", left: { number: 1, text: "one" }, right: { number: 1, text: "one" } },
      { kind: "change", left: { number: 2, text: "two" }, right: { number: 2, text: "TWO" } },
      { kind: "equal", left: { number: 3, text: "three" }, right: { number: 3, text: "three" } },
    ]);
  });

  it("keeps an inserted line as an addition with the right-hand number", () => {
    const rows = diffLines("a\nc\n", "a\nb\nc\n");
    expect(rows.map((row) => row.kind)).toEqual(["equal", "add", "equal"]);
    expect(rows[1]).toEqual({ kind: "add", left: null, right: { number: 2, text: "b" } });
  });

  it("keeps a deleted line as a removal with the left-hand number", () => {
    const rows = diffLines("a\nb\nc\n", "a\nc\n");
    expect(rows.map((row) => row.kind)).toEqual(["equal", "remove", "equal"]);
    expect(rows[1]).toEqual({ kind: "remove", left: { number: 2, text: "b" }, right: null });
  });

  it("handles uneven runs without losing lines", () => {
    const rows = diffLines("a\nb\nc\n", "a\nx\ny\nz\nc\n");
    expect(rows.map((row) => row.kind)).toEqual(["equal", "change", "add", "add", "equal"]);
    expect(diffStats(rows)).toEqual({ added: 3, removed: 1 });
  });

  it("treats an empty file as having no lines", () => {
    const rows = diffLines("", "first\n");
    expect(rows).toEqual([{ kind: "add", left: null, right: { number: 1, text: "first" } }]);
  });

  it("reports no rows for an unchanged file", () => {
    expect(diffLines("same\n", "same\n")).toHaveLength(1);
    expect(diffStats(diffLines("", ""))).toEqual({ added: 0, removed: 0 });
  });

  it("ignores trailing-newline differences", () => {
    expect(diffStats(diffLines("a\nb", "a\nb\n"))).toEqual({ added: 0, removed: 0 });
  });
});
