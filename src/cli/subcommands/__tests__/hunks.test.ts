import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { unifiedDiff } from "../../../tools/diff.js";
import { runHunksCommand } from "../../../diff/hunks/command.js";

const exec = promisify(execFile);

const BEFORE =
  Array.from({ length: 20 }, (_v, i) => `line-${i + 1}`).join("\n") + "\n";
const AFTER = BEFORE.replace("line-2\n", "LINE-2\n").replace(
  "line-18\n",
  "LINE-18\n",
);
const PATCH = unifiedDiff(BEFORE, AFTER, {
  context: 1,
  fromLabel: "a/data.txt",
  toLabel: "b/data.txt",
});

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-hunks-cli-"));
  dirs.push(dir);
  return dir;
}

async function setup(): Promise<{ dir: string; patchFile: string }> {
  const dir = await tempDir();
  await writeFile(join(dir, "data.txt"), BEFORE, "utf8");
  const patchFile = join(dir, "changes.patch");
  await writeFile(patchFile, PATCH, "utf8");
  return { dir, patchFile };
}

async function run(
  dir: string,
  argv: string[],
): Promise<{ code: number; output: string }> {
  const chunks: string[] = [];
  const code = await runHunksCommand(argv, {
    cwd: dir,
    write: (text) => chunks.push(text),
    isTTY: false,
  });
  return { code, output: chunks.join("") };
}

