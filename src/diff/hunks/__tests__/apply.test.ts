import { mkdtemp, readFile, rm, symlink, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { unifiedDiff } from "../../../tools/diff.js";
import { applyHunkDecisions } from "../apply.js";
import { listHunks, parseUnifiedPatch } from "../parse.js";
import { HunkApplyError } from "../types.js";

const BEFORE =
  [
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
    "ten",
    "eleven",
    "twelve",
    "thirteen",
    "fourteen",
    "fifteen",
    "sixteen",
    "seventeen",
    "eighteen",
    "nineteen",
    "twenty",
  ].join("\n") + "\n";

const AFTER = BEFORE.replace("two\n", "TWO\n")
  .replace("eleven\n", "ELEVEN\n")
  .replace("twenty\n", "TWENTY\n");

const PATCH = unifiedDiff(BEFORE, AFTER, {
  context: 1,
  fromLabel: "a/data.txt",
  toLabel: "b/data.txt",
});
const PATH = "data.txt";

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-hunks-"));
  dirs.push(dir);
  return dir;
}

async function writeTarget(dir: string, content: string): Promise<void> {
  await writeFile(join(dir, PATH), content, "utf8");
}

async function readTarget(dir: string): Promise<string> {
  return readFile(join(dir, PATH), "utf8");
}

afterEach(async () => {
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true });
  }
});

function hunkIndexOf(n: number): { path: string; hunkIndex: number } {
  const refs = listHunks(parseUnifiedPatch(PATCH));
  expect(refs.length).toBe(3);
  return { path: refs[n]!.path, hunkIndex: refs[n]!.hunkIndex };
}

