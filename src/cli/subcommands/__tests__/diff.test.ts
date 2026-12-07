import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findSubcommand } from "../index.js";
import { diffSubcommand } from "../diff.js";

function captureStreams(): { text(): string; errorText(): string; restore(): void } {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    outChunks.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    errChunks.push(String(chunk));
    return true;
  });
  return {
    text: () => outChunks.join(""),
    errorText: () => errChunks.join(""),
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

const ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "DIRGHA_MODEL",
  "DIRGHA_PROFILE",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CEILING_DIRECTORIES",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_AUTHOR_DATE",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  "GIT_COMMITTER_DATE",
] as const;

let home: string;
let cwd: string;
let savedEnv: Record<string, string | undefined>;

/** Hermetic git: inherits the per-test env (temp HOME, no system/global
 *  config, no GIT_DIR-style overrides) so the developer's gitconfig
 *  (external diff, colours, signing, autocrlf) cannot leak in. */
function git(dir: string, args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8", env: process.env });
}

/** Temp repo with one committed file.txt ("one\ntwo\nthree\n"). */
function fixtureRepo(): void {
  git(cwd, ["init", "-q"]);
  git(cwd, ["config", "user.email", "dirgha-test@example.com"]);
  git(cwd, ["config", "user.name", "Dirgha Test"]);
  git(cwd, ["config", "commit.gpgsign", "false"]);
  git(cwd, ["config", "core.autocrlf", "false"]);
  writeFileSync(join(cwd, "file.txt"), "one\ntwo\nthree\n", "utf8");
  git(cwd, ["add", "file.txt"]);
  git(cwd, ["commit", "-q", "-m", "initial"]);
}

/** "two" -> "two changed" (1 deletion) and append "four" (1 addition):
 *  unstaged diff is +2/-1 on file.txt. */
function modify(): void {
  writeFileSync(join(cwd, "file.txt"), "one\ntwo changed\nthree\nfour\n", "utf8");
}

async function runDiff(
  args: string[],
  dir: string = cwd,
): Promise<{ code: number; text: string; error: string }> {
  const cap = captureStreams();
  const code = await diffSubcommand.run(args, { cwd: dir });
  const text = cap.text();
  const error = cap.errorText();
  cap.restore();
  return { code, text, error };
}

