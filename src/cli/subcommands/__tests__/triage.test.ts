import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { triageSubcommand } from "../triage.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.com",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.com",
    },
  }).trim();
}

async function capture(run: () => Promise<number>): Promise<{
  code: number;
  out: string;
  err: string;
}> {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const outSpy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: unknown) => {
      outChunks.push(String(chunk));
      return true;
    });
  const errSpy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk: unknown) => {
      errChunks.push(String(chunk));
      return true;
    });
  try {
    const code = await run();
    return { code, out: outChunks.join(""), err: errChunks.join("") };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

describe("dirgha triage ci", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("prints JSON diagnosis and exits 0 for a parseable log", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dirgha-triage-cli-"));
    dirs.push(dir);
    const logPath = join(dir, "ci.log");
    await writeFile(
      logPath,
      "##[group]Run npm test\nsrc/a.ts(2,3): error TS2304: Cannot find name 'x'.\n",
      "utf8",
    );
    const { code, out, err } = await capture(() =>
      triageSubcommand.run(["ci", logPath, "--json"], { cwd: dir }),
    );
    expect(code).toBe(0);
    expect(err).toBe("");
    const parsed = JSON.parse(out) as {
      status: string;
      failingStep?: string;
      diagnoses: Array<{ errorClass: string; file?: string }>;
    };
    expect(parsed.status).toBe("diagnosed");
    expect(parsed.failingStep).toBe("npm test");
    expect(parsed.diagnoses[0]?.errorClass).toBe("type");
    expect(parsed.diagnoses[0]?.file).toBe("src/a.ts");
  });

  it("prints honest unknown and exits 1 for an unparseable log", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dirgha-triage-cli-"));
    dirs.push(dir);
    const logPath = join(dir, "ci.log");
    await writeFile(logPath, "just some unrelated chatter\n", "utf8");
    const { code, out } = await capture(() =>
      triageSubcommand.run(["ci", logPath, "--json"], { cwd: dir }),
    );
    expect(code).toBe(1);
    const parsed = JSON.parse(out) as { status: string; reason: string; diagnoses: unknown[] };
    expect(parsed.status).toBe("unknown");
    expect(parsed.reason).toBe("no_recognized_ci_failure_patterns");
    expect(parsed.diagnoses).toEqual([]);
  });

  it("stages a fixup with --stage and --json without pushing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dirgha-triage-cli-"));
    dirs.push(dir);
    const repo = join(dir, "repo");
    const remote = join(dir, "remote.git");
    const worktrees = join(dir, "worktrees");
    await mkdir(repo, { recursive: true });
    await mkdir(worktrees, { recursive: true });
    git(dir, ["init", "--bare", remote]);
    git(repo, ["init", "-b", "main"]);
    await mkdir(join(repo, "src"), { recursive: true });
    await writeFile(
      join(repo, "src/main.ts"),
      "export function main() {\n  return add(1, 2);\n}\n",
      "utf8",
    );
    await writeFile(
      join(repo, "src/math.ts"),
      "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
      "utf8",
    );
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "initial"]);
    git(repo, ["remote", "add", "origin", remote]);
    git(repo, ["push", "-u", "origin", "main"]);
    const initialMain = git(repo, ["rev-parse", "HEAD"]);
    const logPath = join(dir, "ci.log");
    await writeFile(
      logPath,
      "##[group]Run npm test\nsrc/main.ts(2,10): error TS2304: Cannot find name 'add'.\n",
      "utf8",
    );
    const auditPath = join(dir, "audit.jsonl");
    const { code, out } = await capture(() =>
      triageSubcommand.run(
        ["ci", logPath, "--json", "--stage", "--repo", repo, "--audit", auditPath],
        { cwd: dir },
      ),
    );
    expect(code).toBe(0);
    const staged = JSON.parse(out) as {
      status: string;
      pushed: boolean;
      approval: { status: string };
      diff: string;
    };
    expect(staged.status).toBe("staged");
    expect(staged.pushed).toBe(false);
    expect(staged.approval.status).toBe("pending");
    expect(staged.diff).toContain('import { add } from "./math.js";');
    expect(git(repo, ["rev-parse", "HEAD"])).toBe(initialMain);
    expect(git(remote, ["rev-parse", "refs/heads/main"])).toBe(initialMain);
  });

  it("prints help and rejects unknown subcommands/flags", async () => {
    const help = await capture(() => triageSubcommand.run(["--help"], { cwd: "." }));
    expect(help.code).toBe(0);
    expect(help.out).toContain("Usage: dirgha triage ci");

    const unknown = await capture(() => triageSubcommand.run(["nope"], { cwd: "." }));
    expect(unknown.code).toBe(2);

    const badFlag = await capture(() =>
      triageSubcommand.run(["ci", "log.txt", "--bogus"], { cwd: "." }),
    );
    expect(badFlag.code).toBe(2);
    expect(badFlag.err).toContain("TRIAGE_ERROR");
  });
});