describe("applyHunkDecisions", () => {
  it("accepts a single hunk and applies only that hunk", async () => {
    const dir = await tempDir();
    await writeTarget(dir, BEFORE);
    const sel = hunkIndexOf(1);
    const report = await applyHunkDecisions(
      PATCH,
      [{ ...sel, action: "accept" }],
      { cwd: dir },
    );
    expect(report.ok).toBe(true);
    expect(report.hunks).toHaveLength(1);
    expect(report.hunks[0]!.effect).toBe("applied");
    expect(await readTarget(dir)).toBe(BEFORE.replace("eleven\n", "ELEVEN\n"));
  });

  it("leaves the file untouched when a hunk is rejected", async () => {
    const dir = await tempDir();
    await writeTarget(dir, BEFORE);
    const sel = hunkIndexOf(0);
    const report = await applyHunkDecisions(
      PATCH,
      [{ ...sel, action: "reject" }],
      { cwd: dir },
    );
    expect(report.hunks[0]!.effect).toBe("unchanged");
    expect(await readTarget(dir)).toBe(BEFORE);
  });

  it("applies exactly the accepted subset for a partial apply", async () => {
    const dir = await tempDir();
    await writeTarget(dir, BEFORE);
    const report = await applyHunkDecisions(
      PATCH,
      [
        { ...hunkIndexOf(0), action: "accept" },
        { ...hunkIndexOf(2), action: "accept" },
      ],
      { cwd: dir },
    );
    expect(report.hunks.map((h) => h.effect)).toEqual(["applied", "applied"]);
    const expected = BEFORE.replace("two\n", "TWO\n").replace(
      "twenty\n",
      "TWENTY\n",
    );
    expect(await readTarget(dir)).toBe(expected);
  });

  it("applies all hunks with accept-all decisions", async () => {
    const dir = await tempDir();
    await writeTarget(dir, BEFORE);
    const refs = listHunks(parseUnifiedPatch(PATCH));
    await applyHunkDecisions(
      PATCH,
      refs.map((r) => ({ path: r.path, hunkIndex: r.hunkIndex, action: "accept" as const })),
      { cwd: dir },
    );
    expect(await readTarget(dir)).toBe(AFTER);
  });

  it("reverts all hunks when a fully applied patch is rejected", async () => {
    const dir = await tempDir();
    await writeTarget(dir, AFTER);
    const refs = listHunks(parseUnifiedPatch(PATCH));
    const report = await applyHunkDecisions(
      PATCH,
      refs.map((r) => ({ path: r.path, hunkIndex: r.hunkIndex, action: "reject" as const })),
      { cwd: dir },
    );
    expect(report.hunks.every((h) => h.effect === "reverted")).toBe(true);
    expect(await readTarget(dir)).toBe(BEFORE);
  });

  it("is idempotent: accepting the same hunk twice changes nothing", async () => {
    const dir = await tempDir();
    await writeTarget(dir, BEFORE);
    const sel = hunkIndexOf(1);
    await applyHunkDecisions(PATCH, [{ ...sel, action: "accept" }], { cwd: dir });
    const once = await readTarget(dir);
    const second = await applyHunkDecisions(
      PATCH,
      [{ ...sel, action: "accept" }],
      { cwd: dir },
    );
    expect(second.hunks[0]!.effect).toBe("already-applied");
    expect(await readTarget(dir)).toBe(once);
  });

  it("is deterministic under decision reordering", async () => {
    const dirA = await tempDir();
    const dirB = await tempDir();
    await writeTarget(dirA, BEFORE);
    await writeTarget(dirB, BEFORE);
    const a = { ...hunkIndexOf(2), action: "accept" as const };
    const b = { ...hunkIndexOf(0), action: "accept" as const };
    const reportA = await applyHunkDecisions(PATCH, [a, b], { cwd: dirA });
    const reportB = await applyHunkDecisions(PATCH, [b, a], { cwd: dirB });
    expect(await readTarget(dirA)).toBe(await readTarget(dirB));
    expect(reportA.hunks).toEqual(reportB.hunks);
  });

  it("refuses a conflicting patch without touching the file", async () => {
    const dir = await tempDir();
    const edited = BEFORE.replace("eleven\n", "edited by the user\n");
    await writeTarget(dir, edited);
    const sel = hunkIndexOf(1);
    await expect(
      applyHunkDecisions(PATCH, [{ ...sel, action: "accept" }], { cwd: dir }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await readTarget(dir)).toBe(edited);
  });

  it("writes nothing when one of several hunks conflicts", async () => {
    const dir = await tempDir();
    const edited = BEFORE.replace("twenty\n", "user edit\n");
    await writeTarget(dir, edited);
    await expect(
      applyHunkDecisions(
        PATCH,
        [
          { ...hunkIndexOf(0), action: "accept" },
          { ...hunkIndexOf(2), action: "accept" },
        ],
        { cwd: dir },
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    // The valid hunk must not have been written either.
    expect(await readTarget(dir)).toBe(edited);
  });

  it("refuses a malformed patch before writing anything", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "f.txt"), "a\nb\n", "utf8");
    const malformed = [
      "--- a/f.txt",
      "+++ b/f.txt",
      "@@ -1,2 +1,2 @@",
      " a",
      "",
    ].join("\n");
    await expect(
      applyHunkDecisions(
        malformed,
        [{ path: "f.txt", hunkIndex: 0, action: "accept" }],
        { cwd: dir },
      ),
    ).rejects.toMatchObject({ code: "malformed-patch" });
    expect(await readFile(join(dir, "f.txt"), "utf8")).toBe("a\nb\n");
  });

  it("refuses path traversal", async () => {
    const dir = await tempDir();
    const evil = [
      "--- a/../evil.txt",
      "+++ b/../evil.txt",
      "@@ -1,1 +1,1 @@",
      "-old",
      "+new",
      "",
    ].join("\n");
    const err = await applyHunkDecisions(
      evil,
      [{ path: "../evil.txt", hunkIndex: 0, action: "accept" }],
      { cwd: dir },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HunkApplyError);
    expect((err as HunkApplyError).code).toBe("unsafe-path");
  });

  it("refuses to write through a symlink", async () => {
    const dir = await tempDir();
    const real = join(dir, "real.txt");
    await writeFile(real, BEFORE, "utf8");
    await symlink(real, join(dir, PATH));
    await expect(
      applyHunkDecisions(
        PATCH,
        [{ ...hunkIndexOf(0), action: "accept" }],
        { cwd: dir },
      ),
    ).rejects.toMatchObject({ code: "unsafe-path" });
    expect(await readFile(real, "utf8")).toBe(BEFORE);
  });

  it("dry run reports the plan without writing", async () => {
    const dir = await tempDir();
    await writeTarget(dir, BEFORE);
    const report = await applyHunkDecisions(
      PATCH,
      [{ ...hunkIndexOf(0), action: "accept" }],
      { cwd: dir, dryRun: true },
    );
    expect(report.dryRun).toBe(true);
    expect(report.hunks[0]!.effect).toBe("applied");
    expect(await readTarget(dir)).toBe(BEFORE);
  });

  it("refuses a decision for a hunk that is not in the patch", async () => {
    const dir = await tempDir();
    await writeTarget(dir, BEFORE);
    await expect(
      applyHunkDecisions(
        PATCH,
        [{ path: PATH, hunkIndex: 99, action: "accept" }],
        { cwd: dir },
      ),
    ).rejects.toMatchObject({ code: "unknown-hunk" });
  });

  it("creates a new file from a /dev/null hunk", async () => {
    const dir = await tempDir();
    const patch = [
      "--- /dev/null",
      "+++ b/new.txt",
      "@@ -0,0 +1,2 @@",
      "+hello",
      "+world",
      "",
    ].join("\n");
    const report = await applyHunkDecisions(
      patch,
      [{ path: "new.txt", hunkIndex: 0, action: "accept" }],
      { cwd: dir },
    );
    expect(report.files[0]!.action).toBe("write");
    expect(await readFile(join(dir, "new.txt"), "utf8")).toBe("hello\nworld\n");
  });

  it("is idempotent for file creation", async () => {
    const dir = await tempDir();
    const patch = [
      "--- /dev/null",
      "+++ b/new.txt",
      "@@ -0,0 +1,1 @@",
      "+hello",
      "",
    ].join("\n");
    const decision = [
      { path: "new.txt", hunkIndex: 0, action: "accept" as const },
    ];
    await applyHunkDecisions(patch, decision, { cwd: dir });
    const second = await applyHunkDecisions(patch, decision, { cwd: dir });
    expect(second.hunks[0]!.effect).toBe("already-applied");
    expect(await readFile(join(dir, "new.txt"), "utf8")).toBe("hello\n");
  });

  it("refuses to create over an existing file with different content", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "new.txt"), "existing\n", "utf8");
    const patch = [
      "--- /dev/null",
      "+++ b/new.txt",
      "@@ -0,0 +1,1 @@",
      "+hello",
      "",
    ].join("\n");
    await expect(
      applyHunkDecisions(
        patch,
        [{ path: "new.txt", hunkIndex: 0, action: "accept" }],
        { cwd: dir },
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await readFile(join(dir, "new.txt"), "utf8")).toBe("existing\n");
  });

  it("treats accepting an already-deleted file as a no-op", async () => {
    const dir = await tempDir();
    const patch = [
      "--- a/gone.txt",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-hello",
      "-world",
      "",
    ].join("\n");
    const report = await applyHunkDecisions(
      patch,
      [{ path: "gone.txt", hunkIndex: 0, action: "accept" }],
      { cwd: dir },
    );
    expect(report.hunks[0]!.effect).toBe("already-applied");
  });

  it("honours a no-newline marker at end of file", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "f.txt"), "a\n", "utf8");
    const patch = [
      "--- a/f.txt",
      "+++ b/f.txt",
      "@@ -1 +1 @@",
      "-a",
      "+a",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    await applyHunkDecisions(
      patch,
      [{ path: "f.txt", hunkIndex: 0, action: "accept" }],
      { cwd: dir },
    );
    expect(await readFile(join(dir, "f.txt"), "utf8")).toBe("a");
  });

  it("keeps line numbers correct when earlier hunks change line counts", async () => {
    const dir = await tempDir();
    const lines = Array.from({ length: 30 }, (_v, i) => `l${i + 1}`);
    const before = lines.join("\n") + "\n";
    const afterArr = [
      ...lines.slice(0, 3),
      "insert-a",
      "insert-b",
      ...lines.slice(3),
    ];
    afterArr[afterArr.indexOf("l17")] = "CHANGED";
    afterArr.splice(afterArr.indexOf("l25"), 1);
    const after = afterArr.join("\n") + "\n";
    const patch = unifiedDiff(before, after, {
      context: 2,
      fromLabel: "a/shift.txt",
      toLabel: "b/shift.txt",
    });
    const refs = listHunks(parseUnifiedPatch(patch));
    expect(refs.length).toBe(3);
    await writeFile(join(dir, "shift.txt"), before, "utf8");
    await applyHunkDecisions(
      patch,
      [
        { path: "shift.txt", hunkIndex: refs[0]!.hunkIndex, action: "accept" },
        { path: "shift.txt", hunkIndex: refs[2]!.hunkIndex, action: "accept" },
      ],
      { cwd: dir },
    );
    const expectedArr = [
      ...lines.slice(0, 3),
      "insert-a",
      "insert-b",
      ...lines.slice(3),
    ];
    expectedArr.splice(expectedArr.indexOf("l25"), 1);
    expect(await readFile(join(dir, "shift.txt"), "utf8")).toBe(
      expectedArr.join("\n") + "\n",
    );
  });

  it("tracks already-applied pending hunks when applying a later hunk", async () => {
    const dir = await tempDir();
    const lines = Array.from({ length: 30 }, (_v, i) => `l${i + 1}`);
    const before = lines.join("\n") + "\n";
    const afterArr = [
      ...lines.slice(0, 3),
      "insert-a",
      "insert-b",
      ...lines.slice(3),
    ];
    afterArr[afterArr.indexOf("l25")] = "CHANGED";
    const after = afterArr.join("\n") + "\n";
    const patch = unifiedDiff(before, after, {
      context: 2,
      fromLabel: "a/shift.txt",
      toLabel: "b/shift.txt",
    });
    const refs = listHunks(parseUnifiedPatch(patch));
    expect(refs.length).toBe(2);
    // Pre-apply hunk 0 by hand (simulating a partially applied patch).
    await writeFile(join(dir, "shift.txt"), after.replace("CHANGED", "l25"), "utf8");
    await applyHunkDecisions(
      patch,
      [{ path: "shift.txt", hunkIndex: refs[1]!.hunkIndex, action: "accept" }],
      { cwd: dir },
    );
    expect(await readFile(join(dir, "shift.txt"), "utf8")).toBe(after);
  });

  it("preserves untouched files and directories", async () => {
    const dir = await tempDir();
    await writeTarget(dir, BEFORE);
    await mkdir(join(dir, "other"));
    await writeFile(join(dir, "other", "keep.txt"), "keep\n", "utf8");
    await applyHunkDecisions(
      PATCH,
      [{ ...hunkIndexOf(1), action: "accept" }],
      { cwd: dir },
    );
    expect(await readFile(join(dir, "other", "keep.txt"), "utf8")).toBe("keep\n");
  });
});