describe("dirgha diff subcommand", () => {
  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    home = mkdtempSync(join(tmpdir(), "dirgha-diff-home-"));
    cwd = mkdtempSync(join(tmpdir(), "dirgha-diff-cwd-"));
    process.env.HOME = home;
    process.env.USERPROFILE = home; // os.homedir() on Windows
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    process.env.GIT_CONFIG_GLOBAL = join(home, ".gitconfig"); // absent = empty
    for (const key of ENV_KEYS) {
      if (key.startsWith("GIT_") && key !== "GIT_CONFIG_NOSYSTEM" && key !== "GIT_CONFIG_GLOBAL") {
        delete process.env[key];
      }
    }
    delete process.env.DIRGHA_MODEL;
    delete process.env.DIRGHA_PROFILE;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  it("is registered", () => {
    expect(findSubcommand("diff")?.name).toBe("diff");
  });

  it("--help/-h exit 0 with usage and zero side effects (even outside a repo)", async () => {
    const { code, text, error } = await runDiff(["--help"]);
    expect(code).toBe(0);
    expect(error).toBe("");
    expect(text).toContain("dirgha diff");
    expect(text).toContain("--json");
    expect(text).toContain("--staged");
    expect(text).toContain("--stat");
    expect(text).toContain("Untracked files are excluded");

    const short = await runDiff(["-h"]);
    expect(short.code).toBe(0);
    expect(short.text).toContain("dirgha diff");

    expect(existsSync(join(cwd, ".git"))).toBe(false);
  });

  it("default mode prints the unified working-tree diff", async () => {
    fixtureRepo();
    modify();

    const { code, text, error } = await runDiff([]);
    expect(code).toBe(0);
    expect(error).toBe("");
    expect(text).toContain("diff --git a/file.txt b/file.txt");
    expect(text).toContain("-two");
    expect(text).toContain("+two changed");
    expect(text).toContain("+four");
  });

  it("--json parses with expected path/counts and excludes untracked files (v1)", async () => {
    fixtureRepo();
    modify();
    writeFileSync(join(cwd, "untracked.txt"), "never committed\n", "utf8");

    const { code, text, error } = await runDiff(["--json"]);
    expect(code).toBe(0);
    expect(error).toBe("");
    const parsed = JSON.parse(text) as {
      files: Array<{ path: string; additions: number; deletions: number }>;
      totalAdditions: number;
      totalDeletions: number;
      staged: boolean;
    };
    expect(Object.keys(parsed).sort()).toEqual([
      "files",
      "staged",
      "totalAdditions",
      "totalDeletions",
    ]);
    expect(parsed).toEqual({
      files: [{ path: "file.txt", additions: 2, deletions: 1 }],
      totalAdditions: 2,
      totalDeletions: 1,
      staged: false,
    });
    expect(typeof parsed.files[0]!.additions).toBe("number");
    expect(typeof parsed.totalDeletions).toBe("number");
  });

  it("--staged/--cached report the staged diff after git add", async () => {
    fixtureRepo();
    modify();

    const beforeAdd = await runDiff(["--staged", "--json"]);
    expect(beforeAdd.code).toBe(0);
    expect(JSON.parse(beforeAdd.text)).toEqual({
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      staged: true,
    });

    git(cwd, ["add", "file.txt"]);

    const staged = await runDiff(["--staged", "--json"]);
    expect(staged.code).toBe(0);
    expect(JSON.parse(staged.text)).toEqual({
      files: [{ path: "file.txt", additions: 2, deletions: 1 }],
      totalAdditions: 2,
      totalDeletions: 1,
      staged: true,
    });

    const cached = await runDiff(["--cached", "--json"]);
    expect(cached.code).toBe(0);
    expect(JSON.parse(cached.text)).toEqual(JSON.parse(staged.text));

    const unstaged = await runDiff(["--json"]);
    expect(unstaged.code).toBe(0);
    expect(JSON.parse(unstaged.text)).toEqual({
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      staged: false,
    });
  });

  it("--stat passes through the git stat summary", async () => {
    fixtureRepo();
    modify();

    const { code, text, error } = await runDiff(["--stat"]);
    expect(code).toBe(0);
    expect(error).toBe("");
    expect(text).toContain("file.txt");
    expect(text).toContain("1 file changed");
    expect(text).toContain("2 insertions(+)");
    expect(text).toContain("1 deletion(-)");
  });

  it("no changes: human mode prints (no changes), --json prints empty files[]", async () => {
    fixtureRepo();

    const human = await runDiff([]);
    expect(human.code).toBe(0);
    expect(human.text.trim()).toBe("(no changes)");
    expect(human.error).toBe("");

    const json = await runDiff(["--json"]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.text)).toEqual({
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      staged: false,
    });
  });

  it("non-repo dir exits 1 with a clean stderr message (no stack trace)", async () => {
    // cwd is a fresh temp dir with no repo; ceiling stops git from
    // discovering any repo above tmpdir() if this ever runs inside one.
    process.env.GIT_CEILING_DIRECTORIES = tmpdir();

    const { code, text, error } = await runDiff(["--json"]);
    expect(code).toBe(1);
    expect(text).toBe("");
    expect(error).toContain("not a git repository");
    expect(error).not.toMatch(/\n\s+at\s+/);
    expect(error).not.toContain("node_modules");

    const human = await runDiff([]);
    expect(human.code).toBe(1);
    expect(human.text).toBe("");
    expect(human.error).toContain("not a git repository");
  });
});
