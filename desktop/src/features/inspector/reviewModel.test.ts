import { afterEach, describe, expect, it } from "vitest";

import type { FileDiff } from "../../generated/app-server";
import {
  DIFF_VIEW_STORAGE_KEY,
  changeKey,
  diffTypeFor,
  hunkOnlyMeta,
  listReviewableChanges,
  readStoredDiffView,
  writeStoredDiffView,
} from "./reviewModel";

function file(
  path: string,
  overrides: Partial<FileDiff> = {},
): FileDiff {
  return {
    path,
    originalPath: null,
    status: "modified",
    binary: false,
    additions: 1,
    deletions: 1,
    revision: `rev-${path}`,
    hunks: [
      {
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 1,
        heading: "",
        lines: [
          { kind: "deletion", text: "old", oldLine: 1, newLine: null },
          { kind: "addition", text: "new", oldLine: null, newLine: 1 },
        ],
      },
    ],
    ...overrides,
  };
}

afterEach(() => localStorage.clear());

describe("reviewModel", () => {
  it("reads and writes the persisted diff view preference safely", () => {
    expect(readStoredDiffView()).toBeNull();
    writeStoredDiffView("unified");
    expect(localStorage.getItem(DIFF_VIEW_STORAGE_KEY)).toBe("unified");
    expect(readStoredDiffView()).toBe("unified");
    localStorage.setItem(DIFF_VIEW_STORAGE_KEY, "bogus");
    expect(readStoredDiffView()).toBeNull();
  });

  it("flattens reviewable hunks across files and skips binary/meta-only", () => {
    const metaOnly = file("meta.txt", {
      hunks: [
        {
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 1,
          heading: "",
          lines: [{ kind: "meta", text: "meta", oldLine: null, newLine: null }],
        },
      ],
    });
    const binary = file("image.png", { binary: true, hunks: [] });
    const normal = file("src/a.ts");
    const changes = listReviewableChanges([binary, metaOnly, normal]);
    expect(changes).toEqual([
      { path: "src/a.ts", index: 0, key: changeKey("src/a.ts", 0) },
    ]);
    expect(hunkOnlyMeta(metaOnly, 0)).toBe(true);
    expect(hunkOnlyMeta(normal, 0)).toBe(false);
    expect(hunkOnlyMeta(normal, 4)).toBe(true);
  });

  it("maps file statuses to react-diff-view diff types", () => {
    expect(diffTypeFor(file("a", { status: "added" }))).toBe("add");
    expect(diffTypeFor(file("a", { status: "untracked" }))).toBe("add");
    expect(diffTypeFor(file("a", { status: "deleted" }))).toBe("delete");
    expect(diffTypeFor(file("a", { status: "renamed" }))).toBe("rename");
    expect(diffTypeFor(file("a", { status: "copied" }))).toBe("copy");
    expect(diffTypeFor(file("a", { status: "modified" }))).toBe("modify");
  });
});
