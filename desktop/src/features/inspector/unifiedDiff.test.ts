import { describe, expect, it } from "vitest";
import type { ChangeData } from "react-diff-view";

import type { DiffHunk, DiffLine, FileDiff } from "../../generated/app-server";
import {
  expandContext,
  hunkChangeKey,
  parseUnifiedFile,
  reconstructOldContent,
  toUnifiedDiff,
} from "./unifiedDiff";

function line(
  kind: DiffLine["kind"],
  text: string,
  oldLine: number | null = null,
  newLine: number | null = null,
): DiffLine {
  return { kind, text, oldLine, newLine };
}

function hunk(overrides: Partial<DiffHunk> & Pick<DiffHunk, "lines">): DiffHunk {
  return {
    oldStart: 1,
    oldLines: 1,
    newStart: 1,
    newLines: 1,
    heading: "",
    ...overrides,
  };
}

function fileDiff(overrides: Partial<FileDiff> = {}): FileDiff {
  return {
    path: "src/example.ts",
    originalPath: null,
    status: "modified",
    binary: false,
    additions: 1,
    deletions: 1,
    revision: "rev-1",
    hunks: [],
    ...overrides,
  };
}

const OLD = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
const NEW = OLD.replace("line 6\n", "LINE 6\n");
const SINGLE_HUNK = hunk({
  oldStart: 3,
  oldLines: 7,
  newStart: 3,
  newLines: 7,
  heading: "function example()",
  lines: [
    line("context", "line 3", 3, 3),
    line("context", "line 4", 4, 4),
    line("context", "line 5", 5, 5),
    line("deletion", "line 6", 6, null),
    line("addition", "LINE 6", null, 6),
    line("context", "line 7", 7, 7),
    line("context", "line 8", 8, 8),
    line("context", "line 9", 9, 9),
  ],
});

