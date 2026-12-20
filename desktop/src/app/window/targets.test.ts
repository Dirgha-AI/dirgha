/**
 * Window targets (DESK-27): one stable key per Session/file so the lifecycle
 * manager can dedupe, and strict parsing so a corrupt snapshot cannot create
 * a blank window.
 */

import { describe, expect, it } from "vitest";

import {
  describeTarget,
  normalizeTargetPath,
  normalizeWindowTarget,
  parseWindowTarget,
  targetKey,
  targetKindLabel,
  windowTitleFor,
} from "./targets";

describe("target identity", () => {
  it("normalizes trailing separators and backslashes", () => {
    expect(normalizeTargetPath("  /work/src/  ")).toBe("/work/src");
    expect(normalizeTargetPath("C:\\Repo\\src\\\\")).toBe("C:/Repo/src");
    expect(targetKey({ kind: "file", path: "/work/src/" })).toBe(
      targetKey({ kind: "file", path: "/work/src" }),
    );
  });

  it("compares drive-letter paths case-insensitively but other paths exactly", () => {
    expect(targetKey({ kind: "file", path: "C:/Repo/Src" })).toBe(
      targetKey({ kind: "file", path: "c:/repo/src" }),
    );
    expect(targetKey({ kind: "file", path: "/Work/Src" })).not.toBe(
      targetKey({ kind: "file", path: "/work/src" }),
    );
  });

  it("trims session ids and keeps distinct sessions distinct", () => {
    expect(targetKey({ kind: "session", id: "  sess-1 " })).toBe(
      "session:sess-1",
    );
    expect(targetKey({ kind: "session", id: "sess-1" })).not.toBe(
      targetKey({ kind: "session", id: "sess-2" }),
    );
  });

  it("rejects empty targets", () => {
    expect(normalizeWindowTarget({ kind: "session", id: "  " })).toBeNull();
    expect(normalizeWindowTarget({ kind: "file", path: " " })).toBeNull();
    expect(targetKey({ kind: "session", id: "" })).toBe("");
    expect(parseWindowTarget({ kind: "session", id: "" })).toBeNull();
    expect(parseWindowTarget({ kind: "file" })).toBeNull();
    expect(parseWindowTarget({ kind: "terminal" })).toBeNull();
    expect(parseWindowTarget(null)).toBeNull();
  });

  it("parses the three supported target kinds", () => {
    expect(parseWindowTarget({ kind: "home" })).toEqual({ kind: "home" });
    expect(parseWindowTarget({ kind: "session", id: "sess-1" })).toEqual({
      kind: "session",
      id: "sess-1",
    });
    expect(parseWindowTarget({ kind: "file", path: "/work/notes.md" })).toEqual({
      kind: "file",
      path: "/work/notes.md",
    });
  });
});

describe("target labels", () => {
  it("describes the target and its kind", () => {
    expect(describeTarget({ kind: "home" })).toBe("Home");
    expect(describeTarget({ kind: "session", id: "sess-1" })).toBe(
      "Session sess-1",
    );
    expect(describeTarget({ kind: "file", path: "/work/notes.md" })).toBe(
      "/work/notes.md",
    );
    expect(targetKindLabel({ kind: "home" })).toBe("Home");
    expect(targetKindLabel({ kind: "session", id: "s" })).toBe("Session");
    expect(targetKindLabel({ kind: "file", path: "/f" })).toBe("File");
  });

  it("names native windows after the target", () => {
    expect(windowTitleFor({ kind: "home" })).toBe("Dirgha");
    expect(windowTitleFor({ kind: "session", id: "sess-1" })).toBe(
      "Dirgha — Session sess-1",
    );
    expect(windowTitleFor({ kind: "file", path: "/work/notes.md" })).toBe(
      "Dirgha — notes.md",
    );
  });
});