afterEach(async () => {
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("dirgha hunks", () => {
  it("lists hunks with stable ids and writes nothing", async () => {
    const { dir, patchFile } = await setup();
    const { code, output } = await run(dir, [patchFile, "--list"]);
    expect(code).toBe(0);
    expect(output).toContain("2 hunk(s):");
    expect(output).toMatch(/1:[0-9a-f]{12}/);
    expect(output).toMatch(/2:[0-9a-f]{12}/);
    expect(await readFile(join(dir, "data.txt"), "utf8")).toBe(BEFORE);
  });

  it("lists instead of writing when non-interactive with no selection", async () => {
    const { dir, patchFile } = await setup();
    const { code, output } = await run(dir, [patchFile]);
    expect(code).toBe(0);
    expect(output).toContain("2 hunk(s):");
    expect(output).toContain("--accept");
    expect(await readFile(join(dir, "data.txt"), "utf8")).toBe(BEFORE);
  });

  it("accepts only the selected hunk", async () => {
    const { dir, patchFile } = await setup();
    const { code } = await run(dir, [patchFile, "--accept", "1"]);
    expect(code).toBe(0);
    expect(await readFile(join(dir, "data.txt"), "utf8")).toBe(
      BEFORE.replace("line-2\n", "LINE-2\n"),
    );
  });

  it("mixes accept and reject selections", async () => {
    const { dir, patchFile } = await setup();
    const { code } = await run(dir, [patchFile, "--accept", "1", "--reject", "2"]);
    expect(code).toBe(0);
    expect(await readFile(join(dir, "data.txt"), "utf8")).toBe(
      BEFORE.replace("line-2\n", "LINE-2\n"),
    );
  });

  it("accepts every hunk with --accept-all", async () => {
    const { dir, patchFile } = await setup();
    const { code } = await run(dir, [patchFile, "--accept-all"]);
    expect(code).toBe(0);
    expect(await readFile(join(dir, "data.txt"), "utf8")).toBe(AFTER);
  });

  it("refuses a hunk that is both accepted and rejected", async () => {
    const { dir, patchFile } = await setup();
    const { code, output } = await run(dir, [
      patchFile,
      "--accept",
      "1",
      "--reject",
      "1",
    ]);
    expect(code).toBe(2);
    expect(output).toMatch(/both accepted and rejected/);
    expect(await readFile(join(dir, "data.txt"), "utf8")).toBe(BEFORE);
  });

  it("applies a scripted keyboard review", async () => {
    const { dir, patchFile } = await setup();
    const { code, output } = await run(dir, [
      patchFile,
      "--keys",
      "down,accept,apply",
    ]);
    expect(code).toBe(0);
    expect(output).toContain("hunk review");
    expect(output).toContain("applied: 1 hunk(s)");
    expect(await readFile(join(dir, "data.txt"), "utf8")).toBe(
      BEFORE.replace("line-18\n", "LINE-18\n"),
    );
  });

  it("writes nothing when the scripted review quits", async () => {
    const { dir, patchFile } = await setup();
    const { code, output } = await run(dir, [patchFile, "--keys", "accept,quit"]);
    expect(code).toBe(0);
    expect(output).toContain("cancelled");
    expect(await readFile(join(dir, "data.txt"), "utf8")).toBe(BEFORE);
  });

  it("refuses a conflicting patch and leaves the file untouched", async () => {
    const { dir, patchFile } = await setup();
    const edited = BEFORE.replace("line-18\n", "user edit\n");
    await writeFile(join(dir, "data.txt"), edited, "utf8");
    const { code, output } = await run(dir, [patchFile, "--accept", "2"]);
    expect(code).toBe(1);
    expect(output).toMatch(/refused: .*neither side matches/);
    expect(await readFile(join(dir, "data.txt"), "utf8")).toBe(edited);
  });

  it("refuses a malformed patch", async () => {
    const dir = await tempDir();
    const bad = join(dir, "bad.patch");
    await writeFile(
      bad,
      ["--- a/f.txt", "+++ b/f.txt", "@@ -1,3 +1,3 @@", " one", ""].join("\n"),
      "utf8",
    );
    const { code, output } = await run(dir, [bad, "--accept", "1"]);
    expect(code).toBe(1);
    expect(output).toMatch(/malformed patch|refusing/);
  });

  it("rejects unknown hunk selectors", async () => {
    const { dir, patchFile } = await setup();
    const { code, output } = await run(dir, [patchFile, "--accept", "9"]);
    expect(code).toBe(2);
    expect(output).toMatch(/out of range/);
  });

  it("does not write in dry-run mode and emits JSON", async () => {
    const { dir, patchFile } = await setup();
    const { code, output } = await run(dir, [
      patchFile,
      "--accept-all",
      "--dry-run",
      "--json",
    ]);
    expect(code).toBe(0);
    const report = JSON.parse(output) as {
      dryRun: boolean;
      hunks: Array<{ effect: string }>;
    };
    expect(report.dryRun).toBe(true);
    expect(report.hunks.map((h) => h.effect)).toEqual(["applied", "applied"]);
    expect(await readFile(join(dir, "data.txt"), "utf8")).toBe(BEFORE);
  });

  it("reviews the working tree by default and can revert a hunk", async () => {
    const dir = await tempDir();
    const git = (...args: string[]) =>
      exec("git", args, {
        cwd: dir,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.com",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.com",
        },
      });
    await git("init", "-q");
    await writeFile(join(dir, "data.txt"), BEFORE, "utf8");
    await git("add", "data.txt");
    await git("commit", "-qm", "base");
    await writeFile(join(dir, "data.txt"), AFTER, "utf8");

    const listed = await run(dir, ["--list"]);
    expect(listed.code).toBe(0);
    expect(listed.output).toContain("2 hunk(s):");

    // The working diff is already on disk: accept is a no-op.
    const accepted = await run(dir, ["--accept", "1"]);
    expect(accepted.code).toBe(0);
    expect(accepted.output).toContain("already applied");
    expect(await readFile(join(dir, "data.txt"), "utf8")).toBe(AFTER);

    // Reject reverts the hunk back to HEAD.
    const rejected = await run(dir, ["--reject", "1"]);
    expect(rejected.code).toBe(0);
    expect(rejected.output).toContain("1 reverted");
    expect(await readFile(join(dir, "data.txt"), "utf8")).toBe(
      AFTER.replace("LINE-2\n", "line-2\n"),
    );
  });
});