describe("unifiedDiff", () => {
  it("round-trips add, delete, context, and heading through parseDiff", () => {
    const file = fileDiff({
      hunks: [
        SINGLE_HUNK,
        hunk({
          oldStart: 12,
          oldLines: 1,
          newStart: 12,
          newLines: 2,
          heading: "tail",
          lines: [
            line("context", "line 12", 12, 12),
            line("addition", "line 13", null, 13),
          ],
        }),
      ],
    });
    const unified = toUnifiedDiff(file);
    expect(unified).toContain("diff --git a/src/example.ts b/src/example.ts");
    expect(unified).toContain("--- a/src/example.ts");
    expect(unified).toContain("+++ b/src/example.ts");
    expect(unified).toContain("@@ -3,7 +3,7 @@ function example()");
    expect(unified).toContain("@@ -12,1 +12,2 @@ tail");

    const parsed = parseUnifiedFile(unified);
    expect(parsed).not.toBeNull();
    expect(parsed?.hunks).toHaveLength(2);
    const first = parsed?.hunks[0];
    expect(first?.oldStart).toBe(3);
    expect(first?.oldLines).toBe(7);
    expect(first?.newStart).toBe(3);
    expect(first?.newLines).toBe(7);
    expect(first?.content).toContain("function example()");
    expect(first?.changes.map((change: ChangeData) => change.type)).toEqual([
      "normal",
      "normal",
      "normal",
      "delete",
      "insert",
      "normal",
      "normal",
      "normal",
    ]);
    const second = parsed?.hunks[1];
    expect(second?.changes.map((change: ChangeData) => change.type)).toEqual([
      "normal",
      "insert",
    ]);
  });

  it("serializes new and deleted file hunks", () => {
    const added = fileDiff({
      status: "untracked",
      additions: 2,
      deletions: 0,
      hunks: [
        hunk({
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: 2,
          heading: "new file",
          lines: [
            line("addition", "first", null, 1),
            line("addition", "second", null, 2),
          ],
        }),
      ],
    });
    const addedParsed = parseUnifiedFile(toUnifiedDiff(added));
    expect(addedParsed?.hunks[0]?.changes).toHaveLength(2);
    expect(addedParsed?.hunks[0]?.oldStart).toBe(0);

    const deleted = fileDiff({
      status: "deleted",
      additions: 0,
      deletions: 1,
      hunks: [
        hunk({
          oldStart: 1,
          oldLines: 1,
          newStart: 0,
          newLines: 0,
          lines: [line("deletion", "gone", 1, null)],
        }),
      ],
    });
    const deletedParsed = parseUnifiedFile(toUnifiedDiff(deleted));
    expect(deletedParsed?.hunks[0]?.changes[0]?.type).toBe("delete");
  });

  it("emits only the no-newline meta marker and skips other meta lines", () => {
    const file = fileDiff({
      hunks: [
        hunk({
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 1,
          lines: [
            line("deletion", "before", 1, null),
            line("addition", "after", null, 1),
            line("meta", "\\ No newline at end of file"),
            line("meta", "unrelated meta line"),
          ],
        }),
      ],
    });
    const unified = toUnifiedDiff(file);
    expect(unified).toContain("\\ No newline at end of file");
    expect(unified).not.toContain("unrelated meta line");
    const parsed = parseUnifiedFile(unified);
    expect(parsed?.hunks[0]?.changes).toHaveLength(2);
  });

  it("reconstructs the old content from the current file and hunks", () => {
    const file = fileDiff({ hunks: [SINGLE_HUNK] });
    expect(reconstructOldContent(file, NEW)).toBe(OLD);
    expect(expandContext(file, NEW, OLD, 10)?.hunks[0]?.changes.length).toBeGreaterThan(
      SINGLE_HUNK.lines.length,
    );
  });

  it("expands context with jsdiff and caps it at 50 lines", () => {
    const file = fileDiff({ hunks: [SINGLE_HUNK] });
    const expanded = expandContext(file, NEW, OLD, 10);
    expect(expanded).not.toBeNull();
    const changes = expanded?.hunks[0]?.changes ?? [];
    expect(
      changes.some(
        (change: ChangeData) =>
          change.type === "normal" && change.content === "line 1",
      ),
    ).toBe(true);
    expect(
      changes.some(
        (change: ChangeData) =>
          change.type === "normal" && change.content === "line 12",
      ),
    ).toBe(true);
    expect(
      changes.some(
        (change: ChangeData) =>
          change.type === "delete" && change.content === "line 6",
      ),
    ).toBe(true);
    expect(
      changes.some(
        (change: ChangeData) =>
          change.type === "insert" && change.content === "LINE 6",
      ),
    ).toBe(true);

    const capped = expandContext(file, NEW, OLD, 500);
    const cappedHunk = capped?.hunks[0];
    expect(cappedHunk?.oldLines).toBe(12);
    expect(cappedHunk?.newLines).toBe(12);
  });

  it("refuses binary, deleted, and truncated files", () => {
    const file = fileDiff({ hunks: [SINGLE_HUNK] });
    expect(expandContext(file, NEW, OLD, 10, true)).toBeNull();
    expect(expandContext({ ...file, binary: true }, NEW, OLD, 10)).toBeNull();
    expect(expandContext({ ...file, status: "deleted" }, NEW, OLD, 10)).toBeNull();
    expect(expandContext({ ...file, hunks: [] }, NEW, OLD, 10)).toBeNull();
  });

  it("maps an original hunk to a parsed change key", () => {
    const parsed = parseUnifiedFile(toUnifiedDiff(fileDiff({ hunks: [SINGLE_HUNK] })));
    expect(parsed).not.toBeNull();
    const key = hunkChangeKey(parsed!.hunks, SINGLE_HUNK);
    expect(key).toBe("D6");
    expect(
      parsed!.hunks[0]?.changes.some(
        (change: ChangeData) =>
          "lineNumber" in change && change.lineNumber === 6,
      ),
    ).toBe(true);
  });
});
