/**
 * T-05: `@file#L20-45` line-range mention in the composer.
 *
 * The `@` query is split into the path the file index matches and a
 * normalised line-range suffix that is spliced back with the picked path.
 */

import { describe, expect, it } from "vitest";
import { atPickValue, splitAtQuery } from "../AtFileComplete.js";

describe("at-file line range", () => {
  it("leaves a plain path query alone", () => {
    expect(splitAtQuery("src/auth.ts")).toEqual({ path: "src/auth.ts", range: null });
  });

  it("parses and normalises a line range", () => {
    expect(splitAtQuery("src/auth.ts#L20-45")).toEqual({
      path: "src/auth.ts",
      range: "#L20-45",
    });
    expect(splitAtQuery("src/auth.ts#20-45")).toEqual({
      path: "src/auth.ts",
      range: "#L20-45",
    });
    expect(splitAtQuery("src/auth.ts#L20")).toEqual({ path: "src/auth.ts", range: "#L20" });
  });

  it("keeps a non-range suffix as part of the path", () => {
    expect(splitAtQuery("notes#draft.md")).toEqual({ path: "notes#draft.md", range: null });
    expect(splitAtQuery("src/auth.ts#45-20")).toEqual({
      path: "src/auth.ts#45-20",
      range: null,
    });
    expect(splitAtQuery("#L1-2")).toEqual({ path: "#L1-2", range: null });
  });

  it("splices the picked value with the range", () => {
    expect(atPickValue("src/auth.ts", "#L20-45")).toBe("src/auth.ts#L20-45");
    expect(atPickValue("src/auth.ts", null)).toBe("src/auth.ts");
  });
});
