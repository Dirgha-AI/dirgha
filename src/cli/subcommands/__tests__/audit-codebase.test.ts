import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const spawnMock = vi.fn();

vi.mock("node:child_process", () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
}));

import { auditCodebaseSubcommand } from "../audit-codebase.js";
import { assertHermeticHome, capture } from "./capture-stdio.js";

assertHermeticHome();

const dirs: string[] = [];

async function tempDir(prefix = "dirgha-audit-codebase-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  spawnMock.mockReset();
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
  await rm(join(homedir(), ".dirgha", "audit-fleet"), { recursive: true, force: true });
});

describe("dirgha audit-codebase", () => {
  it("prints the option list for --help", async () => {
    const { code, out } = await capture(() =>
      auditCodebaseSubcommand.run(["--help"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    expect(out).toContain("--root=<dir>");
    expect(out).toContain("--concurrency=<n>");
  });

  it("fails with a clear message when the root has no module directories", async () => {
    const dir = await tempDir();
    const { code, err } = await capture(() =>
      auditCodebaseSubcommand.run([`--root=${dir}`, "--out=unused.md"], { cwd: dir }),
    );
    expect(code).toBe(1);
    expect(err).toContain(`No modules found under ${dir}`);
  });

  it("audits each module directory and synthesises the report", async () => {
    const root = await tempDir("dirgha-audit-root-");
    await mkdir(join(root, "alpha"), { recursive: true });
    await mkdir(join(root, "beta"), { recursive: true });
    const out = join(await tempDir("dirgha-audit-out-"), "AUDIT.md");

    spawnMock.mockImplementation((_cmd: unknown, args: unknown[]) => {
      const prompt = String(args[1] ?? "");
      const match = /Audit the directory (.+?)\. /.exec(prompt);
      const moduleName = basename(match?.[1] ?? "unknown");
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        kill: ReturnType<typeof vi.fn>;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = vi.fn();
      setTimeout(async () => {
        const fleetRoot = join(homedir(), ".dirgha", "audit-fleet");
        const [stamp] = await readdir(fleetRoot);
        const { writeFile } = await import("node:fs/promises");
        await writeFile(
          join(fleetRoot, stamp!, `${moduleName}.md`),
          "| severity | category | file:line | finding | fix |\n|---|---|---|---|---|\n| low | dead-code | a.ts:1 | example | remove |\n",
          "utf8",
        );
        child.emit("close", 0);
      }, 0);
      return child;
    });

    const { code, out: stdout } = await capture(() =>
      auditCodebaseSubcommand.run(
        [`--root=${root}`, `--out=${out}`, "--concurrency=2", "--timeout-per-agent=5"],
        { cwd: root },
      ),
    );

    expect(code).toBe(0);
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(stdout).toContain("Audit-fleet: 2 modules");
    const report = await readFile(out, "utf8");
    expect(report).toContain("# Codebase audit");
    expect(report).toContain("**Result.** 2/2 modules audited cleanly.");
    expect(report).toContain("## alpha");
    expect(report).toContain("## beta");
    expect(report).toContain("dead-code");
  });

  it("synthesises failure notes and exits 1 when a sub-agent spawn fails", async () => {
    const root = await tempDir("dirgha-audit-root-");
    await mkdir(join(root, "gamma"), { recursive: true });
    const out = join(await tempDir("dirgha-audit-out-"), "AUDIT.md");

    spawnMock.mockImplementation(() => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        kill: ReturnType<typeof vi.fn>;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = vi.fn();
      setTimeout(() => child.emit("error", new Error("spawn failed")), 0);
      return child;
    });

    const { code } = await capture(() =>
      auditCodebaseSubcommand.run(
        [`--root=${root}`, `--out=${out}`, "--concurrency=1", "--timeout-per-agent=5"],
        { cwd: root },
      ),
    );
    expect(code).toBe(1);
    const report = await readFile(out, "utf8");
    expect(report).toContain("**Result.** 0/1 modules audited cleanly.");
    expect(report).toContain("audit failed");
  });
});
