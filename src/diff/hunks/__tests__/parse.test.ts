import { describe, expect, it } from "vitest";
import { parseUnifiedPatch, listHunks } from "../parse.js";
import { unifiedDiff } from "../../../tools/diff.js";

const BEFORE = [
  "one",
  "two",
  "three",
  ...Array.from({ length: 8 }, (_v, i) => `mid-${i + 1}`),
  "twenty",
  ...Array.from({ length: 8 }, (_v, i) => `late-${i + 1}`),
  "forty",
  "end",
].join("\n") + "\n";

const AFTER = BEFORE.replace("two", "TWO")
  .replace("twenty", "TWENTY")
  .replace("forty", "FORTY");

function samplePatch(): string {
  return unifiedDiff(BEFORE, AFTER, {
    context: 2,
    fromLabel: "a/src/app.ts",
    toLabel: "b/src/app.ts",
  });
}

describe("parseUnifiedPatch", () => {
  it("parses a multi-hunk patch into addressable hunks", () => {
    const parsed = parseUnifiedPatch(samplePatch());
    expect(parsed.errors).toEqual([]);
    expect(parsed.files).toHaveLength(1);
    const file = parsed.files[0]!;
    expect(file.path).toBe("src/app.ts");
    expect(file.status).toBe("modified");
    expect(file.hunks).toHaveLength(3);
    expect(file.hunks.map((h) => h.index)).toEqual([0, 1, 2]);
  });

  it("assigns stable index+hash ids that survive re-parsing", () => {
    const first = listHunks(parseUnifiedPatch(samplePatch()));
    const second = listHunks(parseUnifiedPatch(samplePatch()));
    expect(first.map((h) => h.id)).toEqual(second.map((h) => h.id));
    for (const ref of first) {
      expect(ref.id).toMatch(/^\d+:[0-9a-f]{12}$/);
      expect(ref.id.startsWith(`${ref.hunkIndex + 1}:`)).toBe(true);
    }
    // Different hunks get different hashes.
    expect(new Set(first.map((h) => h.id)).size).toBe(first.length);
  });

  it("keeps hunk ids stable when files are reordered in the patch", () => {
    const patchA = unifiedDiff("a\n", "A\n", {
      fromLabel: "a/one.txt",
      toLabel: "b/one.txt",
    });
    const patchB = unifiedDiff("b\n", "B\n", {
      fromLabel: "a/two.txt",
      toLabel: "b/two.txt",
    });
    const forward = listHunks(parseUnifiedPatch(patchA + "\n" + patchB));
    const reversed = listHunks(parseUnifiedPatch(patchB + "\n" + patchA));
    expect(reversed.map((h) => h.id).sort()).toEqual(
      forward.map((h) => h.id).sort(),
    );
  });

  it("accepts bare ---/+++ patches without a git header", () => {
    const patch = unifiedDiff("a\nb\n", "a\nB\n", {
      fromLabel: "notes.txt",
      toLabel: "notes.txt",
    });
    const parsed = parseUnifiedPatch(patch);
    expect(parsed.errors).toEqual([]);
    expect(parsed.files[0]!.path).toBe("notes.txt");
    expect(parsed.files[0]!.hunks).toHaveLength(1);
  });

  it("classifies new and deleted files", () => {
    const created = [
      "--- /dev/null",
      "+++ b/new.txt",
      "@@ -0,0 +1,2 @@",
      "+hello",
      "+world",
      "",
    ].join("\n");
    const deleted = [
      "--- a/gone.txt",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-hello",
      "-world",
      "",
    ].join("\n");
    expect(parseUnifiedPatch(created).files[0]!.status).toBe("added");
    expect(parseUnifiedPatch(created).files[0]!.path).toBe("new.txt");
    expect(parseUnifiedPatch(deleted).files[0]!.status).toBe("deleted");
    expect(parseUnifiedPatch(deleted).files[0]!.path).toBe("gone.txt");
  });

  it("rejects a truncated hunk whose body is shorter than the header", () => {
    const patch = [
      "--- a/f.txt",
      "+++ b/f.txt",
      "@@ -1,3 +1,3 @@",
      " one",
      "-two",
      "",
    ].join("\n");
    const parsed = parseUnifiedPatch(patch);
    expect(parsed.errors.length).toBeGreaterThan(0);
    expect(parsed.errors.join("\n")).toMatch(/truncated/i);
  });

  it("rejects a hunk with more body lines than the header declares", () => {
    const patch = [
      "--- a/f.txt",
      "+++ b/f.txt",
      "@@ -1,1 +1,1 @@",
      " one",
      "+two",
      "",
    ].join("\n");
    const parsed = parseUnifiedPatch(patch);
    expect(parsed.errors.length).toBeGreaterThan(0);
  });

  it("rejects a malformed hunk header", () => {
    const parsed = parseUnifiedPatch(
      ["--- a/f.txt", "+++ b/f.txt", "@@ nonsense @@", " x", ""].join("\n"),
    );
    expect(parsed.errors.join("\n")).toMatch(/malformed hunk header/);
  });

  it("flags binary patches", () => {
    const parsed = parseUnifiedPatch(
      [
        "diff --git a/img.png b/img.png",
        "index 111..222 100644",
        "Binary files a/img.png and b/img.png differ",
        "",
      ].join("\n"),
    );
    expect(parsed.files[0]!.binary).toBe(true);
  });

  it("keeps content lines that look like headers inside the hunk", () => {
    // Header counts keep consuming: the `---` line is a deletion of
    // "-- not a header" (1 old line), `+++` an addition (1 new line), and
    // the context line in between fills both counts.
    const withContext = [
      "--- a/f.txt",
      "+++ b/f.txt",
      "@@ -1,2 +1,2 @@",
      "--- not a header",
      " ctx",
      "+++ not a header either",
      "",
    ].join("\n");
    const parsed = parseUnifiedPatch(withContext);
    expect(parsed.errors).toEqual([]);
    expect(parsed.files).toHaveLength(1);
    expect(parsed.files[0]!.hunks[0]!.lines).toEqual([
      { kind: "del", text: "-- not a header" },
      { kind: "context", text: "ctx" },
      { kind: "add", text: "++ not a header either" },
    ]);
  });
});
